import { VerifiedBusinessBadge } from "./VerifiedBusinessBadge";
import type { VerifiedBusiness } from "@/components/checkout/VerifiedBusinessBadge";
import { clearWalletStorage } from "@/lib/walletReset";
import { useCallback, useEffect, useRef, useState } from "react";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import {
  useAccount,
  useDisconnect,
  useReconnect,
} from "wagmi";
import { formatUnits } from "viem";
import { GatewaySweepPanel } from "./GatewaySweepPanel";
import { DelegatedRenewalToggle, TIER2_ENABLED } from "./DelegatedRenewalToggle";
import { ManageSubscriptionsPanel } from "./ManageSubscriptionsPanel";
import { PostPaymentGrants } from "./PostPaymentGrants";
import { ChainMark } from "@/components/ui/marks";
import { Spinner, ActivityBar } from "@/components/ui/Spinner";
import { CheckoutFrame, HAIRLINE } from "./CheckoutFrame";
import { PlanShowcase } from "./PlanShowcase";
import { Turnstile, TURNSTILE_ENABLED } from "@/components/Turnstile";
import { requestCheckoutGasTopUp,
  enableCrossChain,
  fetchGrantPlan,
  fetchWalletAvailability,
  fetchWalletBalances,
  fetchWalletStatus,
  requestOtp,
  saveDelegation,
  verifyOtp,
  reportGrantDiagnostic,
} from "@/lib/gateway";
import { reportGrantFailure } from "@/lib/delegation/diagnostics";
import { grantRenewalMandates } from "@/lib/delegation/grantMandates";
import { friendlyError } from "@/lib/errors";
import { settlementNote, useSweepConfig } from "@/lib/useSweepConfig";
import { wrongOriginWarning } from "@/lib/wrongOrigin";

/** An Arc EIP-2612 permit the subscriber has already signed, ready to submit. */
export interface SignedPermit {
  signature: `0x${string}`;
  permit_value: string;
  permit_deadline: string;
}

// Checkout is gasless by default: the subscriber signs ONE EIP-2612 permit
// (grants a year of renewals) and the platform submits subscribeWithPermit()
// on Arc, paying the gas. If that fails, the UI falls back to the direct path —
// two subscriber-submitted transactions: USDC.approve(amount × 12) + subscribe().
// Renewals always produce zero subscriber signatures.
const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:4000";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Chain names for the confirmation receipt. */
/**
 * Short display names, preferred over the API's.
 *
 * /config calls them "Arbitrum One" and "OP Mainnet" — correct, and too long
 * for a row a payer scans. A chain missing here falls back to whatever the
 * API calls it, so a new one shows up named rather than not at all.
 */
const CHAIN_NAMES: Record<string, string> = {
  base: "Base",
  arbitrum: "Arbitrum",
  optimism: "Optimism",
  monad: "Monad",
};

interface Plan {
  name: string;
  description: string;
  amount: number; // USDC micro-units (6 decimals)
  currency: string;
  interval: string;
  trialDays: number;
  defaultTierName?: string | null;
  /** Tier id the merchant badged "Recommended"; "default" = the plan's own terms. */
  recommendedTierId?: string | null;
  defaultFeatures?: string[] | null;
}

export interface OnChainParams {
  subId: `0x${string}`;
  managerAddress: `0x${string}`;
  usdcAddress: `0x${string}`;
  merchantPayout: `0x${string}`;
  planIdBytes32: `0x${string}`;
  amount: string; // per-period USDC micro-units, stringified bigint
  intervalSeconds: number;
  trialSeconds: number;
  settlementWindowSeconds: number;
}

export interface Tier {
  id: string;
  name: string;
  amount: number; // USDC micro-units
  interval: string;
  trialDays: number;
  features: string[] | null;
}

interface Props {
  sessionId: string;
  sessionToken: string;
  plan: Plan;
  tiers: Tier[];
  merchant: { name: string; verified?: VerifiedBusiness | null };
  isTestMode: boolean;
  cancelUrl: string;
  onchain: OnChainParams;
}

type Step = "idle" | "approving" | "subscribing" | "confirming" | "success" | "error";

const INTERVAL_SECONDS: Record<string, number> = {
  daily: 86_400,
  weekly: 604_800,
  monthly: 2_592_000,
  yearly: 31_536_000,
};

const INTERVAL_LABELS: Record<string, string> = {
  daily: "/ day",
  weekly: "/ week",
  monthly: "/ month",
  yearly: "/ year",
};

/**
 * A numbered, ruled step row in the payment column. Declared at module scope: a
 * component defined inside CheckoutShell would get a fresh identity on every
 * render, so React would unmount and remount each row — and the email input
 * inside 01 would lose focus after every keystroke.
 */
/**
 * Subscriber-facing text for wallet failures. "Connector not connected.
 * Version: @wagmi/core@2.22.1" is a library diagnostic, not something to put in
 * front of someone who is trying to pay.
 */
function friendlyWalletError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/connector not connected|no connector|getaccount/i.test(msg)) {
    return "Your wallet disconnected while confirming. Reconnect it and try again — nothing was charged.";
  }
  if (/user rejected|user denied|rejected the request|cancell?ed/i.test(msg)) {
    return "Signature cancelled — nothing was charged.";
  }
  return msg;
}

/**
 * A numbered step inside the payment card.
 *
 * Two shapes, which is the thing an earlier version of this missed. The
 * design collapses a FINISHED step to one line — number, the value it
 * captured, and a status pill pushed right — and keeps the label-above-
 * content block only for the step currently being worked. Rendering every
 * step as a block made a payment card four tall sections where the design
 * has two settled lines and one live panel, and buried the thing the payer
 * is meant to be doing.
 *
 * `done` takes the value and the status; without it the step is the active
 * block and renders its children.
 */
function StepRow({
  n,
  label,
  children,
  done,
}: {
  n: string;
  label: string;
  children?: React.ReactNode;
  /**
   * `pill` for something the payer achieved — Verified is green, and reads as
   * a reward. Plain text for a state they are merely in, like a connected
   * wallet, which the design leaves grey. A pill on both would make "your
   * wallet is attached" look like a prize.
   *
   * `action` is for the one thing a finished step may still need to offer.
   */
  done?: {
    value: React.ReactNode;
    status: string;
    mono?: boolean;
    pill?: boolean;
    action?: React.ReactNode;
  };
}) {
  const num = (
    <span
      style={{
        fontFamily: "var(--font-mono)",
        fontSize: 11,
        color: "var(--color-accent)",
        width: 22,
        flex: "none",
        letterSpacing: 0,
      }}
    >
      {n}
    </span>
  );

  if (done) {
    return (
      <div
        className="flex items-center"
        style={{ gap: 10, padding: "8px 0", borderBottom: HAIRLINE, fontSize: 13 }}
      >
        {num}
        <span style={done.mono ? { fontFamily: "var(--font-mono)", fontSize: 13 } : undefined}>
          {done.value}
        </span>
        {done.action}
        <span
          className="ml-auto"
          style={
            done.pill
              ? {
                  fontSize: 11,
                  fontWeight: 600,
                  color: "var(--color-ok-text)",
                  background: "var(--color-ok-bg)",
                  padding: "3px 8px",
                  borderRadius: 5,
                  whiteSpace: "nowrap",
                }
              : { fontSize: 12, color: "var(--color-neutral-700)", whiteSpace: "nowrap" }
          }
        >
          {done.status}
        </span>
      </div>
    );
  }

  return (
    <div style={{ padding: "9px 0 5px", borderBottom: HAIRLINE }}>
      <p
        className="m-0 uppercase"
        style={{
          display: "flex",
          gap: 10,
          marginBottom: 6,
          fontSize: 11,
          fontWeight: 600,
          letterSpacing: "0.1em",
          color: "var(--color-neutral-700)",
        }}
      >
        {num}
        {label}
      </p>
      {children}
    </div>
  );
}

export function CheckoutShell({ sessionId, sessionToken, plan, tiers, merchant, isTestMode, cancelUrl, onchain }: Props) {
  /**
   * How this deployment settles, so the checkout does not promise a chain
   * nothing touches. Served by /config rather than baked in, because one
   * bundle serves a deployment whose flag can change under it.
   */
  const { sourceChains, appUrl } = useSweepConfig();
  /**
   * The payer's own warning, for the case the merchant never sees.
   *
   * A checkout reached through the plan page's Preview button used to inherit
   * the Console's host, so a Console opened from a Vercel deployment link
   * produced a checkout on an origin the API refuses. Every call from it
   * fails, and what the payer is shown is a wallet error or an empty balance
   * — never the address bar. Preview now carries an absolute URL, but a
   * checkout can be reached by a pasted or bookmarked preview link too.
   */
  const originWarning = wrongOriginWarning(appUrl);
  const { address, isConnected, status: accountStatus } = useAccount();
  const { openConnectModal } = useConnectModal();
  const { disconnect } = useDisconnect();
  const { reconnect } = useReconnect();

  /**
   * wagmi drops to `reconnecting` — isConnected false, address undefined — for a
   * beat whenever the wallet switches chains, and ensureArc() switches chains
   * before every signature. Rendering straight off isConnected therefore tore the
   * whole payment column down mid-signature: step 02 fell back to "Connect
   * wallet" and steps 03/04 unmounted while MetaMask was still prompting, and the
   * in-flight action then threw "Connector not connected".
   *
   * So latch the last account we saw. It is only genuinely gone once wagmi
   * settles on "disconnected", which is what an explicit disconnect produces.
   */
  const [lastAccount, setLastAccount] = useState<`0x${string}` | undefined>();
  useEffect(() => {
    if (address) setLastAccount(address);
    else if (accountStatus === "disconnected") setLastAccount(undefined);
  }, [address, accountStatus]);

  /** What the UI renders against — survives a transient reconnect. */
  const payAddress = address ?? lastAccount;
  const walletPresent = isConnected || (!!lastAccount && accountStatus !== "disconnected");

  const [step, setStep] = useState<Step>("idle");
  /** Which wait the selected chain row is in: reading a balance, or the wallet. */
  const [chainStage, setChainStage] = useState<"checking" | "wallet" | null>(null);
  const [txHashDisplay, setTxHashDisplay] = useState<string | undefined>();
  /**
   * The chain the subscriber's USDC actually came from, for the receipt. Arc on
   * the direct and gasless paths; the sweep reports its own source chain, which
   * may differ from the row that was clicked — the panel falls back to whichever
   * authorized chain actually holds the funds.
   */
  /**
   * Default to the first offered chain, not "arc".
   *
   * This seeded "arc" and the receipt special-cased it, from when a payer
   * could already hold USDC there. Nothing is paid from Arc now — the chain
   * tables do not list it as a source — so the seed only mattered if the
   * receipt rendered before a payment set it, and then it named a chain that
   * cannot be paid from.
   */
  const [paidFromChain, setPaidFromChain] = useState<string>("base");
  /** The subscription just created — post-payment grants bind to it, not the session. */
  const [subscriptionId, setSubscriptionId] = useState<string | undefined>();
  const [errorMsg, setErrorMsg] = useState("");
  const [showSweep, setShowSweep] = useState(false);
  const [email, setEmail] = useState("");
  // Email is the identity anchor (per merchant); the wallet is the payment method
  // attached to it. Entering a known email recalls the returning customer and the
  // wallet they last paid with here.
  const [recalledWallet, setRecalledWallet] = useState<string | null>(null);

  // Email verification (OTP). A subscriber must be a verified customer of this
  // merchant before any activation: a returning wallet is recognized (walletVerified);
  // a new wallet/email proves ownership via a 6-digit code → emailToken.
  const [walletVerified, setWalletVerified] = useState(false);
  const [recognizedEmail, setRecognizedEmail] = useState<string | null>(null);
  // Set when the connected wallet already carries a live subscription with this
  // merchant for a DIFFERENT customer. One wallet cannot back two customers here:
  // they would share a USDC balance and a single allowance and drain each other.
  // Paying other merchants from this wallet is unaffected.
  const [walletBlocked, setWalletBlocked] = useState<string | null>(null);
  const [emailToken, setEmailToken] = useState<string | null>(null);
  const [otpPhase, setOtpPhase] = useState<"idle" | "sending" | "sent" | "verifying">("idle");
  const [otpCode, setOtpCode] = useState("");
  const [otpError, setOtpError] = useState("");
  const [otpCaptcha, setOtpCaptcha] = useState("");
  const [otpCaptchaReset, setOtpCaptchaReset] = useState(0);
  const verified = walletVerified || !!emailToken;

  const emailValid = EMAIL_RE.test(email.trim());

  // Returning customer = a known email with a wallet on file for this merchant.
  const isReturning = !!recalledWallet;
  const shortAddr = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
  const onConnect = () => openConnectModal?.();
  const onUseDifferentWallet = () => {
    disconnect();
    // And the persisted account underneath it, or the "different" wallet can
    // come back as the old address the next time the page reconnects.
    clearWalletStorage();
    setTimeout(() => openConnectModal?.(), 200);
  };

  // Wallets never auto-connect (see WagmiProvider reconnectOnMount=false). The
  // ONE exception: a returning, email-verified customer — silently restore the
  // wallet they used here before so they land straight on the payment options.
  const reconnectTried = useRef(false);
  useEffect(() => {
    if (verified && isReturning && accountStatus === "disconnected" && !reconnectTried.current) {
      reconnectTried.current = true;
      reconnect();
    }
  }, [verified, isReturning, accountStatus, reconnect]);

  // Email-anchored recall: when a known email is entered, recognise the returning
  // customer (and the wallet on file) for THIS merchant.
  useEffect(() => {
    const e = email.trim();
    if (!EMAIL_RE.test(e)) { setRecalledWallet(null); return; }
    let cancelled = false;
    const t = setTimeout(() => {
      fetch(`${API_URL}/customer/recall?email=${encodeURIComponent(e)}&session_id=${sessionId}`)
        .then((r) => r.json())
        .then((data: { known?: boolean; wallet_masked?: string | null }) => {
          if (!cancelled) setRecalledWallet(data.known ? (data.wallet_masked ?? null) : null);
        })
        .catch(() => { if (!cancelled) setRecalledWallet(null); });
    }, 400);
    return () => { cancelled = true; clearTimeout(t); };
  }, [email, sessionId]);

  // Wallet recognition: is THIS connected wallet already an OTP-verified customer
  // of this merchant? If so, the OTP step is skipped (it's already linked).
  useEffect(() => {
    if (!payAddress) { setWalletVerified(false); setRecognizedEmail(null); return; }
    let cancelled = false;
    fetchWalletStatus(sessionId, payAddress)
      .then((s) => {
        if (cancelled) return;
        setWalletVerified(s.linked && s.verified);
        setRecognizedEmail(s.email_masked);
      })
      .catch(() => { if (!cancelled) { setWalletVerified(false); setRecognizedEmail(null); } });
    return () => { cancelled = true; };
  }, [payAddress, sessionId]);

  // Wallet availability: is this wallet spoken for at this merchant? Asked as soon
  // as it connects, so the answer lands before anything is signed rather than
  // after the subscriber has spent gas. Every activation path re-checks server-side.
  useEffect(() => {
    if (!payAddress) { setWalletBlocked(null); return; }
    let cancelled = false;
    fetchWalletAvailability(
      sessionId,
      payAddress,
      EMAIL_RE.test(email.trim()) ? email.trim() : undefined,
      emailToken
    )
      .then((a) => { if (!cancelled) setWalletBlocked(a.available ? null : a.message); })
      // A failed pre-flight must not block a legitimate payment — the server-side
      // guard still refuses, and refuses before any funds move on every path but
      // the direct one.
      .catch(() => { if (!cancelled) setWalletBlocked(null); });
    return () => { cancelled = true; };
  }, [address, sessionId, email, emailToken]);

  // A verification token is bound to the email it was issued for — drop it (and
  // reset the OTP UI) whenever the email changes.
  useEffect(() => {
    setEmailToken(null);
    setOtpPhase("idle");
    setOtpCode("");
    setOtpError("");
  }, [email]);

  const onSendCode = async () => {
    if (!emailValid) { setOtpError("Enter a valid email first."); return; }
    if (TURNSTILE_ENABLED && !otpCaptcha) { setOtpError("Complete the captcha first."); return; }
    setOtpError(""); setOtpPhase("sending");
    try {
      await requestOtp(sessionId, email.trim(), otpCaptcha);
      setOtpPhase("sent");
    } catch (e) {
      setOtpError(friendlyError(e, "Could not send the code."));
      setOtpPhase("idle");
    } finally {
      // The token is single-use — mint a fresh one so "Resend" works.
      setOtpCaptchaReset((n) => n + 1);
    }
  };

  const onVerifyCode = async () => {
    if (!/^\d{6}$/.test(otpCode.trim())) { setOtpError("Enter the 6-digit code."); return; }
    setOtpError(""); setOtpPhase("verifying");
    try {
      const { email_token } = await verifyOtp(email.trim(), otpCode.trim());
      setEmailToken(email_token);
      setOtpPhase("sent");
    } catch (e) {
      setOtpError(friendlyError(e, "Verification failed."));
      setOtpPhase("sent");
    }
  };

  // Chosen tier (null = the plan's default tier). The effective amount/interval/
  // trial drive the price display, the on-chain subscribe, the permit, and the
  // balance check. We mirror the choice to the server (PATCH /tier) before paying
  // so every backend charge path resolves the same tier.
  const [selectedTierId, setSelectedTierId] = useState<string | null>(null);
  const selectedTier = selectedTierId ? tiers.find((t) => t.id === selectedTierId) ?? null : null;

  // Two-step checkout when there's more than one option: "plans" shows the
  // pricing table, "pay" shows the payment panel. Single-tier plans skip straight
  // to "pay".
  const [view, setView] = useState<"plans" | "pay">(tiers.length > 0 ? "plans" : "pay");

  // Which email's existing subscriptions the subscriber has already been shown
  // and waved through. Held here rather than inside the dialog because the
  // payment column unmounts whole whenever the balance sweep opens, which would
  // otherwise bring a dismissed prompt straight back.
  const [ackedSubsFor, setAckedSubsFor] = useState<string | null>(null);
  const selectedTierName = selectedTier ? selectedTier.name : plan.defaultTierName || plan.name;

  // All choosable options as uniform pricing cards (default tier first).
  const tierOptions = [
    {
      id: null as string | null,
      name: plan.defaultTierName || plan.name,
      amount: Number(onchain.amount),
      interval: plan.interval,
      trialDays: plan.trialDays,
      features: plan.defaultFeatures ?? [],
    },
    ...tiers.map((t) => ({
      id: t.id,
      name: t.name,
      amount: t.amount,
      interval: t.interval,
      trialDays: t.trialDays,
      features: t.features ?? [],
    })),
  ];


  const planAmount = selectedTier ? BigInt(selectedTier.amount) : BigInt(onchain.amount);
  const effectiveIntervalSeconds = selectedTier
    ? INTERVAL_SECONDS[selectedTier.interval] ?? 2_592_000
    : onchain.intervalSeconds;
  const effectiveTrialSeconds = selectedTier ? selectedTier.trialDays * 86_400 : onchain.trialSeconds;
  const effectiveInterval = selectedTier ? selectedTier.interval : plan.interval;
  const effectiveTrialDays = selectedTier ? selectedTier.trialDays : plan.trialDays;
  const formattedAmount = formatUnits(planAmount, 6);
  const hasTrial = effectiveTrialDays > 0;

  /**
   * The chains a subscriber can pay from, in the design's order.
   *
   * Arc is deliberately absent: it was where money settled, and settlement
   * now happens on the payer's own chain. Nothing is swept anywhere.
   *
   * Picking one PAYS. There is no separate pay button on this step: pickChain
   * reads the balance, requests the renewal permission and hands off to the
   * sweep. An earlier note here claimed selection was inert and that a pay
   * button did all of that — neither is true, and believing it is how you end
   * up with a row that shows no sign of the wallet prompt it just triggered.
   */
  /**
   * FROM THE DEPLOYMENT, NOT FROM THIS FILE.
   *
   * This was a literal three. The API grew a fourth and nothing here broke —
   * Monad simply was not offered, which is the quietest way for a chain to be
   * unavailable: it works end to end and no payer can reach it.
   *
   * "arc" is still filtered, defensively. It is no longer a ChainKey and
   * settles nothing, but /config is served by a deployment that may be older
   * than this bundle, and a stray key would render as an unknown chain a
   * payer could select and never be able to pay from.
   */
  const PAY_CHAINS = sourceChains
    .filter((c) => c.key !== "arc")
    .map((c) => {
      const label = CHAIN_NAMES[c.key] ?? c.name;
      return {
        key: c.key,
        name: `USDC on ${label}`,
        note: settlementNote(label),
      };
    });

  const [payChain, setPayChain] = useState<string>("base");

  /** chain_keys already authorized in this session. */
  const [grantedChains, setGrantedChains] = useState<string[]>([]);
  const [grantingChain, setGrantingChain] = useState<string | null>(null);
  const [grantError, setGrantError] = useState("");
  /** Set once a chain is cleared to pay — drives the sweep panel's auto-run. */
  const [sweepChain, setSweepChain] = useState<string | null>(null);

  /**
   * Is there enough USDC on `key` to cover this charge?
   *
   * A trial charges nothing today, so any balance passes. Checked BEFORE any
   * wallet prompt: asking someone to approve a chain and only then telling them
   * it can't pay wastes two signatures and a chain switch.
   */
  const chainCanPay = async (key: string): Promise<boolean> => {
    if (hasTrial || !payAddress) return true;
    const balances = await fetchWalletBalances(payAddress);
    // Source chains only. "arc" is not among them — it settles payments, it
    // never funds one — so there is no Arc branch to take.
    const held = BigInt(balances.chains.find((c) => c.chain === key)?.wallet_balance ?? "0");
    return held >= planAmount;
  };

  /**
   * Clicking a chain is the payment action.
   *
   * Arc: sign the ERC-2612 permit and let the platform submit subscribeWithPermit.
   * Anything else: authorize THAT chain (7702 upgrade + one ERC-7715 delegation),
   * then sweep from it to Arc. Either way the balance is checked first, and a
   * short balance stops the flow before the wallet is ever opened.
   */
  const pickChain = async (key: string) => {
    if (grantingChain || isPending) return;
    // Three different waits live under `grantingChain`, and only one of them is
    // the wallet. Saying "confirm in your wallet" while reading a balance tells
    // the subscriber to look for a prompt that is not coming yet.
    setChainStage("checking");
    setPayChain(key);
    setGrantError("");
    setErrorMsg("");
    if (!payAddress) return;
    if (walletBlocked) { setGrantError(walletBlocked); return; }

    setGrantingChain(key);
    try {
      if (!(await chainCanPay(key))) {
        setGrantError("Balance too low for payment. Try other chain");
        return;
      }

      // Authorize this chain only, unless it is already covered.
      if (!grantedChains.includes(key)) {
        setChainStage("wallet");
        const plan = await fetchGrantPlan(sessionId, payAddress);
        const target = plan.targets.find((t) => t.chain_key === key);
        if (!target) throw new Error("That chain isn't available for this plan.");
        /**
         * Seeded from the plan, because an ALREADY granted chain never enters
         * the block below.
         *
         * Starting this at false left a chain the payer had authorized on an
         * earlier visit looking ungranted, so cross-chain renewals were never
         * enabled for it — a silent downgrade of a subscription that was set
         * up correctly.
         */
        let granted = (plan.granted_chain_ids ?? []).includes(target.chain_id);
        if (!granted) {
          const failures = await grantRenewalMandates(
            payAddress,
            [target],
            (input) => saveDelegation(sessionId, input),
            undefined,
            merchant.name,
            (info) =>
              void reportGrantFailure({
                ...info,
                post: (body) => reportGrantDiagnostic(sessionId, body),
                walletAddress: payAddress,
              }),
            undefined,
            // Sweep covers the one-time upgrade gas where the payer holds none.
            (chainId) =>
              requestCheckoutGasTopUp(sessionId, {
                session_token: sessionToken,
                wallet_address: payAddress,
                chain_id: chainId,
                email: EMAIL_RE.test(email.trim()) ? email.trim() : undefined,
                email_token: emailToken ?? undefined,
              }),
          );
          /**
           * A WALLET THAT CANNOT GRANT MUST STILL BE ABLE TO PAY.
           *
           * This threw, and the throw skipped the two lines below it — the
           * sweep hand-off that takes the actual payment. So a payer whose
           * wallet refuses a recurring permission could not buy the
           * subscription at all: the checkout showed "Couldn't authorize
           * Base" and stopped, with nothing to try next.
           *
           * One account did exactly that for a week. Every documented input
           * was correct — the chain advertised, the account upgraded to
           * MetaMask's own 7702 implementation, the documented five fields,
           * `from` named — and MetaMask returned 4100 regardless, while the
           * same checkout worked from a different account in the same wallet.
           * Whatever the cause, it lives in that account and we cannot see
           * it, which means a payer will hit this again.
           *
           * So the grant becomes best-effort at the point of payment. The
           * subscription is created without automatic renewal, the payer is
           * told plainly, and the charge goes through. Renewals can be
           * authorized later from the customer portal, which is the same
           * flow a payer who declines the toggle already takes.
           */
          granted = failures.length === 0;
          if (failures.length > 0) {
            /**
             * PARTIAL AND TOTAL ARE DIFFERENT OUTCOMES, and the message must
             * not conflate them.
             *
             * Renewals do not need every chain. delegated-renewal picks one
             * per cycle from the grants that cover the price and currently
             * hold a full period, so a subscriber authorized on three chains
             * out of four renews normally — the fourth only costs the ability
             * to charge a balance sitting there.
             *
             * With NOTHING granted it is a dead end, and saying "turn renewals
             * on later from your receipt" would be false. The portal requires
             * the grant to come from the wallet that signed up — correctly, or
             * a renewal would weigh one wallet's balance and spend another's
             * signed context — so the only wallet that can enable them later
             * is the one that just refused.
             */
            const otherChains = (plan.granted_chain_ids ?? []).length;
            setGrantError(
              otherChains > 0
                ? `${target.name} couldn't authorize automatic renewals, but your other ` +
                    `authorized chains still cover them. Your payment is going through.`
                : `This account can't authorize automatic renewals — your payment is going ` +
                    `through as a one-off. To set up renewals, subscribe from a different ` +
                    `account in your wallet; they can't be added to this one later.`
            );
          }
        }
        /**
         * Only claimed when it actually landed.
         *
         * These ran unconditionally once the throw above became a warning,
         * which would have marked a chain authorized that is not and asked
         * the API to enable cross-chain renewals against a grant that does
         * not exist — a worse failure than the one being fixed, because it
         * would surface a month later as a renewal that cannot be collected.
         */
        if (granted) {
          setGrantedChains((prev) => [...prev, key]);
          await enableCrossChain(sessionId, {
            session_token: sessionToken,
            wallet_address: payAddress,
            email: EMAIL_RE.test(email.trim()) ? email.trim() : undefined,
            email_token: emailToken ?? undefined,
          });
        }
      }

      // Hand off to the sweep, which signs the Arc permit and activates.
      setSweepChain(key);
      setShowSweep(true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setGrantError(
        /rejected|denied|cancell?ed/i.test(msg)
          ? "Request cancelled — pick a chain again to continue."
          : msg || "Couldn't authorize that chain."
      );
    } finally {
      setGrantingChain(null);
      setChainStage(null);
    }
  };

  /**
   * The master switch AUTHORIZES. It does not pay.
   *
   * It used to take the payment too — authorize every chain, then charge
   * whichever one held a full period — which made a grant-only control
   * demand a funded wallet and fail with a balance error on a step that
   * signs permissions. Authorizing renewals and paying today's invoice are
   * two decisions, and step 03 already owns the second one.
   *
   * What this keeps is the useful half: recording what was authorized, so
   * clicking a chain in step 03 skips the grant it already has and goes
   * straight to the charge.
   */
  const recordAuthorizedChains = (authorized: string[]) => {
    if (authorized.length === 0) return;
    setGrantError("");
    setGrantedChains((prev) => Array.from(new Set([...prev, ...authorized])));
  };

  // Persist the chosen tier on the session so the backend resolves the same terms.

  // No Arc balance is read here any more. Arc is the settlement chain: the
  // merchant is paid there, nothing is ever pulled from a subscriber's Arc
  // wallet, so showing them that balance beside a checkout invited them to fund
  // the one chain that cannot pay for this.


  // ═══════════════════════════════════════════════════════════════════════════
  // Views. Each is a card on the tinted ground — the design's shape. They
  // were ruled grids, which is how the Modernist system organised and is why
  // retinting this file left it looking like the previous design.
  // ═══════════════════════════════════════════════════════════════════════════

  /** Step 3 — confirmed. */
  if (step === "success") {
    const rows: { k: string; v: string; mono?: boolean }[] = [
      { k: "Plan", v: selectedTierName },
      {
        k: hasTrial ? "Trial" : "Amount",
        v: hasTrial
          ? `${effectiveTrialDays} days free, then ${formattedAmount} ${plan.currency}`
          : `${formattedAmount} ${plan.currency} ${INTERVAL_LABELS[effectiveInterval] ?? ""}`.trim(),
      },
      { k: "Merchant", v: merchant.name },
      {
        // Paid and settled are the same chain now, so one line says both. This
        // named two, because they could differ.
        k: "Network",
        v: `${CHAIN_NAMES[paidFromChain] ?? paidFromChain} — paid and settled`,
      },
      ...(address ? [{ k: "Wallet", v: address, mono: true }] : []),
      ...(txHashDisplay ? [{ k: "Transaction", v: txHashDisplay, mono: true }] : []),
    ];

    return (
      <CheckoutFrame merchant={merchant} isTestMode={isTestMode} cancelUrl={cancelUrl} rail="done">
        {/* The same 540px card the payment step uses — the receipt arrives
            where the payment happened, rather than on a wide page that reads
            as somewhere else. */}
        <div style={{ padding: "clamp(28px,5vw,52px) clamp(16px,3vw,32px) 44px" }}>
        <div
          className="mx-auto w-full"
          style={{
            maxWidth: 540,
            background: "var(--color-bg)",
            borderRadius: "var(--radius-lg)",
            padding: "30px 22px 24px",
            boxShadow: "0 0 0 1px var(--color-neutral-400), var(--shadow-lg)",
          }}
        >
          <p
            className="m-0 uppercase"
            style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.12em", color: "var(--color-accent)", marginBottom: 8 }}
          >
            Payment confirmed
          </p>
          <h1
            className="m-0"
            style={{ fontSize: 32, letterSpacing: "-0.03em", lineHeight: 1.05, marginBottom: 10 }}
          >
            You&apos;re subscribed to {selectedTierName}.
          </h1>
          <p
            className="m-0"
            style={{ fontSize: 14, color: "var(--color-neutral-800)", marginBottom: 20 }}
          >
            {hasTrial
              ? `Your ${effectiveTrialDays}-day free trial has started. `
              : `${plan.name} is now active. `}
            Renewals run automatically — nothing else to sign.
          </p>

          {/* No rules around the group: the card's own edge closes it, and a
              line just inside a border reads as a mistake. */}
          <div style={{ borderTop: HAIRLINE }}>
            {rows.map((r) => (
              <div
                key={r.k}
                className="flex justify-between gap-5"
                style={{ padding: "14px 20px", borderBottom: HAIRLINE }}
              >
                <span
                  className="uppercase"
                  style={{ fontSize: 12, letterSpacing: "0.1em", color: "var(--color-neutral-700)" }}
                >
                  {r.k}
                </span>
                <span
                  style={{
                    fontSize: 13.5,
                    textAlign: "right",
                    wordBreak: "break-all",
                    fontFamily: r.mono ? "ui-monospace, Menlo, monospace" : undefined,
                  }}
                >
                  {r.v}
                </span>
              </div>
            ))}
          </div>

          {/* Chains authorized so far, and the rest a click away. Bound to the
              new subscription — the checkout session is spent by now. */}
          {subscriptionId && payAddress && (
            <PostPaymentGrants
              merchantName={merchant.name}
              subscriptionId={subscriptionId}
              sessionId={sessionId}
              sessionToken={sessionToken}
              walletAddress={payAddress}
              email={EMAIL_RE.test(email.trim()) ? email.trim() : undefined}
              emailToken={emailToken}
              alreadyGranted={grantedChains}
            />
          )}

          <div className="flex flex-wrap gap-3" style={{ marginTop: 28 }}>
            <a className="btn btn-primary" style={{ padding: "13px 20px" }} href={cancelUrl}>
              Back to {merchant.name}
            </a>
            <a
              className="btn btn-secondary"
              style={{ padding: "13px 20px" }}
              href="/manage"
              target="_blank"
              rel="noreferrer"
            >
              Manage subscription
            </a>
          </div>
        </div>
        </div>
      </CheckoutFrame>
    );
  }

  const isPending = step === "approving" || step === "subscribing" || step === "confirming";

  // ─── Step 1: choose a plan (multi-tier) ────────────────────────────────────
  if (view === "plans" && tierOptions.length > 1) {
    return (
      <CheckoutFrame merchant={merchant} isTestMode={isTestMode} cancelUrl={cancelUrl} rail="pick">
        <PlanShowcase
          merchantName={merchant.name}
          verified={merchant.verified}
          description={plan.description}
          tierOptions={tierOptions}
          recommendedTierId={plan.recommendedTierId}
          // Choosing a plan carries you straight to payment with that tier.
          onChoose={(id) => { setSelectedTierId(id); setView("pay"); }}
        />
      </CheckoutFrame>
    );
  }

  // ─── Step 2: payment details ───────────────────────────────────────────────
  const previewFeatures = selectedTier?.features ?? plan.defaultFeatures ?? [];

  return (
    <CheckoutFrame merchant={merchant} isTestMode={isTestMode} cancelUrl={cancelUrl} rail="pay">
      {/*
        One centred card, not two columns.

        The design puts the whole payment step in a single 540px card on the
        tinted ground, with the plan reduced to a name-and-price row across
        its top. The two-column grid this replaces was the Modernist shape: a
        full-bleed split with a rule down the middle and the price set at
        60px in the left gutter.

        The features list is gone from this step, as the design has it. The
        payer chose a tier one click ago and read them there; repeating them
        beside the amount competes with the amount. "Change plan" stays —
        CheckoutFrame's own note calls it "the one supported way back", since
        the step rail is an indicator and not navigation.
      */}
      <div
        className="mx-auto w-full"
        style={{ maxWidth: 1040, padding: "clamp(16px,3vw,28px) clamp(16px,3vw,32px) 22px" }}
      >
        {/*
          No heading here.

          "Payment details" duplicated the step rail directly above it, which
          already reads "02 Payment details" and is the thing telling the payer
          where they are. "One signature. No gas." is a promise
          that belongs on the landing page; at the point of paying, the payer
          has decided, and the card below answers the only remaining questions —
          what, how much, how often.

          Worth about 70px at the top of the step, which is the reason it went:
          the amount and the first action should be visible without scrolling.
        */}
        <div
          className="mx-auto w-full"
          style={{
            maxWidth: 540,
            background: "var(--color-bg)",
            borderRadius: "var(--radius-lg)",
            boxShadow: "0 0 0 1px var(--color-neutral-400), var(--shadow-lg)",
            overflow: "hidden",
          }}
        >
          {/* The plan, as a row: what they are buying and what it costs, on
              one line, so the steps below are what the eye lands on. */}
          <div
            className="flex flex-wrap items-baseline justify-between"
            style={{ gap: 12, padding: "11px 18px 9px", borderBottom: HAIRLINE }}
          >
            <div>
              <p
                className="m-0 uppercase"
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  letterSpacing: "0.1em",
                  lineHeight: 1.3,
                  color: "var(--color-neutral-800)",
                }}
              >
                Your plan
              </p>
              <p className="m-0 mt-1" style={{ fontWeight: 700, fontSize: 16, lineHeight: 1.15 }}>
                {selectedTierName}
              </p>
            </div>
            <div style={{ textAlign: "right" }}>
              {/* 1.15, not body's inherited 1.55. This row takes the height of its
                  TALLER column, so the tier name opposite is tightened with it —
                  dropping the price alone would have moved nothing whenever the
                  Change-plan link is absent and the left column is the taller. */}
              <p className="m-0" style={{ fontWeight: 700, fontSize: 22, letterSpacing: "-0.03em", lineHeight: 1.15 }}>
                {hasTrial ? "Free" : formattedAmount}{" "}
                <span style={{ fontSize: 13, fontWeight: 500, letterSpacing: 0, color: "var(--color-neutral-800)" }}>
                  {plan.currency} {INTERVAL_LABELS[effectiveInterval] ?? ""}
                </span>
              </p>
              {hasTrial && (
                <p className="m-0 mt-0.5" style={{ fontSize: 12, color: "var(--color-neutral-800)" }}>
                  for {effectiveTrialDays} days, then {formattedAmount}
                </p>
              )}
              {tiers.length > 0 && !isPending && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ marginTop: 2, padding: 0, fontSize: 12.5, lineHeight: 1.3 }}
                  onClick={() => setView("plans")}
                >
                  ← Change plan
                </button>
              )}
            </div>
          </div>

        {/* Inside the card now, so no ground of its own and no heading —
            the title moved above the card, where the design has it, and two
            of them was one too many. */}
        <main className="flex flex-col" style={{ padding: "2px 18px 12px" }}>

          {showSweep && payAddress ? (
            /* Cross-chain path: sweep USDC from Base / Arbitrum / Optimism */
            <GatewaySweepPanel
              merchantName={merchant.name}
              preferredChainKey={sweepChain ?? payChain}
              autoStart={sweepChain !== null}
              sessionId={sessionId}
              sessionToken={sessionToken}
              walletAddress={payAddress}
              email={EMAIL_RE.test(email.trim()) ? email.trim() : undefined}
              emailToken={emailToken}
              onSuccess={(txHash, sourceChain, subId) => {
                if (txHash) setTxHashDisplay(txHash);
                if (sourceChain) setPaidFromChain(sourceChain);
                // Without this the confirmation page's renewal permissions never
                // render after a cross-chain payment — they bind to the
                // subscription, and only the gasless path was setting it.
                if (subId) setSubscriptionId(subId);
                setStep("success");
              }}
              onClose={() => setShowSweep(false)}
            />
          ) : (
            <>
              <div>
                {/* 01 — email, verified first, before any wallet connection */}
                {verified ? (
                  <StepRow
                    n="01"
                    label="Email"
                    done={{
                      value: emailToken ? email.trim() : recognizedEmail ?? "your account",
                      status: "Verified",
                      pill: true,
                    }}
                  />
                ) : (
                <StepRow n="01" label="Email">
                  {/* Only rendered while unverified — the verified case is the
                      compact row above — so no branch is needed here. */}
                  <>
                      <p className="m-0" style={{ fontSize: 12.5, color: "var(--color-neutral-700)", marginBottom: 10 }}>
                        {isReturning
                          ? `Welcome back — you've paid here before with ${recalledWallet}. Verify your email to continue.`
                          : "Verify your email to continue — we'll send you a 6-digit code."}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <input
                          type="email"
                          className="input"
                          style={{ flex: 1, minWidth: 200 }}
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key !== "Enter") return;
                            e.preventDefault();
                            if (emailValid && otpPhase !== "sending" && !(TURNSTILE_ENABLED && !otpCaptcha)) void onSendCode();
                          }}
                          placeholder="you@example.com"
                          name="email"
                          autoComplete="email"
                          inputMode="email"
                          autoCapitalize="off"
                          autoCorrect="off"
                          spellCheck={false}
                          enterKeyHint="send"
                        />
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={onSendCode}
                          disabled={!emailValid || otpPhase === "sending" || (TURNSTILE_ENABLED && !otpCaptcha)}
                        >
                          {otpPhase === "sending"
                            ? "Sending…"
                            : otpPhase === "sent" || otpPhase === "verifying" ? "Resend" : "Send code"}
                        </button>
                      </div>

                      {emailValid && (
                        <Turnstile
                          onVerify={setOtpCaptcha}
                          onExpire={() => setOtpCaptcha("")}
                          resetSignal={otpCaptchaReset}
                          className="mt-2"
                        />
                      )}

                      {(otpPhase === "sent" || otpPhase === "verifying") && (
                        <div className="mt-2 flex gap-2">
                          <input
                            className="input"
                            style={{ width: 140, fontVariantNumeric: "tabular-nums" }}
                            inputMode="numeric"
                            maxLength={6}
                            value={otpCode}
                            onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, ""))}
                            placeholder="6-digit code"
                          />
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={onVerifyCode}
                            disabled={otpCode.trim().length !== 6 || otpPhase === "verifying"}
                          >
                            {otpPhase === "verifying" ? "Verifying…" : "Verify"}
                          </button>
                        </div>
                      )}
                      {otpError && (
                        <p className="m-0 mt-2" style={{ fontSize: 12, color: "var(--color-accent-700)" }}>{otpError}</p>
                      )}
                  </>
                </StepRow>
                )}

                {/* Returning customer: a standing warning in the step sequence,
                    directly under the email it is about, plus a blocking dialog
                    the first time (portalled, so it needs no room here). At the
                    bottom of the column this sat below the fold of the decision
                    it described. */}
                {emailToken && emailValid && (
                  <ManageSubscriptionsPanel
                    sessionId={sessionId}
                    email={email.trim()}
                    emailToken={emailToken}
                    connectedWallet={address}
                    acknowledged={ackedSubsFor}
                    onAcknowledge={setAckedSubsFor}
                  />
                )}

                {/* 02 — wallet */}
                {verified && (
                  walletPresent && !walletBlocked ? (
                    <StepRow
                      n="02"
                      label="Wallet"
                      done={{
                        value: shortAddr(payAddress),
                        mono: true,
                        status: "Wallet connected",
                        action: (
                          <button
                            type="button"
                            className="btn btn-ghost"
                            style={{ fontSize: 12.5, padding: 0 }}
                            onClick={onUseDifferentWallet}
                          >
                            Change
                          </button>
                        ),
                      }}
                    />
                  ) : (
                  <StepRow n="02" label="Wallet">
                    {!walletPresent ? (
                      isReturning ? (
                        <>
                          <p className="m-0" style={{ fontSize: 13, color: "var(--color-neutral-700)" }}>
                            You previously paid here with
                          </p>
                          <p
                            className="m-0 mt-1"
                            style={{ fontFamily: "ui-monospace, Menlo, monospace", fontSize: 13.5 }}
                          >
                            {recalledWallet}
                          </p>
                          <div className="mt-3 flex flex-wrap gap-2">
                            <button type="button" className="btn btn-primary" onClick={onConnect}>
                              Connect to continue
                            </button>
                            <button type="button" className="btn btn-ghost" onClick={onConnect}>
                              Use a different wallet
                            </button>
                          </div>
                        </>
                      ) : (
                        <>
                          <p className="m-0" style={{ fontSize: 13, color: "var(--color-neutral-700)", marginBottom: 10 }}>
                            Connect your wallet to pay with USDC.
                          </p>
                          <button type="button" className="btn btn-primary" onClick={onConnect}>
                            Connect wallet
                          </button>
                        </>
                      )
                    ) : (
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span style={{ fontFamily: "ui-monospace, Menlo, monospace", fontSize: 13.5 }}>
                          {shortAddr(payAddress)}
                        </span>
                        <button
                          type="button"
                          className="btn btn-ghost ml-auto"
                          style={{ fontSize: 12.5, padding: 0 }}
                          onClick={onUseDifferentWallet}
                        >
                          Use a different wallet
                        </button>
                        {walletBlocked && (
                          <p
                            className="m-0 w-full"
                            style={{ fontSize: 12.5, color: "var(--color-accent-700)", marginTop: 4 }}
                          >
                            {walletBlocked}
                          </p>
                        )}
                      </div>
                    )}
                  </StepRow>
                  )
                )}

                {/* 03 — pay from. One row per chain, exactly as the design has
                    it. Picking one starts that chain's payment, so each row
                    carries its own progress: a spinner where the price was, a
                    bar along its bottom edge, and a sub-label naming the wait.
                    The previous version collapsed the three source chains into a
                    single row whose click jumped straight into the grant-all
                    flow, so a subscriber curious about Base was immediately
                    asked to authorize every chain. */}
                {verified && walletPresent && !walletBlocked && (
                  <StepRow n="03" label="Pay from">
                    <div className="flex flex-col" role="radiogroup" aria-label="Pay from">
                      {PAY_CHAINS.map(({ key, name, note }) => {
                        const on = payChain === key;
                        // Two different waits, one appearance: the wallet has the
                        // prompt (grantingChain), or the platform is settling
                        // (isPending on the selected row). The subscriber cannot
                        // act on the difference, so the row does not make them
                        // learn it — only the sub-label distinguishes them.
                        const busyHere = grantingChain === key || (isPending && on);
                        return (
                          <button
                            key={key}
                            type="button"
                            role="radio"
                            aria-checked={on}
                            onClick={() => void pickChain(key)}
                            disabled={isPending || grantingChain !== null}
                            className="relative flex items-center gap-3.5 text-left"
                            style={{
                              background: on ? "var(--color-surface)" : "transparent",
                              border: 0,
                              borderTop: HAIRLINE,
                              borderLeft: `3px solid ${on ? "var(--color-accent)" : "transparent"}`,
                              padding: "7px 14px",
                              cursor: isPending ? "not-allowed" : "pointer",
                              fontFamily: "var(--font-body)",
                            }}
                          >
                            <ChainMark chain={key} size={22} />
                            <span className="min-w-0 flex-1">
                              <span
                                className="block"
                                style={{ fontFamily: "var(--font-heading)", fontWeight: 700, fontSize: 14.5 }}
                              >
                                {name}
                              </span>
                              <span
                                className="mt-0.5 block"
                                style={{ fontSize: 11.5, color: "var(--color-neutral-700)" }}
                              >
                                {isPending && on
                                  ? "Processing payment…"
                                  : grantingChain === key
                                    // Just say who has the ball. Naming the
                                    // account upgrade and the permission step
                                    // described our plumbing, not the subscriber's
                                    // task, and read as if something extra were
                                    // being asked of them.
                                    ? chainStage === "checking"
                                      ? "Checking your balance…"
                                      : "Confirm in your wallet…"
                                    : grantedChains.includes(key)
                                      ? "Authorized · renewals can charge from here"
                                      : note}
                              </span>
                            </span>
                            <span
                              className="shrink-0"
                              style={{ fontFamily: "var(--font-heading)", fontWeight: 700, fontSize: 14 }}
                            >
                              {/* While this chain is working, the price is the
                                  least useful thing in the row — it has not
                                  changed and it is not what the subscriber is
                                  waiting on. The spinner takes its place so the
                                  movement sits where the eye already is. */}
                              {busyHere ? (
                                <Spinner size={16} />
                              ) : hasTrial ? (
                                "Free"
                              ) : (
                                <>
                                  {formattedAmount}{" "}
                                  {/* Currency muted and smaller, as in the totals
                                      row — naming it is what makes the row read as
                                      a price rather than a bare figure. */}
                                  <span style={{ fontSize: 11.5, color: "var(--color-neutral-700)" }}>
                                    {plan.currency}
                                  </span>
                                </>
                              )}
                            </span>
                            {/* Pinned to this row's bottom edge. The spinner
                                says "busy"; on a list of three chains the
                                subscriber's actual question is "which one", and
                                this answers it without a second sentence. */}
                            {busyHere && <ActivityBar className="absolute inset-x-0 bottom-0" />}
                          </button>
                        );
                      })}
                    </div>

                    {grantError && (
                      <p className="m-0 mt-2" style={{ fontSize: 12, color: "var(--color-accent-700)" }}>
                        {grantError}
                      </p>
                    )}

                  </StepRow>
                )}

                {/* 04 — automatic renewal. Shown as soon as a wallet is connected:
                    this is a decision the subscriber makes alongside the payment
                    details, so it must be on screen with them, not revealed later. */}
                {TIER2_ENABLED && verified && walletPresent && !walletBlocked && payAddress && (
                  <StepRow n="04" label="Automatic renewal">
                    <DelegatedRenewalToggle
                      merchantName={merchant.name}
                      sessionId={sessionId}
                      sessionToken={sessionToken}
                      walletAddress={payAddress}
                      email={EMAIL_RE.test(email.trim()) ? email.trim() : undefined}
                      emailToken={emailToken}
                      onAuthorizedAll={(keys) => recordAuthorizedChains(keys)}
                    />
                  </StepRow>
                )}
              </div>

              {/*
                Shown regardless of step, because it invalidates every step.
              */}
              {originWarning && (
                <p
                  className="m-0"
                  style={{
                    marginTop: 16,
                    padding: "10px 12px",
                    fontSize: 13,
                    lineHeight: 1.5,
                    border: "1px solid var(--color-accent-700)",
                    borderRadius: "var(--radius-sm)",
                    color: "var(--color-accent-700)",
                  }}
                >
                  {originWarning}
                </p>
              )}
              
              {step === "error" && (
                <p className="m-0" style={{ marginTop: 16, fontSize: 13, color: "var(--color-accent-700)" }}>
                  {errorMsg}
                </p>
              )}

              {/* Totals */}
              {verified && walletPresent && !walletBlocked && (
                <div style={{ marginTop: 14 }}>
                  {/*
                    SUBTOTAL ONLY WHEN IT IS A SUM.

                    Without a trial it holds the same expression as Due today
                    — both are `formattedAmount` — and the plan header above
                    already shows that figure, so the payer read one number
                    three times and the card was a row taller for it.

                    With a trial it is load-bearing: it is the first term of
                    an arithmetic the payer has to follow, 29.00 − 29.00 =
                    0.00. Drop it there and the Trial credit line has nothing
                    to subtract from, and the zero looks arbitrary rather
                    than earned.
                  */}
                  {hasTrial && (
                    <div
                      className="flex justify-between"
                      style={{ padding: "6px 0", borderBottom: HAIRLINE, fontSize: 13.5 }}
                    >
                      <span>Subtotal</span>
                      <span>{formattedAmount} {plan.currency}</span>
                    </div>
                  )}
                  {hasTrial && (
                    <div
                      className="flex justify-between"
                      style={{ padding: "6px 0", borderBottom: HAIRLINE, fontSize: 13.5 }}
                    >
                      <span>Trial credit</span>
                      <span style={{ color: "var(--color-accent)" }}>−{formattedAmount} {plan.currency}</span>
                    </div>
                  )}
                  <div
                    className="flex justify-between"
                    style={{ padding: "6px 0", borderBottom: HAIRLINE, fontSize: 13.5 }}
                  >
                    <span>Network fee</span>
                    <span style={{ color: "var(--color-accent)" }}>Covered by Sweep Console</span>
                  </div>
                  {/*
                    THE LINE-HEIGHT MATTERS MORE THAN THE SIZE HERE. This row's
                    height is set by the amount, and the amount is a <span>, so
                    it inherited body's 1.55 — 37px of line box around a 24px
                    number. Taking the size to 21px saves 4.6px; giving display
                    type the 1.15 it should have had saves another 8.4px. Both,
                    plus a point off the padding, is 15px.

                    Still the largest thing in the card and still the last word
                    before the button, which is what the row is for.
                  */}
                  <div
                    className="flex items-baseline justify-between"
                    style={{ padding: "8px 0", borderBottom: "1px solid var(--color-neutral-400)" }}
                  >
                    <span
                      style={{
                        fontFamily: "var(--font-heading)",
                        fontWeight: 700,
                        fontSize: 15,
                        lineHeight: 1.15,
                      }}
                    >
                      Due today
                    </span>
                    <span
                      style={{
                        fontFamily: "var(--font-heading)", fontWeight: 700,
                        fontSize: 21, letterSpacing: "-0.03em", lineHeight: 1.15,
                      }}
                    >
                      {hasTrial ? "0.00" : formattedAmount}{" "}
                      <span style={{ fontSize: 13, color: "var(--color-neutral-700)" }}>{plan.currency}</span>
                    </span>
                  </div>
                </div>
              )}

            </>
          )}

          {/* Deliberately nothing after the Due today rule. That rule is the
              column's close: everything below it was reassurance the subscriber
              has already been given — the chain rows say where it settles, the
              network-fee line says who pays, and "Pick a chain above" restates a
              step the rows themselves make obvious. A payment screen ends at the
              amount. */}
        </main>
        </div>
        {/* Under the card, not inside it: the card still ends at the amount. */}
        {merchant.verified && (
          <div className="mx-auto mt-4 flex w-full justify-center" style={{ maxWidth: 540 }}>
            <VerifiedBusinessBadge />
          </div>
        )}
      </div>
    </CheckoutFrame>
  );
}
