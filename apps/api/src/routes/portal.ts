import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { createHash, createHmac, randomBytes } from "crypto";
import { addMinutes } from "date-fns";
import { verifyMessage, type Address, type Hex } from "viem";
import type { Prisma } from "@prisma/client";
import { WALLET_SELECT, walletFor, walletWrite } from "../lib/merchant-wallet";
import { newMove, moveTypedData, signedByHolder, type Move, type MoveResult } from "../lib/earlier-wallet";
import { runAndWait } from "../lib/jobs/queue";
import { circleSigningChain, createCircleTypedDataChallenge, circleBlockchain, circleBlockchains, circleUserIdForType, creatorAccountType, usdcOnSettlementChain, readCreatorWalletChains, formatUsdc, parseUsdc } from "../lib/circle";
import { directSettlementEnabled } from "../lib/chain/direct-settlement";
import {
  destinations as nearDestinations,
  chainLabel as nearChainLabel,
  oneClickChainFor,
  quotePayout,
  openPayout,
  payoutProgress,
  payoutsEnabled,
  payoutsClosedReason,
  hasPartnerKey,
  EXECUTION_FEE_BPS,
  DESTINATIONS_OFF,
  PAYOUT_SYMBOLS,
} from "../lib/chain/near-intents";
import { recordPayoutProgress, payoutView } from "../lib/portal/cross-chain-payouts";
import { createKybChallenge, verifyKybPresentation, KybRefusal, businessIdps, kybNetwork } from "../lib/kyb/concordium";
import { saveKybVerification, getKybForMerchant } from "../lib/kyb/store";
import { portalScope } from "../middleware/portalAuth";
import { prisma, withRetry } from "../lib/prisma";
import { ids } from "../lib/ids";
import { ok, created, err, validationError, serverError } from "../lib/response";
import { queueEmail } from "../lib/email/queue";
import { payoutWalletEmailHtml, railAccessRequestEmailHtml } from "../lib/email";
import { verifyPortalSession } from "../middleware/portalAuth";
import type { PortalRequest } from "../middleware/portalAuth";
import { closePlanSubscriptions, findSubsToClose } from "../lib/plan-lifecycle";
import { requireStepUp } from "../lib/portal/stepup";
import { refusePriceChange, applyPriceChange, type PriceScope } from "../lib/plan-pricing";
import { sendPriceChangeNotices } from "../lib/email/price-change";
import { explorerTxUrl } from "../lib/explorer";
import { readTreasury } from "../lib/portal/treasury";
import { isMainnet, supportedSourceChains } from "../lib/gateway/chains";
import { grantPins } from "../lib/chain/settlement-target";
import { mandatePeriodStart } from "../lib/rail";
import { belowChargeFloor, chargeFloorRefusal } from "../lib/charge-floor";
import { isAdminRequest, sessionEmail, isAdminEmail, adminNotificationRecipients } from "../lib/portal/admin";
import { railAccessGrantedEmailHtml, railAccessWithdrawnEmailHtml } from "../lib/email";
import {
  WEBHOOK_EVENTS,
  WEBHOOK_EVENT_DESCRIPTIONS,
  eventGroup,
  subscribableEvents,
} from "../lib/webhooks/events";
import {
  assertDeliverableUrl,
  WebhookUrlError,
} from "../lib/webhooks/url-guard";
import { securityRouter } from "./portal-security";
import { INTERVAL_SECONDS } from "../lib/checkout/complete";
import { appOrigin } from "../lib/app-url";
import { NEWEST_FIRST, nextRenewals, pageOf, pageSize, settledTotals } from "../lib/portal/dashboard";

function hmacKey(rawKey: string): string {
  const secret = process.env.PLATFORM_API_SIGNING_SECRET;
  if (!secret) throw new Error("PLATFORM_API_SIGNING_SECRET is not set");
  return createHmac("sha256", secret).update(rawKey).digest("hex");
}
import {
  createCircleUser,
  getCircleUserToken,
  createCircleWalletChallenge,
  createCircleWalletForExistingUser,
  getCircleWallets,
  type CircleWallet,
  getCircleChallengeStatus,
  getCircleWalletById,
  getCircleWalletBalances,
  createCircleTransferChallenge,
  registerWebhookSubscription,
} from "../lib/circle";

export const portalRouter = Router();

/**
 * Never let a browser cache a portal response.
 *
 * Express sends an ETag on every JSON reply and nothing here sent a
 * Cache-Control header, so the browser applied heuristic caching and
 * revalidated with If-None-Match. The server then answered 304 and the page
 * rendered a body it had stored earlier — for the balance endpoint, one that
 * was fifteen hours old and said "0.00 USDC … cached", while the wallet
 * actually held 150.58.
 *
 * It is worse than stale pixels. These responses carry a merchant's balance,
 * payout address and subscriber list, and a cached copy outlives the session
 * that fetched it — it sits in the browser cache after sign-out, and on a
 * shared machine the next person's first load can render it before any request
 * is made.
 *
 * no-store rather than no-cache: no-cache still stores the body and
 * revalidates, which is the behaviour being removed.
 */
portalRouter.use((_req, res, next) => {
  res.set("Cache-Control", "no-store, private");
  next();
});

portalRouter.use(verifyPortalSession);

// Enrolment, recovery codes, and the challenge/verify pair that requireStepUp
// below sends clients to when it answers 401 step_up_required.
portalRouter.use("/security", securityRouter);

// ─── GET /portal/dashboard ────────────────────────────────────────────────────

portalRouter.get("/dashboard", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  try {
    // Sequential queries (not Promise.all) so only one connection is used at a time.
    // This avoids P1001/P2024 errors when the connection pool is cold or constrained.
    const activeSubs = await withRetry(() =>
      prisma.subscription.count({
        where: { ...portalScope(req), status: { in: ["active", "trialing"] } },
      }),
    );
    const revenue = await withRetry(() =>
      prisma.payment.aggregate({
        where: {
          ...portalScope(req),
          status: "succeeded",
          type: { in: ["initial", "renewal"] },
        },
        _sum: { amount: true },
      }),
    );
    const plans = await withRetry(() =>
      prisma.plan.count({ where: { ...portalScope(req), archived: false } }),
    );
    const failedPayments = await withRetry(() =>
      prisma.payment.count({ where: { ...portalScope(req), status: "failed" } }),
    );
    const renewals = await withRetry(() => nextRenewals(portalScope(req)));
    const merchant = await withRetry(() =>
      prisma.merchant.findUniqueOrThrow({
        where: { id: dbId },
        select: { ...WALLET_SELECT, externalRailEnabled: true },
      }),
    );
    // The wallet for the mode the dashboard is showing. A merchant in test
    // mode looking at their live payout address would reasonably act on it.
    const wallet = walletFor(merchant, portalScope(req).isTestMode);

    return ok(res, {
      data: {
        activeSubs,
        totalRevenue: Number(revenue._sum.amount ?? 0n),
        plans,
        failedPayments,
        renewals,
        walletAddress: wallet.address,
        walletType: wallet.type,
        addressVerifiedAt: wallet.verifiedAt?.toISOString() ?? null,
      },
    });
  } catch (e) {
    return serverError(res, "portal/dashboard", e, "We couldn't load your dashboard.");
  }
});

// ─── GET /portal/dashboard/chart?source=hosted|rail ───────────────────────────
//
// Added up by the database, so the chart covers every payment. The page used to
// fetch the payments themselves, at most 2,000, and drew the rest as nothing.

portalRouter.get("/dashboard/chart", async (req, res) => {
  const source = req.query.source === "rail" ? "rail" : "hosted";
  try {
    return ok(res, { data: await withRetry(() => settledTotals(portalScope(req), source)) });
  } catch (e) {
    return serverError(res, "portal/dashboard/chart", e, "We couldn't load your chart.");
  }
});

// ─── GET /portal/me ───────────────────────────────────────────────────────────
//
// Deliberately does NOT return Merchant.webhookSecret. Deliveries are signed
// with the PER-ENDPOINT secret (WebhookEndpoint.secret — see lib/webhooks/
// delivery.ts), so the merchant-level one signs nothing; Settings used to
// display it beside a verification snippet, which would reject every event a
// merchant checked with it. Don't ship a credential-shaped value to the
// browser that no receiver can use.

portalRouter.get("/me", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  try {
    const merchant = await prisma.merchant.findUniqueOrThrow({
      where: { id: dbId },
      select: {
        merchantId: true,
        name: true,
        email: true,
        ...WALLET_SELECT,
        pendingWalletAddress: true,
        pendingWalletIsTestMode: true,
        isLive: true,
        liveRequestedAt: true,
        railChargeReceipts: true,
        externalRailEnabled: true,
        createdAt: true,
      },
    });
    /**
     * One mode's wallet, flattened back to the names the client already uses.
     *
     * The spread below would otherwise hand the browser BOTH halves —
     * liveWalletAddress included — and a dashboard in test mode would be one
     * typo away from showing a live payout address.
     */
    const meWallet = walletFor(merchant, portalScope(req).isTestMode);
    const pendingForThisMode =
      merchant.pendingWalletIsTestMode === null ||
      merchant.pendingWalletIsTestMode === portalScope(req).isTestMode;
    // The nav needs to know whether to show the operator screen. Advisory only —
    // every admin route checks for itself and 404s, so a client that lies about
    // this sees nothing.
    return ok(res, {
      data: {
        merchantId: merchant.merchantId,
        name: merchant.name,
        email: merchant.email,
        isLive: merchant.isLive,
        /// Null = never asked. Lets Settings show "requested, waiting" rather
        /// than a button that has already been pressed.
        liveRequestedAt: merchant.liveRequestedAt?.toISOString() ?? null,
        railChargeReceipts: merchant.railChargeReceipts,
        createdAt: merchant.createdAt,
        // Flattened from the pair, so the other mode's address never ships.
        walletAddress: meWallet.address,
        walletType: meWallet.type,
        addressVerifiedAt: meWallet.verifiedAt,
        // A verification begun in the other mode is not this mode's business.
        pendingWalletAddress: pendingForThisMode ? merchant.pendingWalletAddress : null,
        isAdmin: isAdminEmail(merchant.email),
        /**
         * Whether this account can use the external rail, so the nav can show
         * Mandates and Charges instead of a link asking to be let in.
         *
         * Same rule the rail route applies — off mainnet there is nothing to
         * ask for — rather than the raw column, which would have a sandbox
         * merchant requesting access they already have.
         *
         * Advisory, like isAdmin: every rail route decides for itself, so a
         * client that lies about this reaches nothing.
         */
        railEnabled: !isMainnet() || merchant.externalRailEnabled,
        // Which mode the dashboard is showing, from the session rather than
        // the row — two people on one account can differ.
        testMode: (req as PortalRequest).isTestMode,
      },
    });
  } catch (e) {
    return serverError(res, "portal/me", e, "We couldn't load your profile.");
  }
});

// ─── GET/POST /portal/plans ───────────────────────────────────────────────────

/// The loosely-typed bag on Plan.metadata that carries the default tier's
/// presentation. Mirrors the reader in routes/public.ts.
function planMeta(
  metadata: unknown,
): { defaultTierName?: string; defaultFeatures?: string[] } | null {
  return (
    (metadata as {
      defaultTierName?: string;
      defaultFeatures?: string[];
    } | null) ?? null
  );
}

/// Seconds in each billing interval, for normalising to a monthly run-rate.
const MONTH_SECONDS = INTERVAL_SECONDS.monthly;

/// One period's amount as a monthly run-rate, in USDC micro-units.
function monthlyMicro(amountMicro: bigint, interval: string): number {
  return (
    Number(amountMicro) *
    (MONTH_SECONDS / (INTERVAL_SECONDS[interval] ?? MONTH_SECONDS))
  );
}

portalRouter.get("/plans", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  try {
    const plans = await prisma.plan.findMany({
      where: { ...portalScope(req), archived: false },
      orderBy: { createdAt: "desc" },
      include: {
        // Live subscriptions only, carrying the amount/interval each one was
        // actually sold at. An unfiltered `_count` counted cancelled, past-due
        // and expired subscriptions as paying, and pricing MRR off the plan's
        // default ignored tiers entirely — together those overstated MRR by 83%
        // across this database, and by 600 USDC/month on a merchant whose
        // subscriptions were ALL cancelled.
        subscriptions: {
          where: { status: { in: ["active", "trialing"] } },
          select: { amount: true, interval: true },
        },
        tiers: { where: { archived: false }, orderBy: { amount: "asc" } },
      },
    });
    return ok(res, {
      data: plans.map((p) => ({
        id: p.planId,
        name: p.name,
        description: p.description,
        amount: Number(p.amount),
        currency: p.currency,
        interval: p.interval,
        trial_days: p.trialDays,
        subscribers: p.subscriptions.length,
        // Computed here, not in the browser: only the server sees each
        // subscription's own amount and interval, which is what a plan with
        // tiers is actually earning.
        mrr: p.subscriptions.reduce(
          (sum, s) =>
            sum + monthlyMicro(s.amount ?? p.amount, s.interval ?? p.interval),
          0,
        ),
        default_tier_name: planMeta(p.metadata)?.defaultTierName ?? null,
        // The default tier's feature list, so the portal's plan preview can show
        // the same card the checkout renders (public.ts serves it as defaultFeatures).
        default_features: planMeta(p.metadata)?.defaultFeatures ?? null,
        recommended_tier_id: p.recommendedTierId,
        tiers: p.tiers.map((t) => ({
          id: t.id,
          name: t.name,
          amount: Number(t.amount),
          interval: t.interval,
          trial_days: t.trialDays,
          features: t.features ?? null,
        })),
      })),
    });
  } catch (e) {
    return serverError(res, "portal/plans GET", e, "We couldn't load your plans.");
  }
});

const createPlanSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  amount: z.number().int().positive(),
  currency: z.enum(["USDC", "EURC"]).default("USDC"),
  interval: z.enum(["daily", "weekly", "monthly", "yearly"]),
  trial_days: z.number().int().min(0).max(365).default(0),
  // Per-plan escrow window for first payments (the only refund path);
  // omit to use the platform default SETTLEMENT_WINDOW_HOURS
  settlement_window_hours: z.number().int().min(1).max(720).optional(),
  metadata: z.record(z.unknown()).optional(),
});

/**
 * Live plans need a live account. Before the step-up challenge, so a merchant
 * who cannot create a plan is not asked for a code first. Test mode and the
 * sandbox are unaffected.
 */
async function requireLiveAccess(req: Request, res: Response, next: NextFunction) {
  if (!isMainnet() || portalScope(req).isTestMode) return next();
  try {
    const m = await prisma.merchant.findUnique({
      where: { id: (req as PortalRequest).merchantDbId },
      select: { isLive: true },
    });
    if (m?.isLive) return next();
    return err(
      res,
      "Verify your business to go live before creating live plans. Open Request live access in Settings.",
      403,
      "kyb_required",
    );
  } catch (e) {
    return serverError(res, "portal/plans", e, "We couldn't check your account.");
  }
}

portalRouter.post("/plans", requireLiveAccess, requireStepUp("plan.create"), async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;

  const parsed = createPlanSchema.safeParse(req.body);
  if (!parsed.success) {
    return validationError(
      res,
      Object.fromEntries(
        Object.entries(parsed.error.flatten().fieldErrors).map(([k, v]) => [
          k,
          v?.[0] ?? "Invalid",
        ]),
      ),
    );
  }

  // Mainnet only; see lib/charge-floor.ts for why a dollar.
  if (belowChargeFloor(parsed.data.amount)) {
    const r = chargeFloorRefusal("plan", parsed.data.amount);
    return err(res, r.message, r.status, r.code, { details: r.details });
  }

  try {
    // One active plan per merchant — delete the existing one before creating a new one.
    const activePlan = await prisma.plan.findFirst({
      where: { ...portalScope(req), archived: false },
      select: { id: true },
    });
    if (activePlan) {
      return err(
        res,
        "You already have an active plan. Delete it before creating a new one.",
        409,
        "plan_exists",
      );
    }

    const {
      name,
      description,
      amount,
      currency,
      interval,
      trial_days,
      settlement_window_hours,
      metadata,
    } = parsed.data;
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .slice(0, 20);

    const plan = await prisma.plan.create({
      data: {
        planId: ids.plan(slug),
        merchantId: dbId,
        // Stamped from the dashboard's mode. Without it the schema default
        // (true) applied, so a plan created on the LIVE dashboard was written
        // as a TEST plan — and then vanished, because every read is scoped to
        // the mode that made it.
        isTestMode: portalScope(req).isTestMode,
        name,
        description,
        amount: BigInt(amount),
        currency,
        interval,
        trialDays: trial_days,
        settlementWindowHours: settlement_window_hours ?? null,
        metadata: (metadata ?? {}) as Prisma.InputJsonValue,
      },
    });

    return created(res, {
      id: plan.planId,
      name: plan.name,
      amount: Number(plan.amount),
      currency: plan.currency,
      interval: plan.interval,
      trial_days: plan.trialDays,
    });
  } catch (e) {
    return serverError(res, "portal/plans POST", e, "We couldn't create your plan.");
  }
});

// Delete (close) a plan: soft-delete + self-enforced cancel/refund/notify of every
// subscriber. Responds immediately with how many subs are being closed.
portalRouter.delete(
  "/plans/:id",
  requireStepUp("plan.delete"),
  async (req, res) => {
    const dbId = (req as unknown as PortalRequest).merchantDbId;
    try {
      const plan = await prisma.plan.findFirst({
        where: { planId: req.params.id as string, ...portalScope(req) },
      });
      if (!plan) return err(res, "Plan not found", 404);
      if (plan.archived) return ok(res, { archived: true, cancelling: 0 });

      await prisma.plan.update({
        where: { id: plan.id },
        data: { archived: true },
      });

      const merchant = await prisma.merchant.findUniqueOrThrow({
        where: { id: dbId },
        select: { name: true, merchantId: true },
      });
      const subs = await findSubsToClose(plan.id);
      void closePlanSubscriptions(
        {
          name: plan.name,
          currency: plan.currency,
          merchantName: merchant.name,
          merchantPublicId: merchant.merchantId,
        },
        subs,
      ).catch((e) =>
        console.error("[portal/plans DELETE] closing subscriptions failed:", e),
      );

      return ok(res, { archived: true, cancelling: subs.length });
    } catch (e) {
      return serverError(res, "portal/plans DELETE", e, "We couldn't delete that plan.");
    }
  },
);

// ─── Recommended tier ─────────────────────────────────────────────────────────
// Which tier checkout badges. Presentational only: it changes no price, no
// interval, and no existing subscription — and every other tier stays buyable.
// "default" marks the plan's own terms, which have no PlanTier row; null clears
// the badge entirely.
const recommendedSchema = z.object({
  recommended_tier_id: z.string().min(1).nullable(),
});

portalRouter.patch("/plans/:id/recommended", async (req, res) => {
  const dbId = (req as unknown as PortalRequest).merchantDbId;
  const parsed = recommendedSchema.safeParse(req.body);
  if (!parsed.success)
    return err(
      res,
      'recommended_tier_id must be a tier id, "default", or null',
      422,
    );

  try {
    const plan = await prisma.plan.findFirst({
      where: {
        planId: req.params.id as string,
        ...portalScope(req),
        archived: false,
      },
      include: { tiers: { where: { archived: false }, select: { id: true } } },
    });
    if (!plan) return err(res, "Plan not found", 404);

    const wanted = parsed.data.recommended_tier_id;
    // Only a live tier on THIS plan can be recommended — otherwise checkout
    // would badge nothing and the setting would look silently broken.
    if (
      wanted !== null &&
      wanted !== "default" &&
      !plan.tiers.some((t) => t.id === wanted)
    ) {
      return err(res, "That tier does not belong to this plan", 404);
    }

    await prisma.plan.update({
      where: { id: plan.id },
      data: { recommendedTierId: wanted },
    });
    return ok(res, { recommended_tier_id: wanted });
  } catch (e) {
    return serverError(res, "portal/plans recommended PATCH", e, "We couldn't save that change.");
  }
});

// ─── Plan tiers (append-only) ─────────────────────────────────────────────────
const createTierSchema = z.object({
  name: z.string().min(1).max(60),
  amount: z.number().int().positive(),
  interval: z.enum(["daily", "weekly", "monthly", "yearly"]),
  trial_days: z.number().int().min(0).max(365).default(0),
  features: z.array(z.string()).optional(),
});

portalRouter.post("/plans/:id/tiers", async (req, res) => {
  const dbId = (req as unknown as PortalRequest).merchantDbId;
  const parsed = createTierSchema.safeParse(req.body);
  if (!parsed.success) {
    return validationError(
      res,
      Object.fromEntries(
        Object.entries(parsed.error.flatten().fieldErrors).map(([k, v]) => [
          k,
          v?.[0] ?? "Invalid",
        ]),
      ),
    );
  }

  // Mainnet only; see lib/charge-floor.ts for why a dollar.
  if (belowChargeFloor(parsed.data.amount)) {
    const r = chargeFloorRefusal("tier", parsed.data.amount);
    return err(res, r.message, r.status, r.code, { details: r.details });
  }
  try {
    const plan = await prisma.plan.findFirst({
      where: {
        planId: req.params.id as string,
        ...portalScope(req),
        archived: false,
      },
    });
    if (!plan) return err(res, "Plan not found", 404);
    const d = parsed.data;
    const tier = await prisma.planTier.create({
      data: {
        planId: plan.id,
        name: d.name,
        amount: BigInt(d.amount),
        interval: d.interval,
        trialDays: d.trial_days,
        features: (d.features ?? undefined) as
          Prisma.InputJsonValue | undefined,
      },
    });
    return created(res, {
      id: tier.id,
      name: tier.name,
      amount: Number(tier.amount),
      interval: tier.interval,
      trial_days: tier.trialDays,
      features: tier.features ?? null,
    });
  } catch (e) {
    return serverError(res, "portal/plans tiers POST", e, "We couldn't add that tier.");
  }
});

// A tier's PRICE, INTERVAL and TRIAL are its billing terms: subscriptions snapshot
// them at checkout, and the checkout page sells against them. They are immutable
// for the life of the tier — to sell different terms, add another tier.
//
// What remains is presentation and applies from the next checkout onward, so it
// can be corrected in place: the tier's name and its feature copy. Editing one
// tier never touches any other.
const updateTierSchema = z
  .object({
    name: z.string().min(1).max(60).optional(),
    features: z.array(z.string().max(200)).max(20).optional(),
    // USDC micro-units. Raises are allowed; a subscriber whose signed cap cannot
    // cover the new price is asked to re-authorize rather than charged or dunned.
    amount: z.number().int().positive().optional(),
    // Required WITH an amount: who the change reaches. No default, because
    // guessing would silently reprice people — see lib/plan-pricing.ts.
    applies_to: z.enum(["new", "existing", "everyone"]).optional(),
  })
  .strict() // surfaces an attempt to edit a locked term instead of ignoring it
  .refine((d) => Object.keys(d).length > 0, {
    message: "No editable fields provided",
  });

/// The terms that can never change, named in the refusal so the caller knows
/// which field was rejected rather than getting a bare "unrecognized key".
///
/// `amount` is NOT here: a price may be lowered (see lib/plan-pricing.ts). The
/// interval is permanent because it is baked into every signed grant's period
/// schedule — changing it would desynchronise each subscriber's enforcer window
/// from the billing clock. The trial is permanent because it is a promise
/// already made to the people who took it.
const LOCKED_TIER_TERMS = ["interval", "trial_days"];

function lockedTermIn(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  return (
    LOCKED_TIER_TERMS.find((k) => k in (body as Record<string, unknown>)) ??
    null
  );
}

portalRouter.patch(
  "/plans/:id/tiers/:tierId",
  // Guarded only when a price is in the body. Renaming a tier or editing its
  // feature copy should not demand a code — asking for one on every edit trains
  // people to type codes without reading what they are approving.
  (req, res, next) =>
    req.body && typeof req.body === "object" && "amount" in req.body
      ? requireStepUp("plan.reprice")(req, res, next)
      : next(),
  async (req, res) => {
  const dbId = (req as unknown as PortalRequest).merchantDbId;

  const locked = lockedTermIn(req.body);
  if (locked) {
    return err(
      res,
      `A tier's interval and trial are fixed once it exists (${locked}). Its price can be ` +
        `changed. Add a new tier to sell a different interval.`,
      422,
    );
  }

  const parsed = updateTierSchema.safeParse(req.body);
  if (!parsed.success) {
    return validationError(
      res,
      Object.fromEntries(
        Object.entries(parsed.error.flatten().fieldErrors).map(([k, v]) => [
          k,
          v?.[0] ?? "Invalid",
        ]),
      ),
    );
  }

  // Mainnet only; see lib/charge-floor.ts for why a dollar.
  if (parsed.data.amount !== undefined && belowChargeFloor(parsed.data.amount)) {
    const r = chargeFloorRefusal("tier", parsed.data.amount);
    return err(res, r.message, r.status, r.code, { details: r.details });
  }

  try {
    const plan = await prisma.plan.findFirst({
      where: {
        planId: req.params.id as string,
        ...portalScope(req),
        archived: false,
      },
      select: { id: true },
    });
    if (!plan) return err(res, "Plan not found", 404);

    const d = parsed.data;

    // A price change is validated against what the tier costs NOW, because the
    // current price is the ceiling: only descending is allowed, so there is no
    // separate original to remember.
    const existing = await prisma.planTier.findFirst({
      where: { id: req.params.tierId as string, planId: plan.id, archived: false },
      select: { amount: true, interval: true, name: true },
    });
    if (!existing) return err(res, "Tier not found", 404);
    const existingName = existing.name;

    let outcome = { listedChanged: false, repriced: 0, grandfathered: 0, repricedIds: [] as string[] };
    if (d.amount !== undefined) {
      const refusal = refusePriceChange(existing.amount, BigInt(d.amount));
      if (refusal) return validationError(res, { amount: refusal });
      if (!d.applies_to) {
        return validationError(res, {
          applies_to:
            "Say who this price applies to: \"new\" (only new subscribers; everyone already " +
            "subscribed keeps their price), \"existing\" (only current subscribers; the listed " +
            "price is unchanged), or \"everyone\".",
        });
      }
    }

    // One transaction: the tier's new price and the subscriptions moved or
    // pinned because of it must land together, or a crash between them leaves
    // people on a price the plan does not list.
    await prisma.$transaction(async (tx) => {
      const scope = d.applies_to as PriceScope | undefined;
      if (d.amount !== undefined && scope) {
        outcome = await applyPriceChange(tx, {
          planDbId: plan.id,
          isDefaultTier: false,
          oldAmount: existing.amount,
          interval: existing.interval,
          newAmount: BigInt(d.amount),
          scope,
        });
      }
      await tx.planTier.updateMany({
        where: { id: req.params.tierId as string, planId: plan.id, archived: false },
        data: {
          ...(d.name !== undefined ? { name: d.name } : {}),
          ...(d.features !== undefined
            ? { features: d.features as Prisma.InputJsonValue }
            : {}),
          // "existing" leaves the shopfront alone: current subscribers move, new
          // ones keep buying at the listed price.
          ...(d.amount !== undefined && outcome.listedChanged ? { amount: BigInt(d.amount) } : {}),
        },
      });
    });
    if (d.amount !== undefined) {
      console.log(
        `[portal/tier] ${req.params.tierId} price ${existing.amount} -> ${d.amount} (${d.applies_to}); ` +
          `listed=${outcome.listedChanged} repriced=${outcome.repriced} grandfathered=${outcome.grandfathered}`
      );
      // Detached, after the commit: the price is changed either way, and a
      // creator should not wait on a mail provider to learn that it worked.
      void sendPriceChangeNotices({
        planDbId: plan.id,
        tierName: existingName,
        oldAmount: existing.amount,
        newAmount: BigInt(d.amount),
        interval: existing.interval,
        repricedIds: outcome.repricedIds,
      });
    }

    const tier = await prisma.planTier.findUnique({
      where: { id: req.params.tierId as string },
    });
    return ok(res, {
      id: tier!.id,
      name: tier!.name,
      amount: Number(tier!.amount),
      interval: tier!.interval,
      trial_days: tier!.trialDays,
      features: tier!.features ?? null,
      // Present only on a price change: a creator cutting a price wants to know
      // it reached the people already paying, not just the listing.
      ...(d.amount !== undefined
        ? {
            applies_to: d.applies_to,
            listed_price_changed: outcome.listedChanged,
            repriced_subscriptions: outcome.repriced,
            grandfathered_subscriptions: outcome.grandfathered,
          }
        : {}),
    });
  } catch (e) {
    return serverError(res, "portal/plans tiers PATCH", e, "We couldn't save that change.");
  }
});

// The DEFAULT tier is the plan's own terms — there is no PlanTier row behind it,
// so it is edited here rather than through /tiers/:tierId. Same contract as a
// tier: name and feature copy are presentation and editable, and the price can be
// changed — see refusePriceChange, which allows a raise and handles the
// re-authorization it causes. Interval and trial are what LOCKED_TIER_TERMS
// actually fixes.
//
// The name and features live on plan.metadata (defaultTierName / defaultFeatures,
// which is where the checkout reads them from); the trial is a real plan column.
portalRouter.patch(
  "/plans/:id/default-tier",
  (req, res, next) =>
    req.body && typeof req.body === "object" && "amount" in req.body
      ? requireStepUp("plan.reprice")(req, res, next)
      : next(),
  async (req, res) => {
  const dbId = (req as unknown as PortalRequest).merchantDbId;

  const locked = lockedTermIn(req.body);
  if (locked) {
    return err(
      res,
      `The default tier's interval and trial are the plan's own terms and are fixed (${locked}). ` +
        `Its price can be changed. Add a tier to sell a different interval.`,
      422,
    );
  }

  const parsed = updateTierSchema.safeParse(req.body);
  if (!parsed.success) {
    return validationError(
      res,
      Object.fromEntries(
        Object.entries(parsed.error.flatten().fieldErrors).map(([k, v]) => [
          k,
          v?.[0] ?? "Invalid",
        ]),
      ),
    );
  }

  // Mainnet only; see lib/charge-floor.ts for why a dollar.
  if (parsed.data.amount !== undefined && belowChargeFloor(parsed.data.amount)) {
    const r = chargeFloorRefusal("tier", parsed.data.amount);
    return err(res, r.message, r.status, r.code, { details: r.details });
  }

  try {
    const plan = await prisma.plan.findFirst({
      where: {
        planId: req.params.id as string,
        ...portalScope(req),
        archived: false,
      },
      select: {
        id: true,
        metadata: true,
        amount: true,
        interval: true,
        // Needed to tell a default-tier subscriber from a tier one: membership
        // is by exclusion, not by matching the listed price.
        tiers: { where: { archived: false }, select: { amount: true, interval: true } },
      },
    });
    if (!plan) return err(res, "Plan not found", 404);

    const d = parsed.data;
    if (d.amount !== undefined) {
      const refusal = refusePriceChange(plan.amount, BigInt(d.amount));
      if (refusal) return validationError(res, { amount: refusal });
      if (!d.applies_to) {
        return validationError(res, {
          applies_to:
            "Say who this price applies to: \"new\" (only new subscribers; everyone already " +
            "subscribed keeps their price), \"existing\" (only current subscribers; the listed " +
            "price is unchanged), or \"everyone\".",
        });
      }
    }

    // Merge, don't replace: metadata carries keys this route knows nothing about.
    const metadata = {
      ...((plan.metadata as Record<string, unknown> | null) ?? {}),
      ...(d.name !== undefined ? { defaultTierName: d.name } : {}),
      ...(d.features !== undefined ? { defaultFeatures: d.features } : {}),
    };

    let outcome = { listedChanged: false, repriced: 0, grandfathered: 0, repricedIds: [] as string[] };
    let updated!: Awaited<ReturnType<typeof prisma.plan.update>>;
    await prisma.$transaction(async (tx) => {
      const scope = d.applies_to as PriceScope | undefined;
      if (d.amount !== undefined && scope) {
        // The default tier is where scope actually bites: its subscribers store
        // no amount and inherit plan.amount, so "new" has to pin them to today's
        // price BEFORE the listing moves, or grandfathering silently reprices
        // everyone. applyPriceChange owns that ordering.
        outcome = await applyPriceChange(tx, {
          planDbId: plan.id,
          isDefaultTier: true,
          oldAmount: plan.amount,
          interval: plan.interval,
          newAmount: BigInt(d.amount),
          scope,
          namedTiers: plan.tiers,
        });
      }
      updated = await tx.plan.update({
        where: { id: plan.id },
        data: {
          metadata: metadata as Prisma.InputJsonValue,
          ...(d.amount !== undefined && outcome.listedChanged ? { amount: BigInt(d.amount) } : {}),
        },
      });
    });
    if (d.amount !== undefined) {
      console.log(
        `[portal/default-tier] plan ${plan.id} price ${plan.amount} -> ${d.amount} (${d.applies_to}); ` +
          `listed=${outcome.listedChanged} repriced=${outcome.repriced} grandfathered=${outcome.grandfathered}`
      );
      void sendPriceChangeNotices({
        planDbId: plan.id,
        tierName: null,
        oldAmount: plan.amount,
        newAmount: BigInt(d.amount),
        interval: plan.interval,
        repricedIds: outcome.repricedIds,
      });
    }

    const meta = planMeta(updated.metadata);
    return ok(res, {
      id: "default",
      name: meta?.defaultTierName ?? updated.name,
      amount: Number(updated.amount),
      interval: updated.interval,
      trial_days: updated.trialDays,
      features: meta?.defaultFeatures ?? null,
    });
  } catch (e) {
    return serverError(res, "portal/plans default-tier PATCH", e, "We couldn't save that change.");
  }
});

// Archive a tier (append-only model: tiers aren't edited, only retired). Existing
// subscriptions snapshot their terms, so archiving never changes a live sub.
portalRouter.delete(
  "/plans/:id/tiers/:tierId",
  requireStepUp("tier.delete"),
  async (req, res) => {
    const dbId = (req as unknown as PortalRequest).merchantDbId;
    try {
      const plan = await prisma.plan.findFirst({
        where: { planId: req.params.id as string, ...portalScope(req) },
        select: { id: true, recommendedTierId: true },
      });
      if (!plan) return err(res, "Plan not found", 404);
      const tierId = req.params.tierId as string;
      await prisma.planTier.updateMany({
        where: { id: tierId, planId: plan.id },
        data: { archived: true },
      });
      // Retiring the recommended tier must clear the badge too — otherwise the
      // plan points at an archived tier and checkout silently badges nothing.
      if (plan.recommendedTierId === tierId) {
        await prisma.plan.update({
          where: { id: plan.id },
          data: { recommendedTierId: null },
        });
      }
      return ok(res, {
        archived: true,
        recommended_cleared: plan.recommendedTierId === tierId,
      });
    } catch (e) {
      return serverError(res, "portal/plans tiers DELETE", e, "We couldn't archive that tier.");
    }
  },
);

// ─── Payment Links ────────────────────────────────────────────────────────────
// Reusable, shareable checkout URLs (Stripe Payment Link model). Each visit
// mints a fresh checkout session; the link itself carries no subscriber.

/**
 * The shareable URL for a payment link.
 *
 * NEXT_PUBLIC_APP_URL IS PER DEPLOYMENT, AND SILENTLY SO. A sandbox service
 * carrying the live domain builds sandbox links that open the LIVE frontend,
 * which asks the LIVE API for a link id it has never heard of — and the page
 * says "link unavailable", naming nothing. That is a config fault that looks
 * like a broken feature, so the boot log states which host links will carry
 * (see index.ts) and GET /config reports it, which makes diffing the two
 * deployments a single request each.
 */
function paymentLinkUrl(linkId: string): string {
  const appUrl = appOrigin();
  return `${appUrl.replace(/\/+$/, "")}/pay/${linkId}`;
}

portalRouter.get("/payment-links", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  try {
    const links = await prisma.paymentLink.findMany({
      where: { ...portalScope(req), active: true },
      include: {
        plan: {
          select: {
            name: true,
            planId: true,
            amount: true,
            currency: true,
            interval: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    return ok(res, {
      data: links.map((l) => ({
        id: l.linkId,
        url: paymentLinkUrl(l.linkId),
        plan_id: l.plan.planId,
        plan_name: l.plan.name,
        amount: Number(l.plan.amount),
        currency: l.plan.currency,
        interval: l.plan.interval,
        test_mode: l.isTestMode,
        created_at: l.createdAt.toISOString(),
      })),
    });
  } catch (e) {
    return serverError(res, "portal/payment-links GET", e, "We couldn't load your payment links.");
  }
});

const createPaymentLinkSchema = z.object({
  plan_id: z.string(),
  success_url: z.string().url().optional(),
  cancel_url: z.string().url().optional(),
});

portalRouter.post("/payment-links", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  const parsed = createPaymentLinkSchema.safeParse(req.body);
  if (!parsed.success) {
    return validationError(
      res,
      Object.fromEntries(
        Object.entries(parsed.error.flatten().fieldErrors).map(([k, v]) => [
          k,
          v?.[0] ?? "Invalid",
        ]),
      ),
    );
  }
  const { plan_id, success_url, cancel_url } = parsed.data;

  try {
    const plan = await prisma.plan.findFirst({
      where: { planId: plan_id, ...portalScope(req), archived: false },
    });
    if (!plan) return err(res, "Plan not found", 404, "not_found");

    // One active link per plan — reuse it so the shareable URL stays stable
    const existing = await prisma.paymentLink.findFirst({
      where: { ...portalScope(req), planId: plan.id, active: true },
    });
    if (existing) {
      return ok(res, {
        id: existing.linkId,
        url: paymentLinkUrl(existing.linkId),
        reused: true,
      });
    }

    const link = await prisma.paymentLink.create({
      data: {
        linkId: ids.paymentLink(),
        merchantId: dbId,
        planId: plan.id,
        successUrl: success_url ?? null,
        cancelUrl: cancel_url ?? null,
        isTestMode: portalScope(req).isTestMode,
      },
    });

    return created(res, { id: link.linkId, url: paymentLinkUrl(link.linkId) });
  } catch (e) {
    return serverError(res, "portal/payment-links POST", e, "We couldn't create that payment link.");
  }
});

portalRouter.delete("/payment-links/:id", async (req, res) => {
  const dbId = (req as unknown as PortalRequest).merchantDbId;
  try {
    const count = await prisma.paymentLink.updateMany({
      where: {
        linkId: req.params.id as string,
        merchantId: dbId,
        active: true,
      },
      data: { active: false },
    });
    if (count.count === 0) return err(res, "Payment link not found", 404);
    return ok(res, { success: true });
  } catch (e) {
    return serverError(res, "portal/payment-links DELETE", e, "We couldn't deactivate that payment link.");
  }
});

// ─── GET /portal/subscriptions ────────────────────────────────────────────────

// ─── GET /portal/rail ─────────────────────────────────────────────────────────
//
// The rail's own screen. Everything else in this portal is built on hosted
// subscriptions — the dashboard's revenue reads Payment rows, which a rail charge
// never creates — so a creator on the rail saw an empty account while their money
// settled. This is the one place that reads Mandate and Charge.
//
// It also answers "do I even have the rail?", which nothing surfaced before: the
// entitlement is granted by an operator, and a developer had no way to see it
// except by calling the API and reading a 403.
portalRouter.get("/rail", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  try {
    const merchant = await withRetry(() =>
      prisma.merchant.findUnique({
        where: { id: dbId },
        select: {
          externalRailEnabled: true,
          walletAddress: true,
          railRequestedAt: true,
          /// So the page can tell "ask for the rail" from "go live first".
          /// Granting the rail is refused for an account that is not live, so
          /// offering the rail request to one is offering a dead end.
          isLive: true,
        },
      }),
    );
    if (!merchant) return err(res, "Merchant not found", 404, "not_found");

    // Not enabled is a normal answer, not an error — the page explains how to get
    // it. Skip the queries entirely rather than returning empty lists that read
    // like "you have no activity".
    /**
     * On testnet the rail is open to everyone, so the column is not consulted.
     * A developer evaluating the product should not be told to contact support
     * to try the thing they came to try, and nothing on Sepolia is worth
     * gating.
     */
    const railEnabled = !isMainnet() || merchant.externalRailEnabled;
    if (!railEnabled) {
      return ok(res, {
        data: {
          enabled: false,
          requestedAt: merchant.railRequestedAt?.toISOString() ?? null,
          isLive: merchant.isLive,
          payoutWallet: merchant.walletAddress,
          mandates: [],
          charges: [],
          totals: {
            collected: 0,
            pendingCount: 0,
            failedCount: 0,
            activeMandates: 0,
            chargeCount: 0,
          },
        },
      });
    }

    const [
      mandates,
      charges,
      collected,
      pendingCount,
      failedCount,
      activeMandates,
      chargeCount,
    ] = await Promise.all([
      prisma.mandate.findMany({
        where: { ...portalScope(req) },
        orderBy: { createdAt: "desc" },
        take: 50,
        select: {
          mandateId: true,
          externalRef: true,
          email: true,
          walletAddress: true,
          maxAmount: true,
          interval: true,
          status: true,
          isTestMode: true,
          expiresAt: true,
          authorizedAt: true,
          revokedAt: true,
          createdAt: true,
          // For the current period's window — see the drawn-this-period block
          // below. `id` is the FK charges carry; `mandateId` is the public one.
          id: true,
          periodDuration: true,
          _count: { select: { charges: true } },
        },
      }),
      prisma.charge.findMany({
        where: { ...portalScope(req) },
        orderBy: { createdAt: "desc" },
        take: 50,
        select: {
          chargeId: true,
          amount: true,
          currency: true,
          status: true,
          description: true,
          chain: true,
          txHash: true,
          createdAt: true,
          settledAt: true,
          failureReason: true,
          isTestMode: true,
          mandate: { select: { mandateId: true, externalRef: true } },
        },
      }),
      // Gross collected. The creator's share is this less the platform fee, which
      // is taken on the source chain before the bridge — so this is what the payers
      // were charged, not what landed on Arc.
      prisma.charge.aggregate({
        where: { ...portalScope(req), status: "succeeded" },
        _sum: { amount: true },
      }),
      prisma.charge.count({ where: { ...portalScope(req), status: "pending" } }),
      prisma.charge.count({ where: { ...portalScope(req), status: "failed" } }),
      prisma.mandate.count({ where: { ...portalScope(req), status: "active" } }),
      prisma.charge.count({ where: { ...portalScope(req) } }),
    ]);

    /**
     * What each mandate has drawn in its CURRENT period.
     *
     * Every mandate has its own window — periodStart is anchored to the
     * moment that subscriber authorized, not to a shared calendar — so this
     * cannot be one aggregate with one `since`. The obvious shape is
     * periodCommitted() per mandate, which is what the charge path does, and
     * that is N round trips for a list of 50 on a pooled connection.
     *
     * So: one query from the EARLIEST window start across the page, then each
     * mandate sums only the charges inside its own. Same arithmetic as
     * periodCommitted — pending and succeeded both count, because a pending
     * charge has already reserved its share of the ceiling — just done once.
     */
    const now = new Date();
    const windows = new Map(mandates.map((m) => [m.id, mandatePeriodStart(m, now)]));
    const drawn = new Map<string, bigint>();
    if (windows.size > 0) {
      const earliest = new Date(Math.min(...[...windows.values()].map((d) => d.getTime())));
      const rows = await prisma.charge.findMany({
        where: {
          mandateId: { in: [...windows.keys()] },
          status: { in: ["pending", "succeeded"] },
          createdAt: { gte: earliest },
        },
        select: { mandateId: true, amount: true, createdAt: true },
      });
      for (const r of rows) {
        const from = windows.get(r.mandateId);
        if (!from || r.createdAt < from) continue;   // belongs to an earlier period
        drawn.set(r.mandateId, (drawn.get(r.mandateId) ?? 0n) + r.amount);
      }
    }

    return ok(res, {
      data: {
        enabled: true,
        payoutWallet: merchant.walletAddress,
        totals: {
          collected: Number(collected._sum.amount ?? 0n),
          pendingCount,
          failedCount,
          activeMandates,
          chargeCount,
        },
        mandates: mandates.map((m) => ({
          id: m.mandateId,
          // What the ceiling has already been drawn down by, this period.
          // Present so the table can show headroom rather than a limit with
          // no indication of how much of it is left.
          drawnThisPeriod: Number(drawn.get(m.id) ?? 0n),
          externalRef: m.externalRef,
          email: m.email,
          walletAddress: m.walletAddress,
          maxAmount: Number(m.maxAmount),
          interval: m.interval,
          status: m.status,
          isTestMode: m.isTestMode,
          chargeCount: m._count.charges,
          expiresAt: m.expiresAt.toISOString(),
          authorizedAt: m.authorizedAt?.toISOString() ?? null,
          revokedAt: m.revokedAt?.toISOString() ?? null,
          createdAt: m.createdAt.toISOString(),
        })),
        charges: charges.map((c) => ({
          id: c.chargeId,
          mandateId: c.mandate.mandateId,
          externalRef: c.mandate.externalRef,
          amount: Number(c.amount),
          currency: c.currency,
          status: c.status,
          description: c.description,
          // Where the money came FROM. It always settles on Arc, which is why the
          // hash and the chain name disagree — see the note on the page.
          sourceChain: c.chain,
          txHash: c.txHash,
          failureReason: c.failureReason,
          isTestMode: c.isTestMode,
          createdAt: c.createdAt.toISOString(),
          settledAt: c.settledAt?.toISOString() ?? null,
        })),
      },
    });
  } catch (e) {
    return serverError(res, "portal/rail", e, "We couldn't load your rail activity.");
  }
});

// ─── POST /portal/rail/request ────────────────────────────────────────────────
//
// A creator asking for the rail. It grants nothing — the entitlement stays an
// operator decision, because a switch anyone can flip makes the gate decorative
// and this is the one surface where an API key alone moves money. What it fixes
// is that there was no way to ASK: the screen said "get in touch" and left the
// creator to find a human, and left us with no queue.
//
// Idempotent. A second click is a person wondering whether the first worked, not
// a new request, and re-sending mail for it would train us to ignore the mail.
portalRouter.post("/rail/request", requireStepUp("rail.request"), async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  try {
    const merchant = await withRetry(() =>
      prisma.merchant.findUnique({
        where: { id: dbId },
        select: {
          merchantId: true, name: true, email: true, walletAddress: true,
          externalRailEnabled: true, railRequestedAt: true,
          _count: { select: { plans: true, subscriptions: true } },
        },
      })
    );
    if (!merchant) return err(res, "Merchant not found", 404, "not_found");
    // Already on, or on testnet where there is nothing to ask for.
    if (!isMainnet() || merchant.externalRailEnabled) {
      return ok(res, { data: { enabled: true, requestedAt: merchant.railRequestedAt?.toISOString() ?? null } });
    }
    if (merchant.railRequestedAt) {
      return ok(res, { data: { enabled: false, requestedAt: merchant.railRequestedAt.toISOString() } });
    }

    const requestedAt = new Date();
    await withRetry(() =>
      prisma.merchant.update({ where: { id: dbId }, data: { railRequestedAt: requestedAt } })
    );

    // The timestamp is the record; the email is the notification. Send it after
    // the write and never let it fail the request — a creator who clicked and saw
    // an error would click again, and the mail is the least durable half.
    // Every operator, so an approval cannot sit unseen because one is away.
    const recipients = adminNotificationRecipients();
    if (recipients.length === 0) {
      console.warn(`[portal/rail/request] ${merchant.merchantId} requested the rail but no PLATFORM_ADMIN_EMAILS or SUPPORT_EMAIL is set — no mail sent`);
    } else {
      await queueEmail({
        to: recipients.join(", "),
        subject: `Rail access requested — ${merchant.name}`,
        html: railAccessRequestEmailHtml({
          merchantName: merchant.name,
          merchantEmail: merchant.email,
          merchantPublicId: merchant.merchantId,
          payoutWallet: merchant.walletAddress,
          planCount: merchant._count.plans,
          subscriptionCount: merchant._count.subscriptions,
          requestedAt,
        }),
        text:
          `${merchant.name} <${merchant.email}> (${merchant.merchantId}) requested the external payment rail. ` +
          `Payout wallet: ${merchant.walletAddress ?? "NOT LINKED"}. ` +
          `Grant with: pnpm tsx scripts/external-rail.ts ${merchant.email} --on --write`,
      }).catch((e) => console.error("[portal/rail/request] notification failed:", e));
    }

    console.log(`[portal/rail/request] ${merchant.merchantId} (${merchant.email}) requested the rail`);
    return ok(res, { data: { enabled: false, requestedAt: requestedAt.toISOString() } });
  } catch (e) {
    return serverError(res, "portal/rail/request", e, "We couldn't send your request.");
  }
});

/**
 * POST /portal/live/request — ask for the account to be switched on for live.
 *
 * This route did not exist, and nothing else set `isLive` either. A creator on
 * the live console who enrolled an authenticator and entered a correct code was
 * told "this account is not activated for live mode yet" with nowhere to go,
 * because the only activation path was editing the database by hand.
 *
 * Shaped exactly like /rail/request: record the ask, mail every operator, and
 * leave the decision to a person. Going live is the larger of the two decisions
 * — it is the one that lets an account take real money — so it gets no weaker a
 * process, not a self-serve toggle.
 *
 * NOT step-up guarded, deliberately, unlike rail.request. Asking to be let in
 * hands over nothing and moves nothing, and requiring an authenticator to ASK
 * would recreate the dead end one step earlier: an account with no authenticator
 * could not request the thing it needs an authenticator for. Enrolment is still
 * required to act once granted — that is where the gate belongs.
 */
portalRouter.post("/live/request", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  try {
    const merchant = await withRetry(() =>
      prisma.merchant.findUnique({
        where: { id: dbId },
        select: {
          merchantId: true, name: true, email: true, walletAddress: true,
          isLive: true, liveRequestedAt: true, totpConfirmedAt: true,
          _count: { select: { plans: true, subscriptions: true } },
        },
      })
    );
    if (!merchant) return err(res, "Merchant not found", 404, "not_found");
    // Already live, or on the sandbox where there is nothing to ask for.
    if (!isMainnet() || merchant.isLive) {
      return ok(res, { data: { live: true, requestedAt: merchant.liveRequestedAt?.toISOString() ?? null } });
    }
    // Going live on the live deployment IS business verification: an account
    // whose company identity verified is activated now; one that has not
    // verified is sent to do it. Nothing waits in a manual queue any more.
    if (await activateLiveFromKyb(dbId)) {
      return ok(res, { data: { live: true, requestedAt: new Date().toISOString() } });
    }
    return err(
      res,
      "Verify your business with Concordium to go live.",
      409,
      "kyb_required",
    );
  } catch (e) {
    return serverError(res, "portal/live/request", e, "We couldn't send your request.");
  }
});

/**
 * GET /portal/admin/live — who is waiting to be switched on for live mode.
 *
 * The queue that was missing. POST /portal/live/request recorded the ask and
 * mailed the operators, and then there was nowhere to see it: a creator clicked
 * the button, the row was written, and the admin screen showed only the rail.
 *
 * Shaped like /admin/rail, and read by the same screen, because an operator
 * deciding these needs both in front of them: the rail grant refuses an account
 * that is not live, so the order matters and a single list makes it visible.
 */
portalRouter.get("/admin/live", async (req, res) => {
  if (!(await isAdminRequest(req))) return err(res, "Not found", 404, "not_found");
  try {
    const [waiting, holders] = await Promise.all([
      prisma.merchant.findMany({
        where: { isLive: false, NOT: { liveRequestedAt: null } },
        orderBy: { liveRequestedAt: "asc" },
        select: {
          merchantId: true, name: true, email: true, walletAddress: true,
          liveRequestedAt: true, createdAt: true, totpConfirmedAt: true,
          _count: { select: { plans: true, subscriptions: true } },
        },
      }),
      prisma.merchant.findMany({
        where: { isLive: true },
        orderBy: { liveGrantedAt: "desc" },
        select: {
          merchantId: true, name: true, email: true,
          liveGrantedAt: true, liveGrantedBy: true, externalRailEnabled: true,
        },
      }),
    ]);
    return ok(res, {
      data: {
        waiting: waiting.map((m) => ({
          merchant_id: m.merchantId,
          name: m.name,
          email: m.email,
          payout_wallet: m.walletAddress,
          requested_at: m.liveRequestedAt?.toISOString() ?? null,
          created_at: m.createdAt.toISOString(),
          plans: m._count.plans,
          subscriptions: m._count.subscriptions,
          /// Shown because activating an account that cannot prove itself is
          /// activating one that cannot then issue the key it came for.
          totp_enrolled: Boolean(m.totpConfirmedAt),
        })),
        holders: holders.map((m) => ({
          merchant_id: m.merchantId,
          name: m.name,
          email: m.email,
          granted_at: m.liveGrantedAt?.toISOString() ?? null,
          granted_by: m.liveGrantedBy,
          has_rail: m.externalRailEnabled,
        })),
      },
    });
  } catch (e) {
    return serverError(res, "portal/admin/live", e, "We couldn't read the live queue.");
  }
});

const liveDecisionSchema = z.object({
  live: z.boolean(),
  reason: z.string().trim().min(3).max(500).optional(),
});

/**
 * POST /portal/admin/live/:merchantId — switch an account on for live mode.
 *
 * The missing half. isLive was read in three places and written in none, so
 * every activation was a hand-edited database row with no record of who did it
 * — which is the thing the rail's grantedBy/grantedAt columns exist to avoid,
 * for a smaller decision.
 *
 * Shaped like /admin/rail: 404 before the step-up prompt so a non-admin is
 * never asked for a code for a screen they cannot see, and the grant history is
 * kept on a withdrawal too, because who decided and when is the record of the
 * decision rather than a description of today's state.
 */
portalRouter.post(
  "/admin/live/:merchantId",
  async (req, res, next) => ((await isAdminRequest(req)) ? next() : err(res, "Not found", 404, "not_found")),
  requireStepUp("live.grant"),
  async (req, res) => {
    const parsed = liveDecisionSchema.safeParse(req.body);
    if (!parsed.success) {
      return validationError(
        res,
        Object.fromEntries(
          Object.entries(parsed.error.flatten().fieldErrors).map(([k, v]) => [k, v?.[0] ?? "Invalid"])
        )
      );
    }
    const { live } = parsed.data;
    try {
      const actor = await sessionEmail(req);
      const target = await prisma.merchant.findUnique({
        where: { merchantId: req.params.merchantId as string },
        select: { id: true, merchantId: true, name: true, email: true, isLive: true, totpConfirmedAt: true },
      });
      if (!target) return err(res, "Merchant not found", 404, "not_found");
      if (target.isLive === live) {
        return ok(res, { data: { merchant_id: target.merchantId, live } });
      }

      await prisma.merchant.update({
        where: { id: target.id },
        data: {
          isLive: live,
          ...(live ? { liveGrantedBy: actor, liveGrantedAt: new Date() } : {}),
        },
      });
      console.log(
        `[admin/live] ${actor} ${live ? "activated" : "deactivated"} live mode for ` +
          `${target.merchantId} (${target.email})`
      );
      return ok(res, { data: { merchant_id: target.merchantId, live } });
    } catch (e) {
      return serverError(res, "portal/admin/live", e, "We couldn't change that account.");
    }
  }
);

// ─── Operator: the payment rail queue ─────────────────────────────────────────
//
// Visible only to PLATFORM_ADMIN_EMAILS. Reading the queue needs no step-up —
// deciding does. A code per decision rather than per session, because one code
// unlocking a batch of approvals turns five judgements into one click.
/**
 * Platform account balances, for operators only.
 *
 * 404 rather than 403 for a non-admin, matching /admin/rail: the route does
 * not announce that it exists. These are the platform's own addresses and
 * their balances say how much runway settlement has — not something a
 * merchant should be able to probe.
 */
portalRouter.get("/admin/treasury", async (req, res) => {
  if (!(await isAdminRequest(req))) return err(res, "Not found", 404, "not_found");
  /**
   * Live only. On testnet these accounts hold Sepolia ETH and test USDC, so
   * the numbers mean nothing and a screen that reports them invites reading
   * mainnet runway off the wrong deployment.
   */
  if (!isMainnet()) {
    return err(
      res,
      "Platform balances are a mainnet concern. Open the live dashboard.",
      409,
      "live_only"
    );
  }
  try {
    const rows = await readTreasury();
    return ok(res, {
      data: {
        rows,
        /// So the screen can say which network it is describing without
        /// guessing from the chain names.
        mode: isMainnet() ? "live" : "test",
        gasFloorUsdc: process.env.SETTLEMENT_GAS_FLOOR_USDC ?? "0.10",
      },
    });
  } catch (e) {
    return serverError(res, "portal/admin/treasury", e, "We couldn't read the platform balances.");
  }
});

portalRouter.get("/admin/rail", async (req, res) => {
  if (!(await isAdminRequest(req))) return err(res, "Not found", 404, "not_found");
  /**
   * Live only, so the testnet queue does not get worked.
   *
   * externalRailEnabled is one column on a shared database. Granting it to
   * someone who asked while testing granted it on mainnet too — an
   * entitlement over real payers, handed out to unblock a Sepolia experiment.
   * Testnet no longer gates the rail at all, so there is nothing to approve
   * there, and this screen only ever shows live requests.
   */
  if (!isMainnet()) {
    return err(
      res,
      "Rail access is unrestricted on testnet — there is nothing to approve. Open the live dashboard.",
      409,
      "live_only"
    );
  }
  try {
    const [waiting, holders] = await Promise.all([
      prisma.merchant.findMany({
        where: { externalRailEnabled: false, NOT: { railRequestedAt: null } },
        orderBy: { railRequestedAt: "asc" },
        select: {
          merchantId: true, name: true, email: true, walletAddress: true,
          railRequestedAt: true, createdAt: true, isLive: true,
          _count: { select: { plans: true, subscriptions: true } },
        },
      }),
      prisma.merchant.findMany({
        where: { externalRailEnabled: true },
        orderBy: { railGrantedAt: "desc" },
        select: {
          merchantId: true, name: true, email: true, walletAddress: true,
          railGrantedAt: true, railGrantedBy: true,
          _count: { select: { mandates: true, charges: true } },
        },
      }),
    ]);

    return ok(res, {
      data: {
        // The facts a decision turns on, in the row. A reviewer clicking Grant
        // with nothing but a name is rubber-stamping.
        waiting: waiting.map((m) => ({
          merchant_id: m.merchantId,
          name: m.name,
          email: m.email,
          // Granting an account that cannot be paid only moves the failure
          // later, to a charge that dies after the payer has already signed.
          payout_wallet: m.walletAddress,
          requested_at: m.railRequestedAt?.toISOString() ?? null,
          account_age_days: Math.floor((Date.now() - m.createdAt.getTime()) / 86_400_000),
          plans: m._count.plans,
          subscriptions: m._count.subscriptions,
          // Granting the rail activates live mode with it when the account is
          // not live yet, which is the larger half of the decision. The
          // operator is shown this so the confirmation can say so in words
          // instead of the activation being discovered afterwards.
          is_live: m.isLive,
        })),
        holders: holders.map((m) => ({
          merchant_id: m.merchantId,
          name: m.name,
          email: m.email,
          payout_wallet: m.walletAddress,
          granted_at: m.railGrantedAt?.toISOString() ?? null,
          granted_by: m.railGrantedBy,
          mandates: m._count.mandates,
          charges: m._count.charges,
        })),
      },
    });
  } catch (e) {
    return serverError(res, "portal/admin/rail", e, "We couldn't load the rail queue.");
  }
});

// ─── Operator: grant or withdraw the rail ─────────────────────────────────────
const railDecisionSchema = z
  .object({
    enabled: z.boolean(),
    // Required to withdraw, and sent to the merchant verbatim. A capability
    // taken away without a stated reason cannot be appealed, only resented.
    reason: z.string().trim().min(3).max(300).optional(),
  })
  .refine((d) => d.enabled || !!d.reason, {
    message: "A reason is required to withdraw access — the merchant is told it.",
    path: ["reason"],
  });

portalRouter.post(
  "/admin/rail/:merchantId",
  // 404 before the step-up prompt, so a non-admin is never asked for a code for
  // a screen they cannot see. Asking first would confirm the route exists.
  async (req, res, next) => ((await isAdminRequest(req)) ? next() : err(res, "Not found", 404, "not_found")),
  requireStepUp("rail.grant"),
  async (req, res) => {
    const parsed = railDecisionSchema.safeParse(req.body);
    if (!parsed.success) {
      return validationError(
        res,
        Object.fromEntries(
          Object.entries(parsed.error.flatten().fieldErrors).map(([k, v]) => [k, v?.[0] ?? "Invalid"])
        )
      );
    }
    const { enabled, reason } = parsed.data;

    try {
      const actor = await sessionEmail(req);
      const target = await prisma.merchant.findUnique({
        where: { merchantId: req.params.merchantId as string },
        select: {
          id: true, merchantId: true, name: true, email: true,
          walletAddress: true, externalRailEnabled: true, isLive: true,
          _count: { select: { mandates: { where: { status: "active" } } } },
        },
      });
      if (!target) return err(res, "Merchant not found", 404, "not_found");
      if (target.externalRailEnabled === enabled) {
        return ok(res, { data: { merchant_id: target.merchantId, enabled } });
      }

      /**
       * The rail is useless to an account that is not live, so do not pretend
       * to grant it.
       *
       * These are two columns and were two unrelated decisions: isLive says an
       * account may take real money at all, externalRailEnabled says it may
       * additionally ask payers for a standing claim. But every rail endpoint
       * goes through verifyApiKey, a live deployment accepts only live_ keys,
       * and a live_ key cannot be ISSUED to an account that is not live. So a
       * rail grant without activation produces an account that has been told
       * yes and can do nothing — which is exactly what happened: a creator was
       * granted the rail, went to issue the key it needs, and was refused with
       * "this account is not activated for live mode yet".
       *
       * This USED TO REFUSE, on the reasoning that activating is the larger
       * decision and should not be a side effect of the smaller one. The
       * principle was right and the mechanism was wrong: it made the creator
       * ask twice, in order, waiting on an operator each time — Settings for
       * live, wait, rail page, wait — and the rail page had to carry a "go live
       * first" sign to explain a queue the creator could not see.
       *
       * Deliberateness belongs in the CONFIRMATION, not in a second round
       * trip. Granting the rail now activates live mode with it, the admin
       * confirm names that in words before the operator agrees, and the log
       * records both halves. One decision, made once, with the larger half
       * stated out loud.
       *
       * Still never silent on the way DOWN: withdrawing the rail leaves isLive
       * alone. The account keeps the hosted path it may have had all along, and
       * taking that away is its own decision on /admin/live.
       */
      const alsoActivatesLive = enabled && isMainnet() && !target.isLive;

      await prisma.merchant.update({
        where: { id: target.id },
        data: {
          externalRailEnabled: enabled,
          ...(alsoActivatesLive ? { isLive: true } : {}),
          // Kept on a withdrawal too: the record of who granted it, and when, is
          // the history of the decision, not a description of today's state.
          ...(enabled
            ? { railGrantedBy: actor, railGrantedAt: new Date() }
            : { railWithdrawnAt: new Date(), railWithdrawnReason: reason }),
        },
      });
      console.log(
        `[admin/rail] ${actor} ${enabled ? "granted" : "withdrew"} the rail for ` +
          `${target.merchantId} (${target.email})` +
          (alsoActivatesLive ? " — and activated it for live mode in the same decision" : "")
      );

      if (!enabled) {
        // A withdrawal owes the merchant three things: that it happened, why,
        // and how to contest it. Discovering it from a 403 in their own logs
        // gives them only the first.
        void queueEmail({
          to: target.email,
          subject: "Your Sweep Console payment rail access has been withdrawn",
          html: railAccessWithdrawnEmailHtml({
            merchantName: target.name,
            reason: reason!,
            activeMandates: target._count.mandates,
          }),
          text:
            `Payment rail access has been withdrawn from your Sweep Console account. Reason: ${reason}. ` +
            `/v1/mandates and /v1/charges now answer 403 rail_not_enabled. Your customers' existing ` +
            `authorizations are NOT cancelled by this. Reply to this email to appeal.`,
        }).catch((e) => console.warn(`[admin/rail] could not email ${target.email}:`, e));
      }

      if (enabled) {
        // The request screen promised an email. Detached — the grant is written,
        // and an operator should not wait on a mail provider to see it land.
        void queueEmail({
          to: target.email,
          subject: "Your Sweep Console payment rail is live",
          html: railAccessGrantedEmailHtml({
            merchantName: target.name,
            hasPayoutWallet: !!target.walletAddress,
          }),
          text:
            `The payment rail is now enabled on your Sweep Console account. ` +
            `/v1/mandates and /v1/charges will stop answering 403 rail_not_enabled.` +
            (target.walletAddress
              ? ""
              : ` Link a payout wallet in Settings before your first charge.`),
        }).catch((e) => console.warn(`[admin/rail] could not email ${target.email}:`, e));
      }

      return ok(res, { data: { merchant_id: target.merchantId, enabled, by: actor } });
    } catch (e) {
      return serverError(res, "portal/admin/rail POST", e, "We couldn't save that change.");
    }
  }
);

// `?status=` picks a tab and `?page=` a page of it. `?summary=1` adds the count
// for every tab, since a page only ever holds part of the list.
portalRouter.get("/subscriptions", async (req, res) => {
  const take = pageSize(req, 50, 200);
  const status = typeof req.query.status === "string" ? req.query.status : null;
  const where = { ...portalScope(req), ...(status ? { status } : {}) };
  try {
    const total = await prisma.subscription.count({ where });
    const { page, pages, skip } = pageOf(req, take, total);
    const byStatus =
      req.query.summary === "1"
        ? await prisma.subscription.groupBy({
            by: ["status"],
            where: { ...portalScope(req) },
            _count: { _all: true },
          })
        : null;
    const subs = await prisma.subscription.findMany({
      where,
      include: {
        plan: { select: { name: true, amount: true } },
        renewalDelegations: { where: { status: "active" }, select: { periodAmount: true } },
      },
      orderBy: NEWEST_FIRST,
      skip,
      take,
    });
    return ok(res, {
      page,
      pages,
      total,
      ...(byStatus
        ? {
            counts: {
              ...Object.fromEntries(byStatus.map((g) => [g.status, g._count._all])),
              all: byStatus.reduce((n, g) => n + g._count._all, 0),
            },
          }
        : {}),
      data: subs.map((s) => {
        // Computed, not stored. A raised price can outgrow what a subscriber
        // authorized, and until they approve the new amount nothing is collected
        // — no payment fails, no dunning runs, the money simply never arrives.
        // Without surfacing it the creator's only clue is revenue that stopped.
        // One live grant covering the price is enough, since one chain can pay.
        const price = s.amount ?? s.plan.amount;
        const bestCap = s.renewalDelegations.reduce(
          (max, g) => (g.periodAmount > max ? g.periodAmount : max),
          0n
        );
        const live = ["active", "trialing", "past_due"].includes(s.status);
        return {
          id: s.subscriptionId,
          externalRef: s.externalRef,
          email: s.subscriberEmail ?? null,
          planName: s.plan.name,
          status: s.status,
          currentPeriodEnd: s.currentPeriodEnd.toISOString(),
          walletAddress: s.walletAddress,
          isTestMode: s.isTestMode,
          price: Number(price),
          needsReauthorization: live && s.renewalDelegations.length > 0 && bestCap < price,
        };
      }),
    });
  } catch (e) {
    return serverError(res, "portal/subscriptions", e, "We couldn't load your subscriptions.");
  }
});

// ─── GET /portal/payments ─────────────────────────────────────────────────────

/**
 * Payment history for the signed-in merchant.
 *
 * `?days=N` scopes to the last N days and `?limit=N` raises the row cap. Both
 * existed for the dashboard chart, which now asks /dashboard/chart; `days` stays
 * for a tab opened before that changed. `?page=` picks a page, and
 * `?summary=1` adds figures for ALL payments, not just that page.
 */
// ─── GET /portal/withdrawals ──────────────────────────────────────────────────
//
// Payouts out of a Circle-held payout wallet, for the dashboard's recent
// activity. Empty for a merchant on an external wallet: they move their own
// USDC and we never see it.
//
// THE EXPLORER LINK IS BUILT HERE, not in the browser. The deployment knows
// its network — portalAuth sets isTestMode = !isMainnet(), one mode per site —
// and explorerBase() reads the same ARC_NETWORK that picks the chain set. A
// client deriving it would be a second opinion about a fact the server already
// holds, and the receipt emails already take it from here.
portalRouter.get("/withdrawals", async (req, res) => {
  const limit = Number(req.query.limit);
  const take = Number.isFinite(limit)
    ? Math.min(Math.max(Math.trunc(limit), 1), 200)
    : 20;

  try {
    const rows = await withRetry(() =>
      prisma.walletWithdrawal.findMany({
        where: portalScope(req),
        orderBy: { createdAt: "desc" },
        take,
      })
    );

    return ok(res, {
      data: rows.map((w) => ({
        id: w.withdrawalId,
        amount: Number(w.amount),
        currency: w.currency,
        state: w.state,
        destination: w.destination,
        tx_hash: w.txHash,
        // Null rather than a dead link when there is no hash yet — and now
        // the right chain, because a withdrawal from Base has no Arc
        // transaction. Rows written before direct settlement carry no
        // chain and fall back to Arc, which is where they actually went.
        explorer_url: explorerTxUrl(w.txHash, w.chain ?? "arc"),
        test_mode: w.isTestMode,
        created_at: w.createdAt.toISOString(),
        confirmed_at: w.confirmedAt?.toISOString() ?? null,
      })),
    });
  } catch (e) {
    return serverError(res, "portal/withdrawals", e, "We couldn't load your withdrawals.");
  }
});

portalRouter.get("/payments", async (req, res) => {
  const days = Number(req.query.days);
  const scopedDays = Number.isFinite(days)
    ? Math.min(Math.max(Math.trunc(days), 1), 90)
    : null;
  const take = pageSize(req, 100, 2000);
  const where = {
    ...portalScope(req),
    // The refund path is retired, so its rows stop being surfaced here. They
    // stay in the table: 22 of them are real money that really went back.
    // Excluded at the source so "settled total" cannot quietly inflate.
    //
    // The refund TYPE only. The 13 original charges marked status "refunded"
    // still show, because that is what happened to them.
    type: { not: "refund" },
    ...(scopedDays ? { createdAt: { gte: new Date(Date.now() - scopedDays * 86_400_000) } } : {}),
  };

  try {
    const total = await prisma.payment.count({ where });
    const { page, pages, skip } = pageOf(req, take, total);
    const groups =
      req.query.summary === "1"
        ? await prisma.payment.groupBy({
            by: ["status", "type"],
            where,
            _count: { _all: true },
            _sum: { amount: true },
          })
        : null;
    const count = (match: (g: { status: string; type: string }) => boolean) =>
      (groups ?? []).filter(match).reduce((n, g) => n + g._count._all, 0);

    const payments = await prisma.payment.findMany({
      where,
      include: {
        subscription: { include: { plan: { select: { name: true } } } },
      },
      orderBy: NEWEST_FIRST,
      skip,
      take,
    });
    return ok(res, {
      page,
      pages,
      total,
      ...(groups
        ? {
            totals: {
              settled: Number(
                groups.reduce((n, g) => (g.status === "succeeded" ? n + (g._sum.amount ?? 0n) : n), 0n)
              ),
              renewals: count((g) => g.type === "renewal"),
              initial: count((g) => g.type === "initial"),
              failed: count((g) => g.status === "failed"),
            },
          }
        : {}),
      data: payments.map((p) => ({
        id: p.paymentId,
        amount: Number(p.amount),
        currency: p.currency,
        status: p.status,
        type: p.type,
        planName: p.subscription?.plan.name ?? null,
        txHash: p.txHash,
        // Built here for the same reason the withdrawal's is: the deployment
        // knows its network and the client should not have to re-derive it.
        // A hash exists on ONE chain, so a payment pulled on Base has no Arc
        // transaction to link to — and the 161 rows that say "arc" still do.
        explorerUrl: explorerTxUrl(p.txHash, p.chain),
        createdAt: p.createdAt.toISOString(),
      })),
    });
  } catch (e) {
    return serverError(res, "portal/payments", e, "We couldn't load your payments.");
  }
});

// ─── GET /portal/webhooks ─────────────────────────────────────────────────────

/**
 * Should Sweep email this merchant's RAIL payers a receipt for every charge?
 *
 * Off by default. On the rail the developer's app is the front door: they own
 * the customer relationship, they already receive charge.succeeded, and a
 * second receipt from noreply@sweepconsole.com arrives beside their own from a
 * domain the payer may not recognise.
 *
 * It does NOT control the authorization email, which is sent once when a
 * mandate goes live and carries the ceiling, the period and the link to stop
 * the charges. That one is a payer's record of a standing permission over
 * their own wallet, which is not a merchant setting.
 *
 * Hosted subscriptions are unaffected either way — a subscriber there checks
 * out and manages through Sweep, so a receipt comes from somewhere they have
 * already been.
 */
/**
 * Switch the dashboard between test and live.
 *
 * Re-issues the session cookie rather than writing a column, so two people on
 * one account can be in different modes and no portal request pays for an
 * extra read. The cookie is the only thing that changes.
 *
 * Live is refused unless the merchant is activated for it. Showing an empty
 * live dashboard to an account that cannot have live data reads as a bug, and
 * the honest answer is that there is nothing to switch to yet.
 */
portalRouter.post("/me/mode", async (req, res) => {
  /**
   * Mode is no longer a session setting, so this cannot switch anything.
   *
   * It answered by re-issuing the cookie until the deployment took over. A
   * session-set mode let someone sit on the live deployment in test mode,
   * which reads test rows from the shared database while every Circle call
   * uses the live key — their payout wallet then comes back 404.
   *
   * Kept rather than deleted so a browser running the previous build gets a
   * sentence it can show, instead of a 404 on an endpoint that used to work.
   */
  const testMode = portalScope(req).isTestMode;
  return err(
    res,
    `This deployment serves ${testMode ? "test" : "live"} mode. ` +
      `Switch by opening ${testMode ? LIVE_SITE_URL : SANDBOX_SITE_URL}.`,
    409,
    "mode_is_per_deployment"
  );
});

portalRouter.patch("/me/rail-receipts", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  const parsed = z.object({ enabled: z.boolean() }).safeParse(req.body);
  if (!parsed.success) return err(res, "Send { enabled: true | false }", 422);
  try {
    const updated = await prisma.merchant.update({
      where: { id: dbId },
      data: { railChargeReceipts: parsed.data.enabled },
      select: { railChargeReceipts: true },
    });
    console.log(
      `[portal/rail-receipts] ${dbId} set railChargeReceipts=${updated.railChargeReceipts}`
    );
    return ok(res, { data: updated });
  } catch (e) {
    return serverError(res, "portal/rail-receipts", e, "We couldn't save that preference.");
  }
});

portalRouter.get("/webhooks", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  try {
    const merchant = await prisma.merchant.findUnique({
      where: { id: dbId },
      select: { externalRailEnabled: true },
    });
    const railEnabled = !isMainnet() || (merchant?.externalRailEnabled ?? false);
    const endpoints = await prisma.webhookEndpoint.findMany({
      where: { ...portalScope(req), isActive: true },
      include: {
        _count: { select: { deliveries: true } },
        deliveries: { orderBy: { createdAt: "desc" }, take: 5 },
      },
      orderBy: { createdAt: "desc" },
    });
    return ok(res, {
      // Every event is listed, including ones this account cannot receive —
      // hiding the rail's four would leave a developer with no idea the
      // capability exists. `available` is what the form disables on; the refusal
      // that matters is server-side, on create.
      available_events: WEBHOOK_EVENTS.map((e) => ({
        id: e,
        description: WEBHOOK_EVENT_DESCRIPTIONS[e],
        group: eventGroup(e),
        available: railEnabled || eventGroup(e) !== "rail",
      })),
      rail_enabled: railEnabled,
      data: endpoints.map((ep) => ({
        id: ep.endpointId,
        url: ep.url,
        events: ep.events,
        deliveryCount: ep._count.deliveries,
        recentDeliveries: ep.deliveries.map((d) => ({
          id: d.eventId,
          eventType: d.eventType,
          status: d.status,
          createdAt: d.createdAt.toISOString(),
        })),
      })),
    });
  } catch (e) {
    return serverError(res, "portal/webhooks", e, "We couldn't load your webhooks.");
  }
});

// ─── Wallet routes ────────────────────────────────────────────────────────────
//
// External payout addresses (merchant path B) MUST be ownership-verified before
// any funds can be pushed to them: the server issues a nonce, the developer
// signs it with the wallet (personal_sign), and the server checks the signature
// before setting addressVerifiedAt. Changing an already-linked address
// additionally requires step-up auth (see lib/portal/stepup.ts).

const NONCE_TTL_MINUTES = 10;

function walletVerificationMessage(address: string, nonce: string): string {
  return (
    `SweepConsole payout wallet verification\n\n` +
    `Wallet: ${address}\n` +
    `Nonce: ${nonce}\n\n` +
    `Signing this message proves you control this wallet. ` +
    `It does not authorize any transaction or cost any gas.`
  );
}

// Step 1 — register the address and receive the message to sign.
// Setting the FIRST payout address is not a step-up action — there is nothing
// yet to redirect, and the merchant doing it is mid-onboarding. Changing an
// address that already receives money is, so the gate is conditional. This is
// the same line the old password prompt drew.
const stepUpForWalletChange = requireStepUp("wallet.change");

portalRouter.post(
  "/wallet/external",
  async (req, res, next) => {
    const dbId = (req as PortalRequest).merchantDbId;
    const merchant = await prisma.merchant.findUnique({
      where: { id: dbId },
      select: WALLET_SELECT,
    });
    /**
     * Step up when there is a wallet IN THIS MODE to replace.
     *
     * First-time setup is exempt — there is no payout destination to protect
     * yet. Replacing one is not, because the new address receives the money.
     *
     * Read unscoped, as `walletAddress`, that exemption leaked across modes: a
     * merchant with a live payout wallet and no test one has a null in the
     * test column, so a LIVE wallet change skipped step-up entirely. Whoever
     * held the session could redirect live payouts without re-authenticating,
     * which is the one thing this gate exists to prevent.
     */
    const existing = walletFor(merchant ?? ({} as never), portalScope(req).isTestMode);
    if (!existing.address) return next();
    return stepUpForWalletChange(req, res, next);
  },
  async (req, res) => {
    const dbId = (req as PortalRequest).merchantDbId;
    const address = (req.body.walletAddress as string | undefined)?.trim();

    if (!address || !/^0x[a-fA-F0-9]{40}$/.test(address)) {
      return err(
        res,
        "Invalid wallet address. Must be a 0x-prefixed 20-byte hex string.",
        400,
      );
    }

    // Ownership of the account is proven by requireStepUp above, not by a
    // password: accounts created through Google have passwordHash: null and
    // could never have satisfied a password prompt, so the old check locked
    // exactly the merchants it was meant to protect out of their own payouts.
    try {
      const nonce = randomBytes(16).toString("hex");
      const expiresAt = addMinutes(new Date(), NONCE_TTL_MINUTES);

      await prisma.merchant.update({
        where: { id: dbId },
        data: {
          pendingWalletAddress: address.toLowerCase(),
          // Stamped here so the verification can only be completed into the
          // mode it was begun in, however the toggle moves in between.
          pendingWalletIsTestMode: portalScope(req).isTestMode,
          walletNonce: nonce,
          walletNonceExpiresAt: expiresAt,
        },
      });

      return ok(res, {
        message: walletVerificationMessage(address.toLowerCase(), nonce),
        expiresAt: expiresAt.toISOString(),
      });
    } catch (e) {
      return serverError(res, "portal/wallet/external", e, "We couldn't start verifying that wallet.");
    }
  },
);

// Step 2 — verify the personal_sign signature and activate the payout address.
portalRouter.post("/wallet/external/verify", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  const signature = (req.body.signature as string | undefined)?.trim();

  if (!signature || !/^0x[a-fA-F0-9]+$/.test(signature)) {
    return err(res, "Missing or malformed signature", 400);
  }

  try {
    const merchant = await withRetry(() =>
      prisma.merchant.findUniqueOrThrow({
        where: { id: dbId },
        select: {
          email: true,
          name: true,
          pendingWalletAddress: true,
          pendingWalletIsTestMode: true,
          walletNonce: true,
          walletNonceExpiresAt: true,
        },
      }),
    );

    if (!merchant.pendingWalletAddress || !merchant.walletNonce) {
      return err(
        res,
        "No wallet verification in progress. Submit the address first.",
        409,
      );
    }
    if (
      !merchant.walletNonceExpiresAt ||
      merchant.walletNonceExpiresAt < new Date()
    ) {
      return err(
        res,
        "Verification nonce expired. Submit the address again.",
        410,
      );
    }

    const valid = await verifyMessage({
      address: merchant.pendingWalletAddress as `0x${string}`,
      message: walletVerificationMessage(
        merchant.pendingWalletAddress,
        merchant.walletNonce,
      ),
      signature: signature as `0x${string}`,
    });

    if (!valid) {
      return err(
        res,
        "Signature was not produced by the pending wallet address.",
        401,
      );
    }

    const verifiedAt = new Date();
    await prisma.merchant.update({
      where: { id: dbId },
      data: {
        // The mode the verification BEGAN in, not the one the dashboard is
        // showing now. A merchant who starts a verification, switches the
        // toggle, then signs would otherwise install the address in the other
        // mode's slot — and that slot is a payout destination.
        ...walletWrite(merchant.pendingWalletIsTestMode ?? portalScope(req).isTestMode, {
          address: merchant.pendingWalletAddress,
          type: "external",
          circleWalletId: null,
          verifiedAt,
        }),
        pendingWalletAddress: null,
        pendingWalletIsTestMode: null,
        walletNonce: null,
        walletNonceExpiresAt: null,
      },
    });

    // Best-effort security notification — a payout-address change moves money
    queueEmail({
      to: merchant.email,
      subject: "Your Sweep Console payout wallet was updated",
      html: payoutWalletEmailHtml(merchant.name, merchant.pendingWalletAddress),
      text: `Your Sweep Console payout wallet was verified and set to ${merchant.pendingWalletAddress}. If you did not make this change, reset your password immediately and turn on an authenticator app.`,
    }).catch((e) =>
      console.warn(
        "[portal/wallet/external/verify] notification email failed:",
        e,
      ),
    );

    return ok(res, {
      walletAddress: merchant.pendingWalletAddress,
      addressVerifiedAt: verifiedAt.toISOString(),
    });
  } catch (e) {
    return serverError(res, "portal/wallet/external/verify", e, "We couldn't verify that wallet.");
  }
});

portalRouter.post(
  "/wallet/unlink",
  requireStepUp("wallet.unlink"),
  async (req, res) => {
    const dbId = (req as PortalRequest).merchantDbId;
    try {
      /**
       * UNLINK THE WALLET FOR THIS MODE, AND ALL OF IT.
       *
       * Two bugs lived in the literal this replaces.
       *
       * It wrote the TEST columns whatever mode the request was in, because
       * it named them directly instead of going through walletWrite. So
       * unlinking a LIVE wallet cleared the sandbox's and left the live one
       * in place — the creator saw "unlinked", and live payouts still pointed
       * at the address they had just disowned.
       *
       * And it left `walletType` and `circleWalletId` behind. A merchant who
       * unlinked a Circle wallet still read as type "circle" with an id
       * pointing at the old wallet, so re-linking hit the "already created"
       * refusal at the top of POST /wallet/circle — the unlink appeared to
       * work and the relink could not.
       *
       * The nonce fields are not per-mode: there is one verification in
       * flight at a time, and it belongs to whichever mode started it.
       */
      await prisma.merchant.update({
        where: { id: dbId },
        data: {
          ...walletWrite(portalScope(req).isTestMode, {
            address: null,
            /**
             * "external", NOT null.
             *
             * walletType is `String @default("external")` and NOT NULL, so
             * clearing it to null is refused by Prisma — "Argument
             * `liveWalletType` must not be null" — and the unlink fails
             * outright. Widening the TypeScript type to accept null compiled
             * cleanly and told me nothing, because the constraint is in the
             * database.
             *
             * "external" is the right value anyway: it is the column's own
             * default, it is what walletFor() reports for a merchant with no
             * wallet, and it clears the "a Circle wallet already exists"
             * refusal that blocks relinking.
             */
            type: "external",
            circleWalletId: null,
            verifiedAt: null,
          }),
          pendingWalletAddress: null,
          walletNonce: null,
          walletNonceExpiresAt: null,
        },
      });
      console.log(
        `[portal/wallet/unlink] ${dbId} unlinked its ` +
          `${portalScope(req).isTestMode ? "test" : "live"} payout wallet`
      );
      return ok(res, { success: true });
    } catch (e) {
      return serverError(res, "portal/wallet/unlink", e, "We couldn't unlink that wallet.");
    }
  },
);

portalRouter.post("/wallet/circle", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;

  try {
    const merchant = await withRetry(() =>
      prisma.merchant.findUniqueOrThrow({
        where: { id: dbId },
        select: WALLET_SELECT,
      }),
    );

    // This mode's wallet. A merchant with a test Circle wallet must still be
    // able to create a live one — they are different environments.
    if (walletFor(merchant, portalScope(req).isTestMode).type === "circle") {
      return err(
        res,
        "A Circle wallet was already created for this account.",
        409,
      );
    }

    /**
     * The user may already exist, which is fine — but SAY WHICH.
     *
     * This swallowed every error identically, so a Circle user that failed to
     * be created for a real reason was indistinguishable from one that
     * already existed. The next line then asked for a token for a user that
     * is not there, and Circle answered "404 Resource not found" with nothing
     * to say where it came from.
     */
    try {
      await createCircleUser(dbId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const existing = msg.includes("409") || /already exists/i.test(msg);
      console[existing ? "log" : "warn"](
        `[portal/wallet/circle] ${dbId} createCircleUser: ${existing ? "already exists" : msg}`
      );
    }

    const { userToken, encryptionKey } = await getCircleUserToken(dbId);

    // If the user was already initialized in a previous attempt, they may already have
    // a wallet — return it directly without needing a new challenge.
    try {
      const existingWallets = await getCircleWallets(userToken);
      const existing =
        existingWallets.find((w) => w.state === "LIVE") ?? existingWallets[0];
      if (existing) {
        await withRetry(() =>
          prisma.merchant.update({
            where: { id: dbId },
            // Circle user-controlled wallets (path A) are ownership-implicit
            data: walletWrite(portalScope(req).isTestMode, {
              address: existing.address.toLowerCase(),
              type: "circle",
              circleWalletId: existing.id,
              verifiedAt: new Date(),
            }),
          }),
        );
        return ok(res, {
          walletAddress: existing.address.toLowerCase(),
          alreadySetup: true,
        });
      }
    } catch (e) {
      // No wallets yet is the expected case; anything else means we are about
      // to create a wallet for a user who may already have one, and that is
      // worth a line rather than a silent fall-through.
      console.log(
        `[portal/wallet/circle] ${dbId} wallet list unavailable, will initialize: ` +
          `${e instanceof Error ? e.message : String(e)}`
      );
    }

    let challengeId: string;
    try {
      ({ challengeId } = await createCircleWalletChallenge(userToken));
    } catch (e) {
      /**
       * /user/initialize is the FIRST-TIME endpoint, and a user who has one
       * already must go through /user/wallets instead.
       *
       * This matched only 409. Circle also answers 404 "Resource not found"
       * here, which is the shape a relink hits: the user exists, is already
       * initialized, and initialize has nothing to initialize. Matching one
       * status and rethrowing the other made a recoverable state terminal.
       */
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("409") || msg.includes("404")) {
        console.log(
          `[portal/wallet/circle] ${dbId} initialize said ${msg.includes("404") ? "404" : "409"}; ` +
            `creating through /user/wallets instead`
        );
        ({ challengeId } = await createCircleWalletForExistingUser(userToken));
      } else {
        throw e;
      }
    }

    return ok(res, {
      userToken,
      encryptionKey,
      challengeId,
      appId: process.env.NEXT_PUBLIC_CIRCLE_APP_ID,
    });
  } catch (e) {
    console.error("[portal/wallet/circle]", e);
    const message =
      e instanceof Error ? e.message : "Failed to start wallet creation";
    return err(res, message, 502);
  }
});

/**
 * Register an EXISTING Circle wallet on the chains it is missing.
 *
 * WHY THIS IS NOT "CREATE A WALLET AGAIN". Setup refuses a merchant who
 * already has one, which was right when there was a single chain to be on.
 * Under direct settlement a creator is paid on whichever chain their
 * subscriber used, and a wallet registered only on Arc reads EMPTY while
 * holding real USDC — the money arrives, because a Circle account has one
 * address, but /balances and withdrawal are per chain.
 *
 * AND IT KEEPS THE ADDRESS, which is what makes it safe to offer. Circle
 * confirmed an SCA shares one address across every EVM chain, as an EOA
 * does, so adding chains does not move where a creator is paid — and the
 * payout address is pinned into every subscriber's grant, so moving it would
 * mean every subscriber re-authorizing. This route checks that the address
 * did not move and says so.
 *
 * It does NOT convert EOA to SCA. That is a different address and therefore a
 * different payout wallet; it needs the unlink/relink path and the
 * re-authorization that follows, not a quiet upgrade behind a button.
 *
 * Step-up guarded as wallet.change is: it touches the payout wallet, and the
 * blast radius of being wrong here is a creator's revenue.
 */
portalRouter.post(
  "/wallet/circle/add-chains",
  requireStepUp("wallet.change"),
  async (req, res) => {
    const dbId = (req as PortalRequest).merchantDbId;
    try {
      const merchant = await withRetry(() =>
        prisma.merchant.findUniqueOrThrow({ where: { id: dbId }, select: { ...WALLET_SELECT } })
      );
      const w = walletFor(merchant, portalScope(req).isTestMode);
      if (w.type !== "circle" || !w.circleWalletId) {
        return err(
          res,
          "This account has no Circle payout wallet to extend. Create one first.",
          409,
          "no_circle_wallet"
        );
      }

      const before = await readCreatorWalletChains(dbId);
      if (!before.ok) {
        return err(res, "We couldn't reach your wallet just now. Try again shortly.", 503, "wallet_unavailable");
      }
      if (before.missing.length === 0) {
        return ok(res, {
          data: {
            alreadyComplete: true,
            chains: before.chains.map((c) => c.blockchain),
            address: before.address,
          },
        });
      }

      /**
       * Only the missing chains. Asking Circle for one the user already holds
       * risks a SECOND wallet on that chain at a different id, which is the
       * exact ambiguity readCreatorWalletChains has to score its way out of.
       */
      const { userToken, encryptionKey } = await getCircleUserToken(dbId);

      /**
       * ADDING TO NOTHING IS NOT ADDING — it is setting up.
       *
       * /user/wallets extends a user who already has a PIN. A merchant whose
       * Circle account holds NO wallets has never been initialized, so that
       * endpoint issues a challenge there is no PIN to authorize, and the
       * challenge simply never completes: Circle answers 201, a
       * challenges.createWallet notification arrives, and /user/wallets still
       * returns 404. Which is exactly what happened — "adding OP, ARB, BASE,
       * MONAD (has none)" followed by no wallet and no error.
       *
       * A merchant reaches that state because our row and Circle's account
       * disagree: walletType says "circle" while Circle has nothing. The DB
       * is not the authority on what Circle holds, so the endpoint follows
       * CIRCLE's answer, not ours.
       */
      const fromScratch = before.chains.length === 0;
      let challengeId: string;
      if (fromScratch) {
        try {
          ({ challengeId } = await createCircleWalletChallenge(userToken));
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          // Already initialized after all: initialize has nothing to do and
          // says so with a 409 or a 404, and /user/wallets is right again.
          if (msg.includes("409") || msg.includes("404")) {
            ({ challengeId } = await createCircleWalletForExistingUser(userToken, before.missing));
          } else {
            throw e;
          }
        }
      } else {
        ({ challengeId } = await createCircleWalletForExistingUser(userToken, before.missing));
      }

      /**
       * The accountType is in this line because it is the field most likely
       * to be refused.
       *
       * Circle fixes a user's account type AT INITIALIZATION. A user
       * initialized as EOA — which every creator here was, before the Gas
       * Station decision — cannot be handed an SCA wallet through
       * /user/wallets afterwards: the challenge is accepted, the PIN is
       * accepted, and creation then fails with nothing in the request path
       * to say so. CIRCLE_ACCOUNT_TYPE=EOA is the switch that tests it.
       */
      console.log(
        `[portal/wallet/add-chains] ${dbId} ${fromScratch ? "initializing" : "adding"} ` +
          `${before.missing.join(", ")} as ${creatorAccountType()} ` +
          `(has ${before.chains.map((c) => c.blockchain).join(", ") || "none"})`
      );

      return ok(res, {
        data: {
          alreadyComplete: false,
          adding: before.missing,
          // The address it must still be afterwards, so the client can show it
          // and /confirm-chains can refuse if it moved.
          expectedAddress: before.address,
          userToken,
          encryptionKey,
          challengeId,
          appId: process.env.NEXT_PUBLIC_CIRCLE_APP_ID,
        },
      });
    } catch (e) {
      return serverError(res, "portal/wallet/circle/add-chains", e, "We couldn't extend your wallet.");
    }
  }
);

/**
 * Confirm the chains landed, and that the payout address did not move.
 *
 * The address is pinned into every subscriber's grant. If adding a chain
 * somehow produced a different address, storing it would point future
 * settlements at an address no existing grant allows — every renewal would
 * revert. So this verifies before it writes, and writes nothing if it moved.
 */
// ─── POST /portal/wallet/circle/use-current ───────────────────────────────────
//
// Send payments to the wallet the dashboard shows. A creator who gained a smart
// account beside an older wallet kept being paid into the older one: that is
// the address saved here, and confirm-chains rightly never changes it by
// itself. This is the creator saying to.
portalRouter.post("/wallet/circle/use-current", stepUpForWalletChange, async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  const { isTestMode } = portalScope(req);
  try {
    const merchant = await prisma.merchant.findUniqueOrThrow({
      where: { id: dbId },
      select: { ...WALLET_SELECT, email: true, name: true },
    });
    const w = walletFor(merchant, isTestMode);
    if (w.type !== "circle") return err(res, "This account has no Circle payout wallet.", 409, "no_circle_wallet");

    const multi = await readCreatorWalletChains(dbId);
    if (!multi.ok) {
      return err(res, "We couldn't reach your wallet just now. Try again shortly.", 503, "wallet_unavailable");
    }
    if (!multi.oneAddress || multi.missing.length > 0 || !multi.address) {
      return err(
        res,
        "Your current wallet isn't set up on every network yet, so payments can't go to it. Nothing has changed.",
        409,
        "wallet_incomplete"
      );
    }
    const next = multi.address.toLowerCase();
    if (next === w.address?.toLowerCase()) return ok(res, { data: { address: next, changed: false } });

    // An authorization can name the one address it may pay. Moving the payout
    // address would make every such customer impossible to charge.
    const grants = await prisma.renewalDelegation.findMany({
      where: { merchantId: dbId, status: "active", chainId: { in: supportedSourceChains().map((c) => c.chain.id) } },
      select: { context: true },
    });
    const pinned = w.address ? grants.filter((g) => grantPins(g.context as Hex, w.address as Address)).length : 0;
    if (pinned > 0) {
      return err(
        res,
        `${pinned} active authorization(s) can only pay your earlier wallet, so changing it would stop those ` +
          `customers' payments. Nothing has changed. Please contact support.`,
        409,
        "payout_address_pinned"
      );
    }

    await prisma.merchant.update({
      where: { id: dbId },
      data: walletWrite(isTestMode, {
        address: next,
        type: "circle",
        circleWalletId: multi.chains[0]!.walletId,
        verifiedAt: new Date(),
      }),
    });
    console.log(`[portal/wallet/use-current] ${dbId} payout address ${w.address} -> ${next}`);
    void queueEmail({
      to: merchant.email,
      subject: "Your Sweep Console payout wallet was updated",
      html: payoutWalletEmailHtml(merchant.name, next),
      text: `Your Sweep Console payout wallet was set to ${next}. If you did not make this change, reset your password immediately and turn on an authenticator app.`,
    }).catch((e) => console.warn("[portal/wallet/use-current] notification email failed:", e));
    return ok(res, { data: { address: next, changed: true } });
  } catch (e) {
    return serverError(res, "portal/wallet/circle/use-current", e, "We couldn't change your payout wallet.");
  }
});

// ─── POST /portal/wallet/circle/earlier/move, then /earlier/submit ────────────
//
// Empty an earlier wallet Circle cannot send from, into the current one. The
// first route has the creator sign with their PIN; the second submits it.
// If the wallet can't sign yet, the first route prepares it instead (step
// "prepare"), and is called again afterwards.
async function findMove(dbId: string, address: string, blockchain: string) {
  const multi = await readCreatorWalletChains(dbId);
  if (!multi.ok) return { refusal: { message: "We couldn't reach your wallet just now. Try again shortly.", status: 503, code: "wallet_unavailable" } };
  const from = multi.earlier.find((e) => e.address.toLowerCase() === address.toLowerCase() && e.blockchain === blockchain);
  const to = multi.chains.find((c) => c.blockchain === blockchain);
  const source = supportedSourceChains().find((c) => c.circle === blockchain);
  if (!from || !to || !source) {
    return { refusal: { message: "That wallet isn't one of yours, or it's empty.", status: 404, code: "wallet_not_found" } };
  }
  return { from, to, source };
}

portalRouter.post("/wallet/circle/earlier/move", requireStepUp("payout.withdraw"), async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  const parsed = z.object({ address: z.string(), blockchain: z.string() }).safeParse(req.body);
  if (!parsed.success) return err(res, "Choose which wallet to empty.", 400);
  try {
    const f = await findMove(dbId, parsed.data.address, parsed.data.blockchain);
    if ("refusal" in f) return err(res, f.refusal!.message, f.refusal!.status, f.refusal!.code);
    const { sign } = f.from;
    if (sign.state === "none") {
      return err(res, "We can't move this one from here. Your money is safe. Please contact support.", 409, "cannot_sign");
    }
    if (sign.state === "prepare") {
      const token = await getCircleUserToken(dbId);
      const made = await createCircleWalletForExistingUser(token.userToken, [circleSigningChain()], "EOA");
      console.log(`[portal/wallet/earlier] ${dbId} preparing ${f.from.address} to sign on ${circleSigningChain()}`);
      return ok(res, {
        data: { step: "prepare", ...token, challengeId: made.challengeId, appId: process.env.NEXT_PUBLIC_CIRCLE_APP_ID },
      });
    }
    const move = newMove(f.source.chain.id, f.from.address, f.to.address, f.from.usdc);
    const { userToken, encryptionKey } = await getCircleUserToken(dbId);
    const { challengeId } = await createCircleTypedDataChallenge(
      userToken,
      sign.walletId,
      await moveTypedData(f.source, move),
      `Move ${formatUsdc(f.from.usdc)} USDC to your current wallet`
    );
    return ok(res, { data: { step: "sign", move, userToken, encryptionKey, challengeId, appId: process.env.NEXT_PUBLIC_CIRCLE_APP_ID } });
  } catch (e) {
    return serverError(res, "portal/wallet/circle/earlier/move", e, "We couldn't start that transfer. No money moved.");
  }
});

// The browser learns only that the PIN step failed. Circle keeps the reason on
// the challenge, so it is read here, for the log.
portalRouter.post("/wallet/circle/earlier/failed", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  const parsed = z.object({ challengeId: z.string().uuid(), code: z.number().optional() }).safeParse(req.body);
  if (!parsed.success) return err(res, "Invalid request.", 400);
  try {
    const { userToken } = await getCircleUserToken(dbId);
    const { challenge } = await getCircleChallengeStatus(userToken, parsed.data.challengeId);
    console.error(`[portal/wallet/earlier] ${dbId} Circle failed a challenge (sdk code ${parsed.data.code ?? "none"}): ${JSON.stringify(challenge)}`);
  } catch (e) {
    console.error(`[portal/wallet/earlier] ${dbId} challenge ${parsed.data.challengeId} failed (sdk code ${parsed.data.code ?? "none"}), reason unreadable:`, e);
  }
  return ok(res, { data: { noted: true } });
});

const moveSchema = z.object({
  blockchain: z.string(),
  signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
  move: z.object({
    chainId: z.number().int(),
    from: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    to: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    value: z.string().regex(/^\d{1,30}$/),
    validBefore: z.string().regex(/^\d{1,12}$/),
    nonce: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  }),
});

portalRouter.post("/wallet/circle/earlier/submit", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  const parsed = moveSchema.safeParse(req.body);
  if (!parsed.success) return err(res, "Your wallet returned a signature we can't use. No money moved.", 400, "bad_signature");
  const move = parsed.data.move as Move;
  const signature = parsed.data.signature as Hex;
  try {
    const f = await findMove(dbId, move.from, parsed.data.blockchain);
    if ("refusal" in f) return err(res, f.refusal!.message, f.refusal!.status, f.refusal!.code);
    // Sweep pays to submit this, so only what the first route offered: all of
    // it, to their current wallet.
    if (
      move.chainId !== f.source.chain.id ||
      move.to.toLowerCase() !== f.to.address.toLowerCase() ||
      BigInt(move.value) !== f.from.usdc
    ) {
      return err(res, "That transfer no longer matches your wallets. Please start again.", 409, "move_changed");
    }
    if (!(await signedByHolder(f.source, move, signature))) {
      console.error(`[portal/wallet/earlier] ${dbId} signature is not ${move.from}'s on ${f.source.key}`);
      return err(res, "Your wallet's signature didn't match. No money moved. Please contact support.", 400, "bad_signature");
    }
    const result = (await runAndWait("wallet.move", { move, signature }, 60_000)) as MoveResult | null;
    if (!result) return ok(res, { data: { status: "pending" } });
    if (!result.moved) {
      return err(res, "The transfer didn't go through. Your money is still in your earlier wallet.", 502, "move_failed");
    }
    return ok(res, { data: { status: "moved", txHash: result.txHash } });
  } catch (e) {
    return serverError(res, "portal/wallet/circle/earlier/submit", e, "We couldn't confirm that transfer. Refresh to see your balance.");
  }
});

portalRouter.post("/wallet/circle/confirm-chains", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  try {
    const merchant = await withRetry(() =>
      prisma.merchant.findUniqueOrThrow({ where: { id: dbId }, select: { ...WALLET_SELECT } })
    );
    const w = walletFor(merchant, portalScope(req).isTestMode);
    const after = await readCreatorWalletChains(dbId);
    if (!after.ok) {
      return err(res, "We couldn't reach your wallet just now. Try again shortly.", 503, "wallet_unavailable");
    }

    /**
     * NO WALLETS IS NOT SUCCESS.
     *
     * Everything below reads as fine when Circle has nothing: addresses is
     * empty so oneAddress is true, address is null so there is nothing to
     * store and nothing to compare, and the route answered ok with zero
     * chains. The screen then said "Done — your wallet now covers every
     * chain" over an account that still had none, which is worse than the
     * silence it replaced: it told the creator a thing that was not true.
     *
     * Circle accepted the challenge and the PIN, so the failure is on its
     * side of the wallet creation — see the challenge notification's own
     * status, which circle-webhooks now logs.
     */
    if (after.chains.length === 0) {
      console.error(
        `[portal/wallet/confirm-chains] ${dbId} completed a createWallet challenge and Circle ` +
          `still reports no wallets — creation failed on Circle's side`
      );
      return err(
        res,
        "Circle accepted your PIN but didn't create the wallet. Nothing is lost and nothing has " +
          "changed — retrying will do the same thing, so please contact support.",
        502,
        "wallet_not_created"
      );
    }

    if (!after.oneAddress) {
      console.error(
        `[portal/wallet/confirm-chains] ${dbId} now holds ${after.addresses.length} addresses ` +
          `(${after.addresses.join(", ")}) — not storing any as the payout address`
      );
      return err(
        res,
        "Your wallet came back with a different address on each chain, which we can't use as a " +
          "single payout address. Nothing is lost — please contact support.",
        409,
        "split_wallet_addresses"
      );
    }

    /**
     * STORE IT WHEN THERE IS NOTHING STORED.
     *
     * This only ever verified, which was right while add-chains could only
     * extend a wallet whose address was already on the row. It cannot be any
     * more: a merchant whose Circle account held nothing goes through the
     * initialize path, and the address that comes back is new — so verifying
     * it against a null and returning success left the row with no payout
     * address at all, and the dashboard still showing none.
     */
    if (after.address && !w.address) {
      await withRetry(() =>
        prisma.merchant.update({
          where: { id: dbId },
          data: walletWrite(portalScope(req).isTestMode, {
            address: after.address!.toLowerCase(),
            type: "circle",
            circleWalletId: after.chains[0]?.walletId ?? null,
            verifiedAt: new Date(),
          }),
        })
      );
      console.log(
        `[portal/wallet/confirm-chains] ${dbId} stored a new payout address ${after.address} ` +
          `on ${after.chains.map((c) => c.blockchain).join(", ")}`
      );
      return ok(res, {
        data: {
          address: after.address,
          created: true,
          chains: after.chains.map((c) => ({ blockchain: c.blockchain, read: c.read })),
          stillMissing: after.missing,
        },
      });
    }

    const moved =
      after.address && w.address && after.address.toLowerCase() !== w.address.toLowerCase();
    if (moved) {
      console.error(
        `[portal/wallet/confirm-chains] ${dbId} address moved ${w.address} -> ${after.address}; ` +
          `refusing to overwrite the pinned payout address`
      );
      return err(
        res,
        "Adding those chains changed your payout address, which would stop existing subscriptions " +
          "from renewing. We've left your wallet as it was — please contact support.",
        409,
        "payout_address_moved"
      );
    }

    return ok(res, {
      data: {
        address: after.address,
        chains: after.chains.map((c) => ({ blockchain: c.blockchain, read: c.read })),
        stillMissing: after.missing,
      },
    });
  } catch (e) {
    return serverError(res, "portal/wallet/circle/confirm-chains", e, "We couldn't confirm your wallet.");
  }
});

portalRouter.post("/wallet/circle/confirm", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  const { challengeId } = req.body as { challengeId?: string };
  try {
    const { userToken } = await getCircleUserToken(dbId);

    let wallet: import("../lib/circle").CircleWallet | undefined;

    // Primary path: get the wallet ID directly from the challenge's correlationIds.
    // GET /v1/w3s/user/wallets returns 404 for some Circle accounts even when a wallet
    // was successfully created, so we bypass it when the challengeId is available.
    if (challengeId) {
      try {
        const cs = await getCircleChallengeStatus(userToken, challengeId);
        const { status, correlationIds } = cs.challenge;
        console.log(
          `[portal/wallet/confirm] challenge ${challengeId}: ${status}, correlationIds:`,
          correlationIds,
        );

        if (status === "COMPLETE" && correlationIds?.length) {
          for (const walletId of correlationIds) {
            const w = await getCircleWalletById(walletId);
            console.log(`[portal/wallet/confirm] wallet ${walletId}:`, w);
            if (w?.address) {
              wallet = w;
              break;
            }
          }
        }
      } catch (e) {
        console.warn(
          "[portal/wallet/confirm] challenge status fetch failed:",
          (e as Error).message,
        );
      }
    }

    // Fallback: poll user wallet list (works for some Circle configurations)
    if (!wallet) {
      for (let i = 0; i < 6; i++) {
        try {
          const wallets = await getCircleWallets(userToken);
          wallet = wallets.find((w) => w.state === "LIVE") ?? wallets[0];
          if (wallet) break;
        } catch (e) {
          const is404 = e instanceof Error && e.message.includes("404");
          if (!is404) throw e;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    }

    if (!wallet) {
      return err(
        res,
        "Wallet not found — the Circle challenge may not have completed. Please try again.",
        404,
      );
    }

    /**
     * ONE ADDRESS IS STORED, SO ONE ADDRESS HAD BETTER SERVE EVERY CHAIN.
     *
     * This row is what gets pinned into every subscriber's grant as the
     * payee. A wallet registered on four chains that answers a DIFFERENT
     * address on one of them would be pinned to whichever Circle happened to
     * return here, and a payer on the odd chain would pay an address the
     * creator does not control. The grant is signed by then, so there is no
     * recovering it without every subscriber re-authorizing.
     *
     * Circle confirmed (7 Nov 2026) that an SCA shares one address across
     * every EVM-compatible chain, as an EOA does, so this should never fire.
     * It stays because the cost of the two outcomes is not symmetric: a
     * redundant check costs one API call at wallet setup, while being wrong
     * costs a payer paying an address the creator does not control, found out
     * only after the grant is signed. Checked here because this is the only
     * moment the answer is both knowable and still cheap — before an address
     * is written, and long before a grant names it.
     *
     * Not fatal: the wallet is real and the money is safe either way. It
     * refuses to STORE a payout address it cannot vouch for on every chain,
     * and says which chains disagreed.
     */
    const siblings: CircleWallet[] = await getCircleWallets(userToken).catch(() => []);
    const distinct = [...new Set(siblings.map((w) => w.address.toLowerCase()))];
    if (distinct.length > 1) {
      const byChain = siblings
        .map((w) => `${w.blockchain}=${w.address.slice(0, 10)}…`)
        .join(", ");
      console.error(
        `[portal/wallet/circle/confirm] ${dbId} holds ${distinct.length} addresses across chains ` +
          `(${byChain}). Refusing to store one as the payout address — see ` +
          `settlementPayees(), which pins a single address for every chain.`
      );
      return err(
        res,
        "Your wallet came back with a different address on each chain, which we can't use as " +
          "a single payout address yet. Nothing is lost — please contact support.",
        409,
        "split_wallet_addresses"
      );
    }

    await prisma.merchant.update({
      where: { id: dbId },
      // Circle user-controlled wallets (path A) are ownership-implicit
      // Circle's test and live are separate environments, so a wallet created
      // through this API belongs to the mode this deployment serves.
      data: walletWrite(portalScope(req).isTestMode, {
        address: wallet.address.toLowerCase(),
        type: "circle",
        circleWalletId: wallet.id,
        verifiedAt: new Date(),
      }),
    });

    return ok(res, { walletAddress: wallet.address.toLowerCase() });
  } catch (e) {
    console.error("[portal/wallet/circle/confirm]", e);
    const message = e instanceof Error ? e.message : "Failed to save wallet";
    return err(res, message, 502);
  }
});

/**
 * Move a merchant's payout wallet to a smart contract account.
 *
 * WHY IT CANNOT BE AN UPGRADE. Circle fixes a user's accountType at
 * initialization, so an EOA-initialized user never holds an SCA wallet —
 * /user/wallets accepts the challenge, accepts the PIN and creates nothing,
 * silently, which is how an afternoon went. An SCA therefore needs a NEW
 * Circle user, a new id, and a new address.
 *
 * WHICH MAKES IT A PAYOUT CHANGE, not a settings tweak. The payout address is
 * pinned into every subscriber's grant, so every existing subscriber must
 * re-approve before their renewals can be collected again — see
 * scripts/check-stale-grants.ts and scripts/notify-stale-grants.ts. The
 * response says so explicitly rather than leaving the creator to discover it
 * when renewals stop.
 *
 * Worth it because Gas Station requires an ERC-4337 account: "On EVM chains,
 * the Programmable Wallet must be an ERC-4337-compliant smart contract
 * account." Without one, a creator pays their own withdrawal gas on four
 * chains.
 *
 * Step-up guarded as wallet.change, which is totp-only.
 */
portalRouter.post(
  "/wallet/circle/upgrade-sca",
  requireStepUp("wallet.change"),
  async (req, res) => {
    const dbId = (req as PortalRequest).merchantDbId;
    const isTestMode = portalScope(req).isTestMode;
    try {
      if (creatorAccountType() !== "SCA") {
        return err(
          res,
          "This deployment is configured to create EOA wallets. Set CIRCLE_ACCOUNT_TYPE=SCA first.",
          409,
          "sca_not_configured"
        );
      }

      const merchant = await withRetry(() =>
        prisma.merchant.findUniqueOrThrow({
          where: { id: dbId },
          select: { ...WALLET_SELECT, circleUserRef: true, liveCircleUserRef: true },
        })
      );
      const current = isTestMode ? merchant.circleUserRef : merchant.liveCircleUserRef;
      const target = circleUserIdForType(dbId, "SCA");

      /**
       * ALREADY POINTED AT THE SCA USER IS NOT ALREADY UPGRADED.
       *
       * The upgrade is two halves: this route switches the ref and issues a
       * challenge, and the BROWSER completes it. If the browser never does —
       * it did not, on 2026-11-07, when a deploy replaced the Circle SDK
       * chunk mid-session and the dynamic import 404'd — the ref points at an
       * SCA user with pinStatus UNSET and no wallets.
       *
       * Refusing on the ref alone made that state permanent: the merchant had
       * no wallet, and the one route that could give them one answered
       * "already on a smart contract wallet". So the question is not which
       * user the ref names, it is whether that user has any wallets.
       */
      if (current === target) {
        const { userToken: probeToken } = await getCircleUserToken(dbId);
        const existing = await getCircleWallets(probeToken);
        if (existing.length > 0) {
          return err(
            res,
            "This account is already on a smart contract wallet.",
            409,
            "already_sca"
          );
        }
        console.log(
          `[portal/wallet/upgrade-sca] ${dbId} ref already ${target} with no wallets — resuming`
        );
      }

      /**
       * The new user first, then the ref — in that order on purpose.
       *
       * Storing the ref before Circle has the user would point every
       * subsequent token call at a user that does not exist, and the symptom
       * is a 404 on a path that is otherwise correct. Which is exactly the
       * shape that cost this migration an afternoon.
       */
      try {
        await createCircleUser(dbId, target);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const existing = msg.includes("409") || /already exists/i.test(msg);
        if (!existing) throw e;
        console.log(`[portal/wallet/upgrade-sca] ${dbId} Circle user ${target} already exists`);
      }

      await withRetry(() =>
        prisma.merchant.update({
          where: { id: dbId },
          data: isTestMode ? { circleUserRef: target } : { liveCircleUserRef: target },
        })
      );

      // From here every Circle call for this merchant resolves to the new user.
      const { userToken, encryptionKey } = await getCircleUserToken(dbId);
      let challengeId: string;
      try {
        ({ challengeId } = await createCircleWalletChallenge(userToken));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("409") || msg.includes("404")) {
          ({ challengeId } = await createCircleWalletForExistingUser(userToken));
        } else {
          throw e;
        }
      }

      console.log(
        `[portal/wallet/upgrade-sca] ${dbId} provisioning SCA user ${target} on ` +
          `${circleBlockchains().join(", ")}`
      );

      return ok(res, {
        data: {
          chains: circleBlockchains(),
          userToken,
          encryptionKey,
          challengeId,
          appId: process.env.NEXT_PUBLIC_CIRCLE_APP_ID,
          /**
           * Said in the response because it is the consequence a creator must
           * accept before finishing, not after.
           */
          addressWillChange: true,
          note:
            "A smart contract wallet is a new address, so existing subscribers must re-approve " +
            "their renewals before those can be collected again.",
        },
      });
    } catch (e) {
      return serverError(res, "portal/wallet/circle/upgrade-sca", e, "We couldn't start the upgrade.");
    }
  }
);

portalRouter.post(
  "/wallet/relink-circle",
  requireStepUp("wallet.change"),
  async (req, res) => {
    const dbId = (req as PortalRequest).merchantDbId;
    try {
      const merchant = await prisma.merchant.findUniqueOrThrow({
        where: { id: dbId },
        select: WALLET_SELECT,
      });

      if (walletFor(merchant, portalScope(req).isTestMode).type !== "circle") {
        return err(
          res,
          "No Circle wallet is associated with this account.",
          400,
        );
      }

      const isTestMode = portalScope(req).isTestMode;
      const { userToken, encryptionKey } = await getCircleUserToken(dbId);
      const wallets = await getCircleWallets(userToken);

      /**
       * RELINK MEANS "GIVE ME MY PAYOUT WALLET BACK", and after the migration
       * the right answer may be one that does not exist yet.
       *
       * This returned 404 "Could not find your Circle wallet" when Circle had
       * none — which is the state a creator is in after unlinking, and the
       * state the live user was in here: /users/token answered 200 while
       * /user/wallets had nothing to list. Telling someone their wallet
       * cannot be found, when the fix is to make one, is a dead end.
       *
       * So an empty account falls through to creation, on EVERY chain this
       * deployment pays on rather than the single chain the old wallet sat
       * on. It needs the creator's PIN, so it returns a challenge for the
       * client to execute and /wallet/circle/confirm to finish — the same
       * pair first-time setup uses.
       */
      if (wallets.length === 0) {
        let challengeId: string;
        try {
          ({ challengeId } = await createCircleWalletChallenge(userToken));
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          // Already initialized: /user/initialize has nothing to do and says
          // so with a 409 or a 404. /user/wallets is the endpoint then.
          if (msg.includes("409") || msg.includes("404")) {
            ({ challengeId } = await createCircleWalletForExistingUser(userToken));
          } else {
            throw e;
          }
        }
        console.log(
          `[portal/wallet/relink-circle] ${dbId} had no Circle wallet; creating on ` +
            `${circleBlockchains().join(", ")}`
        );
        return ok(res, {
          created: true,
          chains: circleBlockchains(),
          userToken,
          encryptionKey,
          challengeId,
          appId: process.env.NEXT_PUBLIC_CIRCLE_APP_ID,
        });
      }

      /**
       * One address across the chains, or refuse to pick one.
       *
       * Re-link adopts whatever Circle holds, and it is adopting it AS THE
       * PAYOUT ADDRESS — the value pinned into every future grant. Taking
       * `wallets[0]` on trust would pin whichever chain Circle happened to
       * list first, and a payer on any other chain would pay somewhere the
       * creator does not control.
       *
       * Same check /wallet/circle/confirm makes at first setup, for the same
       * reason. Circle confirmed an SCA shares one address across EVM chains
       * as an EOA does, so this should not fire.
       */
      const distinct = [...new Set(wallets.map((w) => w.address.toLowerCase()))];
      if (distinct.length > 1) {
        console.error(
          `[portal/wallet/relink-circle] ${dbId} holds ${distinct.length} addresses across chains ` +
            `(${wallets.map((w) => `${w.blockchain}=${w.address.slice(0, 10)}…`).join(", ")})`
        );
        return err(
          res,
          "Your wallet reports a different address on each chain, which we can't use as a single " +
            "payout address. Nothing has changed — please contact support.",
          409,
          "split_wallet_addresses"
        );
      }

      const wallet = wallets.find((w) => w.state === "LIVE") ?? wallets[0]!;

      /**
       * Adopting a DIFFERENT address is a payout change, and it is said out
       * loud rather than slipped into the response.
       *
       * Grants pin the payout address at signature time, so any grant naming
       * the old one can no longer be collected — scripts/check-stale-grants.ts
       * lists who that affects. Re-link is the deliberate path for this (the
       * creator asked for it), unlike confirm-chains, which refuses a moved
       * address because there nobody asked.
       */
      const previous = walletFor(merchant, isTestMode).address;
      if (previous && previous.toLowerCase() !== wallet.address.toLowerCase()) {
        console.warn(
          `[portal/wallet/relink-circle] ${dbId} payout address moves ${previous} -> ` +
            `${wallet.address.toLowerCase()}; grants pinning the old one can no longer be collected`
        );
      }

      /**
       * walletWrite, not a bare `walletAddress`.
       *
       * This wrote the TEST column whatever mode it was in, so relinking a
       * live wallet pointed the sandbox at it and left live where it was —
       * the same fault unlink had. It also restored only the address, leaving
       * circleWalletId and the verification stamp behind, so a relinked
       * wallet could not be read or withdrawn from.
       */
      await prisma.merchant.update({
        where: { id: dbId },
        data: walletWrite(isTestMode, {
          address: wallet.address.toLowerCase(),
          type: "circle",
          circleWalletId: wallet.id,
          verifiedAt: new Date(),
        }),
      });

      return ok(res, {
        walletAddress: wallet.address.toLowerCase(),
        created: false,
        chains: wallets.map((w) => w.blockchain),
        // True when this re-link changed where the creator is paid, so the
        // screen can say that renewals need re-authorizing.
        addressChanged: Boolean(previous && previous.toLowerCase() !== wallet.address.toLowerCase()),
      });
    } catch (e) {
      console.error("[portal/wallet/relink-circle]", e);
      const message =
        e instanceof Error ? e.message : "Failed to re-link wallet";
      return err(res, message, 502);
    }
  },
);

// ─── GET /portal/api-keys ─────────────────────────────────────────────────────

portalRouter.get("/api-keys", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  try {
    const merchant = await prisma.merchant.findUniqueOrThrow({
      where: { id: dbId },
      select: {
        testKeyHash: true, testKeyName: true, testKeyPrefix: true,
        liveKeyHash: true, liveKeyName: true, liveKeyPrefix: true,
        isLive: true,
      },
    });
    /**
     * The key for the mode the dashboard is showing.
     *
     * A merchant holds both at once and the two are never interchangeable —
     * each addresses a different deployment. Reporting them together would
     * invite copying the wrong one, which fails as a 403 naming the other
     * host rather than anything obviously about keys.
     */
    const { isTestMode } = portalScope(req);
    return ok(res, {
      data: {
        testMode: isTestMode,
        isLive: merchant.isLive,
        hasKey: isTestMode ? !!merchant.testKeyHash : !!merchant.liveKeyHash,
        name: isTestMode ? merchant.testKeyName : merchant.liveKeyName,
        prefix: (isTestMode ? merchant.testKeyPrefix : merchant.liveKeyPrefix) ?? null,
        /// Kept so a client built against the old shape keeps working.
        hasTestKey: !!merchant.testKeyHash,
      },
    });
  } catch (e) {
    return serverError(res, "portal/api-keys GET", e, "We couldn't load your API keys.");
  }
});

/**
 * The two dashboards. Hardcoded for the same reason ApiKeysPage hardcodes the
 * two API bases: they are facts about this product, not configuration, and a
 * variable for them is one more thing that can point at the wrong network.
 */
const LIVE_SITE_URL = "https://www.sweepconsole.xyz";
const SANDBOX_SITE_URL = "https://sandbox.sweepconsole.xyz";

const apiKeyRegenerateSchema = z.object({
  name: z.string().min(1).max(50).optional(),
});

// ─── GET /portal/wallet/circle/balance ────────────────────────────────────────

const BALANCE_STALE_MS = 5 * 60 * 1000; // 5 minutes

portalRouter.get("/wallet/circle/balance", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  const forceRefresh = req.query.refresh === "1";
  try {
    const merchant = await withRetry(() =>
      prisma.merchant.findUniqueOrThrow({
        where: { id: dbId },
        select: {
          ...WALLET_SELECT,
          balanceUpdatedAt: true,
          email: true,
        },
      }),
    );
    // The wallet — and its cached balance — for the mode the dashboard shows.
    // Circle's test and live are different environments, so the two balances
    // are unrelated numbers and must never be served for one another.
    const w = walletFor(merchant, portalScope(req).isTestMode);
    if (w.type !== "circle" || !w.circleWalletId) {
      /**
       * Say which mode found nothing.
       *
       * This returned a bare 404 before reaching Circle, so a dashboard in
       * the wrong mode produced no balance AND no log — indistinguishable
       * from a failed Circle call, which is where an afternoon went. The
       * mode is the whole answer when a merchant has a wallet in one half
       * and not the other.
       */
      const mode = portalScope(req).isTestMode ? "test" : "live";
      console.warn(`[portal/balance] ${dbId} no circle wallet in ${mode} mode (type=${w.type})`);
      return err(res, `No Circle wallet found for ${mode} mode`, 404, "no_circle_wallet");
    }

    const cacheAge = w.balanceUpdatedAt
      ? Date.now() - w.balanceUpdatedAt.getTime()
      : Infinity;
    const isFresh = !forceRefresh && cacheAge < BALANCE_STALE_MS;

    if (isFresh) {
      return ok(res, {
        data: {
          usdcBalance: w.usdcBalance,
          tokenId: null,
          walletId: w.circleWalletId,
          updatedAt: w.balanceUpdatedAt?.toISOString() ?? null,
          fromCache: true,
        },
      });
    }

    /**
     * DIRECT SETTLEMENT: one balance per chain, plus a total.
     *
     * A creator paid on whichever chain each subscriber used holds several
     * balances, not one. The single-chain read below answers "what is on the
     * settlement chain", which under direct settlement would show whichever
     * chain happened to match and silently hide the rest.
     *
     * `usdcBalance` stays the string it always was — now the TOTAL — so the
     * dashboard keeps working unchanged, and `chains` carries the breakdown
     * for a UI that wants it. `missing` names chains the wallet is not
     * registered on, which read as zero while holding real USDC.
     */
    if (directSettlementEnabled()) {
      const multi = await readCreatorWalletChains(dbId);
      if (!multi.ok) {
        return ok(res, {
          data: {
            usdcBalance: w.usdcBalance,
            updatedAt: w.balanceUpdatedAt?.toISOString() ?? null,
            fromCache: true,
            stale: true,
            error: "We couldn't reach your wallet just now. The balance shown may be out of date.",
          },
        });
      }
      const total = formatUsdc(multi.total);
      const unread = multi.chains.filter((c) => !c.read).map((c) => c.blockchain);
      if (multi.missing.length > 0) {
        console.warn(
          `[portal/balance] ${dbId} wallet is not registered on ${multi.missing.join(", ")} — ` +
            `USDC paid there is invisible to Circle. Run scripts/check-circle-chains.ts`
        );
      }
      await withRetry(() =>
        prisma.merchant.update({
          where: { id: dbId },
          data: walletWrite(portalScope(req).isTestMode, {
            usdcBalance: total,
            balanceUpdatedAt: new Date(),
          }),
        }),
      );
      return ok(res, {
        data: {
          usdcBalance: total,
          tokenId: null,
          walletId: w.circleWalletId,
          address: multi.address,
          chains: multi.chains.map((c) => ({
            blockchain: c.blockchain,
            usdcBalance: formatUsdc(c.usdc),
            walletId: c.walletId,
            read: c.read,
          })),
          // Where payments are sent, which is not always the wallet above.
          payoutAddress: w.address,
          earlierWallets: multi.earlier.map((e) => ({
            blockchain: e.blockchain,
            walletId: e.walletId,
            address: e.address,
            usdcBalance: formatUsdc(e.usdc),
            // Signed by the wallet, sent by us: works where Circle can't send.
            move: e.sign.state,
          })),
          // Named so the dashboard can say WHY a chain shows nothing.
          missingChains: multi.missing,
          unreadChains: unread,
          updatedAt: new Date().toISOString(),
          fromCache: false,
        },
      });
    }

    // Fetch live from Circle and update cache
    const read = await getCircleWalletBalances(w.circleWalletId);

    /**
     * A failed read is not a zero balance.
     *
     * This wrote `usdc?.amount ?? "0"` whatever happened, so one unreachable
     * call persisted a zero AND stamped balanceUpdatedAt fresh — which then
     * served that zero from cache without asking Circle again. Serve the last
     * known value instead and say it is stale.
     */
    if (!read.ok) {
      console.warn(`[portal/balance] ${dbId} Circle read failed: ${read.reason}`);
      /**
       * Platform admins see WHY; merchants see that it happened.
       *
       * A merchant can do nothing with "Circle API error 403", and showing it
       * to them is noise. The person who can fix it is whoever runs the
       * platform, and making them read a log stream to learn a fact the
       * server already knows is how a wallet holding 150.58 USDC read as 0.00
       * for a day. circle.ts redacts credentials before this string exists.
       */
      /**
       * For an admin, also say WHICH key and WHICH wallet were used.
       *
       * A 404 from Circle means "this key cannot see that wallet", and the
       * two candidate causes — wrong key, or wrong wallet id — are
       * indistinguishable from the message alone. Comparing a key by eye
       * across a local file and a Railway variable is exactly the check
       * people get wrong, so the server fingerprints what it actually sent.
       *
       * SHA-256, first eight hex characters: enough to compare against the
       * same hash of a local value, useless for recovering the key.
       */
      let detail = read.reason;
      if (isAdminEmail(merchant.email)) {
        const key = process.env.CIRCLE_API_KEY ?? "";
        const fp = key
          ? createHash("sha256").update(key.trim()).digest("hex").slice(0, 8)
          : "unset";
        /**
         * Which deployment answered, in its own words.
         *
         * Four Railway services run this image and only one serves a given
         * hostname, so "I set that variable" and "the process reading it has
         * that value" are different claims. Railway injects these, so the
         * reply names the service and environment that actually handled the
         * request rather than the one someone believes they edited.
         */
        const where = [
          process.env.RAILWAY_SERVICE_NAME,
          process.env.RAILWAY_ENVIRONMENT_NAME,
        ]
          .filter(Boolean)
          .join("/");
        detail += ` [key:${fp} wallet:${w.circleWalletId}${where ? ` svc:${where}` : ""}]`;
      }
      const reason = isAdminEmail(merchant.email) ? ` (${detail})` : "";
      return ok(res, {
        data: {
          usdcBalance: w.usdcBalance,
          updatedAt: w.balanceUpdatedAt?.toISOString() ?? null,
          fromCache: true,
          stale: true,
          error: `We couldn't reach Circle just now. This is the last balance we saw.${reason}`,
        },
      });
    }

    /**
     * USDC on the chain this deployment settles to.
     *
     * Matching on symbol alone writes whatever chain Circle lists first into
     * Merchant.usdcBalance — so a wallet registered on the wrong network
     * showed a testnet number as a real balance, or a zero that then CACHED,
     * which is the exact failure the comment above getCircleWalletBalances
     * describes.
     *
     * Money on another chain is reported rather than written. A stale balance
     * an operator can see is recoverable; a fresh zero over real money is the
     * thing that sent someone hunting.
     */
    const pick = usdcOnSettlementChain(read.balances);
    if (!pick.found && pick.elsewhere.length > 0) {
      const where = pick.elsewhere.map((b) => `${b.amount} on ${b.token.blockchain}`).join(", ");
      console.warn(
        `[portal/balance] ${dbId} wallet ${w.circleWalletId} holds USDC on the wrong chain ` +
          `(${where}); this deployment settles to ${circleBlockchain()} — check CIRCLE_BLOCKCHAIN`
      );
      return ok(res, {
        data: {
          usdcBalance: w.usdcBalance,
          updatedAt: w.balanceUpdatedAt?.toISOString() ?? null,
          fromCache: true,
          stale: true,
          error:
            `Your wallet's USDC is registered on ${pick.elsewhere[0]!.token.blockchain}, but this ` +
            `account settles on ${circleBlockchain()}. The funds are safe — this is a configuration ` +
            `problem on our side.`,
        },
      });
    }
    const liveBalance = pick.found?.amount ?? "0";

    await withRetry(() =>
      prisma.merchant.update({
        where: { id: dbId },
        data: walletWrite(portalScope(req).isTestMode, {
          usdcBalance: liveBalance,
          balanceUpdatedAt: new Date(),
        }),
      }),
    );

    return ok(res, {
      data: {
        usdcBalance: liveBalance,
        tokenId: pick.found?.token.id ?? null,
        walletId: w.circleWalletId,
        updatedAt: new Date().toISOString(),
        fromCache: false,
      },
    });
  } catch (e) {
    return serverError(res, "portal/wallet/circle/balance", e, "We couldn't read your balance.");
  }
});

// ─── POST /portal/circle/subscribe-webhook ────────────────────────────────────
// One-time call to register this platform's webhook URL with Circle.
// Circle will send transactions.inbound events to the given URL.

const subscribeWebhookSchema = z.object({
  url: z.string().url("Must be a valid HTTPS URL"),
});

portalRouter.post("/circle/subscribe-webhook", async (req, res) => {
  const parsed = subscribeWebhookSchema.safeParse(
    req.body.url ? req.body : { url: process.env.CIRCLE_WEBHOOK_URL },
  );
  if (!parsed.success) {
    return validationError(
      res,
      Object.fromEntries(
        Object.entries(parsed.error.flatten().fieldErrors).map(([k, v]) => [
          k,
          v?.[0] ?? "Invalid",
        ]),
      ),
    );
  }
  try {
    const result = await registerWebhookSubscription(parsed.data.url);
    console.log("[portal/circle/subscribe-webhook] Registered:", result);
    return ok(res, { subscriptionId: result.id, endpoint: result.endpoint });
  } catch (e) {
    console.error("[portal/circle/subscribe-webhook]", e);
    const message =
      e instanceof Error ? e.message : "Failed to register webhook";
    return err(res, message, 502);
  }
});

// ─── POST /portal/wallet/circle/withdraw ──────────────────────────────────────

const withdrawSchema = z.object({
  destinationAddress: z
    .string()
    .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid EVM address"),
  /**
   * Which chain to send from, as Circle codes it (BASE, ARB, OP, MONAD).
   *
   * Optional, and the route refuses rather than guesses when it is absent
   * and more than one chain holds USDC. The destination is the same EVM
   * address on every chain, so a wrong guess does not bounce — it delivers
   * real money on a chain the creator was not expecting, which is worse than
   * an error message.
   */
  blockchain: z.string().trim().toUpperCase().optional(),
  /** One of the creator's earlier wallets, to empty it. Must be theirs. */
  walletId: z.string().uuid().optional(),
  amount: z
    .string()
    .regex(/^\d+(\.\d+)?$/, "Invalid amount")
    .refine((v) => parseFloat(v) > 0, "Amount must be positive"),
});

portalRouter.post(
  "/wallet/circle/withdraw",
  requireStepUp("payout.withdraw"),
  async (req, res) => {
    const dbId = (req as PortalRequest).merchantDbId;
    const parsed = withdrawSchema.safeParse(req.body);
    if (!parsed.success) {
      return validationError(
        res,
        Object.fromEntries(
          Object.entries(parsed.error.flatten().fieldErrors).map(([k, v]) => [
            k,
            v?.[0] ?? "Invalid",
          ]),
        ),
      );
    }
    const { destinationAddress, amount } = parsed.data;
    try {
      const merchant = await withRetry(() =>
        prisma.merchant.findUniqueOrThrow({
          where: { id: dbId },
          select: WALLET_SELECT,
        }),
      );
      // Withdrawing spends real money, so the wallet must be the one for the
      // mode the merchant is actually in.
      const w = walletFor(merchant, portalScope(req).isTestMode);
      if (w.type !== "circle" || !w.circleWalletId) {
        return err(res, "No Circle wallet found", 404);
      }
      /**
       * DIRECT SETTLEMENT: withdraw FROM a chain, not from "the" chain.
       *
       * A creator holds a balance per chain their subscribers paid on, so
       * there is no single wallet to read. Each chain is its own Circle
       * wallet record — same address, different id — and the transfer has to
       * name the right one.
       */
      if (directSettlementEnabled()) {
        const multi = await readCreatorWalletChains(dbId);
        if (!multi.ok) {
          return err(res, "We couldn't check your balance just now. Try again shortly.", 503, "balance_unavailable");
        }
        const funded = multi.chains.filter((c) => c.read && c.usdc > 0n);
        const unread = multi.chains.filter((c) => !c.read);

        /**
         * Auto-select ONLY when the view is complete.
         *
         * One funded chain out of four read cleanly is an unambiguous answer.
         * One funded chain while another could not be read is not: the
         * unreadable one may hold more, and picking the only chain we can see
         * would move money from somewhere the creator did not choose, on an
         * incomplete picture. Ask instead.
         */
        const earlier = parsed.data.walletId
          ? multi.earlier.find((e) => e.walletId === parsed.data.walletId)
          : undefined;
        if (parsed.data.walletId && !earlier) {
          return err(res, "That wallet isn't one of yours.", 404, "wallet_not_found");
        }

        const chosen = earlier?.walletId
          ? { ...earlier, walletId: earlier.walletId, read: true }
          : parsed.data.blockchain
            ? multi.chains.find((c) => c.blockchain === parsed.data.blockchain)
            : funded.length === 1 && unread.length === 0
              ? funded[0]
              : undefined;

        if (!chosen) {
          if (parsed.data.blockchain) {
            const known = multi.chains.map((c) => c.blockchain).join(", ");
            return err(
              res,
              `Your wallet is not registered on ${parsed.data.blockchain}. Registered: ${known || "none"}.`,
              400,
              "chain_not_registered"
            );
          }
          if (funded.length === 0) {
            const hint =
              multi.missing.length > 0
                ? ` Your wallet is not registered on ${multi.missing.join(", ")}, so USDC paid there is not visible yet.`
                : "";
            return err(res, `No USDC balance found in your wallet.${hint}`, 404, "no_balance");
          }
          // Either several chains hold money, or one does and another could
          // not be read. Both mean the caller has to say which.
          const options = funded.map((c) => `${c.blockchain} (${formatUsdc(c.usdc)})`).join(", ");
          const caveat =
            unread.length > 0
              ? ` We couldn't read ${unread.map((c) => c.blockchain).join(", ")}, so this list may be incomplete.`
              : "";
          return err(
            res,
            `Choose which chain to withdraw from: ${options}.${caveat}`,
            400,
            "chain_required"
          );
        }

        if (chosen.usdc < parseUsdc(amount)) {
          return err(
            res,
            `Insufficient balance on ${chosen.blockchain}. Available: ${formatUsdc(chosen.usdc)} USDC`,
            400
          );
        }

        // The token id is per chain, so it comes from THAT wallet's balances.
        const chainRead = await getCircleWalletBalances(chosen.walletId);
        if (!chainRead.ok) {
          return err(res, "We couldn't check your balance just now. Try again shortly.", 503, "balance_unavailable");
        }
        const token = chainRead.balances.find((b) => b.token.symbol === "USDC");
        if (!token) {
          if (earlier) {
            return err(
              res,
              "Your wallet provider hasn't picked up this wallet's balance yet. The money is safe. Try again in a few minutes.",
              409,
              "balance_not_indexed"
            );
          }
          return err(res, `No USDC on ${chosen.blockchain} to withdraw.`, 404, "no_balance");
        }

        const { userToken, encryptionKey } = await getCircleUserToken(dbId);
        const { challengeId } = await createCircleTransferChallenge(
          userToken,
          chosen.walletId,
          token.token.id,
          destinationAddress,
          amount
        );
        console.log(
          `[portal/withdraw] ${dbId} withdrawing ${amount} USDC from ${chosen.blockchain}`
        );
        return ok(res, {
          userToken,
          encryptionKey,
          challengeId,
          blockchain: chosen.blockchain,
          appId: process.env.NEXT_PUBLIC_CIRCLE_APP_ID,
        });
      }

      const read = await getCircleWalletBalances(w.circleWalletId);
      // Distinguished from an empty wallet on purpose: this guards a withdrawal,
      // and "you have no USDC" is the wrong thing to tell someone whose balance
      // we simply could not read.
      if (!read.ok) {
        console.warn(`[portal/withdraw] ${dbId} Circle read failed: ${read.reason}`);
        return err(res, "We couldn't check your balance just now. Try again shortly.", 503, "balance_unavailable");
      }
      /**
       * USDC on the chain this deployment settles to, not merely "a USDC".
       *
       * Picking by symbol sends a withdrawal out on whatever chain Circle
       * happens to list first, and reports "no balance" when the wallet was
       * registered on the other network — over money that is on-chain and
       * visible in a block explorer. The two are told apart below because an
       * operator can act on one and not the other.
       */
      const pick = usdcOnSettlementChain(read.balances);
      if (!pick.found) {
        if (pick.elsewhere.length > 0) {
          const where = pick.elsewhere.map((b) => `${b.amount} on ${b.token.blockchain}`).join(", ");
          console.warn(
            `[portal/withdraw] ${dbId} wallet ${w.circleWalletId} holds USDC on the wrong chain ` +
              `(${where}); this deployment settles to ${circleBlockchain()} — check CIRCLE_BLOCKCHAIN`
          );
          return err(
            res,
            `Your wallet's USDC is registered on ${pick.elsewhere[0]!.token.blockchain}, but this ` +
              `account settles on ${circleBlockchain()}. Contact support — this is a configuration ` +
              `problem on our side, not a missing balance.`,
            409,
            "wallet_wrong_chain"
          );
        }
        return err(res, "No USDC balance found in your wallet", 404);
      }
      const usdc = pick.found;
      if (parseFloat(usdc.amount) < parseFloat(amount)) {
        return err(
          res,
          `Insufficient balance. Available: ${usdc.amount} USDC`,
          400,
        );
      }
      const { userToken, encryptionKey } = await getCircleUserToken(dbId);
      const { challengeId } = await createCircleTransferChallenge(
        userToken,
        w.circleWalletId,
        usdc.token.id,
        destinationAddress,
        amount,
      );
      return ok(res, {
        userToken,
        encryptionKey,
        challengeId,
        appId: process.env.NEXT_PUBLIC_CIRCLE_APP_ID,
      });
    } catch (e) {
      console.error("[portal/wallet/circle/withdraw]", e);
      const message =
        e instanceof Error ? e.message : "Failed to initiate withdrawal";
      return err(res, message, 502);
    }
  },
);

// ─── POST /portal/webhooks ────────────────────────────────────────────────────

const createWebhookSchema = z.object({
  // Shape only. Whether we are willing to POST there is decided by
  // assertDeliverableUrl below, which resolves the host — zod cannot do DNS.
  url: z.string().url("Must be a valid URL").max(500),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1, "Select at least one event"),
});

portalRouter.post("/webhooks", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  const parsed = createWebhookSchema.safeParse(req.body);
  if (!parsed.success) {
    return validationError(
      res,
      Object.fromEntries(
        Object.entries(parsed.error.flatten().fieldErrors).map(([k, v]) => [
          k,
          v?.[0] ?? "Invalid",
        ]),
      ),
    );
  }
  const { url, events } = parsed.data;

  // The picker disables what this account cannot receive; this is the refusal
  // that counts, because the form is not the only way to reach this route. An
  // endpoint subscribed to an event that can never fire is a silent failure the
  // developer has no way to diagnose.
  const merchantForEvents = await prisma.merchant.findUnique({
    where: { id: dbId },
    select: { externalRailEnabled: true },
  });
  const allowed = new Set<string>(
    subscribableEvents({ externalRailEnabled: merchantForEvents?.externalRailEnabled ?? false })
  );
  const refused = events.filter((e) => !allowed.has(e));
  if (refused.length > 0) {
    return validationError(res, {
      events:
        `${refused.join(", ")} ${refused.length === 1 ? "belongs" : "belong"} to the payment rail, ` +
        `which is not enabled on this account — nothing would ever be delivered. Ask us to enable ` +
        `the rail, or remove ${refused.length === 1 ? "it" : "them"}.`,
    });
  }

  // Registering an endpoint makes this server dial an address the merchant
  // chose — see lib/webhooks/url-guard.ts.
  try {
    await assertDeliverableUrl(url);
  } catch (e) {
    if (e instanceof WebhookUrlError)
      return validationError(res, { url: e.message });
    throw e;
  }

  const secret = `whsec_${randomBytes(24).toString("hex")}`;
  try {
    const endpoint = await prisma.webhookEndpoint.create({
      data: {
        endpointId: ids.webhook(),
        merchantId: dbId,
        // Same omission as plans: the schema default would make an endpoint
        // created on the live dashboard a test endpoint, signing live
        // deliveries never because it would never receive one.
        isTestMode: portalScope(req).isTestMode,
        url,
        events,
        secret,
        isActive: true,
      },
    });
    return created(res, {
      id: endpoint.endpointId,
      url: endpoint.url,
      events: endpoint.events,
      secret: endpoint.secret,
    });
  } catch (e) {
    return serverError(res, "portal/webhooks POST", e, "We couldn't create that endpoint.");
  }
});

// ─── DELETE /portal/webhooks/:id ─────────────────────────────────────────────

portalRouter.delete("/webhooks/:id", async (req, res) => {
  const dbId = (req as unknown as PortalRequest).merchantDbId;
  const endpointId = req.params.id;
  try {
    const count = await prisma.webhookEndpoint.updateMany({
      where: { endpointId, merchantId: dbId, isActive: true },
      data: { isActive: false },
    });
    if (count.count === 0) return err(res, "Endpoint not found", 404);
    return ok(res, { success: true });
  } catch (e) {
    return serverError(res, "portal/webhooks DELETE", e, "We couldn't delete that endpoint.");
  }
});

// ─── Webhook signing secrets ─────────────────────────────────────────────────
//
// Each endpoint carries its own secret, and it is what actually signs deliveries
// (lib/webhooks/delivery.ts). It is a bearer credential: anyone holding it can
// forge events into the merchant's system, so it is never included in the
// endpoint listing — it is fetched deliberately, one endpoint at a time, behind
// a confirmation.

portalRouter.post(
  "/webhooks/:id/secret",
  requireStepUp("webhook.reveal"),
  async (req, res) => {
    const dbId = (req as unknown as PortalRequest).merchantDbId;
    try {
      const endpoint = await prisma.webhookEndpoint.findFirst({
        where: {
          endpointId: req.params.id as string,
          ...portalScope(req),
          isActive: true,
        },
        select: { secret: true },
      });
      if (!endpoint) return err(res, "Endpoint not found", 404);
      return ok(res, { secret: endpoint.secret });
    } catch (e) {
      return serverError(res, "portal/webhooks secret", e, "We couldn't read that signing secret.");
    }
  },
);

/// Replaces the secret. Deliveries signed with the old one stop verifying the
/// moment this returns, so the client asks first and hands back the new value
/// once — there is no undo and no second copy.
portalRouter.post(
  "/webhooks/:id/roll",
  requireStepUp("webhook.roll"),
  async (req, res) => {
    const dbId = (req as unknown as PortalRequest).merchantDbId;
    try {
      const endpoint = await prisma.webhookEndpoint.findFirst({
        where: {
          endpointId: req.params.id as string,
          ...portalScope(req),
          isActive: true,
        },
        select: { id: true },
      });
      if (!endpoint) return err(res, "Endpoint not found", 404);

      const secret = `whsec_${randomBytes(24).toString("hex")}`;
      await prisma.webhookEndpoint.update({
        where: { id: endpoint.id },
        data: { secret },
      });
      return ok(res, { secret });
    } catch (e) {
      return serverError(res, "portal/webhooks roll", e, "We couldn't replace that signing secret.");
    }
  },
);

// ─── POST /portal/api-keys/regenerate ────────────────────────────────────────

portalRouter.post(
  "/api-keys/regenerate",
  requireStepUp("apikey.regenerate"),
  async (req, res) => {
    const dbId = (req as PortalRequest).merchantDbId;
    try {
      const parsed = apiKeyRegenerateSchema.safeParse(req.body);
      const name =
        parsed.success && parsed.data.name ? parsed.data.name : "Default";

      /**
       * Mints for the mode the dashboard is in, and only that one.
       *
       * Live is refused unless the account is activated for it. The toggle
       * already refuses to enter live mode without that, so reaching here
       * means a stale session or a direct call — either way the answer is the
       * same, and issuing a live key to an account that cannot use one would
       * hand someone a credential that 403s wherever they send it.
       */
      const { isTestMode } = portalScope(req);
      if (!isTestMode) {
        const { isLive } = await prisma.merchant.findUniqueOrThrow({
          where: { id: dbId },
          select: { isLive: true },
        });
        if (!isLive) {
          return err(
            res,
            "This account is not activated for live mode yet, so there is no live key to " +
              "issue. Verify your business under Settings → Request live access to go live.",
            403,
            "not_live"
          );
        }
      }

      const key = ids.apiKey(!isTestMode);
      const keyHash = hmacKey(key);
      const keyPrefix = key.slice(0, 16); // e.g. "test_a1b2c3d4e5f6"

      await prisma.merchant.update({
        where: { id: dbId },
        data: isTestMode
          ? { testKeyHash: keyHash, testKeyName: name, testKeyPrefix: keyPrefix }
          : { liveKeyHash: keyHash, liveKeyName: name, liveKeyPrefix: keyPrefix },
      });

      console.log(`[portal/api-keys] ${dbId} issued a ${isTestMode ? "test" : "live"} key`);
      return ok(res, { key, name, prefix: keyPrefix, test_mode: isTestMode });
    } catch (e) {
      return serverError(res, "portal/api-keys/regenerate", e, "We couldn't generate a new API key.");
    }
  },
);

// ─── Cross-chain payouts (NEAR Intents) ───────────────────────────────────────
/**
 * Every success in this section goes out as `{ data }`.
 *
 * `ok()` sends its payload exactly as given, and every other portal route
 * wraps itself — `/withdrawals` returns `ok(res, { data: rows })`. These
 * routes did not, while the dashboard read `.data` from all of them. So in
 * production the destinations list came back empty, quotes and withdrawals
 * looked failed, accepting the terms reported an error after the server had
 * saved it, and payouts never reached Recent activity. One helper for the
 * whole section, so a new route cannot forget again.
 */
const okData = <T,>(res: Parameters<typeof ok>[0], data: T) => ok(res, { data });

//
// QUOTE ONLY. Both routes below are dry: they price a payout to a chain we do
// not settle on and return nothing that can be paid into. Execution is a
// separate decision, and a separate route when it comes.
//
// The partner key lives on the server, which is the reason these exist at all
// rather than the dashboard calling 1Click directly — in a Vite bundle the key
// would be readable from the network tab.

// ─── GET /portal/payouts/destinations ─────────────────────────────────────────

portalRouter.get("/payouts/destinations", async (req, res) => {
  const from = typeof req.query.from === "string" ? req.query.from : "";
  const dbId = (req as PortalRequest).merchantDbId;
  const scope = portalScope(req);
  try {
    const [list, merchant] = await Promise.all([
      nearDestinations(oneClickChainFor(from) ?? undefined),
      withRetry(() =>
        prisma.merchant.findUnique({ where: { id: dbId }, select: { nearPayoutTermsAt: true } }),
      ),
    ]);
    return okData(res, {
      destinations: list,
      /**
       * Sent with the list the panel already fetches, so the terms do not
       * cost a second round-trip — and so the boxes never flash on screen
       * for someone who accepted them a month ago.
       */
      terms_accepted_at: merchant?.nearPayoutTermsAt?.toISOString() ?? null,
      /**
       * Whether the button does anything, decided by the server.
       *
       * The browser cannot know: the flag, the mode and the allowlist all
       * live here. A client guessing would eventually guess "enabled" on a
       * deployment where it is not, and the creator would meet the refusal
       * after filling the form instead of before.
       */
      execution_enabled: payoutsEnabled({ isTestMode: scope.isTestMode, merchantId: dbId }),
      execution_closed_reason: payoutsClosedReason({ isTestMode: scope.isTestMode, merchantId: dbId }),
      /**
       * Said once, here, so the UI never has to hardcode a fee it might
       * outlive. 1bp with a key, 25bp without — and a deployment that lost
       * the variable should say so on screen rather than quote 24bp light.
       */
      execution_fee_bps: EXECUTION_FEE_BPS(),
      partner_key: hasPartnerKey(),
      unavailable: Object.entries(DESTINATIONS_OFF).map(([chain, why]) => ({
        chain,
        label: nearChainLabel(chain),
        why,
      })),
    });
  } catch (e) {
    return serverError(res, "portal/payouts/destinations", e, "We couldn't list payout destinations.");
  }
});

// ─── POST /portal/payouts/quote ───────────────────────────────────────────────

const payoutQuoteSchema = z.object({
  /** Circle's code for the chain the balance sits on: BASE, ARB, OP, MONAD. */
  from: z.string().trim().toUpperCase(),
  /** 1Click's slug for where it should land: sol, tron, pol, … */
  to: z.string().trim().toLowerCase(),
  asset: z.enum(PAYOUT_SYMBOLS),
  amount: z
    .string()
    .regex(/^\d+(\.\d+)?$/, "Invalid amount")
    .refine((v) => parseFloat(v) > 0, "Amount must be positive"),
  /** Where it lands. Shape-checked per chain before 1Click is asked. */
  recipient: z.string().trim().min(2).max(120),
});

portalRouter.post("/payouts/quote", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  const parsed = payoutQuoteSchema.safeParse(req.body);
  if (!parsed.success) {
    return validationError(
      res,
      Object.fromEntries(
        Object.entries(parsed.error.flatten().fieldErrors).map(([k, v]) => [k, v?.[0] ?? "Invalid"]),
      ),
    );
  }
  const { from, to, asset, amount, recipient } = parsed.data;
  const fromSlug = oneClickChainFor(from);
  if (!fromSlug) return err(res, `We don't settle on ${from}, so there is nothing to pay out from it.`, 400);

  try {
    /**
     * The refund address is the creator's OWN payout wallet, never the
     * recipient they just typed.
     *
     * A route can fail after the deposit is made, and the refund goes back on
     * the ORIGIN chain. Sending it to a destination-chain address would put
     * the money somewhere that address may not exist.
     */
    const merchant = await withRetry(() =>
      prisma.merchant.findUniqueOrThrow({ where: { id: dbId }, select: WALLET_SELECT }),
    );
    const w = walletFor(merchant, portalScope(req).isTestMode);
    const refundTo = w.address;
    if (!refundTo) return err(res, "Set up your payout wallet first.", 409, "no_payout_wallet");

    const result = await quotePayout({
      fromChain: fromSlug,
      toChain: to,
      symbol: asset,
      amount,
      recipient,
      refundTo,
    });
    if (!result.ok) return err(res, result.why, 422, "no_route");
    return okData(res, { quote: result.quote, from, to, asset });
  } catch (e) {
    return serverError(res, "portal/payouts/quote", e, "We couldn't price that payout.");
  }
});

// ─── POST /portal/payouts/accept-terms ────────────────────────────────────────

/**
 * Record that this merchant has accepted the cross-chain payout terms.
 *
 * IDEMPOTENT, AND FIRST WRITE WINS. Re-accepting does not move the date: the
 * date is the evidence, and overwriting it on every later visit would erase
 * exactly the fact worth keeping. A creator who wants to see the terms again
 * reads them; they do not re-sign them.
 */
portalRouter.post("/payouts/accept-terms", async (req, res) => {
  const dbId = (req as PortalRequest).merchantDbId;
  try {
    const existing = await withRetry(() =>
      prisma.merchant.findUniqueOrThrow({
        where: { id: dbId },
        select: { nearPayoutTermsAt: true },
      }),
    );
    if (existing.nearPayoutTermsAt) {
      return okData(res, { accepted_at: existing.nearPayoutTermsAt.toISOString(), already: true });
    }
    const at = new Date();
    await withRetry(() =>
      prisma.merchant.update({ where: { id: dbId }, data: { nearPayoutTermsAt: at } }),
    );
    console.log(`[portal/payouts] ${dbId} accepted the cross-chain payout terms`);
    return okData(res, { accepted_at: at.toISOString(), already: false });
  } catch (e) {
    return serverError(res, "portal/payouts/accept-terms", e, "We couldn't record that.");
  }
});

// ─── POST /portal/payouts/execute ─────────────────────────────────────────────
//
// THE ONLY ROUTE HERE THAT MOVES MONEY. It takes a real quote, writes the
// record BEFORE the transfer is offered, and hands back a Circle challenge.
//
// The order matters and is the point: if the row were written after the
// transfer, a browser closed in between would leave USDC sitting at a deposit
// address nothing in this system knows about. Writing first means the worst
// case is a row that never gets a deposit, which the poller closes by itself.

const executeSchema = z.object({
  from: z.string().trim().toUpperCase(),
  to: z.string().trim().toLowerCase(),
  asset: z.enum(PAYOUT_SYMBOLS),
  amount: z
    .string()
    .regex(/^\d+(\.\d+)?$/, "Invalid amount")
    .refine((v) => parseFloat(v) > 0, "Amount must be positive"),
  recipient: z.string().trim().min(2).max(120),
});

portalRouter.post(
  "/payouts/execute",
  requireStepUp("payout.withdraw"),
  async (req, res) => {
    const dbId = (req as PortalRequest).merchantDbId;
    const scope = portalScope(req);

    // The flag first, before anything is quoted or read. A refusal should cost
    // nothing and reach the creator before they have waited for a network.
    const closed = payoutsClosedReason({ isTestMode: scope.isTestMode, merchantId: dbId });
    if (closed) return err(res, closed, 403, "payouts_disabled");

    const parsed = executeSchema.safeParse(req.body);
    if (!parsed.success) {
      return validationError(
        res,
        Object.fromEntries(
          Object.entries(parsed.error.flatten().fieldErrors).map(([k, v]) => [k, v?.[0] ?? "Invalid"]),
        ),
      );
    }
    const { from, to, asset, amount, recipient } = parsed.data;
    const fromSlug = oneClickChainFor(from);
    if (!fromSlug) return err(res, `We don't settle on ${from}.`, 400);

    try {
      const merchant = await withRetry(() =>
        prisma.merchant.findUniqueOrThrow({
          where: { id: dbId },
          select: { ...WALLET_SELECT, nearPayoutTermsAt: true },
        }),
      );

      // The terms are a precondition, not a formality. A creator who has not
      // accepted them cannot have been shown the finality warning.
      if (!merchant.nearPayoutTermsAt) {
        return err(res, "Accept the cross-chain payout terms first.", 409, "terms_required");
      }

      const w = walletFor(merchant, scope.isTestMode);
      if (w.type !== "circle" || !w.circleWalletId) {
        return err(res, "This path needs a Sweep-held payout wallet.", 409, "no_circle_wallet");
      }
      const refundTo = w.address;
      if (!refundTo) return err(res, "Set up your payout wallet first.", 409, "no_payout_wallet");

      /**
       * The chain's own wallet record and token id, and a balance check
       * against THAT chain.
       *
       * Under direct settlement each chain is a separate Circle wallet with
       * the same address, so "the" wallet is not a thing — and a transfer
       * naming the wrong one fails after the creator has entered their PIN.
       */
      const multi = await readCreatorWalletChains(dbId);
      if (!multi.ok) {
        return err(res, "We couldn't check your balance just now. Try again shortly.", 503, "balance_unavailable");
      }
      const chosen = multi.chains.find((c) => c.blockchain === from);
      if (!chosen || !chosen.read) {
        return err(res, `We couldn't read your ${from} balance just now.`, 503, "balance_unavailable");
      }
      if (chosen.usdc < parseUsdc(amount)) {
        return err(
          res,
          `Insufficient balance on ${from}. Available: ${formatUsdc(chosen.usdc)} USDC`,
          400,
        );
      }
      const chainRead = await getCircleWalletBalances(chosen.walletId);
      if (!chainRead.ok) {
        return err(res, "We couldn't check your balance just now. Try again shortly.", 503, "balance_unavailable");
      }
      const token = chainRead.balances.find((b) => b.token.symbol === "USDC");
      if (!token) return err(res, `No USDC on ${from} to withdraw.`, 404, "no_balance");

      // Only now, with everything else verified, do we take a quote that
      // returns somewhere to pay.
      const live = await openPayout({
        fromChain: fromSlug,
        toChain: to,
        symbol: asset,
        amount,
        recipient,
        refundTo,
      });
      if (!live.ok) return err(res, live.why, 422, "no_route");
      const q = live.quote;

      const payout = await withRetry(() =>
        prisma.crossChainPayout.create({
          data: {
            payoutId: `cxp_${randomBytes(9).toString("hex")}`,
            merchantId: dbId,
            isTestMode: scope.isTestMode,
            fromChain: fromSlug,
            toChain: to,
            asset,
            amount: parseUsdc(amount),
            recipient,
            refundTo,
            depositAddress: q.depositAddress,
            depositMemo: q.depositMemo,
            quotedOut: parseUsdc(q.amountOut),
            minOut: parseUsdc(q.minAmountOut),
            withdrawFee: parseUsdc(q.withdrawFee),
            deadline: new Date(q.deadline),
            inactiveAt: q.timeWhenInactive ? new Date(q.timeWhenInactive) : null,
            status: "created",
          },
        }),
      );

      const { userToken, encryptionKey } = await getCircleUserToken(dbId);
      const { challengeId } = await createCircleTransferChallenge(
        userToken,
        chosen.walletId,
        token.token.id,
        q.depositAddress,
        amount,
      );

      await withRetry(() =>
        prisma.crossChainPayout.update({
          where: { id: payout.id },
          data: { status: "depositing" },
        }),
      );

      console.log(
        `[portal/payouts] ${dbId} ${payout.payoutId} ${amount} USDC ${fromSlug}→${to}/${asset}`,
      );
      return okData(res, {
        payout_id: payout.payoutId,
        userToken,
        encryptionKey,
        challengeId,
        appId: process.env.NEXT_PUBLIC_CIRCLE_APP_ID,
        quote: payoutView(payout),
      });
    } catch (e) {
      return serverError(res, "portal/payouts/execute", e, "We couldn't start that payout.");
    }
  },
);

// ─── POST /portal/payouts/:id/deposited ───────────────────────────────────────
//
// The browser reporting that Circle accepted the PIN. Advisory only — the
// poller would reach the same conclusion from 1Click — but it moves the row
// off "depositing" immediately, so a creator who closes the tab has a record
// that already says the money left.

portalRouter.post("/payouts/:id/deposited", async (req, res) => {
  const dbId = (req as unknown as PortalRequest).merchantDbId;
  try {
    const row = await withRetry(() =>
      prisma.crossChainPayout.findFirst({
        where: { payoutId: String(req.params.id), merchantId: dbId },
      }),
    );
    if (!row) return err(res, "No such payout.", 404);
    if (row.status !== "created" && row.status !== "depositing") {
      return okData(res, { payout: payoutView(row) });
    }
    const updated = await withRetry(() =>
      prisma.crossChainPayout.update({
        where: { id: row.id },
        data: { status: "pending_deposit", depositedAt: new Date() },
      }),
    );
    return okData(res, { payout: payoutView(updated) });
  } catch (e) {
    return serverError(res, "portal/payouts/deposited", e, "We couldn't update that payout.");
  }
});

// ─── GET /portal/payouts/:id ──────────────────────────────────────────────────
//
// Refreshes from 1Click on the way past, because the creator is watching this
// one right now and a minute of cron latency is the difference between a
// progress indicator and a frozen screen.

portalRouter.get("/payouts/:id", async (req, res) => {
  const dbId = (req as unknown as PortalRequest).merchantDbId;
  try {
    const row = await withRetry(() =>
      prisma.crossChainPayout.findFirst({
        where: { payoutId: String(req.params.id), merchantId: dbId },
      }),
    );
    if (!row) return err(res, "No such payout.", 404);
    const fresh = await recordPayoutProgress(row).catch(() => row);
    return okData(res, { payout: payoutView(fresh) });
  } catch (e) {
    return serverError(res, "portal/payouts/:id", e, "We couldn't check that payout.");
  }
});

// ─── GET /portal/payouts ──────────────────────────────────────────────────────
//
// The list the dashboard's recent activity reads. Not refreshed per row: a
// list of five would mean five upstream calls on every dashboard load, and
// the poller is already keeping them current.

portalRouter.get("/payouts", async (req, res) => {
  const limit = Number(req.query.limit);
  const take = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 100) : 20;
  try {
    const rows = await withRetry(() =>
      prisma.crossChainPayout.findMany({
        where: {
          merchantId: (req as PortalRequest).merchantDbId,
          isTestMode: portalScope(req).isTestMode,
          // A quote nobody acted on is not activity. Only rows where a
          // transfer was at least offered belong in a creator's history.
          status: { not: "created" },
        },
        orderBy: { createdAt: "desc" },
        take,
      }),
    );
    return okData(res, rows.map(payoutView));
  } catch (e) {
    return serverError(res, "portal/payouts", e, "We couldn't load your cross-chain payouts.");
  }
});

// ─── Business verification (KYB) through Concordium ───────────────────────────
//
// A merchant proves its company identity — issued after real KYB by a business
// identity provider (Global FinReg on mainnet) — with a zero-knowledge proof
// from its Concordium wallet. Verified here against the chain, then saved, and
// shown to payers as a badge on the hosted and rail checkouts.

/**
 * Live access follows business verification on the live deployment: a merchant
 * whose company identity verifies on mainnet is activated there and then, with
 * no manual review. The operators are told after the fact, with the company
 * that was verified, so an activation they would not have made is visible.
 *
 * Only ever turns live ON. A lapsed identity hides the badge but leaves the
 * account live, so a renewal does not fail for a subscriber because the
 * merchant's paperwork expired.
 *
 * Returns whether this call activated the account.
 */
async function activateLiveFromKyb(dbId: string): Promise<boolean> {
  if (!isMainnet() || kybNetwork() !== "mainnet") return false;
  const kyb = await getKybForMerchant(dbId);
  if (kyb.status !== "verified" || !kyb.record) return false;
  const now = new Date();
  // Conditional on isLive=false, so two verifications racing activate once.
  const { count } = await withRetry(() =>
    prisma.merchant.updateMany({
      where: { id: dbId, isLive: false },
      data: { isLive: true, liveGrantedAt: now, liveGrantedBy: "kyb:concordium" },
    })
  );
  if (count === 0) return false;
  await withRetry(() =>
    prisma.merchant.updateMany({ where: { id: dbId, liveRequestedAt: null }, data: { liveRequestedAt: now } })
  );
  const m = await prisma.merchant.findUnique({ where: { id: dbId }, select: { merchantId: true, name: true, email: true } });
  console.log(`[portal/live] ${m?.merchantId} activated for live by Concordium business verification (${kyb.record.legal_name})`);
  const recipients = adminNotificationRecipients();
  if (recipients.length && m) {
    const r = kyb.record;
    await queueEmail({
      to: recipients.join(", "),
      subject: `Live access activated — ${m.name}`,
      html:
        `<p><strong>${m.name}</strong> &lt;${m.email}&gt; (${m.merchantId}) verified its business through ` +
        `Concordium and was activated for live mode automatically.</p>` +
        `<p>Legal name: ${r.legal_name}<br>` +
        `${r.lei ? `LEI: ${r.lei}<br>` : ""}${r.business_number ? `Registration number: ${r.business_number}<br>` : ""}` +
        `Country: ${r.legal_country}<br>Identity provider: ${r.identity_provider.name ?? r.identity_provider.index}<br>` +
        `Concordium account: ${r.concordium_account}</p>` +
        `<p>Deactivate from the operator screen if this account should not be live.</p>`,
      text:
        `${m.name} <${m.email}> (${m.merchantId}) verified its business (${r.legal_name}, ${r.legal_country}) ` +
        `through Concordium and was activated for live mode automatically.`,
    }).catch((e) => console.error("[portal/live] activation notice failed:", e));
  }
  return true;
}

// ─── GET /portal/kyb ──────────────────────────────────────────────────────────

portalRouter.get("/kyb", async (req, res) => {
  try {
    const dbId = (req as PortalRequest).merchantDbId;
    const kyb = await getKybForMerchant(dbId);
    const m = await prisma.merchant.findUnique({ where: { id: dbId }, select: { isLive: true } });
    return ok(res, {
      data: {
        ...kyb,
        // On the sandbox there is nothing to unlock: it is live by definition.
        live: !isMainnet() || Boolean(m?.isLive),
        verification_required_for_live: isMainnet(),
        // What the wallet must hold, so the page can say so before asking.
        accepted_identity_providers: businessIdps(),
      },
    });
  } catch (e) {
    return serverError(res, "portal/kyb", e, "We couldn't load your verification status.");
  }
});

// ─── POST /portal/kyb/challenge ───────────────────────────────────────────────

const kybStartSchema = z.object({ mode: z.enum(["lei", "registry"]).default("lei") });

portalRouter.post("/kyb/challenge", async (req, res) => {
  const parsed = kybStartSchema.safeParse(req.body ?? {});
  if (!parsed.success) return err(res, "mode must be lei or registry", 400);
  try {
    const dbId = (req as PortalRequest).merchantDbId;
    return ok(res, { data: await createKybChallenge(dbId, parsed.data.mode) });
  } catch (e) {
    return serverError(res, "portal/kyb/challenge", e, "We couldn't start verification.");
  }
});

// ─── POST /portal/kyb/verify ──────────────────────────────────────────────────

const kybVerifyBody = z.object({
  challenge: z.string().regex(/^[0-9a-f]{64}$/),
  // The wallet's VerifiablePresentation, as the JSON string it serialises to.
  presentation: z.string().min(2).max(200_000),
});

portalRouter.post("/kyb/verify", async (req, res) => {
  const parsed = kybVerifyBody.safeParse(req.body ?? {});
  if (!parsed.success) return err(res, "challenge and presentation are required", 400);
  const dbId = (req as PortalRequest).merchantDbId;
  try {
    // The request is consumed only if it was issued to THIS merchant.
    const result = await verifyKybPresentation(parsed.data.presentation, parsed.data.challenge, dbId);
    await saveKybVerification(result);
    console.log(
      `[portal/kyb] ${dbId} VERIFIED ${result.attributes.legalName} ` +
        `(${result.attributes.lei ?? result.attributes.businessNumber}, ${result.attributes.legalCountry}) ` +
        `via IdP ${result.identityProvider.index} on ${result.network}, valid until ${result.validUntil.toISOString().slice(0, 10)}`,
    );
    await activateLiveFromKyb(dbId);
    const m = await prisma.merchant.findUnique({ where: { id: dbId }, select: { isLive: true } });
    return ok(res, {
      data: {
        ...(await getKybForMerchant(dbId)),
        live: !isMainnet() || Boolean(m?.isLive),
        verification_required_for_live: isMainnet(),
      },
    });
  } catch (e) {
    if (e instanceof KybRefusal) {
      console.warn(`[portal/kyb] ${dbId} refused (${e.code}): ${e.message}`);
      return err(res, e.message, 422, e.code);
    }
    return serverError(res, "portal/kyb/verify", e, "Verification failed unexpectedly.");
  }
});
