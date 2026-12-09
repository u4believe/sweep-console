import { publicKybBadge } from "../lib/kyb/store";
import { Router } from "express";
import { platformFeeBps } from "../lib/platform-fee";
import { z } from "zod";
import { prisma, withRetry } from "../lib/prisma";
import { ok, err, serverError } from "../lib/response";
import { ids } from "../lib/ids";
import { getUsdcAddress } from "../lib/chain/contract";
import {
  completeCheckoutSession,
  CheckoutVerificationError,
  INTERVAL_SECONDS,
} from "../lib/checkout/complete";
import { createCheckoutSession, SessionCreationError } from "../lib/checkout/session";
import { resolveTier } from "../lib/checkout/tiers";
import {
  lookupCustomerByEmail,
  lookupCustomerByWallet,
  requestEmailOtp,
  verifyEmailOtp,
  resolveProvenCustomer,
  verifyEmailToken,
  OtpError,
} from "../lib/checkout/identity";
import {
  findWalletConflict,
  walletConflictMessage,
  identifyPayer,
} from "../lib/checkout/wallet-guard";
import { revokeSubscription } from "../lib/subscriptions/revoke";
import { verifyTurnstile, clientIp } from "../lib/turnstile";
import type { Hex } from "viem";
import { WALLET_SELECT, walletFor } from "../lib/merchant-wallet";
import { payerScope } from "../lib/payer-scope";
import { chargeFloorMicros, formatFloor } from "../lib/charge-floor";
import { isMainnet, supportedSourceChains } from "../lib/gateway/chains";
import { directSettlementEnabled } from "../lib/chain/direct-settlement";
import { appOrigin } from "../lib/app-url";


export const publicRouter = Router();

// ─── GET /stats — public platform metrics for the marketing hero ──────────────
// Real, live aggregates across ALL merchants (live mode only, test excluded):
// MRR, active subscribers, and USDC settled this calendar month. Cached briefly
// so the landing page can poll cheaply without touching the DB every load.
const MONTH_SECONDS = INTERVAL_SECONDS.monthly; // 30 days
let statsCache: { at: number; data: unknown } | null = null;
const STATS_TTL_MS = 60_000;

function monthlyMicro(amountMicro: bigint, interval: string): number {
  const secs = INTERVAL_SECONDS[interval] ?? MONTH_SECONDS;
  // Normalize a per-period amount to a monthly run-rate.
  return Number(amountMicro) * (MONTH_SECONDS / secs);
}

publicRouter.get("/stats", async (_req, res) => {
  try {
    if (statsCache && Date.now() - statsCache.at < STATS_TTL_MS) {
      return ok(res, { data: statsCache.data });
    }

    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

    // Active subscriptions carry their own amount/interval snapshot; fall back to
    // the plan's default tier when null. We read rows (not an aggregate) because
    // MRR needs per-subscription interval normalization + the null fallback.
    const activeSubs = await withRetry(() => prisma.subscription.findMany({
      where: { isTestMode: false, status: { in: ["active", "trialing"] } },
      select: {
        amount: true,
        interval: true,
        createdAt: true,
        plan: { select: { amount: true, interval: true } },
      },
    }));

    let mrrMicro = 0;
    let newSubscribersThisMonth = 0;
    for (const s of activeSubs) {
      const amount = s.amount ?? s.plan.amount;
      const interval = s.interval ?? s.plan.interval;
      mrrMicro += monthlyMicro(amount, interval);
      if (s.createdAt >= monthStart) newSubscribersThisMonth += 1;
    }

    const settled = await withRetry(() => prisma.payment.aggregate({
      where: {
        isTestMode: false,
        status: "succeeded",
        type: { in: ["initial", "renewal"] },
        createdAt: { gte: monthStart },
      },
      _sum: { amount: true },
    }));

    const data = {
      mrr: mrrMicro / 1e6, // USDC dollars
      activeSubscribers: activeSubs.length,
      newSubscribersThisMonth,
      settledThisMonth: Number(settled._sum.amount ?? 0n) / 1e6, // USDC dollars
    };

    statsCache = { at: Date.now(), data };
    return ok(res, { data });
  } catch (e) {
    return serverError(res, "public/stats", e, "We couldn't load your figures.");
  }
});

// ─── Customer identity: lookup + OTP (public) ─────────────────────────────────
// Email is the identity anchor. On wallet connect the checkout asks whether this
// wallet already belongs to a known customer (returns only a MASKED email, so a
// wallet→email lookup can't deanonymize anyone). A new wallet/email proves
// ownership once via a 6-digit OTP; returning wallets skip it.

// Email-anchored recall: the email is the identity. Given the email entered at
// checkout, recognise a returning customer of THIS merchant and recall the wallet
// they last paid with (masked). Per-merchant via the checkout session.
publicRouter.get("/customer/recall", async (req, res) => {
  const email = String(req.query.email ?? "");
  const sessionId = String(req.query.session_id ?? "");
  if (!email.includes("@")) {
    return err(res, "Invalid or missing ?email parameter", 400);
  }
  try {
    const session = sessionId
      ? await withRetry(() => prisma.checkoutSession.findFirst({
          where: { sessionId , ...payerScope() },
          select: { merchantId: true },
        }))
      : null;
    if (!session) {
      return ok(res, { known: false, verified: false, wallet_masked: null });
    }
    const result = await lookupCustomerByEmail(session.merchantId, email);
    return ok(res, { known: result.known, verified: result.verified, wallet_masked: result.walletMasked });
  } catch (e) {
    return serverError(res, "public/customer/recall", e, "We couldn't look that up.");
  }
});

// Wallet-based recognition: is THIS connected wallet already an OTP-verified
// customer of this merchant? If so the checkout skips the OTP step (it's already
// linked). Scoped to the session's merchant.
publicRouter.get("/customer/wallet-status", async (req, res) => {
  const address = String(req.query.address ?? "");
  const sessionId = String(req.query.session_id ?? "");
  if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
    return err(res, "Invalid or missing ?address parameter", 400);
  }
  try {
    const session = sessionId
      ? await withRetry(() => prisma.checkoutSession.findFirst({ where: { sessionId , ...payerScope() }, select: { merchantId: true } }))
      : null;
    if (!session) return ok(res, { linked: false, verified: false, email_masked: null });
    const result = await lookupCustomerByWallet(session.merchantId, address);
    return ok(res, { linked: result.linked, verified: result.verified, email_masked: result.emailMasked });
  } catch (e) {
    return serverError(res, "public/customer/wallet-status", e, "We couldn't look that up.");
  }
});

// Wallet availability: may THIS payer subscribe from THIS wallet at this merchant?
// A wallet carrying a live subscription for a different customer is spoken for —
// see lib/checkout/wallet-guard.ts. POSTed rather than a query string so the OTP
// proof never lands in a URL (and so in access logs).
//
// This is the pre-flight the checkout runs on wallet connect, before anything is
// signed. Every activation path re-checks server-side; this exists so the answer
// arrives before the subscriber spends gas, not after.
const walletAvailabilitySchema = z.object({
  session_id: z.string().min(1),
  address: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  email: z.string().email().optional(),
  email_token: z.string().optional(),
});

publicRouter.post("/customer/wallet-availability", async (req, res) => {
  const parsed = walletAvailabilitySchema.safeParse(req.body);
  if (!parsed.success) return err(res, "Invalid payload", 422);
  const { session_id, address, email, email_token } = parsed.data;

  try {
    const session = await withRetry(() => prisma.checkoutSession.findFirst({
      where: { sessionId: session_id , ...payerScope() },
      select: {
        merchantId: true,
        tierId: true,
        plan: true,
        merchant: { select: { name: true } },
      },
    }));
    if (!session) return err(res, "Checkout session not found", 404);

    const identity = await identifyPayer({
      merchantId: session.merchantId,
      walletAddress: address,
      email,
      emailProven: !!email && verifyEmailToken(email_token, email),
    });
    const conflict = await findWalletConflict({
      merchantId: session.merchantId,
      walletAddress: address,
      identity,
    });

    // No allowance_target any more. It told the client how large an Arc USDC
    // approval this wallet would need — a figure nothing approves now that Arc is
    // settlement-only and every payment is a per-chain delegation.
    return ok(res, {
      available: !conflict,
      // Masked: the blocked party must not learn who holds the wallet.
      owner_email_masked: conflict?.ownerEmailMasked ?? null,
      message: conflict ? walletConflictMessage(conflict, session.merchant.name) : null,
    });
  } catch (e) {
    return serverError(res, "public/customer/wallet-availability", e, "We couldn't look that up.");
  }
});

const otpRequestSchema = z.object({
  email: z.string().email(),
  session_id: z.string().optional(), // to label the email with the merchant
  turnstile_token: z.string().optional(),
});

publicRouter.post("/customer/otp/request", async (req, res) => {
  const parsed = otpRequestSchema.safeParse(req.body);
  if (!parsed.success) return err(res, "A valid email is required", 422);
  const captcha = await verifyTurnstile(parsed.data.turnstile_token, clientIp(req));
  if (!captcha.ok) return err(res, "Captcha verification failed. Please try again.", 400);
  try {
    let merchantName = "your subscription";
    if (parsed.data.session_id) {
      const session = await withRetry(() => prisma.checkoutSession.findFirst({
        where: { sessionId: parsed.data.session_id , ...payerScope() },
        include: { merchant: { select: { name: true } } },
      }));
      if (session) merchantName = session.merchant.name;
    }
    await requestEmailOtp(parsed.data.email, merchantName);
    return ok(res, { sent: true });
  } catch (e) {
    console.error("[public/customer/otp/request]", e);
    return err(res, "Could not send the code. Try again shortly.", 502);
  }
});

const otpVerifySchema = z.object({
  email: z.string().email(),
  code: z.string().regex(/^\d{6}$/),
});

publicRouter.post("/customer/otp/verify", async (req, res) => {
  const parsed = otpVerifySchema.safeParse(req.body);
  if (!parsed.success) return err(res, "Enter the 6-digit code", 422);
  try {
    const token = await verifyEmailOtp(parsed.data.email, parsed.data.code);
    return ok(res, { verified: true, email_token: token });
  } catch (e) {
    if (e instanceof OtpError) return err(res, e.message, e.httpStatus);
    return serverError(res, "public/customer/otp/verify", e, "We couldn't complete that verification.");
  }
});

// ─── Gated reveal: manage existing subscriptions ──────────────────────────────
// After the email is recognised (masked) at checkout, the page can reveal the
// FULL email + linked wallets + active subscriptions so the customer can revoke
// before upgrading. Revealing is gated on PROOF OF CONTROL — a verified-email
// token (OTP) or a connected wallet already linked to this customer — so a typed
// email can never be used to enumerate someone's wallet.

const provenLookupSchema = z.object({
  session_id: z.string(),
  email: z.string().email(),
  email_token: z.string(), // OTP proof — required; a typed email alone reveals nothing
});

publicRouter.post("/customer/subscriptions", async (req, res) => {
  const parsed = provenLookupSchema.safeParse(req.body);
  if (!parsed.success) return err(res, "Invalid payload", 422);
  const { session_id, email, email_token } = parsed.data;
  try {
    const session = await withRetry(() => prisma.checkoutSession.findFirst({
      where: { sessionId: session_id , ...payerScope() },
      select: { merchantId: true },
    }));
    if (!session) return err(res, "Checkout session not found", 404);

    const proven = await resolveProvenCustomer({
      merchantId: session.merchantId,
      email,
      emailToken: email_token,
    });
    // Same shape whether the customer doesn't exist or control isn't proven, so a
    // typed email can't distinguish "registered here" from "unverified".
    if (!proven) return ok(res, { proven: false, email: null, wallets: [], subscriptions: [] });

    const subs = await withRetry(() => prisma.subscription.findMany({
      where: {
        merchantId: session.merchantId,
        // A live checkout showed a payer their TESTNET subscription and offered
        // to replace it. The database is shared, so merchant + status alone
        // spans both networks.
        ...payerScope(),
        status: { in: ["active", "trialing", "past_due"] },
        OR: [{ customerId: proven.customerDbId }, { subscriberEmail: proven.email }],
      },
      include: { plan: true, renewalDelegations: { where: { status: "active" } } },
      orderBy: { createdAt: "desc" },
    }));

    return ok(res, {
      proven: true,
      email: proven.email,
      wallets: proven.wallets.map((w) => ({ address: w.address, last_used_at: w.lastUsedAt.toISOString() })),
      subscriptions: subs.map((s) => ({
        id: s.subscriptionId,
        status: s.status,
        wallet_address: s.walletAddress,
        plan: { name: s.plan.name, amount: Number(s.amount), interval: s.interval, currency: s.plan.currency },
        current_period_end: s.currentPeriodEnd.toISOString(),
        permissions: {
          arc_subscription: !!s.onChainSubId,
          cross_chain_grants: s.renewalDelegations.length,
        },
        // Any active sub can be revoked (cancel on-chain + revoke delegations).
        revocable: !!s.onChainSubId || s.renewalDelegations.length > 0,
      })),
    });
  } catch (e) {
    return serverError(res, "public/customer/subscriptions", e, "We couldn't load your subscriptions.");
  }
});

// Self-serve revoke before upgrading — same proof as the reveal above. Nothing
// happens on-chain: marking the delegation revoked is the whole guarantee, since
// we are the sole named delegate and the renewal pass filters on status.
publicRouter.post("/customer/subscriptions/:id/revoke", async (req, res) => {
  const parsed = provenLookupSchema.safeParse(req.body);
  if (!parsed.success) return err(res, "Invalid payload", 422);
  const { session_id, email, email_token } = parsed.data;
  try {
    const session = await withRetry(() => prisma.checkoutSession.findFirst({
      where: { sessionId: session_id , ...payerScope() },
      select: { merchantId: true, merchant: { select: { merchantId: true } } },
    }));
    if (!session) return err(res, "Checkout session not found", 404);

    const proven = await resolveProvenCustomer({
      merchantId: session.merchantId,
      email,
      emailToken: email_token,
    });
    if (!proven) return err(res, "Verify your email to manage this subscription.", 403);

    const sub = await withRetry(() => prisma.subscription.findFirst({
      where: {
        subscriptionId: req.params.id as string,
        merchantId: session.merchantId,
        ...payerScope(),
        OR: [{ customerId: proven.customerDbId }, { subscriberEmail: proven.email }],
      },
      include: { plan: true },
    }));
    if (!sub) return err(res, "Subscription not found", 404, "not_found");
    if (sub.status === "cancelled") return err(res, "This subscription is already cancelled", 409);

    const result = await revokeSubscription(sub, session.merchant.merchantId, {
      reason: "revoked_by_customer",
    });

    return ok(res, {
      id: sub.subscriptionId,
      status: "cancelled",
      revoked_delegations: result.revokedDelegations,
    });
  } catch (e) {
    return serverError(res, "public/customer/subscriptions/revoke", e, "We couldn't cancel that subscription.");
  }
});

// ─── Payment Links (public) ───────────────────────────────────────────────────
// A reusable, shareable URL. GET returns the plan summary for the landing page;
// POST mints a fresh checkout session on demand (Stripe Payment Link model).

// ─── GET /config ──────────────────────────────────────────────────────────────
//
// The handful of numbers the documentation and the marketing site quote, read
// from the same environment the billing code reads.
//
// It exists because a static site cannot otherwise stay honest about them. The
// web app bakes VITE_PLATFORM_FEE_BPS into its bundle at build time, which is
// fine while every deploy rebuilds it — the docs are a separate site that may
// not be rebuilt for months, and a page quoting a rate nobody charges is worse
// than a page that had to make one request.
//
// Public on purpose: the fee is on the pricing page, and the chains are on the
// checkout. Nothing here is a secret, and nothing here identifies anyone.
publicRouter.get("/config", (_req, res) => {
  /**
   * The SAME reader the charging paths use.
   *
   * This advertised 200 by default while every path that actually takes the
   * fee defaulted to 0, so an unset variable meant the pricing page quoted
   * 2% and the platform took nothing. Two numbers for one fact, and the one
   * on the page was the wrong one to trust.
   */
  return ok(res, {
    platform_fee_bps: Number(platformFeeBps()),
    source_chains: supportedSourceChains().map((c) => ({ key: c.key, name: c.name })),
    /**
     * THERE IS NO SINGLE SETTLEMENT CHAIN UNDER DIRECT SETTLEMENT.
     *
     * A payer is charged on the chain they hold USDC on and the creator is
     * paid on that same chain, so settlement is per-payment. Naming one chain
     * here would be a promise the next payment breaks, and "Settled on Arc"
     * is exactly the copy this field drove.
     *
     * null rather than a removed key: a client reading it gets a falsy value
     * and can say "the chain you paid on" instead of a chain name, where a
     * missing key would read as an older API that simply did not say.
     */
    settlement_chain: directSettlementEnabled() ? null : "arc",
    /**
     * How settlement works, so a client can phrase it without inferring from
     * the absence of a chain name.
     *
     *   "direct"  — paid and settled on the payer's own chain, one transaction
     *   "bridged" — pulled on the payer's chain, bridged, minted on Arc
     */
    settlement_model: directSettlementEnabled() ? "direct" : "bridged",
    currency: "USDC",
    /**
     * Which network this deployment serves, and therefore which key it takes.
     *
     * Both derive from isMainnet(), so they cannot disagree with the chain
     * list above — a client reading `source_chains` and `mode` together is
     * reading one fact, not two that might drift.
     *
     * `live_keys_available` was hardcoded false because the SDK refused live
     * keys outright. It now answers for THIS deployment: the live one issues
     * and accepts them, the sandbox does neither.
     */
    mode: isMainnet() ? "live" : "test",
    /**
     * The host this deployment builds its own links with.
     *
     * Public already — every payment link carries it — and reported here
     * because a deployment whose app URL belongs to the OTHER mode produces
     * links that open the wrong frontend and fail with "link unavailable".
     * One request per deployment now shows the mismatch.
     */
    app_url: appOrigin(),
    live_keys_available: isMainnet(),
    /**
     * The smallest charge this deployment accepts, or null where there is no
     * floor. Served so an integrator reads it instead of hardcoding a number
     * that moves with gas — and so a client can round up before signing a
     * mandate, rather than after, when maxAmount no longer covers it.
     */
    min_charge_usdc: (() => {
      const floor = chargeFloorMicros();
      return floor === null ? null : formatFloor(floor);
    })(),
  });
});

/**
 * A payment link belongs to ONE mode, and so must the lookup.
 *
 * Unscoped, this found a link from the other deployment, minted a checkout
 * session stamped with THAT link's mode, and then the checkout page — which
 * reads sessions through payerScope() — could not find the session it had
 * just been handed. The payer saw "Checkout session not found" immediately
 * after clicking a link that had worked a moment earlier on the other site.
 *
 * findFirst rather than findUnique: linkId alone is the unique key, so adding
 * the mode makes it a non-unique filter.
 */
publicRouter.get("/pay/:link_id", async (req, res) => {
  try {
    const link = await withRetry(() => prisma.paymentLink.findFirst({
      where: { linkId: req.params.link_id as string, ...payerScope() },
      include: { plan: true, merchant: { select: { name: true } } },
    }));
    if (!link || !link.active || link.plan.archived) {
      return err(res, "This payment link is no longer active", 404);
    }
    return ok(res, {
      link_id: link.linkId,
      merchant: { name: link.merchant.name },
      test_mode: link.isTestMode,
      plan: {
        name: link.plan.name,
        description: link.plan.description ?? "",
        amount: Number(link.plan.amount),
        currency: link.plan.currency,
        interval: link.plan.interval,
        trialDays: link.plan.trialDays,
      },
    });
  } catch (e) {
    return serverError(res, "public/pay GET", e, "We couldn't load that payment link.");
  }
});

const paySessionSchema = z.object({
  // The sharer can append ?ref=<their user id>; otherwise we generate one so
  // every subscription still has a stable external_ref for webhooks.
  external_ref: z.string().min(1).max(255).optional(),
});

publicRouter.post("/pay/:link_id/session", async (req, res) => {
  const parsed = paySessionSchema.safeParse(req.body ?? {});
  if (!parsed.success) return err(res, "Invalid payload", 422);

  try {
    // Scoped, for the reason on GET /pay/:link_id above.
    const link = await withRetry(() => prisma.paymentLink.findFirst({
      where: { linkId: req.params.link_id as string, ...payerScope() },
      include: { plan: true },
    }));
    if (!link || !link.active || link.plan.archived) {
      return err(res, "This payment link is no longer active", 404);
    }

    const appUrl = appOrigin();
    const externalRef = parsed.data.external_ref ?? `${link.linkId}_${ids.sessionToken().slice(0, 12)}`;

    const { session, checkoutUrl } = await createCheckoutSession({
      merchantId: link.merchantId,
      plan: link.plan,
      externalRef,
      successUrl: link.successUrl ?? `${appUrl}/checkout/{SESSION_ID}`,
      cancelUrl: link.cancelUrl ?? appUrl,
      metadata: { payment_link_id: link.linkId },
      // The link is now guaranteed to be this deployment's, so its mode and
      // payerScope()'s agree by construction — the session it mints is one
      // this site can read back.
      isTestMode: link.isTestMode,
    });

    return ok(res, { session_id: session.sessionId, checkout_url: checkoutUrl });
  } catch (e) {
    if (e instanceof SessionCreationError) return err(res, e.message, e.httpStatus, e.code);
    return serverError(res, "public/pay session", e, "We couldn't start your checkout.");
  }
});

// ─── GET /checkout/:session_id ────────────────────────────────────────────────
// Public — called by the checkout page to load session data.

publicRouter.get("/checkout/:session_id", async (req, res) => {
  const { session_id } = req.params as { session_id: string };

  try {
    const session = await withRetry(() => prisma.checkoutSession.findFirst({
      where: { sessionId: session_id , ...payerScope() },
      include: {
        plan: { include: { tiers: { where: { archived: false }, orderBy: { amount: "asc" } } } },
        merchant: {
          select: { name: true, merchantId: true, ...WALLET_SELECT },
        },
      },
    }));

    if (!session) return err(res, "Checkout session not found", 404);

    if (session.status === "complete") {
      return ok(res, { status: "complete" });
    }

    if (session.status === "expired" || new Date() > session.expiresAt) {
      return ok(res, { status: "expired" });
    }

    // subscribe() pushes settled funds straight to this address — never expose
    // checkout for a missing or unverified (external path B) payout wallet.
    // The session's own mode decides which payout wallet has to be ready. A
    // live session against a merchant who only configured a test wallet must
    // not open checkout, and vice versa.
    const payout = walletFor(session.merchant, session.isTestMode);
    if (!payout.address || (payout.type === "external" && !payout.verifiedAt)) {
      return err(res, "This merchant cannot accept payments yet.", 409);
    }

    const planMeta = session.plan.metadata as unknown as
      | { defaultTierName?: string; defaultFeatures?: string[] }
      | null;

    return ok(res, {
      status: "open",
      sessionId: session.sessionId,
      sessionToken: session.sessionToken,
      plan: {
        name: session.plan.name,
        description: session.plan.description ?? "",
        amount: Number(session.plan.amount),
        currency: session.plan.currency,
        interval: session.plan.interval,
        trialDays: session.plan.trialDays,
        // Default-tier display name + features (fall back to the plan name client-side).
        defaultTierName: planMeta?.defaultTierName ?? null,
        defaultFeatures: planMeta?.defaultFeatures ?? null,
        // Which option carries the "Recommended" badge. A tier id, or "default"
        // for the plan's own terms. Presentation only — every tier stays buyable.
        recommendedTierId: session.plan.recommendedTierId,
      },
      // Tiers the subscriber can choose (the plan above is the default tier). The
      // page computes the on-chain amount/interval/trial for the chosen tier and
      // sets it via PATCH /checkout/:id/tier before subscribing.
      tiers: session.plan.tiers.map((t) => ({
        id: t.id,
        name: t.name,
        amount: Number(t.amount),
        interval: t.interval,
        trialDays: t.trialDays,
        features: t.features ?? null,
      })),
      merchant: {
        name: session.merchant.name,
        // The verified legal name when the merchant has completed business
        // verification on this deployment's network; null otherwise.
        verified: await publicKybBadge(session.merchantId),
      },
      isTestMode: session.isTestMode,
      cancelUrl: session.cancelUrl,
      // The terms the page prices and renders. It used to carry the arguments for
      // two on-chain transactions — approve(manager) then subscribe() — and none
      // of those exist any more: payment is a delegation on a source chain.
      onchain: {
        usdcAddress: getUsdcAddress(),
        amount: session.plan.amount.toString(),
        intervalSeconds: INTERVAL_SECONDS[session.plan.interval] ?? INTERVAL_SECONDS.monthly,
        trialSeconds: session.plan.trialDays * 86_400,
      },
    });
  } catch (e) {
    return serverError(res, "public/checkout", e, "We couldn't load this checkout.");
  }
});

// ─── POST /checkout/:session_id/tier ──────────────────────────────────────────
// The subscriber's chosen tier (null = the plan's default tier). Set BEFORE
// activating; every charge path reads session.tierId via resolveTier().
const selectTierSchema = z.object({
  session_token: z.string().min(1),
  tier_id: z.string().nullable().optional(),
});

publicRouter.post("/checkout/:session_id/tier", async (req, res) => {
  const parsed = selectTierSchema.safeParse(req.body);
  if (!parsed.success) return err(res, "Invalid payload", 422);
  try {
    const session = await withRetry(() => prisma.checkoutSession.findFirst({
      where: { sessionId: req.params.session_id as string , ...payerScope() },
      select: { id: true, sessionToken: true, status: true, planId: true },
    }));
    if (!session) return err(res, "Checkout session not found", 404);
    if (session.sessionToken !== parsed.data.session_token) return err(res, "Invalid session token", 401);
    if (session.status !== "open") return err(res, "Session is not open", 409);

    const tierId = parsed.data.tier_id ?? null;
    if (tierId) {
      const tier = await withRetry(() => prisma.planTier.findFirst({
        where: { id: tierId, planId: session.planId, archived: false },
        select: { id: true },
      }));
      if (!tier) return err(res, "Tier not found for this plan", 404);
    }
    await withRetry(() => prisma.checkoutSession.update({ where: { id: session.id }, data: { tierId } }));
    return ok(res, { tier_id: tierId });
  } catch (e) {
    return serverError(res, "public/checkout/tier", e, "We couldn't select that tier.");
  }
});

// ─── POST /internal/checkout/confirm ─────────────────────────────────────────
// Called by the checkout UI after the subscriber's on-chain tx is confirmed.

const confirmSchema = z.object({
  session_id: z.string(),
  // subscribe() tx — absent when a retry found the subscription already on-chain
  tx_hash: z.string().optional(),
  allowance_tx_hash: z.string().optional(), // USDC.approve() transaction
  wallet_address: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  email: z.string().email().optional(),
  email_token: z.string().optional(), // OTP proof, required to link a new wallet
  block_number: z.number().optional(),
});

publicRouter.post("/internal/checkout/confirm", async (req, res) => {
  const parsed = confirmSchema.safeParse(req.body);
  if (!parsed.success) return err(res, "Invalid payload", 422);

  const { session_id, tx_hash, allowance_tx_hash, wallet_address, email, email_token, block_number } = parsed.data;

  try {
    const session = await withRetry(() => prisma.checkoutSession.findFirst({
      where: { sessionId: session_id , ...payerScope() },
      include: { plan: true, merchant: true },
    }));

    if (!session || session.status !== "open") {
      return err(res, "Session not found or already complete", 404);
    }

    const { subscription, redirectUrl } = await completeCheckoutSession({
      session,
      walletAddress: wallet_address,
      activationMethod: "wallet",
      email,
      emailToken: email_token,
      txHash: tx_hash,
      allowanceTxHash: allowance_tx_hash,
      blockNumber: block_number,
    });

    return ok(res, {
      subscription_id: subscription.subscriptionId,
      tx_hash,
      redirect_url: redirectUrl,
    });
  } catch (e) {
    if (e instanceof CheckoutVerificationError) {
      return err(res, e.message, e.httpStatus);
    }
    return serverError(res, "internal/checkout/confirm", e, "We couldn't confirm your payment.");
  }
});

