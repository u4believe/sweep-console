// Emptying a wallet Circle will not send from.
//
// A creator's older wallet can hold USDC on a chain Circle never registered it
// on. Circle still has its key, so it can SIGN there: USDC accepts a transfer
// signed by the holder and submitted by anyone (ERC-3009). The creator signs
// with their PIN, and Sweep submits it and pays the gas.

import { randomBytes } from "crypto";
import {
  createWalletClient, encodeFunctionData, getAddress, http, parseAbi, parseSignature, recoverTypedDataAddress,
  type Address, type Hex,
} from "viem";
import { rpcUrlForChain } from "./chain/delegation";
import { getRelayerAccount } from "./chain/signers";
import { submitTransaction } from "./chain/submission";
import { getSourceClient, supportedSourceChains, type SourceChain } from "./gateway/chains";

const USDC = parseAbi([
  "function name() view returns (string)",
  "function version() view returns (string)",
  "function balanceOf(address) view returns (uint256)",
  "function authorizationState(address, bytes32) view returns (bool)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);

/** Everything but the signature, as strings: it travels as JSON. */
export interface Move {
  chainId: number;
  from: Address;
  to: Address;
  value: string;
  validBefore: string;
  nonce: Hex;
}
export type MoveResult = { moved: true; txHash: Hex | null } | { moved: false; reason: string };

export function newMove(chainId: number, from: string, to: string, value: bigint): Move {
  return {
    chainId, from: getAddress(from), to: getAddress(to), value: value.toString(),
    validBefore: String(Math.floor(Date.now() / 1000) + 30 * 60),
    nonce: `0x${randomBytes(32).toString("hex")}`,
  };
}

/** The message to sign. Name and version differ by chain, so the token is asked. */
export async function moveTypedData(source: SourceChain, m: Move) {
  const client = getSourceClient(source);
  const [name, version] = await Promise.all([
    client.readContract({ address: source.usdc, abi: USDC, functionName: "name" }),
    client.readContract({ address: source.usdc, abi: USDC, functionName: "version" }),
  ]);
  return {
    domain: { name, version, chainId: m.chainId, verifyingContract: source.usdc },
    primaryType: "TransferWithAuthorization" as const,
    types: {
      EIP712Domain: [
        { name: "name", type: "string" }, { name: "version", type: "string" },
        { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" },
      ],
      TransferWithAuthorization: [
        { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      ],
    },
    message: { from: m.from, to: m.to, value: m.value, validAfter: "0", validBefore: m.validBefore, nonce: m.nonce },
  };
}

export async function signedByHolder(source: SourceChain, m: Move, signature: Hex): Promise<boolean> {
  const data = await moveTypedData(source, m);
  const signer = await recoverTypedDataAddress({ ...data, signature } as never).catch(() => null);
  return signer?.toLowerCase() === m.from.toLowerCase();
}

/**
 * Submit it, on the settlement service. Safe to run twice: the token takes each
 * authorization once, so a repeat finds it used instead of paying again.
 */
export async function executeMove(m: Move, signature: Hex): Promise<MoveResult> {
  const source = supportedSourceChains().find((s) => s.chain.id === m.chainId);
  if (!source) return { moved: false, reason: "unsupported chain" };
  const client = getSourceClient(source);
  const used = () =>
    client.readContract({ address: source.usdc, abi: USDC, functionName: "authorizationState", args: [m.from, m.nonce] });
  if (await used()) return { moved: true, txHash: null };
  if (Number(m.validBefore) * 1000 < Date.now()) return { moved: false, reason: "expired" };

  const { r, s, yParity } = parseSignature(signature);
  const account = getRelayerAccount("external");
  const call = {
    address: source.usdc, abi: USDC, functionName: "transferWithAuthorization" as const,
    args: [m.from, m.to, BigInt(m.value), 0n, BigInt(m.validBefore), m.nonce, yParity + 27, r, s] as const,
  };
  let txHash: Hex;
  try {
    // Simulated first, so a refusal costs nothing.
    const { request } = await client.simulateContract({ ...call, account });
    const { abi, functionName, args } = request;
    txHash = await submitTransaction({
      publicClient: client as never,
      walletClient: createWalletClient({ account, chain: source.chain, transport: http(rpcUrlForChain(m.chainId)) }) as never,
      chainId: m.chainId,
      request: { to: source.usdc, data: encodeFunctionData({ abi, functionName, args } as never) },
    });
  } catch (e) {
    if (await used().catch(() => false)) return { moved: true, txHash: null };
    const reason = e instanceof Error ? e.message.split("\n").slice(0, 2).join(" ") : String(e);
    console.error(`[earlier-wallet] ${m.from} on ${source.key} not moved: ${reason}`);
    return { moved: false, reason };
  }
  const receipt = await client.waitForTransactionReceipt({ hash: txHash, timeout: 60_000 });
  if (receipt.status !== "success") return { moved: false, reason: `reverted: ${txHash}` };
  console.log(`[earlier-wallet] moved ${m.value} micro-USDC on ${source.key} from ${m.from} to ${m.to} (${txHash})`);
  return { moved: true, txHash };
}
