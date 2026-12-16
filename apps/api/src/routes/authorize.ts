// The subscriber-facing side of the external rail: /authorize/:mandate_id.
//
// Unauthenticated by design — the subscriber has no Sweep account and never will.
// The mandate id in the link is the credential, exactly as the checkout session id
// is, and mutations additionally carry the session_token the GET hands back. That
// is the same trust model checkout already runs on: whoever holds the link can act
// on it, which is why linkExpiresAt is short and separate from the mandate's own
// expiry.
//
// Risk 03 from the design lives here. On hosted checkout, Sweep shows the
// subscriber exactly what they agree to. On the rail, Sweep executes charges for
// terms it never set — so this page is the only place a person sees the ceiling
// and the period before signing, and nothing downstream re-confirms it. Every
// field the page needs to say that plainly is returned below.

import { publicKybBadge } from "../lib/kyb/store";
import { settlementPayeeAddress } from "../lib/chain/settlement-target";
import { Router } from "express";
import { z } from "zod";
import type { Address, Hex } from "viem";
import { prisma } from "../lib/prisma";
import { ids } from "../lib/ids";
import { ok, err, serverError } from "../lib/response";
import { decodePeriodTransferTerms, delegationIdentity } from "../lib/chain/delegation";
import { getRelayerAddress, settlementIsSeparate } from "../lib/chain/signers";
import { delegateAddressForNewGrant } from "../lib/chain/delegate-msca";
import { directSettlementEnabled, settlementPayees } from "../lib/chain/direct-settlement";
import { WALLET_SELECT, walletFor, type WalletColumns } from "../lib/merchant-wallet";

/**
 * A mandate cannot be authorized because the merchant has no usable payout
 * wallet. Thrown rather than returned so it cannot be ignored by a caller
 * that only reads `targets`: a grant with no payee is a grant nobody can
 * redeem.
 */
class PayeeUnavailable extends Error {}
import { sendRailAuthorizationEmail } from "../lib/email/rail-authorization";
import { notifyGrantAdded } from "../lib/rail-grant-events";
import { supportedSourceChains } from "../lib/gateway/chains";
import { topUpForUpgrade } from "../lib/gas-topup";
import { fireWebhook } from "../lib/webhooks/delivery";
import {
  requestEmailOtp,
  verifyEmailOtp,
  verifyEmailToken,
  normalizeEmail,
  resolveCheckoutCustomer,
  issueEmailToken,
  OtpError,
} from "../lib/checkout/identity";

export const authorizeRouter = Router();

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

interface MandateForPage {
  id: string;
  mandateId: string;
  externalRef: string;
  email: string | null;
  verifiedEmail: string | null;
  emailVerifiedAt: Date | null;
  walletAddress: string | null;
  maxAmount: bigint;
  interval: string;
  periodDuration: number;
  chains: string[];
  status: string;
  expiresAt: Date;
  linkExpiresAt: Date;
  returnUrl: string | null;
  sessionToken: string;
  merchantId: string;
  /// Scopes the payout wallet: a live mandate must pin the live wallet.
  isTestMode: boolean;
  /// WalletColumns, because under direct settlement the merchant's payout
  /// wallet is the payee pinned into the signed permission.
  merchant: { name: string; merchantId: string } & WalletColumns;
}

/// The chains this mandate can actually be granted on, as the grant loop wants
/// them.
///
/// ARC IS NOT ONE OF THEM — but not for the reason this comment used to give.
///
/// The old reason was the SubscriptionManager: recurring authority on Arc was an
/// ERC-2612 permit to that contract, drawn by the platform as arbiter. That
/// contract is retired and paused, lib/subscriptions/allowance.ts is gone, and
/// nothing of ours is called on any chain. The conclusion outlived its reasons.
///
/// The real reason, established by attempting it on 2026-10-05:
///
///   MetaMask will not sign a delegation for an account on Arc. The request is
///   refused with "External signature requests cannot sign delegations for
///   internal accounts" — it does not treat the account as a smart account on
///   that chain, so there is no delegator to sign.
///
/// Everything else is in place, which is why this is worth revisiting rather
/// than assuming settled. Arc accepts EIP-7702 and the account upgrades to the
/// SAME implementation as every source chain (0x63c0c19a…E32B). The
/// DelegationManager and all four enforcers ARE deployed on Arc at the canonical
/// addresses. The blocker is wallet-side support, not the chain and not us.
///
/// The reliable predictor is the kit's own registry: getSmartAccountsEnvironment
/// throws "No contracts found for version 1.3.0 chain 5042002" for Arc, and
/// returns an environment for Base, Arbitrum and OP Sepolia — which is exactly
/// the set where granting works. apps/web/src/lib/delegation/upgrade.ts exports
/// supportsDelegation() for that check; it now runs BEFORE the 7702 prompt, so a
/// subscriber on an unsupported chain is told rather than charged gas for an
/// upgrade whose grant is then refused.
///
/// Do NOT read support off the wallet's getSupportedExecutionPermissions() chain
/// list. It returns the same 43 chains for every permission type, Arc included,
/// and so describes chains MetaMask knows rather than chains where a delegation
/// can be signed. That list is what first suggested Arc would work.
///
/// If MetaMask ships the framework for Arc, the settlement path already exists:
/// delegated-renewal.ts handles chosenKey === "arc" by transferring the merchant
/// share to the creator and the fee to the treasury directly — no bridge, and no
/// relayer custody at all. Arc mandates are rejected at creation; this stays
/// defensive for rows created before that.
function targetsFor(m: MandateForPage) {
  const sources = supportedSourceChains();
  /**
   * The MSCA when the delegate path is on, so the grant is redeemable by an
   * address whose owner key can later be rotated. Falls back to the EOA.
   *
   * "hosted", not "external" — ONE delegate for both products.
   *
   * The rail used to name its own relayer, which meant a second MSCA to
   * deploy on every source chain and a second set of ETH balances to keep
   * alive, for an isolation benefit that only pays off once each key has
   * grants to isolate. The rail had none: no grant had ever named the
   * external delegate on any network, so switching costs nothing now and
   * three deployments later.
   *
   * What is given up is blast radius. One key now redeems every grant on
   * both paths, where a compromised rail key previously could not reach a
   * hosted subscriber. The MSCA is the mitigation that makes that bearable
   * — its owner is rotatable without moving the address, so a compromise is
   * recoverable rather than terminal.
   *
   * RelayerMode "external" is retired for NEW grants only. ownerOfDelegateMsca
   * still walks both modes, so were a grant naming the old delegate ever to
   * exist, it would still resolve to its key rather than becoming
   * unredeemable. Do not remove that lookup to tidy up.
   *
   * Unrelated to the `mode: "external"` column on RenewalDelegation, which
   * marks a row as rail-path and is untouched. The two share a word.
   */
  const delegate = delegateAddressForNewGrant("hosted");
  // Where a redemption may pay out. Pinned into the signed context as a
  // payee rule, so a delegate key alone cannot send a subscriber\'s USDC
  // anywhere else — see lib/chain/signers.ts settlementIsSeparate().
  // Only pin a payee when settlement is genuinely a different key. Pinning it to
  // an address the delegate already controls constrains nothing — a thief redeems
  // into it and spends from it with the same key — and would leave a caveat in the
  // signed context implying a protection that is not there.
  /**
   * WHO THE REDEMPTION MAY PAY.
   *
   * Under direct settlement this is the CREATOR's wallet: the payer's
   * permission can then only move USDC to the merchant they subscribed to,
   * and the platform is never a recipient. See lib/chain/direct-settlement.ts.
   *
   * Otherwise it is the platform's settlement address, which constrains very
   * little — see settlementIsSeparate() — and is pinned only when settlement
   * is genuinely a different key from the delegate.
   */
  let payees: string[] | undefined;
  if (directSettlementEnabled()) {
    const resolved = settlementPayees(walletFor(m.merchant, m.isTestMode));
    if (!resolved.ok) throw new PayeeUnavailable(resolved.reason);
    payees = resolved.payees;
  } else {
    const legacy = settlementIsSeparate() ? settlementPayeeAddress() : undefined;
    payees = legacy ? [legacy] : undefined;
  }
  const targets: {
    chain_id: number;
    chain_key: string;
    name: string;
    token: string;
    period_amount: string;
    period_duration: number;
    delegate: string;
    /**
     * Every address a redemption may pay. ERC-7715 takes a list, which is
     * what lets direct settlement name the creator AND the treasury on one
     * permission — see lib/chain/direct-settlement.ts. One entry under the
     * legacy path, two under direct settlement, absent when nothing is
     * pinned at all.
     */
    payees?: string[];
    /**
     * When this mandate's permission dies, in unix seconds.
     *
     * Sent so the wallet is asked for the SAME date the page shows. It was
     * not: the client used a hardcoded one-year lifetime while the page
     * displayed m.expiresAt, so a mandate created to expire in three months
     * asked the payer's wallet for a year, and one created for two years
     * asked for one. The row said one thing and the signature meant another.
     *
     * The developer sets expires_at on POST /v1/mandates and it is validated
     * as future, so it is a real decision rather than a default to improve on.
     */
    expiry_sec: number;
  }[] = [];
  // A chain the developer asked for that this deployment can no longer offer.
  // Returned rather than quietly dropped: a mandate created for three chains and
  // signed on two is a discrepancy the developer must be able to see, and the
  // subscriber should not be left wondering where a network went.
  const unavailable: string[] = [];

  for (const key of m.chains) {
    const c = sources.find((s) => s.key === key);
    if (!c) {
      unavailable.push(key);
      continue;
    }
    targets.push({
      chain_id: c.chain.id,
      chain_key: c.key,
      name: c.chain.name,
      token: c.usdc,
      expiry_sec: Math.floor(m.expiresAt.getTime() / 1000),
      period_amount: m.maxAmount.toString(),
      period_duration: m.periodDuration,
      delegate,
      payees,
    });
  }
  return { targets, unavailable };
}

async function loadMandate(mandateId: string) {
  return prisma.mandate.findUnique({
    where: { mandateId },
    select: {
      id: true, mandateId: true, externalRef: true, email: true, verifiedEmail: true,
      emailVerifiedAt: true,
      walletAddress: true,
      maxAmount: true, interval: true, periodDuration: true, chains: true,
      status: true, expiresAt: true, linkExpiresAt: true, returnUrl: true,
      sessionToken: true, merchantId: true, isTestMode: true,
      // The payout wallet comes with the mandate because under direct
      // settlement it IS the payee pinned into the signed permission.
      merchant: { select: { name: true, merchantId: true, ...WALLET_SELECT } },
    },
  });
}

/// Grants belonging to this mandate. They are bound by sessionId holding the
/// mandate's public id — the same way checkout binds grants to a session before
/// the Subscription exists. A real FK replaces this in the contract step, once
/// RenewalDelegation.mandateId is freed from its legacy public id.
function grantsWhere(mandateId: string) {
  return { sessionId: mandateId, mode: "external" as const };
}

// ─── GET /authorize/:mandate_id ───────────────────────────────────────────────
authorizeRouter.get("/authorize/:mandate_id", async (req, res) => {
  const m = await loadMandate(req.params.mandate_id as string);
  if (!m) return err(res, "Authorization not found", 404, "not_found");

  const grants = await prisma.renewalDelegation.findMany({
    where: { ...grantsWhere(m.mandateId), status: "active" },
    select: { chainId: true, grantId: true },
  });

  /**
   * A merchant with no usable payout wallet cannot be subscribed to under
   * direct settlement, because their wallet IS the payee in the payer's
   * permission. Said here, on the page the payer is looking at, rather than
   * as a 500 — and said as the merchant's problem, since the payer can do
   * nothing about it.
   */
  let targets, unavailable;
  try {
    ({ targets, unavailable } = targetsFor(m));
  } catch (e) {
    if (e instanceof PayeeUnavailable) {
      return err(
        res,
        `${m.merchant.name} cannot accept subscriptions yet: their payout wallet is not set up. ` +
          `Nothing has been charged. Please contact them.`,
        409,
        "payout_wallet_unavailable"
      );
    }
    throw e;
  }
  const linkExpired = m.linkExpiresAt.getTime() < Date.now();
  const mandateExpired = m.expiresAt.getTime() < Date.now();

  return ok(res, {
    id: m.mandateId,
    status: mandateExpired && m.status === "pending" ? "expired" : m.status,
    // Everything a person needs to judge what they are agreeing to, in the words
    // the page shows. The merchant NAME matters most: it is the only party the
    // subscriber recognises, and Sweep is merely executing on its instruction.
    merchant_name: m.merchant.name,
    // The verified legal name when the merchant has completed business
    // verification on this deployment's network; null otherwise.
    merchant_verified: await publicKybBadge(m.merchantId),
    email: m.email,
    // Prefilled from the developer's value when they sent one, and always the
    // payer's to change: an address a merchant holds is eventually a stale
    // address, and locking it there turns a typo in their CRM into a payer who
    // cannot authorize at all.
    email_verified: !!m.emailVerifiedAt,
    verified_email: m.verifiedEmail,
    max_amount: Number(m.maxAmount),
    currency: "USDC",
    interval: m.interval,
    period_duration: m.periodDuration,
    expires_at: m.expiresAt.toISOString(),
    // Two different clocks, and conflating them is how a subscriber gets a dead
    // link and blames the merchant.
    link_expires_at: m.linkExpiresAt.toISOString(),
    link_expired: linkExpired,
    wallet_address: m.walletAddress,
    return_url: m.returnUrl,
    session_token: m.sessionToken,
    targets,
    unavailable_chains: unavailable,
    granted_chain_ids: [...new Set(grants.map((g) => g.chainId))],
  });
});

// ─── Proving who the payer is ─────────────────────────────────────────────────
//
// Mandate.email is whatever the developer passed — its own schema comment says
// it is "not proof of anything". Until this existed the rail never asked the
// payer anything: they connected a wallet, signed, and the platform recorded an
// address and a developer's assertion. Nothing tied the payment to a person who
// had agreed to it, so a rail payer existed in no portal and could be sent
// someone else's receipt.
//
// Same OTP the hosted checkout uses, so a payer who is already a Customer at
// this merchant resolves to that same Customer rather than a second one.
//
// When the developer DID supply an email, that is the address the merchant
// believes it is billing, so it is the address that must be proved. Letting the
// payer verify a different one would reintroduce the drift from the other side.
const otpSchema = z.object({
  session_token: z.string().min(1),
  email: z.string().email(),
});
const otpVerifySchema = otpSchema.extend({ code: z.string().min(4).max(12) });

/// Shared gate: a live link, an unrevoked mandate, and the right session token.
interface OtpGateError {
  message: string;
  status: number;
  code?: string;
}

async function loadForOtp(
  mandateId: string,
  sessionToken: string
): Promise<{ m: MandateForPage; error?: undefined } | { m?: undefined; error: OtpGateError }> {
  const m = await loadMandate(mandateId);
  if (!m) return { error: { message: "Authorization not found", status: 404, code: "not_found" } };
  if (m.sessionToken !== sessionToken) {
    return { error: { message: "Invalid session token", status: 401 } };
  }
  if (m.linkExpiresAt.getTime() < Date.now()) {
    return {
      error: {
        message: "This authorization link has expired. Ask the merchant for a new one.",
        status: 410,
        code: "link_expired",
      },
    };
  }
  if (m.status === "revoked") {
    return { error: { message: "This authorization was revoked", status: 409, code: "mandate_revoked" } };
  }
  return { m };
}

authorizeRouter.post("/authorize/:mandate_id/otp", async (req, res) => {
  const parsed = otpSchema.safeParse(req.body);
  if (!parsed.success) return err(res, "Enter a valid email address", 422);
  const { session_token, email } = parsed.data;

  const loaded = await loadForOtp(req.params.mandate_id as string, session_token);
  if (loaded.error) return err(res, loaded.error.message, loaded.error.status, loaded.error.code);
  const m = loaded.m;
  try {
    await requestEmailOtp(email, m.merchant.name);
    return ok(res, { sent: true });
  } catch (e) {
    return serverError(res, "authorize/otp", e, "We couldn't send your code. Try again.");
  }
});

authorizeRouter.post("/authorize/:mandate_id/otp/verify", async (req, res) => {
  const parsed = otpVerifySchema.safeParse(req.body);
  if (!parsed.success) return err(res, "Enter the 6-digit code", 422);
  const { session_token, email, code } = parsed.data;

  const loaded = await loadForOtp(req.params.mandate_id as string, session_token);
  if (loaded.error) return err(res, loaded.error.message, loaded.error.status, loaded.error.code);
  const m = loaded.m;
  try {
    const emailToken = await verifyEmailOtp(email, code);
    // Recorded here, not at completion: the proof is a fact about the payer the
    // moment it happens, and /grant below reads it rather than re-trusting a
    // token the client hands back.
    //
    // `email` is left exactly as the developer sent it. Replacing it would make
    // a field they set change under them with nothing saying so, which in a
    // payments API reads as corruption even when the new value is the right one.
    await prisma.mandate.update({
      where: { id: m.id },
      data: { verifiedEmail: normalizeEmail(email), emailVerifiedAt: new Date() },
    });
    return ok(res, { email_token: emailToken, email: normalizeEmail(email) });
  } catch (e) {
    if (e instanceof OtpError) return err(res, e.message, e.httpStatus, "otp_invalid");
    return serverError(res, "authorize/otp-verify", e, "We couldn't check your code. Try again.");
  }
});

const grantSchema = z.object({
  session_token: z.string().min(1),
  // Proof from /otp/verify. Checked against the address stored on the mandate.
  email_token: z.string().min(1),
  wallet_address: z.string().regex(ADDRESS_RE),
  account_address: z.string().regex(ADDRESS_RE).optional(),
  delegate_address: z.string().regex(ADDRESS_RE),
  chain_id: z.number().int().positive(),
  token: z.string().regex(ADDRESS_RE),
  delegation_manager: z.string().regex(ADDRESS_RE),
  context: z.string().regex(/^0x[a-fA-F0-9]+$/),
  dependencies: z
    .array(z.object({ factory: z.string().regex(ADDRESS_RE), factoryData: z.string().regex(/^0x[a-fA-F0-9]*$/) }))
    .optional(),
  period_amount: z.string().regex(/^\d+$/),
  period_duration: z.number().int().positive(),
  expiry: z.number().int().nonnegative(),
});

// ─── POST /authorize/:mandate_id/grant ────────────────────────────────────────
//
// Persist one chain's signed permission. Called once per chain by the wallet loop,
// which deliberately keeps going when a single chain fails.
authorizeRouter.post("/authorize/:mandate_id/grant", async (req, res) => {
  const parsed = grantSchema.safeParse(req.body);
  if (!parsed.success) return err(res, "Invalid delegation grant", 422);
  const d = parsed.data;

  try {
    const m = await loadMandate(req.params.mandate_id as string);
    if (!m) return err(res, "Authorization not found", 404, "not_found");
    if (m.sessionToken !== d.session_token) return err(res, "Invalid session token", 401);
    if (m.linkExpiresAt.getTime() < Date.now()) {
      return err(res, "This authorization link has expired. Ask the merchant for a new one.", 410, "link_expired");
    }
    if (m.status === "revoked") return err(res, "This authorization was revoked", 409, "mandate_revoked");
    if (m.expiresAt.getTime() < Date.now()) return err(res, "This authorization has expired", 409, "mandate_expired");

    // No signature without a proved email.
    //
    // Both halves are checked. The stored timestamp is the server's own record
    // that this mandate was verified, and the token proves the caller is the
    // one who did it — a mandate verified in someone else's browser is not
    // authority for this request.
    if (!m.emailVerifiedAt || !m.verifiedEmail) {
      return err(res, "Verify your email before authorizing.", 403, "email_unverified");
    }
    if (!verifyEmailToken(d.email_token, m.verifiedEmail)) {
      return err(res, "Verify your email before authorizing.", 403, "email_unverified");
    }

    // The signed context is the source of truth for the cap, not the client's
    // period_amount — persist what the wallet actually authorized. A grant whose
    // cap is below the mandate's ceiling is kept, not rejected: it simply means
    // charges above it will fail, which is the subscriber's prerogative.
    const terms = decodePeriodTransferTerms(d.context as Hex, d.token as Address);
    if (!terms) {
      return err(res, `Delegation has no erc20 period-transfer permission for token ${d.token}`, 422);
    }
    if (terms.periodDuration !== m.periodDuration) {
      return err(
        res,
        `Granted period ${terms.periodDuration}s does not match the mandate's ${m.periodDuration}s`,
        422,
        "period_mismatch"
      );
    }

    const identity = await delegationIdentity(d.chain_id, d.delegation_manager as Address, d.context as Hex);

    const data = {
      // Binds the grant to this mandate until the FK exists. See grantsWhere().
      sessionId: m.mandateId,
      mode: "external",
      merchantId: m.merchantId,
      externalRef: m.externalRef,
      salt: identity.salt,
      delegationHash: identity.delegationHash,
      walletAddress: d.wallet_address,
      accountAddress: d.account_address ?? d.wallet_address,
      delegateAddress: d.delegate_address,
      chainId: d.chain_id,
      token: d.token,
      periodAmount: terms.periodAmount,
      periodDuration: terms.periodDuration,
      expiry: new Date((d.expiry || Math.floor(m.expiresAt.getTime() / 1000)) * 1000),
      delegationManager: d.delegation_manager,
      context: d.context,
      dependencies: d.dependencies ?? [],
      status: "active",
    };

    // Idempotent per (mandate, chain): re-signing a chain replaces its grant
    // rather than stacking a second redeemable permission on the same wallet.
    const existing = await prisma.renewalDelegation.findFirst({
      where: { ...grantsWhere(m.mandateId), chainId: d.chain_id, status: "active" },
    });
    const grant = existing
      ? await prisma.renewalDelegation.update({ where: { id: existing.id }, data })
      : await prisma.renewalDelegation.create({
        data: { ...data, mandateId: ids.mandate(), grantId: ids.grant() },
      });

    /**
     * A chain joining a mandate that is ALREADY live.
     *
     * `existing` means a re-signature, which replaces a grant and changes
     * nothing about what is chargeable. A pending mandate is mid-first-
     * authorization, and notifyGrantAdded declines those itself so
     * mandate.authorized stays the single event for the opening batch.
     */
    if (!existing) {
      void notifyGrantAdded({
        mandateId: m.mandateId,
        chainId: grant.chainId,
        grantId: grant.grantId,
      });
    }

    return ok(res, { grant_id: grant.grantId, chain_id: grant.chainId, status: grant.status });
  } catch (e) {
    return serverError(res, "authorize/grant", e, "We couldn't save your authorization.");
  }
});

const completeSchema = z.object({
  session_token: z.string().min(1),
  wallet_address: z.string().regex(ADDRESS_RE),
});

// ─── POST /authorize/:mandate_id/complete ─────────────────────────────────────
//
// Flips the mandate to active once at least one chain is signed, and tells the
// developer. Separate from /grant because a subscriber may sign several chains
// and we only want one event.
// ─── POST /authorize/:mandate_id/gas-topup ────────────────────────────────────
//
// Just enough native gas for the payer's one-time smart-account upgrade on a
// chain where they hold none, so authorizing is free. Same proofs as /grant —
// session token AND a proved email — and every limit lives in topUpForUpgrade.
// Always answers 200 with { funded, reason }: a refusal means the payer pays
// the upgrade gas as before, never that the authorization fails.
const gasTopUpSchema = z.object({
  session_token: z.string().min(1),
  email_token: z.string().optional(),
  wallet_address: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  chain_id: z.number().int().positive(),
});

authorizeRouter.post("/authorize/:mandate_id/gas-topup", async (req, res) => {
  const parsed = gasTopUpSchema.safeParse(req.body);
  if (!parsed.success) return err(res, "Invalid gas top-up request", 422);
  const d = parsed.data;
  try {
    const m = await loadMandate(req.params.mandate_id as string);
    if (!m) return err(res, "Authorization not found", 404, "not_found");
    if (m.sessionToken !== d.session_token) return err(res, "Invalid session token", 401);
    if (m.linkExpiresAt.getTime() < Date.now() || m.status === "revoked" || m.expiresAt.getTime() < Date.now()) {
      return ok(res, { data: { funded: false, reason: "inactive" } });
    }
    if (!m.emailVerifiedAt || !m.verifiedEmail || !verifyEmailToken(d.email_token, m.verifiedEmail)) {
      return err(res, "Verify your email before authorizing.", 403, "email_unverified");
    }
    const offered = supportedSourceChains()
      .filter((c) => m.chains.includes(c.key))
      .map((c) => c.chain.id);
    const result = await topUpForUpgrade({
      address: d.wallet_address,
      chainId: d.chain_id,
      merchantId: m.merchantId,
      ref: m.mandateId,
      periodAmount: m.maxAmount,
      offeredChainIds: offered,
    });
    return ok(res, { data: result });
  } catch (e) {
    return serverError(res, "authorize/gas-topup", e, "We couldn't check gas for this chain.");
  }
});

authorizeRouter.post("/authorize/:mandate_id/complete", async (req, res) => {
  const parsed = completeSchema.safeParse(req.body);
  if (!parsed.success) return err(res, "Invalid request", 422);
  const d = parsed.data;

  try {
    const m = await loadMandate(req.params.mandate_id as string);
    if (!m) return err(res, "Authorization not found", 404, "not_found");
    if (m.sessionToken !== d.session_token) return err(res, "Invalid session token", 401);
    if (m.status === "revoked") return err(res, "This authorization was revoked", 409, "mandate_revoked");

    const grants = await prisma.renewalDelegation.findMany({
      where: { ...grantsWhere(m.mandateId), status: "active" },
      select: { chainId: true, grantId: true },
    });
    if (grants.length === 0) {
      return err(res, "No chain has been authorized yet", 409, "no_grants");
    }

    // Already active — a double submit, or the subscriber adding a chain later.
    // Return the current state rather than firing the event twice.
    if (m.status === "active") {
      return ok(res, { id: m.mandateId, status: "active", chain_ids: grants.map((g) => g.chainId) });
    }

    // The wallet is only known now, so this is where the proved email and the
    // address that signed become one Customer. Same resolver the hosted
    // checkout uses, so a payer who already bought from this merchant resolves
    // to the Customer they already are rather than a second row with the same
    // address on it.
    //
    // Best effort: the mandate is authorized either way. Failing the
    // authorization over a bookkeeping row would cost the payer a signature
    // they already gave.
    let customerDbId: string | null = null;
    const payerEmail = m.verifiedEmail ?? m.email;
    if (payerEmail && m.emailVerifiedAt) {
      try {
        const resolved = await resolveCheckoutCustomer({
          merchantId: m.merchantId,
          walletAddress: d.wallet_address,
          email: payerEmail,
          emailToken: issueEmailToken(payerEmail),
        });
        customerDbId = resolved?.customerDbId ?? null;
      } catch (e) {
        console.error(`[authorize/complete] customer link failed for ${m.mandateId}:`, e);
      }
    }

    const updated = await prisma.mandate.update({
      where: { id: m.id },
      data: {
        status: "active",
        walletAddress: d.wallet_address,
        authorizedAt: new Date(),
        ...(customerDbId ? { customerId: customerDbId } : {}),
      },
      select: { mandateId: true, status: true, maxAmount: true, interval: true, expiresAt: true },
    });

    /**
     * The payer's one durable record of what they just granted.
     *
     * Per-charge receipts are off unless a merchant opts in, so without this a
     * payer's only contact from Sweep would be the one-time code they typed a
     * minute ago — nothing to find weeks later when they want the charging to
     * stop. This carries the ceiling, the period and the cancel link.
     *
     * Not awaited and never fatal: the authorization is signed and on chain by
     * now, and a slow mail provider must not turn a completed authorization
     * into a failed request.
     */
    void sendRailAuthorizationEmail(m.id);

    // Does another live mandate at this merchant already sit behind this
    // wallet? Not blocked: one person paying for two seats, or a household or
    // company wallet, is legitimate, and each of those payers proved their own
    // email — by the rail's own test they are different people. But the
    // merchant may have a rule about it, and they cannot apply a rule they
    // cannot see. Case-insensitive, because the address arrives as the wallet
    // chose to spell it.
    const walletReused =
      (await prisma.mandate.count({
        where: {
          merchantId: m.merchantId,
          status: "active",
          walletAddress: { equals: d.wallet_address, mode: "insensitive" },
          NOT: { mandateId: updated.mandateId },
        },
      })) > 0;

    await fireWebhook(m.merchantId, m.externalRef, m.merchant.merchantId, "mandate.authorized", {
      mandate_id: updated.mandateId,
      external_ref: m.externalRef,
      wallet_address: d.wallet_address,
      max_amount: Number(updated.maxAmount),
      currency: "USDC",
      interval: updated.interval,
      chain_ids: grants.map((g) => g.chainId),
      // Both, deliberately. `email` is what the merchant asked for and
      // `verified_email` is who actually proved it; when they differ that is
      // the fact worth reconciling, and this is where they would see it.
      email: m.email,
      verified_email: m.verifiedEmail,
      expires_at: updated.expiresAt.toISOString(),
      // True when this wallet already backs another live mandate here. Each is
      // its own delegation with its own period enforcer, so neither can see the
      // other's charges — the ceilings add up rather than capping each other.
      wallet_reused: walletReused,
    },
      // The mandate's own mode, set when the developer created it.
      m.isTestMode).catch((e) => console.error("[authorize/complete] webhook failed:", e));

    return ok(res, { id: updated.mandateId, status: updated.status, chain_ids: grants.map((g) => g.chainId) });
  } catch (e) {
    return serverError(res, "authorize/complete", e, "We couldn't finish your authorization.");
  }
});
