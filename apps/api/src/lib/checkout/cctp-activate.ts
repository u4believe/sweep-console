// Cross-chain checkout via CCTP V2 (delegation-funded).
//
// Arc is settlement-only: nothing is ever pulled from it. The subscriber grants
// ONCE — an ERC-7715 delegation per funded source chain (cap = plan amount) — and
// the platform funds the activation by redeeming that delegation on a source chain
// and CCTP-bridging the merchant's share straight into their Arc payout wallet.
// The relayer covers gas and the bridge fee out of the platform fee
// (PLATFORM_FEE_BPS), so the subscriber pays nothing extra.
//
// NO CONTRACT IS CALLED. This used to mint to the subscriber and then activate
// through SubscriptionManager.subscribeWithPermit, which escrowed the first period
// for the settlement window. It now settles exactly the way a cross-chain RENEWAL
// already does (billing/delegated-renewal.ts): fee split off-chain, merchant paid
// by the mint itself, nothing held.
//
// Two consequences, both deliberate:
//   • the merchant is paid in seconds rather than after a 24h window, and
//   • there is no escrow, so there is no refund path — the contract calls the
//     settlement window "the ONLY refund path", and this path no longer has one.

import { createPublicClient, http, type Address, type Hex } from "viem";
import { platformFeeBps } from "../platform-fee";
import { prisma, withRetry } from "../prisma";
import { completeCheckoutSession } from "./complete";
import { findWalletConflict } from "./wallet-guard";
import { findSameTierSubscription } from "./same-tier";
import { revokeSessionGrants } from "../subscriptions/orphan-grants";

/// The platform's cut, in basis points. Split here rather than by a contract —
/// the same arithmetic billing/delegated-renewal.ts does for a renewal.
import { resolveTier } from "./tiers";
import {
  getPublicClient,
  getUsdcAddress,
} from "../chain/contract";
import { assertAccountDeployed, redeemSplitTransfer, rpcUrlForChain } from "../chain/delegation";
import { resolveSubmission, SubmissionUnconfirmedError } from "../chain/submission";
import { RetryLater } from "../jobs/retry";
import { settlementTargetFor } from "../chain/settlement-target";
import { walletFor } from "../merchant-wallet";
import { getSettlementAddress } from "../chain/signers";
import { payFeeToTreasury, treasuryAddress } from "../chain/fee-payout";
import { directSettlementEnabled, treasuryPayee, redeemableFee} from "../chain/direct-settlement";
import { ARC_DOMAIN, chainKeyForId, getSourceChain } from "../gateway/chains";
import { selectPaymentChain } from "../gateway/selector";

// ─── EIP-712 payload builders (server-built, subscriber-signed) ───────────────

export interface TypedDataPayload {
  domain: Record<string, unknown>;
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

const PERMIT_TYPES = {
  Permit: [
    { name: "owner", type: "address" },
    { name: "spender", type: "address" },
    { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};

const ERC20_META_ABI = [
  { type: "function", name: "name", inputs: [], outputs: [{ type: "string" }], stateMutability: "view" },
  { type: "function", name: "version", inputs: [], outputs: [{ type: "string" }], stateMutability: "view" },
  { type: "function", name: "nonces", inputs: [{ name: "owner", type: "address" }], outputs: [{ type: "uint256" }], stateMutability: "view" },
] as const;

async function usdcDomain(
  client: { readContract: (a: never) => Promise<unknown> },
  usdc: Hex,
  chainId: number
): Promise<Record<string, unknown>> {
  const read = client.readContract as (a: unknown) => Promise<unknown>;
  const [name, version] = await Promise.all([
    read({ address: usdc, abi: ERC20_META_ABI, functionName: "name" }).catch(() => "USDC"),
    read({ address: usdc, abi: ERC20_META_ABI, functionName: "version" }).catch(() => "2"),
  ]);
  return { name: name as string, version: version as string, chainId, verifyingContract: usdc };
}

async function setSweepStatus(sweepDbId: string, status: string, error?: string) {
  await withRetry(() =>
    prisma.sweep.update({
      where: { id: sweepDbId },
      data: { status, ...(error !== undefined ? { error } : {}) },
    })
  );
}

/// Fund + activate a cross-chain subscription, detached from the HTTP request:
/// redeem the granted delegation on a source chain (pull EXACTLY the plan amount)
/// → CCTP-bridge to Arc (relayer covers gas + fee, so the full amount mints to the
/// merchant's payout wallet) → record + webhooks. The mint IS the settlement.
/// Status is persisted on the Sweep row for the checkout UI to poll.
export async function executeCrossChainActivation(sweepDbId: string): Promise<void> {
  const sweep = await withRetry(() =>
    prisma.sweep.findUniqueOrThrow({
      where: { id: sweepDbId },
      include: { session: { include: { plan: true, merchant: true } } },
    })
  );
  if (sweep.status === "complete" || sweep.status === "failed") return;
  const session = sweep.session;
  const plan = session.plan;
  const subscriber = sweep.walletAddress as Hex;
  const tier = await resolveTier(plan, session.tierId);
  const amount = tier.amount;

  // Once the payment has gone through there is only one acceptable ending, so
  // from there a problem is retried by the job and never shown as "failed":
  // that would invite the payer to pay again.
  const finishPaid = async (txHash: Hex, chainId: number, grantId: string) => {
    const chainKey = chainKeyForId(chainId) ?? String(chainId);
    // The grant's period is spent. The enforcer knows; the renewal pass reads this.
    await prisma.renewalDelegation.update({
      where: { id: grantId },
      data: { lastRedeemedAt: new Date(), lastRedeemTx: txHash },
    });
    await completeCheckoutSession({
      session,
      walletAddress: subscriber,
      activationMethod: "cctp",
      email: sweep.subscriberEmail,
      customerDbId: sweep.customerId,
      // The settlement itself is the receipt — there is no mint to cite.
      txHash,
      platformSettled: true,
      sourceChain: chainKey,
    });
    await prisma.sweep.update({
      where: { id: sweepDbId },
      data: { status: "complete", activationTxHash: txHash, sourceChain: chainKey, error: null },
    });
    console.log(`[checkout/cctp] ${sweep.sweepId} settled direct on ${chainKey} — tx ${txHash}`);
  };

  // An earlier run already sent a payment. That one decides, not a new one.
  if (sweep.submittedTxHash) {
    const txHash = sweep.submittedTxHash as Hex;
    const outcome = await resolveSubmission({
      txHash,
      rawTx: sweep.submittedRawTx as Hex,
      rpcUrl: rpcUrlForChain(sweep.submittedChainId!),
      submittedAt: sweep.submittedAt!,
    });
    if (outcome.state === "succeeded") {
      return finishPaid(txHash, sweep.submittedChainId!, sweep.submittedGrantId!);
    }
    if (outcome.state === "reverted") {
      return setSweepStatus(sweepDbId, "failed", `the payment reverted: ${txHash}`);
    }
    if (outcome.state === "pending") throw new RetryLater(`waiting for ${txHash}`, 5_000);
    await prisma.sweep.update({
      where: { id: sweepDbId },
      data: { submittedTxHash: null, submittedRawTx: null, submittedChainId: null, submittedGrantId: null, submittedAt: null },
    });
  }

  let paid: { txHash: Hex; chainId: number; grantId: string } | null = null;
  let recordedHere = false;
  try {
    if (plan.archived) throw new Error("This plan is no longer available.");

    // Delegations granted during enable are bound to the session. Pick a granted
    // source chain that currently holds at least one period.
    const mandates = await prisma.renewalDelegation.findMany({
      where: { sessionId: session.sessionId, status: "active" },
    });
    if (mandates.length === 0) throw new Error("no granted delegation for this session");

    // A TRIAL TAKES NO MONEY. Nothing below this point may run for one: the
    // redeem, the burn and the mint are all a charge, and the subscriber was told
    // the first period is free.
    //
    // This used to be the contract's job. subscribeWithPermit received
    // trialDuration and escrowed nothing, and the mint went to the SUBSCRIBER'S
    // own Arc address — so the pull was a transfer between the subscriber's own
    // chains and cost them nothing. Re-pointing that mint at the merchant turned
    // the same pull into a payment, and the trial check went out with the
    // contract. One free trial was charged 5 USDC before this was caught.
    //
    // The grant is already signed and bound to the session, so the first real
    // collection happens when the trial ends: transitionTrials flips the status
    // and leaves the period due, and the renewal pass collects it.
    if (tier.trialDays > 0) {
      await completeCheckoutSession({
        session,
        walletAddress: subscriber,
        activationMethod: "cctp",
        email: sweep.subscriberEmail,
        customerDbId: sweep.customerId,
        // No transaction, because nothing moved. A tx hash here would point at
        // something that never happened.
        platformSettled: true,
      });
      await withRetry(() =>
        prisma.sweep.update({
          where: { id: sweepDbId },
          data: { status: "complete", error: null },
        })
      );
      console.log(`[checkout/cctp] ${sweep.sweepId} activated on a ${tier.trialDays}-day trial — no funds moved`);
      return;
    }

    const grantedKeys = mandates
      .map((m) => chainKeyForId(m.chainId))
      .filter((k): k is string => !!k && k !== "arc");

    const selection = await selectPaymentChain(subscriber, {
      amount,
      allowedChainKeys: grantedKeys,
      requireDeployedAccount: true,
    });
    if (!selection.sufficient || selection.chain.kind !== "source") {
      throw new Error(`no granted source chain holds ${amount} for ${subscriber}`);
    }
    const chosenKey = selection.chain.key;
    const mandate = mandates.find((m) => chainKeyForId(m.chainId) === chosenKey);
    if (!mandate) throw new Error(`no mandate for ${chosenKey}`);
    const source = getSourceChain(chosenKey);

    // The route checked this before accepting the activation, but funds have not
    // moved yet and this is the last moment a refusal is free. Without escrow
    // there is nothing to refund afterwards, so the window between the two checks
    // is the entire exposure — keep it to this.
    const clash = await findWalletConflict({
      merchantId: session.merchantId,
      walletAddress: subscriber,
      identity: { customerDbId: sweep.customerId, email: sweep.subscriberEmail },
    });
    if (clash) {
      // This session is finished either way: the wallet cannot be freed from
      // inside it. Retire the signatures it collected rather than leaving them
      // live and unreachable — the portal shows grants per subscription, and
      // this session will never have one.
      await revokeSessionGrants(session.sessionId, "activation refused: wallet already in use here");
      throw new Error(
        `wallet ${subscriber.toLowerCase()} is already paying for ${clash.subscriptionId} at this merchant`
      );
    }

    // Same place, same reasoning: the last moment a refusal is free. A subscriber
    // already on this exact tier is not upgrading, and completing would take a
    // second initial charge, retire the subscription they are paying to keep and
    // create an identical one. A different tier falls through untouched — that IS
    // the upgrade path, and retirePriorActiveSubscriptions makes it atomic.
    const dup = await findSameTierSubscription({
      merchantId: session.merchantId,
      planId: plan.id,
      tierId: tier.tierId,
      customerDbId: sweep.customerId,
      email: sweep.subscriberEmail,
    });
    if (dup) {
      await revokeSessionGrants(session.sessionId, "activation refused: already on this tier");
      throw new Error(
        `already subscribed to ${dup.tierName ?? "this tier"} (${dup.subscriptionId}) — ` +
          `manage it instead of paying again`
      );
    }

    // The merchant's share and the platform's, split here rather than on-chain.
    // The full amount is pulled; only the share is bridged, and the fee is remitted
    // to the treasury after the burn — see the same sequence in billing/bridge.ts.
    const fee = (amount * platformFeeBps()) / 10_000n;
    const merchantShare = amount - fee;
    /**
     * The payout wallet for THIS SESSION'S mode, not the test column.
     *
     * A merchant has one wallet per environment. Read unscoped — as
     * `session.merchant.walletAddress` — a LIVE checkout pays a merchant who
     * onboarded in test into their TEST wallet: it succeeds, and the money
     * lands somewhere nobody controls. direct-charge.ts has carried a comment
     * describing exactly this since the rail was built; the hosted path simply
     * never got the same treatment.
     */
    const payout = walletFor(session.merchant, session.isTestMode).address as Hex;
    if (!payout) {
      throw new Error(
        `merchant has no payout wallet for ${session.isTestMode ? "test" : "live"} mode`
      );
    }

    // 1. Redeem the delegation — pull EXACTLY `amount` to settlement.
    //
    // Settlement, not the delegate. A grant signed with a payee rule pins the
    // recipient into the caveat, and redeeming to anything else reverts with
    // AllowedCalldataEnforcer:invalid-calldata — which is what this path did
    // after the split moved the other two redemption sites and left this one
    // behind. Grants without a payee accept either, so both generations work.
    assertAccountDeployed(mandate);

    /**
     * DIRECT SETTLEMENT: the first payment lands on the payer's own chain.
     *
     * The grant pins the creator's wallet and the treasury, so one
     * redeemDelegations pays both and the checkout is complete. Everything
     * below this branch — the burn, the attestation wait, the mint on Arc,
     * the separate fee remittance — exists only to move money the platform
     * had to hold first. Under direct settlement it never holds it.
     */
    await setSweepStatus(sweepDbId, "depositing");
    const settled = await redeemSplitTransfer({
      record: async (s) => {
        await prisma.$transaction(async (tx) => {
          // Locks the session, so two tabs paying for it take turns here and the
          // second finds the first one's payment.
          const [row] = await tx.$queryRaw<{ status: string }[]>`
            SELECT "status" FROM "checkout_sessions" WHERE "id" = ${session.id} FOR UPDATE`;
          if (row?.status === "complete") throw new Error("this checkout is already complete");
          const other = await tx.sweep.findFirst({
            where: { sessionId: session.id, status: { not: "failed" }, submittedTxHash: { not: null } },
            select: { sweepId: true },
          });
          if (other) throw new Error(`${other.sweepId} already sent a payment for this checkout`);
          await tx.sweep.update({
            where: { id: sweepDbId },
            data: {
              submittedTxHash: s.txHash,
              submittedRawTx: s.rawTx,
              submittedChainId: s.chainId,
              submittedGrantId: mandate.id,
              submittedAt: new Date(),
            },
          });
        });
        recordedHere = true;
      },
      chainId: mandate.chainId,
      delegationManager: mandate.delegationManager as Address,
      context: mandate.context as Hex,
      delegate: mandate.delegateAddress as Address,
      token: source.usdc,
      creator: payout as Address,
      treasury: treasuryPayee(),
      periodAmount: amount,
      fee: redeemableFee(payout, fee),
    });

    paid = { txHash: settled.txHash as Hex, chainId: mandate.chainId, grantId: mandate.id };
  } catch (e) {
    if (e instanceof SubmissionUnconfirmedError) {
      console.warn(`[checkout/cctp] ${sweep.sweepId}: ${e.message}`);
      throw new RetryLater(e.message, 5_000);
    }
    if (!recordedHere) {
      const now = await prisma.sweep.findUnique({ where: { id: sweepDbId }, select: { submittedTxHash: true } });
      if (now?.submittedTxHash) throw new RetryLater("another run is taking this payment", 5_000);
    }
    console.error(`[checkout/cctp] ${sweep.sweepId} activation failed:`, e);
    await setSweepStatus(sweepDbId, "failed", String(e instanceof Error ? e.message : e).slice(0, 500));
    return;
  }
  await finishPaid(paid.txHash, paid.chainId, paid.grantId);
}
