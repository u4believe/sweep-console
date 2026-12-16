import { useEffect, useRef, useState } from "react";
import { useConnectorClient } from "wagmi";
import { requestCheckoutGasTopUp,
  activateCrossChain,
  fetchGrantPlan,
  fetchSweepStatus,
  saveDelegation,
  type GrantPlan,
  type GrantTarget,
  reportGrantDiagnostic,
} from "@/lib/gateway";
import { getSupportedDelegationChainIds } from "@/lib/delegation/capabilities";
import { reportGrantFailure } from "@/lib/delegation/diagnostics";
import { grantRenewalMandates } from "@/lib/delegation/grantMandates";
import { friendlyError } from "@/lib/errors";
import { Spinner } from "@/components/ui/Spinner";

/**
 * Does this wallet already hold a renewal mandate on any chain?
 *
 * The sweep bridges from a single chain, so one mandate is sufficient — unlike
 * the renewal toggle, which tracks each chain separately.
 */
function hasAnyGrant(plan: { granted_chain_ids?: number[]; already_enabled: boolean }): boolean {
  return (plan.granted_chain_ids?.length ?? 0) > 0 || plan.already_enabled;
}

// Cross-chain checkout via CCTP V2 (delegation-gated).
//
// Arc is primary; this panel is the Arc-SHORT path. Enabling cross-chain is a
// one-time setup: the subscriber signs ONE ERC-7715 delegation per funded source
// chain, and nothing else. The platform then funds the subscription from a source
// chain via CCTP, minting the merchant's share straight to their payout wallet —
// covering gas + bridge fees, so the subscriber is charged only the exact
// subscription amount.
//
// There is no Arc permit here any more. It used to be signed for the activation
// escrow and a recurring Arc allowance; this path settles without the contract, so
// it had neither purpose left — and asking for it was a second wallet prompt
// granting spending authority nothing would use.

interface Props {
  sessionId: string;
  sessionToken: string;
  walletAddress: string;
  email?: string;
  emailToken?: string | null;
  /// Named in the wallet's permission prompt, so the subscriber sees who they
  /// are authorizing rather than only that something may take their USDC.
  merchantName?: string;
  /**
   * `sourceChain` is the chain the funds were actually pulled from, for the
   * receipt; `subscriptionId` is what the confirmation page's renewal permissions
   * bind to, since the checkout session is spent by the time this fires.
   */
  onSuccess: (
    txHash: string | null,
    sourceChain: string | null,
    subscriptionId: string | null
  ) => void;
  onClose: () => void;
  /**
   * Run as soon as the plan is ready, without waiting for a Confirm click.
   * The chain rows in "Pay from" are themselves the pay action now, so a second
   * confirmation inside this panel would be a click the subscriber already made.
   */
  autoStart?: boolean;
  /**
   * The chain the subscriber picked in "Pay from" (a GrantTarget.chain_key).
   * Granting is narrowed to it, so picking Base authorizes Base and nothing
   * else. Omit — or pass a chain this wallet can't grant on — to fall back to
   * every supported chain.
   */
  preferredChainKey?: string;
}

type Phase = "planning" | "review" | "signing" | "executing" | "insufficient" | "error";

/**
 * 1.2s, down from 3s.
 *
 * Three seconds was chosen against the bridged path, where activation meant a
 * burn, a wait on Circle's attestation and a mint on Arc — minutes, so a
 * three-second poll was free. Direct settlement is ONE redeemDelegations,
 * which lands in a few seconds on Base, Arbitrum, Optimism or Monad, and against
 * that the poll interval became a visible share of the wait: a payment that
 * settled could sit unacknowledged for most of three seconds.
 *
 * The operation is short-lived and the request is a single status read, so a
 * faster poll costs a handful of GETs per checkout.
 */
const POLL_MS = 1_200;

/// Map noisier wallet-side ERC-7715 failures to guidance the subscriber can act on.
function describeError(e: unknown): string {
  return friendlyError(e, "We couldn't set up your cross-chain payment.");
}

export function GatewaySweepPanel({
  sessionId, sessionToken, walletAddress, email, emailToken, onSuccess, onClose, preferredChainKey,
  autoStart = false, merchantName,
}: Props) {
  const { data: connectorClient } = useConnectorClient();
  const [phase, setPhase] = useState<Phase>("planning");
  const [plan, setPlan] = useState<GrantPlan | null>(null);
  const [targets, setTargets] = useState<GrantTarget[]>([]);
  const [errorMsg, setErrorMsg] = useState("");
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Set for the duration of onApprove. grantRenewalMandates switches the wallet's
  // active chain before every grant, which changes what useConnectorClient()
  // returns — without this guard that re-fires the effect below mid-loop,
  // stomping the in-progress UI and racing its own wallet RPC call against the
  // grant loop's pending one (this is what silently killed grants after the
  // first chain).
  const approvingRef = useRef(false);

  const loadPlan = async () => {
    setPhase("planning");
    setErrorMsg("");
    try {
      const p = await fetchGrantPlan(sessionId, walletAddress);
      setPlan(p);
      // Any existing mandate is enough for the sweep: we bridge from ONE chain,
      // so there is nothing to re-grant. (Note this is deliberately not
      // `already_enabled`, which means every chain is authorized — a stricter
      // condition that would wrongly send a partially-granted wallet back
      // through granting just to pay.)
      if (hasAnyGrant(p)) {
        setPhase("review");
        return;
      }
      // Fresh enable — request only on chains the wallet supports ERC-7715 for.
      const supported = connectorClient ? await getSupportedDelegationChainIds(connectorClient) : null;
      // null ⇒ inconclusive probe; offer every target and let the grant decide.
      const usable = supported ? p.targets.filter((t) => supported.includes(t.chain_id)) : p.targets;

      // Honour the "Pay from" pick: one chain was chosen, so ask for one grant.
      // Falling back to the full set when the pick isn't grantable keeps a
      // wallet that can't authorize Base from dead-ending with nothing to sign.
      const picked = preferredChainKey
        ? usable.filter((t) => t.chain_key === preferredChainKey)
        : [];
      const chosen = picked.length > 0 ? picked : usable;

      setTargets(chosen);
      setPhase(chosen.length === 0 ? "insufficient" : "review");
    } catch (e) {
      setErrorMsg(describeError(e));
      setPhase("error");
    }
  };

  useEffect(() => {
    if (approvingRef.current) return; // our own chain switches during granting — not a real change
    loadPlan();
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectorClient, preferredChainKey]);

  // Auto-run once, as soon as there is something to run. `approvingRef` keeps
  // the chain-switching inside onApprove from re-triggering this mid-flight.
  const autoStartedRef = useRef(false);
  useEffect(() => {
    if (!autoStart || autoStartedRef.current) return;
    if (phase !== "review") return;
    autoStartedRef.current = true;
    void onApprove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart, phase]);

  const startPolling = (id: string) => {
    pollRef.current = setInterval(async () => {
      try {
        const s = await fetchSweepStatus(sessionId, id);
        if (s.status === "complete") {
          if (pollRef.current) clearInterval(pollRef.current);
          onSuccess(s.activation_tx_hash, s.source_chain, s.subscription_id);
        } else if (s.status === "failed") {
          if (pollRef.current) clearInterval(pollRef.current);
          setErrorMsg(s.error ?? "The activation failed");
          setPhase("error");
        }
      } catch {
        /* transient poll error — keep trying */
      }
    }, POLL_MS);
  };

  const onApprove = async () => {
    if (!plan || approvingRef.current) return;
    const enabled = hasAnyGrant(plan);
    // Fresh enable needs grants (and a 7715-capable wallet).
    if (!enabled && (!connectorClient || targets.length === 0)) return;
    setErrorMsg("");
    setPhase("signing");
    approvingRef.current = true;

    try {
      if (!enabled && connectorClient) {
        // One ERC-7715 delegation per supported source chain, saved server-side.
        // No fee — the platform covers gas + bridge from the platform fee on
        // each charge. Shared loop — switches the wallet to each target chain before
        // requesting its grant, and keeps going even if one chain fails; the
        // actual payment below just needs ONE granted chain with funds.
        await grantRenewalMandates(
          walletAddress,
          targets,
          (input) => saveDelegation(sessionId, input),
          undefined,
          merchantName,
          (info) =>
            void reportGrantFailure({
              ...info,
              post: (body) => reportGrantDiagnostic(sessionId, body),
              walletAddress: walletAddress,
            }),
          undefined,
          // Sweep covers each chain's one-time upgrade gas where the payer has none.
          (chainId) =>
            requestCheckoutGasTopUp(sessionId, {
              session_token: sessionToken,
              wallet_address: walletAddress,
              chain_id: chainId,
              email: email ?? undefined,
              email_token: emailToken ?? undefined,
            }),
        );
      }

      // No Arc permit. It used to be signed here for two reasons — the activation
      // escrow and a recurring Arc allowance — and this path has neither now: the
      // merchant's share is minted straight to their payout wallet, and renewals
      // come from the same delegations granted above. Asking for it anyway would
      // be a second wallet prompt granting a contract spending authority nothing
      // would ever use.
      const { sweep_id } = await activateCrossChain(sessionId, {
        session_token: sessionToken,
        wallet_address: walletAddress,
        email,
        email_token: emailToken ?? undefined,
      });

      setPhase("executing");
      startPolling(sweep_id);
    } catch (e) {
      setErrorMsg(describeError(e));
      setPhase("error");
    } finally {
      approvingRef.current = false;
    }
  };

  return (
    <div className="space-y-4 rounded-xl border border-gray-200 p-4">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-gray-900">Pay from other chains</h3>
        {(phase === "review" || phase === "insufficient" || phase === "error") && (
          <button onClick={onClose} className="text-xs text-gray-600 hover:text-gray-600">
            Close
          </button>
        )}
      </div>

      {phase === "planning" && <p className="text-sm text-gray-500">Scanning your USDC across chains…</p>}

      {phase === "insufficient" && (
        <div className="space-y-2">
          <p className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-600">
            Cross-chain isn't available: your wallet can't authorize renewals on any of the
            supported chains (Base, Arbitrum, Optimism or Monad).
          </p>
          <button onClick={loadPlan} className="text-sm text-brand-600 hover:underline">
            Try again
          </button>
        </div>
      )}

      {/* Already authorized: nothing is being asked of the subscriber here, so
          this reads as a status, not a request. The panel auto-runs (autoStart) —
          the only confirmation is the wallet's own, which is already on screen by
          the time anyone could reach for a button. Rendering "Confirm & Pay"
          alongside a live wallet prompt asked them to confirm twice and left a
          control that did nothing if they pressed it. It is kept only for the
          manual case, which every current caller opts out of. */}
      {phase === "review" && plan && hasAnyGrant(plan) && (
        <div className="space-y-3">
          <p className="text-sm text-gray-600">
            We&apos;re processing your payment for this checkout on the enabled chain — no
            re-authorizing needed.
          </p>
          <p className="text-xs text-gray-600">One gasless signature.</p>
          {/*
            NOTHING IS ASKED OF THE WALLET ON THIS BRANCH.
          
            hasAnyGrant(plan) is true here: the subscriber already signed a
            permission and the platform's relayer redeems it. No prompt is
            coming, and "Confirm in your wallet…" sent the payer to look for
            one — then to wait beside a wallet that stays silent, which reads
            as a stuck checkout rather than a working one.
          
            The sibling branch below keeps that line, because it really does
            ask for a signature.
          */}
          {autoStart ? (
            <div className="flex items-center gap-2 text-sm text-gray-600">
              <Spinner size={16} />
              <span>Collecting your payment…</span>
            </div>
          ) : (
            <button onClick={onApprove} className="btn-primary w-full py-3">
              Confirm &amp; Pay
            </button>
          )}
        </div>
      )}

      {phase === "review" && plan && !hasAnyGrant(plan) && targets.length > 0 && (
        <div className="space-y-3">
          <p className="text-sm text-gray-600">
            Authorize once and we'll charge each renewal from whichever of your chains holds enough
            USDC, paying the creator on that same chain. No extra fee — gas is on us.
          </p>
          <ul className="space-y-1 rounded-lg bg-gray-50 px-4 py-3 text-sm text-gray-600">
            <li>• Authorize renewals on: {targets.map((t) => t.name).join(", ")}</li>
            <li>• Then your subscription activates — you're charged the exact amount only</li>
          </ul>
          <p className="text-xs text-gray-600">
            {targets.length + 1} gasless signatures: one per chain you authorize, and one to pay.
          </p>
          {autoStart ? (
            <div className="flex items-center gap-2 text-sm text-gray-600">
              <Spinner size={16} />
              <span>Confirm in your wallet…</span>
            </div>
          ) : (
            <button onClick={onApprove} className="btn-primary w-full py-3">
              Enable &amp; Pay
            </button>
          )}
        </div>
      )}

      {phase === "signing" && (
        <div className="flex items-center gap-2 text-sm text-gray-600">
          <Spinner size={16} />
          <span>Processing your payment…</span>
        </div>
      )}

      {phase === "executing" && (
        <div className="space-y-2">
          <div className="flex items-center gap-2 text-sm text-gray-700">
            <Spinner size={16} />
            <span>Processing your payment…</span>
          </div>
          <p className="text-xs text-gray-600">This can take up to a minute — please keep this page open.</p>
        </div>
      )}

      {phase === "error" && (
        <div className="space-y-2">
          <p className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-600">{errorMsg}</p>
          <button onClick={loadPlan} className="btn-primary w-full py-2 text-sm">
            Try again
          </button>
        </div>
      )}
    </div>
  );
}
