// Tier-2 renewal pass (ERC-7715 periodic transfer + CCTP) — flag-gated, isolated
// from processRenewals().
//
// MetaMask end-user wallets only grant transfer-type 7715 permissions, so each
// due subscription pays from ONE granted chain by a single capped `transfer`:
//   • chosen chain = Arc → redeem the Arc mandate to transfer the merchant share
//     (and fee) straight to the creator / treasury on Arc — settles in one pass.
//   • chosen chain ≠ Arc → TWO phases. (1) redeem the source mandate to transfer
//     one period to the RELAYER, burn the merchant share via CCTP, and PERSIST a
//     BridgeTransfer (funds have left the source chain; period NOT yet advanced).
//     (2) once Iris attests, mint on Arc to the creator and settle. If phase 2
//     fails, the BridgeTransfer stays "burned" and the next pass RESUMES it
//     (re-attest + mint) instead of re-pulling — so funds are never burned-and-lost
//     and the period cap can't be hit by a retry.
//
// Caveats cap each redemption to one period. The cross-chain platform fee stays in
// the relayer's source-chain balance (swept to treasury out of band).

import type { Address, Hex } from "viem";
import { platformFeeBps } from "../lib/platform-fee";
import type { Prisma, BridgeTransfer } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { selectPaymentChain } from "../lib/gateway/selector";
import { chainKeyForId, getSourceChain, isMainnet } from "../lib/gateway/chains";
import { assertAccountDeployed,
  decodePeriodTransferTerms,
  mandateCovers,
  periodicTransferExecution,
  rpcUrlForChain,
} from "../lib/chain/delegation";
import { ownerOfDelegateMsca, redeemBatchViaSelfBundler } from "../lib/chain/delegate-msca";
import { ownerFor7702Delegate, redeemBatchVia7702 } from "../lib/chain/delegate-7702";
import { treasuryPayee, redeemableFee } from "../lib/chain/direct-settlement";
import { splitTransferExecution, redeemSplitTransfer } from "../lib/chain/delegation";
import { periodConsumed } from "../lib/rail";
import { payFeeToTreasury } from "../lib/chain/fee-payout";
import { claimPeriod, recordOnClaims, releaseClaim, periodKeyFor } from "./claims";
import { getUsdcAddress } from "../lib/chain/contract";
import { fireWebhook } from "../lib/webhooks/delivery";
import { ids } from "../lib/ids";
import { enqueue, wakeJobs } from "../lib/jobs/queue";
import { resolveSubmission, SubmissionUnconfirmedError } from "../lib/chain/submission";
import { getSettlementAddress } from "../lib/chain/signers";
import { walletFor } from "../lib/merchant-wallet";

function treasuryAddress(): Address {
  const t = process.env.PLATFORM_TREASURY_ADDRESS;
  if (!t) throw new Error("PLATFORM_TREASURY_ADDRESS not set");
  return t as Address;
}

type RenewalMandate = Prisma.RenewalDelegationGetPayload<{
  include: { subscription: { include: { merchant: true; plan: true } } };
}>;
type RenewalSub = NonNullable<RenewalMandate["subscription"]>;

/// Advance the billing period, record the Payment, stamp the mandate, and (for a
/// cross-chain renewal) mark the BridgeTransfer minted — all atomically — then fire
/// the renewal + payment webhooks. The creator is always paid on Arc, so chain="arc".
async function recordRenewalSettled(
  sub: RenewalSub,
  mandateId: string,
  grossAmount: bigint,
  // Nullable: Circle's auto-relayer may have delivered the mint, and an RPC that
  // will not serve logs leaves the arrival certain but the transaction unnamed.
  settlementTxHash: Hex | null,
  settlementBlock: bigint | undefined,
  sourceChain: string,
  periodDurationSec: number,
): Promise<void> {
  const newPeriodEnd = new Date(sub.currentPeriodEnd.getTime() + periodDurationSec * 1000);
  await prisma.$transaction(async (tx) => {
    // Only from the period this payment is for. A resumed renewal and the pass
    // that started it can both arrive here, and the second must change nothing.
    const { count } = await tx.subscription.updateMany({
      where: { id: sub.id, currentPeriodEnd: sub.currentPeriodEnd },
      data: {
        currentPeriodStart: sub.currentPeriodEnd,
        currentPeriodEnd: newPeriodEnd,
        // A subscription that fell behind and then paid is current again. Leaving
        // it past_due would keep dunning a paid-up subscriber and march it toward
        // the max-retry cancel on a counter that should have been cleared.
        // Cancelled while the payment was on its way: the money did move, so it
        // is recorded, but that does not bring the subscription back.
        ...(sub.status === "cancelled" ? {} : { status: "active", retryCount: 0 }),
      },
    });
    if (count === 0) return;
    const renewalPayment = await tx.payment.create({
      data: {
        paymentId: ids.payment(),
        merchantId: sub.merchantId,
        subscriptionId: sub.id,
        amount: grossAmount, // gross period; `fee` is the platform's cut
        currency: sub.plan.currency,
        status: "succeeded",
        type: "renewal",
        isTestMode: sub.isTestMode,
        txHash: settlementTxHash,
        ...(settlementBlock !== undefined ? { blockNumber: settlementBlock } : {}),
        chain: "arc",
      },
    });
    await tx.renewalDelegation.update({
      where: { id: mandateId },
      data: { lastRedeemedAt: new Date(), lastRedeemTx: settlementTxHash },
    });
    await enqueue(tx, "email.payment_receipt", { paymentDbId: renewalPayment.id }, `payment-receipt:${renewalPayment.id}`);

    await fireWebhook(sub.merchantId, sub.externalRef, sub.merchant.merchantId, "subscription.renewed", {
      subscription_id: sub.subscriptionId,
      plan_id: sub.plan.planId,
      amount: Number(grossAmount),
      currency: sub.plan.currency,
      tx_hash: settlementTxHash,
      chain: "arc",
      source_chain: sourceChain,
      current_period_end: newPeriodEnd.toISOString(),
    },
      // The subscription's mode — a test subscription's events are test events.
      sub.isTestMode, tx);
    await fireWebhook(sub.merchantId, sub.externalRef, sub.merchant.merchantId, "payment.succeeded", {
      subscription_id: sub.subscriptionId,
      amount: Number(grossAmount),
      currency: sub.plan.currency,
      tx_hash: settlementTxHash,
      type: "renewal",
    },
      // The subscription's mode — a test subscription's events are test events.
      sub.isTestMode, tx);
  });
  wakeJobs();
}

/// Per-subscription outcome of a renewal pass — surfaced by the dev integration
/// harness so a no-op is explained (insufficient funds, attestation pending, …).
/// A renewal that could not be collected. Ported from the Arc allowance pass,
/// which used to own dunning — with that gone, this is the only place a
/// subscription can fall behind, and subscription.past_due the only place the
/// merchant hears about it.
///
/// The subscription stays DUE either way, so the next pass retries it. After
/// MAX_RENEWAL_RETRIES it is closed: retrying a wallet that has been empty for a
/// week is just noise to everyone involved.
const MAX_RENEWAL_RETRIES = 7;

async function markRenewalFailed(sub: RenewalSub, amount: bigint, reason: string): Promise<void> {
  const attempts = sub.retryCount + 1;
  if (attempts >= MAX_RENEWAL_RETRIES) {
    await prisma.subscription.update({
      where: { id: sub.id },
      data: {
        status: "cancelled",
        cancelledAt: new Date(),
        cancelReason: "Payment failed after maximum retries",
        retryCount: attempts,
      },
    });
    await prisma.renewalDelegation.updateMany({
      where: { subscriptionId: sub.id, status: "active" },
      data: { status: "revoked" },
    });
    await fireWebhook(sub.merchantId, sub.externalRef, sub.merchant.merchantId, "subscription.cancelled", {
      subscription_id: sub.subscriptionId,
      plan_id: sub.plan.planId,
      cancel_reason: "Payment failed after maximum retries",
      cancelled_at: new Date().toISOString(),
    },
      // The subscription's mode — a test subscription's events are test events.
      sub.isTestMode);
    console.log(`[billing/tier2] cancelled ${sub.subscriptionId} after ${attempts} failed renewals`);
    return;
  }

  await prisma.subscription.update({
    where: { id: sub.id },
    data: { status: "past_due", retryCount: attempts },
  });
  await fireWebhook(sub.merchantId, sub.externalRef, sub.merchant.merchantId, "subscription.past_due", {
    subscription_id: sub.subscriptionId,
    plan_id: sub.plan.planId,
    amount: Number(amount),
    currency: sub.plan.currency,
    attempt: attempts,
    reason,
  },
      // The subscription's mode — a test subscription's events are test events.
      sub.isTestMode);
  await fireWebhook(sub.merchantId, sub.externalRef, sub.merchant.merchantId, "payment.failed", {
    subscription_id: sub.subscriptionId,
    plan_id: sub.plan.planId,
    amount: Number(amount),
    currency: sub.plan.currency,
    type: "renewal",
    attempt: attempts,
    reason,
  },
      // The subscription's mode — a test subscription's events are test events.
      sub.isTestMode);
  console.warn(`[billing/tier2] ${sub.subscriptionId} past_due (attempt ${attempts}): ${reason}`);
}

export type RenewalOutcome = {
  subscriptionId: string;
  result:
    | "settled"
    // the payment was sent and is not confirmed yet; resumeRenewalsOnce finishes it
    | "unconfirmed"
    | "insufficient_funds"
    | "skipped"
    // redeem amount > the cap baked into the signed mandate (a mis-granted
    // delegation, caught before we attempt the on-chain redeem)
    | "over_cap"
    // amount ≤ cap, but the mandate's current period was already redeemed (an
    // earlier pass or a sibling sub sharing the delegation) — retries next period
    | "period_consumed"
    // due, but every chain's authorization has been revoked — by the subscriber
    // in the portal, or in their own wallet. Nothing left to redeem, so it goes
    // to dunning rather than staying invisible to this pass.
    | "no_grants"
    | "error";
  chain?: string;
  txHash?: string;
  detail?: string;
};

/// One full cross-chain renewal sweep. The billing cron runs it right after the
/// Arc-allowance pass (runner.ts); the dev integration harness calls it directly
/// to validate the real redeem → bridge → settle path end to end.
/**
 * A renewal that passed every check and claimed its period, awaiting its redeem.
 *
 * The pass used to do everything for one subscription before looking at the
 * next, which meant one redeem transaction per subscriber. With an MSCA
 * delegate that is the expensive shape: ~134k of fixed ERC-4337 overhead per
 * handleOps plus ~38.5k per operation, measured, so a lone redeem runs 172k.
 * Collected and submitted together, 20 due renewals come to ~45k each and 50
 * to ~41k — the premium that buys a rotatable delegate address gets paid once
 * per pass instead of once per subscriber.
 */
type PreparedRenewal = {
  sub: RenewalSub;
  group: RenewalMandate[];
  chosenMandate: RenewalMandate;
  chosenKey: string;
  amount: bigint;
  fee: bigint;
  merchantShare: bigint;
  creator: Address;
  periodKey: string;
  periodDur: number;
  /** Set once this renewal's funds have actually been pulled. */
  redeemed: boolean;
  /**
   * The settlement transaction, under direct settlement only.
   *
   * It is the receipt the payer and the creator both see. The bridged path has
   * no equivalent at this point — there it is the MINT on Arc that gets cited,
   * which is why this is carried separately rather than reusing a field.
   */
  settlementTx?: Hex;
};

/**
 * Turn the enforcer's "period already spent" revert into its own outcome.
 *
 * The cap is pre-checked, so a transfer-amount-exceeded here means the amount
 * fit but this mandate's current period was already spent — by an earlier
 * pass, or by a sibling subscription sharing the delegation. It resolves itself
 * next period, so it is not an error.
 */
function outcomeForRedeemError(sub: RenewalSub, detail: string): RenewalOutcome {
  if (detail.includes("ERC20PeriodTransferEnforcer:transfer-amount-exceeded")) {
    console.warn(`[billing/tier2] ${sub.subscriptionId} period already redeemed — retry next period`);
    return {
      subscriptionId: sub.subscriptionId,
      result: "period_consumed",
      detail: "delegation's current period was already redeemed — retries next period",
    };
  }
  console.error(`[billing/tier2] renewal failed for ${sub.subscriptionId}:`, detail);
  return { subscriptionId: sub.subscriptionId, result: "error", detail };
}

/// Every check a renewal must pass, up to and including claiming the period.
/// Returns null when it has already pushed a terminal outcome.
async function prepareRenewal(
  group: RenewalMandate[],
  now: Date,
  outcomes: RenewalOutcome[]
): Promise<PreparedRenewal | null> {
  const sub = group[0]!.subscription;
  // Skip cancelled/not-due subs AND any sub whose plan was closed (deleted).
  // past_due is still chargeable: it means earlier attempts failed, not that the
  // subscription is over. Excluding it here is how dunning quietly stops.
  if (
    !sub ||
    !["active", "past_due"].includes(sub.status) ||
    sub.currentPeriodEnd > now ||
    sub.plan.archived
  ) {
    return null;
  }
  const periodDur = group[0]!.periodDuration;
  const periodKey = periodKeyFor(sub);

  try {
    // Charge what the plan LISTS, not what the grant permits. The grant's
    // periodAmount is the subscriber's signed CEILING, so reading it collected
    // the maximum the wallet allowed and a creator changing their price changed
    // nothing. NOT clamped by the cap either: a clamp made the over_cap guard
    // below unreachable, so a price above someone's signed cap quietly collected
    // the old cap forever instead of asking them to re-authorize.
    const amount = sub.amount ?? sub.plan.amount;
    const fee = (amount * platformFeeBps()) / 10_000n;
    const merchantShare = amount - fee;
    // The payout wallet for THIS SUBSCRIPTION'S mode — see the note in
    // cctp-activate.ts. A live renewal read unscoped pays into the test wallet.
    const creator = walletFor(sub.merchant, sub.isTestMode).address as Address;
    if (!creator) {
      throw new Error(
        `merchant has no payout wallet for ${sub.isTestMode ? "test" : "live"} mode`
      );
    }

    // Only chains whose grant actually covers this price are candidates.
    // Selecting by balance first and checking the cap afterwards skipped a
    // subscriber whose covering chain held less than a stale one.
    const covering = group.filter((m) =>
      mandateCovers({ periodAmount: m.periodAmount, periodDuration: m.periodDuration }, amount, periodDur)
    );
    const allowedChainKeys = covering
      .map((m) => chainKeyForId(m.chainId))
      .filter((k): k is string => !!k);

    if (allowedChainKeys.length === 0) {
      // The creator raised the price above what this subscriber authorized.
      // Retrying cannot fix it and only the subscriber can, so this must NOT go
      // to dunning: that would spend the ladder and cancel them for someone
      // else's decision.
      console.warn(
        `[billing/tier2] ${sub.subscriptionId} needs re-authorization: price ${amount} exceeds every ` +
          `signed cap (${group.map((m) => `${chainKeyForId(m.chainId)}:${m.periodAmount}`).join(", ")})`
      );
      outcomes.push({
        subscriptionId: sub.subscriptionId,
        result: "over_cap",
        detail:
          `price ${amount} exceeds the signed cap on every granted chain — the subscriber must ` +
          `re-authorize before this can be collected`,
      });
      return null;
    }

    // Single-chain selection among covering chains that currently hold enough
    // AND where the subscriber's smart account is deployed (redeemable).
    const selection = await selectPaymentChain(sub.walletAddress as Hex, {
      amount,
      allowedChainKeys,
      requireDeployedAccount: true,
    });
    if (!selection.sufficient) {
      await markRenewalFailed(sub, amount, "no granted chain holds a full period");
      outcomes.push({
        subscriptionId: sub.subscriptionId,
        result: "insufficient_funds",
        detail: `subscriber holds < ${amount} on every granted chain (tried: ${allowedChainKeys.join(", ") || "none"})`,
      });
      return null;
    }
    const chosenKey = selection.chain.kind === "arc" ? "arc" : selection.chain.key;
    const chosenMandate = group.find((m) => chainKeyForId(m.chainId) === chosenKey);
    if (!chosenMandate) {
      outcomes.push({ subscriptionId: sub.subscriptionId, result: "skipped", detail: `no mandate for ${chosenKey}` });
      return null;
    }

    // The signed context is authoritative for the cap. Attempting a redeem that
    // exceeds it would revert ERC20PeriodTransferEnforcer on chain.
    const cap = decodePeriodTransferTerms(chosenMandate.context as Hex, chosenMandate.token as Address);
    if (cap && amount > cap.periodAmount) {
      console.warn(
        `[billing/tier2] ${sub.subscriptionId} renewal ${amount} > signed cap ${cap.periodAmount} on ${chosenKey}`
      );
      outcomes.push({
        subscriptionId: sub.subscriptionId,
        result: "over_cap",
        chain: chosenKey,
        detail: `renewal amount ${amount} exceeds the signed per-period cap ${cap.periodAmount} on ${chosenKey}`,
      });
      return null;
    }

    // And whether this period is already spent. The enforcer is the real guard,
    // but learning that from a reverted transaction costs gas every time and the
    // grant's own schedule answers it for free. Observed on a real subscription:
    // checkout redeemed the delegation, the pass an hour later tried anyway and
    // paid for the revert to be told so.
    if (cap && periodConsumed(chosenMandate, cap)) {
      outcomes.push({
        subscriptionId: sub.subscriptionId,
        result: "period_consumed",
        chain: chosenKey,
        detail: "delegation's current period was already redeemed — retries next period",
      });
      return null;
    }

    // Claim this period before moving any funds — exactly one path/chain charges
    // a due period. If the Arc allowance pass (or a concurrent run) already owns
    // it, skip rather than charge from a second granted chain.
    if (!(await claimPeriod(sub.id, periodKey, amount))) {
      outcomes.push({
        subscriptionId: sub.subscriptionId,
        result: "skipped",
        detail: "this period was already charged on another chain/path",
      });
      return null;
    }

    return {
      sub, group, chosenMandate, chosenKey, amount, fee, merchantShare, creator,
      periodKey, periodDur, redeemed: false,
    };
  } catch (e) {
    // Nothing here moves funds, so a claim taken just above is safe to release.
    await releaseClaim(sub.id, periodKey).catch(() => {});
    outcomes.push(outcomeForRedeemError(sub, e instanceof Error ? e.message : String(e)));
    return null;
  }
}

const claimOf = (p: PreparedRenewal) => ({
  subscriptionId: p.sub.id,
  periodKey: p.periodKey,
  grantId: p.chosenMandate.id,
});

/// A payment that was sent and not confirmed keeps its claim. Releasing it would
/// let the next pass take the same period again.
function keepUnconfirmed(e: unknown, items: PreparedRenewal[], outcomes: RenewalOutcome[]): boolean {
  if (!(e instanceof SubmissionUnconfirmedError)) return false;
  console.warn(`[billing/tier2] ${e.message}`);
  for (const p of items) {
    outcomes.push({
      subscriptionId: p.sub.subscriptionId, result: "unconfirmed", chain: p.chosenKey, txHash: e.txHash, detail: e.message,
    });
  }
  return true;
}

/// How long a claim may exist with nothing sent before it is taken for abandoned.
/// Comfortably longer than a pass spends between claiming and sending.
const ABANDONED_CLAIM_MS = 2 * 60 * 60_000;

/**
 * Finish renewals that were interrupted, or whose confirmation never came.
 *
 * A claim whose period has not advanced is one of three things: paid for by a
 * transaction on record, waiting on one, or abandoned before anything was sent.
 * Each used to look the same, "already charged", so the subscription was skipped
 * every night: never billed again, or billed and never recorded.
 */
export async function resumeRenewalsOnce(now = new Date()): Promise<{ settled: number; released: number; waiting: number }> {
  const tally = { settled: 0, released: 0, waiting: 0 };
  const claims = await prisma.renewalClaim.findMany({
    where: {
      // Older claims cannot say whether anything was sent, so no automatic
      // decision about them is safe.
      tracked: true,
      subscription: { currentPeriodEnd: { lte: now }, isTestMode: !isMainnet() },
      OR: [
        // Leaves a pass that is still running a few minutes to finish itself.
        { submittedAt: { lt: new Date(now.getTime() - 5 * 60_000) } },
        { submittedTxHash: null, createdAt: { lt: new Date(now.getTime() - ABANDONED_CLAIM_MS) } },
      ],
    },
    include: { subscription: { include: { merchant: true, plan: true } } },
  });

  for (const claim of claims) {
    const sub = claim.subscription;
    if (claim.periodKey !== periodKeyFor(sub)) continue; // that period is done
    try {
      if (!claim.submittedTxHash) {
        const { count } = await prisma.renewalClaim.deleteMany({ where: { id: claim.id, submittedTxHash: null } });
        tally.released += count;
        if (count) console.warn(`[billing/resume] ${sub.subscriptionId}: nothing was sent, the period is due again`);
        continue;
      }
      const grant = await prisma.renewalDelegation.findUniqueOrThrow({ where: { id: claim.submittedGrantId! } });
      const outcome = await resolveSubmission({
        txHash: claim.submittedTxHash as Hex,
        rawTx: claim.submittedRawTx as Hex,
        rpcUrl: rpcUrlForChain(claim.submittedChainId!),
        submittedAt: claim.submittedAt!,
        opHash: claim.submittedOpHash as Hex | null,
        now,
      });
      if (outcome.state === "succeeded") {
        await recordRenewalSettled(
          sub, grant.id, claim.amount ?? sub.amount ?? sub.plan.amount, claim.submittedTxHash as Hex,
          outcome.receipt.blockNumber, chainKeyForId(claim.submittedChainId!) ?? String(claim.submittedChainId), grant.periodDuration,
        );
        tally.settled++;
        console.log(`[billing/resume] ${sub.subscriptionId} settled by ${claim.submittedTxHash}`);
      } else if (outcome.state === "pending") {
        tally.waiting++;
      } else {
        await prisma.renewalClaim.deleteMany({ where: { id: claim.id, submittedTxHash: claim.submittedTxHash } });
        tally.released++;
        console.warn(`[billing/resume] ${sub.subscriptionId}: ${claim.submittedTxHash} ${outcome.state}, the period is due again`);
      }
    } catch (e) {
      tally.waiting++;
      console.error(`[billing/resume] ${sub.subscriptionId} could not be resolved, will try again:`, e);
    }
  }
  return tally;
}

/**
 * Pull the funds for every prepared renewal, batching where it is possible.
 *
 * Batching is only available to grants naming one of our MSCAs — an EOA
 * delegate signs its own transaction and there is nothing to batch into. And
 * only above one item: a lone MSCA redeem already goes through the self-bundler
 * via redeemPeriodicTransfer, and routing it through a batch of one would add
 * the grouping for none of the saving.
 */
async function redeemPrepared(prepared: PreparedRenewal[], outcomes: RenewalOutcome[]): Promise<void> {
  // Source-chain renewals, grouped by the transaction they could share: one
  // chain, one delegate. A batch is one handleOps, and handleOps is per chain.
  const groups = new Map<string, PreparedRenewal[]>();
  for (const p of prepared.filter((x) => x.chosenKey !== "arc")) {
    const key = `${p.chosenMandate.chainId}:${(p.chosenMandate.delegateAddress as string).toLowerCase()}`;
    const arr = groups.get(key) ?? [];
    arr.push(p);
    groups.set(key, arr);
  }

  for (const items of groups.values()) {
    const first = items[0]!;
    const chainId = first.chosenMandate.chainId;
    const delegate = first.chosenMandate.delegateAddress as Address;
    const held = ownerOfDelegateMsca(delegate);
    const eoa7702 = ownerFor7702Delegate(delegate);

    /**
     * A 7702 batch: one ordinary transaction, no EntryPoint.
     *
     * Checked before the MSCA branch because the two are mutually exclusive
     * by address — a grant names one or the other — so whichever matches is
     * the only one that can redeem it.
     *
     * ALL-OR-NOTHING, unlike handleOps. A 7579 batch is a single transaction,
     * so one reverting redemption reverts every other in it. That is handled
     * the same way a failed handleOps already is: every claim in the group is
     * released and the whole group retries next pass. Nothing was pulled, so
     * nothing is stranded.
     */
    if (eoa7702 && items.length > 1) {
      const source = getSourceChain(first.chosenKey);
      try {
        const out = await redeemBatchVia7702({
          record: (s) => recordOnClaims(items.map(claimOf), s),
          chainId,
          owner: eoa7702,
          items: items.map((p) => ({
            delegationManager: p.chosenMandate.delegationManager as Address,
            context: p.chosenMandate.context as Hex,
            ...sourceExecutionFor(p, source.usdc),
            ref: p.sub.id,
          })),
        });
        for (const p of items) {
          if (out.results.get(p.sub.id)?.success) {
            p.redeemed = true;
            // Every item in a 7702 batch shares one transaction, so that hash
            // is this renewal's receipt.
            p.settlementTx = out.txHash;
            continue;
          }
          await releaseClaim(p.sub.id, p.periodKey).catch(() => {});
          outcomes.push({
            subscriptionId: p.sub.subscriptionId,
            result: "error",
            chain: p.chosenKey,
            detail: `the 7702 batch reverted (tx ${out.txHash}) — nothing was pulled, retries next pass`,
          });
        }
      } catch (e) {
        if (keepUnconfirmed(e, items, outcomes)) continue;
        const detail = e instanceof Error ? e.message : String(e);
        for (const p of items) {
          await releaseClaim(p.sub.id, p.periodKey).catch(() => {});
          outcomes.push(outcomeForRedeemError(p.sub, detail));
        }
      }
      continue;
    }

    if (held && items.length > 1) {
      const source = getSourceChain(first.chosenKey);
      try {
        const out = await redeemBatchViaSelfBundler({
          record: (s) => recordOnClaims(items.map(claimOf), s),
          chainId,
          delegate,
          owner: held.owner,
          items: items.map((p) => ({
            delegationManager: p.chosenMandate.delegationManager as Address,
            context: p.chosenMandate.context as Hex,
            ...sourceExecutionFor(p, source.usdc),
            ref: p.sub.id,
          })),
        });
        for (const p of items) {
          const r = out.results.get(p.sub.id);
          if (r?.success) {
            p.redeemed = true;
            // One handleOps carried the whole batch; this is its hash.
            p.settlementTx = out.txHash;
            continue;
          }
          /// An operation that reverted inside a successful handleOps moved no
          /// funds, so its claim is released and it retries next pass. A missing
          /// event is treated the same way: without one we cannot say the pull
          /// happened, and assuming it did would strand the period.
          await releaseClaim(p.sub.id, p.periodKey).catch(() => {});
          outcomes.push({
            subscriptionId: p.sub.subscriptionId,
            result: "error",
            chain: p.chosenKey,
            detail: r
              ? `redeemDelegations reverted inside the batch (tx ${out.txHash}) — retries next pass`
              : `no UserOperationEvent for this redeem in ${out.txHash} — treated as not pulled`,
          });
        }
      } catch (e) {
        if (keepUnconfirmed(e, items, outcomes)) continue;
        // The whole transaction failed, so nothing was pulled for anyone in it.
        const detail = e instanceof Error ? e.message : String(e);
        for (const p of items) {
          await releaseClaim(p.sub.id, p.periodKey).catch(() => {});
          outcomes.push(outcomeForRedeemError(p.sub, detail));
        }
      }
      continue;
    }

    // One at a time: an EOA delegate, or a single MSCA redeem that
    // redeemPeriodicTransfer already routes through the self-bundler.
    for (const p of items) {
      const source = getSourceChain(p.chosenKey);
      try {
        assertAccountDeployed(p.chosenMandate);
        // Fee and remainder in ONE redeemDelegations — see
        // redeemSplitTransfer. Nothing reaches the relayer that submits it.
        const settled = await redeemSplitTransfer({
          record: (s) => recordOnClaims([claimOf(p)], s),
          chainId: p.chosenMandate.chainId,
          delegationManager: p.chosenMandate.delegationManager as Address,
          context: p.chosenMandate.context as Hex,
          delegate: p.chosenMandate.delegateAddress as Address,
          token: source.usdc,
          creator: p.creator,
          treasury: treasuryPayee(),
          periodAmount: p.amount,
          fee: redeemableFee(p.creator, p.fee),
        });
        p.settlementTx = settled.txHash as Hex;
        p.redeemed = true;
      } catch (e) {
        if (keepUnconfirmed(e, [p], outcomes)) continue;
        await releaseClaim(p.sub.id, p.periodKey).catch(() => {});
        outcomes.push(outcomeForRedeemError(p.sub, e instanceof Error ? e.message : String(e)));
      }
    }
  }
}

/**
 * Bridge a pulled period to Arc and settle it.
 *
 * From here the bridge owns the period: every failure resumes rather than
 * re-pulls, so the claim stays put whatever happens.
 */
/**
 * What one source-chain item redeems: a split settlement, or the legacy pull
 * to the relayer.
 *
 * Both batch paths and the single path call this, so they cannot drift apart
 * — and drift here is expensive: the 7702 path and the MSCA path pin
 * destinations independently, and a grant that pins one while the redeem asks
 * for another reverts only once a payer has already signed.
 */
function sourceExecutionFor(p: PreparedRenewal, usdc: Address) {
  return splitTransferExecution(usdc, p.creator, treasuryPayee(), p.amount, p.fee);
}

async function finishSourceRenewal(p: PreparedRenewal, outcomes: RenewalOutcome[]): Promise<void> {
  try {
    const source = getSourceChain(p.chosenKey);

    /**
     * DIRECT SETTLEMENT: already finished. The redeem paid the creator and the
     * treasury on the chain the subscriber holds USDC on, so there is nothing
     * to bridge, nothing to attest and no mint to wait for. The renewal is
     * recorded against the SOURCE chain, because that is where it happened —
     * the old path recorded "arc" for every renewal regardless.
     */
    await recordRenewalSettled(
      p.sub, p.chosenMandate.id, p.amount, p.settlementTx ?? null, undefined,
      p.chosenKey, p.periodDur
    );
    outcomes.push({
      subscriptionId: p.sub.subscriptionId,
      result: "settled",
      chain: p.chosenKey,
      txHash: p.settlementTx ?? undefined,
      detail: `settled direct on ${p.chosenKey} — fee to treasury, remainder to the creator`,
    });
    return;
  } catch (e) {
    // The money moved and only the recording failed. The claim stays and holds
    // the transaction, so resumeRenewalsOnce records it.
    const detail = e instanceof Error ? e.message : String(e);
    console.error(`[billing/tier2] renewal failed after the pull for ${p.sub.subscriptionId}:`, detail);
    outcomes.push({ subscriptionId: p.sub.subscriptionId, result: "error", chain: p.chosenKey, detail });
  }
}

export async function runDelegatedRenewalsOnce(): Promise<RenewalOutcome[]> {
  const now = new Date();
  const outcomes: RenewalOutcome[] = [];

  const mandates = await prisma.renewalDelegation.findMany({
    // `mode: "hosted"` is redundant beside `subscriptionId: { not: null }` today —
    // rail mandates have no subscription. It is here so the exclusion is a stated
    // rule rather than a happy accident: this cron owns the clock for hosted
    // mandates only, and a rail mandate charged from here would collide with the
    // developer's own charge call and burn the mandate's one redeem per period.
    where: {
      status: "active",
      expiry: { gt: now },
      subscriptionId: { not: null },
      mode: "hosted",
      // The other network's renewals belong to the other deployment.
      subscription: { isTestMode: !isMainnet() },
    },
    include: { subscription: { include: { merchant: true, plan: true } } },
  });

  // Due subscriptions with NO redeemable grant left.
  //
  // The sweep below is grant-driven, so a subscription whose every grant was
  // revoked produces no group and is simply never seen — not failing, invisible.
  // It would sit at its status forever, never charged and never retried, while
  // the creator kept serving someone for free. That happens two ordinary ways:
  // the subscriber turns off their last chain in the portal, and reconciliation
  // finds they disabled the delegation in their own wallet.
  //
  // Funnel them into the dunning that already exists rather than inventing a
  // second lifecycle: markRenewalFailed retries, fires subscription.past_due, and
  // cancels after MAX_RENEWAL_RETRIES — which is the right end for a subscription
  // whose authorization is gone and which only the subscriber can restore.
  const grantless = await prisma.subscription.findMany({
    where: {
      isTestMode: !isMainnet(),
      status: { in: ["active", "past_due"] },
      currentPeriodEnd: { lte: now },
      plan: { archived: false },
      renewalDelegations: { none: { status: "active" } },
    },
    include: { merchant: true, plan: true },
  });
  for (const sub of grantless) {
    await markRenewalFailed(sub, sub.amount ?? sub.plan.amount, "no active grant on any chain");
    outcomes.push({
      subscriptionId: sub.subscriptionId,
      result: "no_grants",
      detail: "every chain's authorization was revoked — nothing left to redeem",
    });
  }

  // A subscription's granted mandates: each cycle pays from ONE chain.
  const bySub = new Map<string, RenewalMandate[]>();
  for (const m of mandates) {
    if (!m.subscriptionId) continue;
    const arr = bySub.get(m.subscriptionId) ?? [];
    arr.push(m);
    bySub.set(m.subscriptionId, arr);
  }

  /**
   * Three phases, so that redeems can share a transaction.
   *
   * This was one loop doing everything for a subscriber before looking at the
   * next, which fixed one redeem transaction per subscription. Splitting it at
   * the pull is what lets several redeems ride in one handleOps — see
   * PreparedRenewal for the arithmetic.
   *
   * The ordering rule that made the old loop safe is unchanged and is why the
   * split is here and not elsewhere: a claim taken before the pull is released
   * when the pull does not happen, and kept once it does, because from that
   * point the bridge owns the period and failures resume rather than re-pull.
   * Phase one claims, phase two pulls, phase three bridges — so exactly one
   * boundary in the whole pass can both hold a claim and have moved nothing.
   */
  const prepared: PreparedRenewal[] = [];
  for (const group of bySub.values()) {
    const p = await prepareRenewal(group, now, outcomes);
    if (p) prepared.push(p);
  }

  await redeemPrepared(prepared, outcomes);

  for (const p of prepared) {
    // Arc finished inside the redeem phase; an unpulled renewal has already had
    // its claim released and its outcome recorded.
    if (!p.redeemed || p.chosenKey === "arc") continue;
    await finishSourceRenewal(p, outcomes);
  }

  return outcomes;
}
