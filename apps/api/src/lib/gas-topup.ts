/**
 * Free smart-account upgrades: send a payer just enough native gas for their
 * one-time EIP-7702 upgrade on a chain where they hold none.
 *
 * Every charge on this platform is already relayer-paid. The one transaction a
 * payer still paid for was the upgrade MetaMask makes before it will grant a
 * permission on a chain — sent from the payer's own address, so a wallet with
 * no ETH on Base could not authorize Base at all. MetaMask does not let a site
 * request the EIP-7702 authorization that would let our relayer submit the
 * upgrade itself, so the gas has to be in the payer's account when the prompt
 * opens. This puts it there.
 *
 * Native gas sent to an address belongs to that address, so this is a small
 * faucet and is fenced like one. Every rule is checked here, server-side:
 *
 *   1. ENABLED, with a dedicated GAS_TOPUP_PRIVATE_KEY on the settlement
 *      service. Never the delegate key
 *      (PLATFORM_PRIVATE_KEY): that key is named in every grant and cannot be
 *      rotated, and sharing it would put top-ups in the same nonce queue as
 *      renewal charges.
 *   2. A CHAIN THE PAYER IS AUTHORIZING: one this deployment supports and the
 *      merchant offered.
 *   3. A PLAIN ACCOUNT: no code at the address. An account already upgraded —
 *      by MetaMask (nothing to pay for) or by another wallet such as Coinbase
 *      (MetaMask refuses it whatever it holds) — gets nothing.
 *   4. SHORT OF GAS: only the shortfall between what the upgrade needs and what
 *      the address already holds is sent. A payer with enough gas pays as before.
 *   5. CAN PAY: at least ONE supported chain holds a full billing period of
 *      USDC. One chain, not a sum, because a charge is always taken from a
 *      single chain: 9 USDC on Base plus 1 on Arbitrum cannot pay a 10 USDC
 *      plan anywhere. But any chain, not the chain being upgraded, so a payer
 *      whose money is on Base still gets gas for the fallback chains they
 *      authorize alongside it.
 *   6. ONCE per address per chain, ever — a unique index, reserved before the
 *      transfer so two racing requests cannot both send.
 *   7. CAPPED per day, overall and per merchant, which bounds what a script
 *      recycling the same USDC through fresh addresses can take.
 *
 * Callers (the rail's authorization page and the hosted checkout) also require
 * a proved email before calling here.
 *
 * Never throws to the caller for a refusal: the answer is { funded: false,
 * reason }, and the payer simply pays the upgrade gas themselves as before.
 * A top-up is a convenience; it must never be the reason an authorization fails.
 */
import {
  createWalletClient,
  erc20Abi,
  http,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { prisma, withRetry } from "./prisma";
import { getSourceClient, supportedSourceChains, type SourceChain } from "./gateway/chains";
import { runAndWait } from "./jobs/queue";
import { submitTransaction, SubmissionUnconfirmedError } from "./chain/submission";

/**
 * Gas the upgrade may need, per chain key.
 *
 * MetaMask only sends if the balance covers its WORST case — gas limit × max
 * fee, plus the L1 data fee on OP-stack chains — not what the upgrade really
 * spends, so these are deliberately generous. The upgrade itself (21k base,
 * ~25k for the authorization, plus a two-call batch) uses ~80–120k gas.
 *   - Arbitrum folds L1 cost into gas UNITS, so its limit moves with L1 and is
 *     kept higher. Measured live on 2026-12-30: limit 63,859, used 42,469. At
 *     1.2M we sent 9.6x what MetaMask asked for; 400k sends about 3x, as on Base.
 *   - Monad charges the full gas LIMIT rather than gas used, so the limit is
 *     what has to be covered.
 * Whatever the upgrade does not spend stays in the payer's wallet.
 */
const GAS_UNITS: Record<string, bigint> = {
  base: 250_000n,
  optimism: 250_000n,
  arbitrum: 400_000n,
  monad: 1_500_000n,
};
/** Flat allowance for the L1 data fee on OP-stack chains, in wei. */
const L1_FEE_BUFFER: Record<string, bigint> = {
  base: 5_000_000_000_000n, // 0.000005 ETH
  optimism: 5_000_000_000_000n,
};
/**
 * Never send more than this in one top-up, whatever the fee market says. A
 * spike that pushes the estimate past it is refused rather than paid: the payer
 * can still pay their own gas, and we never wire out a surprising amount.
 */
const MAX_TOPUP_WEI: Record<string, bigint> = {
  base: 200_000_000_000_000n, // 0.0002 ETH
  optimism: 200_000_000_000_000n,
  arbitrum: 200_000_000_000_000n,
  monad: 2_000_000_000_000_000_000n, // 2 MON
};

const DEFAULT_DAILY_MAX = 200;
const DEFAULT_MERCHANT_DAILY_MAX = 40;

export type TopUpResult =
  | { funded: true; amountWei: string; txHash: Hex; chainId: number }
  | { funded: false; reason: TopUpSkip; detail?: string };

export type TopUpSkip =
  | "disabled"
  | "unsupported_chain"
  | "not_offered"
  | "already_smart_account"
  | "has_gas"
  | "insufficient_usdc"
  | "already_funded"
  | "daily_cap"
  | "over_ceiling"
  | "send_failed";

/** Switched on. What the API checks; it never needs the key. */
export function gasTopUpEnabled(): boolean {
  return process.env.GAS_TOPUP_ENABLED === "true";
}

function gasTopUpKeyValid(): boolean {
  return /^0x[0-9a-fA-F]{64}$/.test(process.env.GAS_TOPUP_PRIVATE_KEY ?? "");
}

function intEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** What the upgrade on this chain needs the address to hold, in wei. */
/**
 * MetaMask's own "medium" max fee for a chain, in wei, from its public gas API.
 *
 * MetaMask checks the balance against ITS fee suggestion, not the chain's
 * price, and they differ: on Base mainnet its suggestion was several times the
 * node's estimate. "medium" because that is the Market setting its
 * confirmation opens with; "high" would size every Arbitrum top-up past the
 * ceiling to cover a setting the payer has to choose. Sizing the top-up from the node alone leaves a payer short at
 * the prompt. Null when the API has nothing for the chain (Arbitrum Sepolia)
 * or does not answer within 3 s — the node estimate then stands alone.
 */
async function metaMaskMaxFee(chainId: number): Promise<bigint | null> {
  try {
    const r = await fetch(`https://gas.api.cx.metamask.io/networks/${chainId}/suggestedGasFees`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!r.ok) return null;
    const d = (await r.json()) as { medium?: { suggestedMaxFeePerGas?: string } };
    const gwei = Number(d.medium?.suggestedMaxFeePerGas);
    if (!Number.isFinite(gwei) || gwei <= 0) return null;
    return BigInt(Math.ceil(gwei * 1e9));
  } catch {
    return null;
  }
}

async function requiredWei(source: SourceChain): Promise<bigint> {
  const client = getSourceClient(source);
  const units = GAS_UNITS[source.key] ?? 300_000n;
  let nodeMaxFee: bigint;
  try {
    const fees = await client.estimateFeesPerGas();
    nodeMaxFee = fees.maxFeePerGas ?? (await client.getGasPrice()) * 2n;
  } catch {
    nodeMaxFee = (await client.getGasPrice()) * 2n;
  }
  // Whichever is higher: what the chain charges, or what MetaMask will ask.
  const mm = await metaMaskMaxFee(source.chain.id);
  const maxFee = mm !== null && mm > nodeMaxFee ? mm : nodeMaxFee;
  // Sent whole, this was ~8x what MetaMask asked for on Base and more elsewhere
  // (measured on the 2026-12-29 live upgrades: 68,646 gas at its own fee), and
  // whatever is not spent stays in the payer's wallet. Divided by 2.5, Base, the
  // tightest, still gets 3x what it needs.
  //
  // 25% headroom on top of the wallet's own worst case: a fee that moves
  // between our estimate and the prompt must not leave the payer short.
  const generous = (units * maxFee * 125n) / 100n + (L1_FEE_BUFFER[source.key] ?? 0n);
  return (generous * 10n) / 25n;
}

/** The address's largest USDC balance on any one supported chain, in micro-USDC. */
async function largestUsdcBalance(address: Address): Promise<bigint> {
  const balances = await Promise.all(
    supportedSourceChains().map((src) =>
      getSourceClient(src)
        .readContract({ address: src.usdc, abi: erc20Abi, functionName: "balanceOf", args: [address] })
        // An unreadable chain counts as zero: it can only make the rule stricter.
        .catch(() => 0n),
    ),
  );
  return balances.reduce((a, b) => (b > a ? b : a), 0n);
}

function startOfUtcDay(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export interface TopUpRequest {
  address: string;
  chainId: number;
  merchantId: string;
  /** Checkout session id or mandate id, for the record. */
  ref: string;
  /** One billing period, in micro-USDC: what the payer must be able to pay. */
  periodAmount: bigint;
  /** Chain ids the merchant offered on this session or mandate. */
  offeredChainIds: number[];
}

/** How long the payer's page waits. It gives up at 90 s and lets them pay. */
const WAIT_MS = 75_000;

/**
 * Ask for a top-up from a service that does not hold the gas wallet's key.
 *
 * Refusals are answered here, at once, since most payers need no gas. A payer
 * who qualifies is handed to settlement, which checks every rule again for
 * itself: the caps protect its wallet, so it does not take the API's word.
 */
export async function requestTopUp(input: TopUpRequest): Promise<TopUpResult> {
  const check = await checkTopUp(input);
  if (!check.ok) return check.refusal;
  const { periodAmount, ...rest } = input;
  const answer = await runAndWait(
    "gas.topup",
    { ...rest, periodAmount: periodAmount.toString(), expiresAt: Date.now() + WAIT_MS },
    WAIT_MS
  );
  return (answer as TopUpResult | null) ?? { funded: false, reason: "send_failed", detail: "no answer from settlement in time" };
}

type TopUpCheck =
  | { ok: false; refusal: TopUpResult }
  | { ok: true; address: Address; source: SourceChain; shortfall: bigint };

/** Every rule that decides whether to send. Reads only; needs no key. */
async function checkTopUp(input: TopUpRequest): Promise<TopUpCheck> {
  const no = (reason: TopUpSkip, detail?: string): TopUpCheck => ({
    ok: false,
    refusal: { funded: false, reason, ...(detail ? { detail } : {}) },
  });
  if (!gasTopUpEnabled()) return no("disabled");

  const address = input.address.toLowerCase() as Address;
  const source = supportedSourceChains().find((c) => c.chain.id === input.chainId);
  if (!source) return no("unsupported_chain");
  if (!input.offeredChainIds.includes(input.chainId)) return no("not_offered");

  const client = getSourceClient(source);

  // 3. A plain account. Any code — MetaMask's upgrade, another wallet's, or a
  //    contract — means there is nothing for gas to buy here.
  const code = await client.getCode({ address }).catch(() => undefined);
  if (code && code !== "0x") return no("already_smart_account");

  // 4. Short of gas.
  const [required, balance] = await Promise.all([requiredWei(source), client.getBalance({ address })]);
  if (balance >= required) return no("has_gas");
  const shortfall = required - balance;
  const ceiling = MAX_TOPUP_WEI[source.key] ?? 0n;
  if (shortfall > ceiling) {
    console.warn(
      `[gas-topup] ${source.key}: needed ${shortfall} wei exceeds the ${ceiling} ceiling — fees spiked; payer pays their own upgrade`,
    );
    return no("over_ceiling");
  }

  // 6. Once per address per chain (cheap read first; the unique index below
  //    is the real guarantee).
  const prior = await withRetry(() =>
    prisma.gasTopUp.findUnique({ where: { address_chainId: { address, chainId: input.chainId } } }),
  );
  if (prior) return no("already_funded");

  // 5. Can pay one period from a single chain (any of them).
  const usdc = await largestUsdcBalance(address);
  if (usdc < input.periodAmount) {
    return no("insufficient_usdc", `${usdc} < ${input.periodAmount}`);
  }

  // 7. Daily caps.
  const since = startOfUtcDay();
  const [today, merchantToday] = await Promise.all([
    withRetry(() => prisma.gasTopUp.count({ where: { createdAt: { gte: since } } })),
    withRetry(() => prisma.gasTopUp.count({ where: { merchantId: input.merchantId, createdAt: { gte: since } } })),
  ]);
  if (today >= intEnv("GAS_TOPUP_DAILY_MAX", DEFAULT_DAILY_MAX)) {
    console.warn(`[gas-topup] daily cap reached (${today}); payers pay their own upgrade until 00:00 UTC`);
    return no("daily_cap");
  }
  if (merchantToday >= intEnv("GAS_TOPUP_MERCHANT_DAILY_MAX", DEFAULT_MERCHANT_DAILY_MAX)) {
    console.warn(`[gas-topup] merchant ${input.merchantId} daily cap reached (${merchantToday})`);
    return no("daily_cap");
  }

  return { ok: true, address, source, shortfall };
}

/**
 * Check, reserve and send. Settlement only: it holds the key.
 */
export async function topUpForUpgrade(input: TopUpRequest): Promise<TopUpResult> {
  if (gasTopUpEnabled() && !gasTopUpKeyValid()) {
    console.error("[gas-topup] asked to send, but GAS_TOPUP_PRIVATE_KEY is missing here. Set it on the settlement service.");
    return { funded: false, reason: "disabled" };
  }
  const check = await checkTopUp(input);
  if (!check.ok) return check.refusal;
  const { address, source, shortfall } = check;
  const client = getSourceClient(source);

  // Reserve BEFORE sending. A second request for the same address and chain
  // fails on the unique index here instead of sending twice.
  let rowId: string;
  try {
    const row = await prisma.gasTopUp.create({
      data: {
        address,
        chainId: input.chainId,
        merchantId: input.merchantId,
        ref: input.ref,
        amountWei: shortfall.toString(),
      },
    });
    rowId = row.id;
  } catch {
    return { funded: false, reason: "already_funded" };
  }

  let sentHash: Hex | undefined;
  try {
    const account = privateKeyToAccount(process.env.GAS_TOPUP_PRIVATE_KEY as Hex);
    const wallet = createWalletClient({
      account,
      chain: source.chain,
      transport: http(process.env[`RPC_URL_${source.key.toUpperCase()}`]),
    });
    // Through the shared nonce allocator, like every other relayer send. This
    // let viem pick the nonce, so two payers topped up at once could be given
    // the same one and one of the two would be dropped.
    const txHash = await submitTransaction({
      publicClient: client,
      walletClient: wallet,
      chainId: input.chainId,
      request: { to: address, value: shortfall },
      record: async (s) => {
        await prisma.gasTopUp.update({ where: { id: rowId }, data: { txHash: s.txHash } });
      },
    });
    sentHash = txHash;
    // Wait, so the payer's balance is there when MetaMask opens the prompt.
    const receipt = await client.waitForTransactionReceipt({ hash: txHash, timeout: 60_000 });
    if (receipt.status !== "success") throw new Error(`top-up ${txHash} reverted`);
    await prisma.gasTopUp.update({ where: { id: rowId }, data: { status: "confirmed" } });
    console.log(
      `[gas-topup] sent ${shortfall} wei on ${source.key} to ${address} for ${input.ref} (${txHash})`,
    );
    return { funded: true, amountWei: shortfall.toString(), txHash, chainId: input.chainId };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (sentHash || e instanceof SubmissionUnconfirmedError) {
      // Sent but unconfirmed (a receipt timeout, say): it may still land, so
      // the reservation stays and the address is never funded twice.
      await prisma.gasTopUp.update({ where: { id: rowId }, data: { status: "failed" } }).catch(() => undefined);
    } else {
      // Nothing left our wallet: release the reservation so a retry can fund it.
      await prisma.gasTopUp.delete({ where: { id: rowId } }).catch(() => undefined);
    }
    console.error(`[gas-topup] send failed on ${source.key} for ${address}: ${message}`);
    return { funded: false, reason: "send_failed", detail: message.slice(0, 200) };
  }
}

/**
 * One startup line saying whether top-ups are on, and if so the gas wallet's
 * address and balance on every chain — so "is it working?" is answered by the
 * deploy log, and an empty chain shows before a payer finds it. Never throws.
 */
export async function logGasTopUpStatus(worksSettlement: boolean): Promise<void> {
  try {
    if (process.env.GAS_TOPUP_ENABLED !== "true") {
      console.log("[gas-topup] OFF (GAS_TOPUP_ENABLED is not \"true\") — payers pay their own upgrade gas");
      return;
    }
    if (!worksSettlement) {
      console.log("[gas-topup] ON — sent by the settlement service");
      return;
    }
    if (!gasTopUpKeyValid()) {
      console.warn("[gas-topup] OFF — GAS_TOPUP_ENABLED is true but GAS_TOPUP_PRIVATE_KEY is missing or not a 0x-prefixed 32-byte key");
      return;
    }
    const address = privateKeyToAccount(process.env.GAS_TOPUP_PRIVATE_KEY as Hex).address;
    const parts = await Promise.all(
      supportedSourceChains().map(async (src) => {
        const bal = await getSourceClient(src).getBalance({ address }).catch(() => null);
        const unit = src.chain.nativeCurrency.symbol;
        return `${src.key}=${bal === null ? "unreadable" : `${Number(bal) / 1e18} ${unit}`}${bal === 0n ? " (EMPTY)" : ""}`;
      }),
    );
    console.log(`[gas-topup] ON — gas wallet ${address}: ${parts.join(", ")}`);
  } catch (e) {
    console.warn("[gas-topup] status check failed:", e);
  }
}
