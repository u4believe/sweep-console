// Sending a money-moving transaction so that a restart cannot send it twice.
//
// The order is the whole idea: sign, SAVE, then broadcast. A process can die at
// any point and the next one knows what to do:
//   - nothing saved      → nothing was broadcast; safe to start again
//   - a transaction saved → ask the chain about THAT transaction, and re-send
//                           those exact bytes if it has not been mined. The same
//                           signed transaction can only ever be mined once.
//
// The version this replaces broadcast first and learned the hash from the reply.
// A crash, a deploy or a dropped connection in between left money moving with no
// record of it, and a receipt that merely timed out was reported as a failed
// payment, inviting the merchant to charge again.

import {
  decodeEventLog,
  keccak256,
  parseAbiItem,
  parseTransaction,
  recoverTransactionAddress,
  TransactionReceiptNotFoundError,
  createPublicClient,
  http,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type TransactionSerialized,
  type WalletClient,
} from "viem";
import { mayHaveBroadcast, SubmissionUnconfirmedError, withNonce } from "./nonce";

export { SubmissionUnconfirmedError };

export interface Submission {
  txHash: Hex;
  rawTx: Hex;
  chainId: number;
  /** Item ref → its UserOperation hash, when several share one transaction. */
  opHashes?: Map<string, Hex>;
}

/**
 * Saves a submission. MUST reject if this work already has one, which is what
 * stops two processes that both picked up the same payment from both sending.
 */
export type RecordSubmission = (s: Submission) => Promise<void>;

export const USER_OP_EVENT = parseAbiItem(
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)"
);
const ENTRY_POINT = "0x0000000071727de22e5e9d8baf0edac6f37da032";

/** A node saying it will not take this transaction at all. */
const REFUSED =
  /insufficient (funds|balance)|intrinsic gas|gas limit|fee cap|max fee per gas|underpriced|invalid (sender|signature|transaction)|execution reverted/i;

/** Sign, record, broadcast. Without `record` it is an ordinary send. */
export async function submitTransaction(input: {
  publicClient: PublicClient;
  walletClient: WalletClient;
  chainId: number;
  // The request viem's sendTransaction would take, without a nonce.
  request: Record<string, unknown>;
  record?: RecordSubmission;
  opHashes?: Map<string, Hex>;
}): Promise<Hex> {
  const { publicClient, walletClient, chainId, request, record } = input;
  const from = walletClient.account!.address;

  return withNonce(from, chainId, publicClient, async (nonce) => {
    if (!record) return walletClient.sendTransaction({ ...request, nonce } as never);

    const prepared = await walletClient.prepareTransactionRequest({ ...request, nonce } as never);
    const rawTx = (await walletClient.signTransaction(prepared as never)) as Hex;
    const txHash = keccak256(rawTx);

    try {
      await record({ txHash, rawTx, chainId, opHashes: input.opHashes });
    } catch (e) {
      // Reworded on purpose. withNonce reads the message to decide whether the
      // send may have reached the network, and a database "timeout" is not that:
      // nothing was sent, so the nonce must go back.
      console.error("[submission] could not record a transaction, so it was not sent:", e);
      throw new Error("The payment could not be recorded, so nothing was sent.");
    }

    try {
      await publicClient.sendRawTransaction({ serializedTransaction: rawTx });
    } catch (e) {
      // Only a plain refusal counts as not sent. Everything else (a timeout, a
      // 502, wording we have not seen) may have gone through, and because the
      // transaction is on record the chain can be asked.
      if (REFUSED.test(e instanceof Error ? e.message : String(e)) && !mayHaveBroadcast(e)) throw e;
      throw new SubmissionUnconfirmedError(txHash, e instanceof Error ? e.message.split("\n")[0]! : String(e));
    }
    return txHash;
  });
}

/**
 * Wait for a receipt. For a recorded submission, not getting one is
 * "unconfirmed", never "failed".
 */
export async function awaitReceipt(
  publicClient: PublicClient,
  hash: Hex,
  recorded: boolean
): Promise<TransactionReceipt> {
  if (!recorded) return publicClient.waitForTransactionReceipt({ hash });
  try {
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    // viem follows replacements and would hand back another transaction's
    // receipt, whose success says nothing about this payment.
    if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase()) {
      throw new Error(`replaced by ${receipt.transactionHash}`);
    }
    return receipt;
  } catch (e) {
    throw new SubmissionUnconfirmedError(hash, e instanceof Error ? e.message.split("\n")[0]! : String(e));
  }
}

export type SubmissionState =
  | { state: "succeeded"; receipt: TransactionReceipt }
  | { state: "reverted"; receipt: TransactionReceipt }
  | { state: "pending" }
  /** Another transaction took its nonce: this one can never be mined. */
  | { state: "dropped" };

/** Long enough that a node merely lagging behind cannot look like a drop. */
const DROP_AFTER_MS = 15 * 60_000;

/**
 * What became of a recorded submission. Re-sends it if it is still waiting.
 *
 * `opHash` picks one UserOperation out of a shared transaction: handleOps
 * succeeds even when an operation inside it reverted. Without it, every
 * operation in the transaction must have succeeded.
 *
 * Throws when the chain cannot be read. That is not an answer, and the caller
 * tries again later.
 */
export async function resolveSubmission(input: {
  txHash: Hex;
  rawTx: Hex;
  rpcUrl: string;
  submittedAt: Date;
  opHash?: Hex | null;
  now?: Date;
}): Promise<SubmissionState> {
  const client = createPublicClient({ transport: http(input.rpcUrl) });

  const read = async (): Promise<SubmissionState | null> => {
    try {
      const receipt = await client.getTransactionReceipt({ hash: input.txHash });
      return {
        state: receipt.status === "success" && operationsSucceeded(receipt, input.opHash) ? "succeeded" : "reverted",
        receipt,
      };
    } catch (e) {
      if (e instanceof TransactionReceiptNotFoundError) return null;
      throw e;
    }
  };

  const first = await read();
  if (first) return first;

  const tx = parseTransaction(input.rawTx as TransactionSerialized);
  const from = await recoverTransactionAddress({ serializedTransaction: input.rawTx as TransactionSerialized });
  const mined = await client.getTransactionCount({ address: from as Address, blockTag: "latest" });
  if (mined > (tx.nonce ?? 0)) {
    // The nonce is used. By us, a moment ago, or by something else: ask again
    // before concluding, and only conclude once a lagging node is ruled out.
    const again = await read();
    if (again) return again;
    const age = (input.now ?? new Date()).getTime() - input.submittedAt.getTime();
    return age > DROP_AFTER_MS ? { state: "dropped" } : { state: "pending" };
  }

  // Not mined and still can be. Sending the same bytes again is harmless.
  await client.sendRawTransaction({ serializedTransaction: input.rawTx }).catch(() => undefined);
  return { state: "pending" };
}

function operationsSucceeded(receipt: TransactionReceipt, opHash?: Hex | null): boolean {
  let seen = false;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== ENTRY_POINT) continue;
    try {
      const d = decodeEventLog({ abi: [USER_OP_EVENT], data: log.data, topics: log.topics });
      if (opHash) {
        if (d.args.userOpHash.toLowerCase() === opHash.toLowerCase()) return d.args.success;
        continue;
      }
      seen = true;
      if (!d.args.success) return false;
    } catch {
      // Some other EntryPoint event.
    }
  }
  if (opHash) return false; // our operation is not in there
  // A handleOps with no outcome for its operation proves nothing was paid.
  return seen || receipt.to?.toLowerCase() !== ENTRY_POINT;
}
