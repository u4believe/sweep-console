import { friendlyError, logToServer } from "@/lib/errors";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { PageHeader } from "@/components/portal/PageHeader";
import { VerifiedBusinessBadge } from "@/components/checkout/VerifiedBusinessBadge";
import { CONCORDIUM_WALLET_URL, detectConcordiumWallet, serialisePresentation } from "@/lib/concordiumWallet";

const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:4000";

type KybState = {
  network: "mainnet" | "testnet";
  status: "verified" | "expired" | "revoked" | "unverified";
  record: { valid_until: string; revoked_reason?: string | null } | null;
  live: boolean;
  verification_required_for_live: boolean;
};

type Stage = "idle" | "wallet-check" | "challenge" | "wallet" | "verifying";

const STAGE_TEXT: Record<Stage, string> = {
  idle: "",
  "wallet-check": "Looking for your Concordium wallet…",
  challenge: "Preparing the request…",
  wallet: "Approve the request in your Concordium wallet…",
  verifying: "Checking your company identity on the Concordium network…",
};

/**
 * Request live access = verify the business.
 *
 * On the live deployment an account goes live when its company identity —
 * issued after KYB by Global FinReg on Concordium mainnet — is proven here
 * from the merchant's Concordium wallet. The server checks the proof on-chain
 * and activates the account in the same request; nothing waits for review.
 * On the sandbox there is nothing to unlock, and verifying only tries the badge.
 *
 * Once verified, this page shows the badge and nothing else.
 */
export function LiveAccessPage() {
  const navigate = useNavigate();
  const [state, setState] = useState<KybState | null>(null);
  const [loadError, setLoadError] = useState("");
  const [mode, setMode] = useState<"lei" | "registry">("lei");
  const [stage, setStage] = useState<Stage>("idle");
  const [error, setError] = useState("");
  const [noWallet, setNoWallet] = useState(false);

  useEffect(() => {
    fetch(`${API_URL}/portal/kyb`, { credentials: "include" })
      .then((r) => r.json())
      .then((j: { data?: KybState; error?: { message?: string } }) => {
        if (j.data) setState(j.data);
        else setLoadError(j.error?.message ?? "We couldn't load your verification status.");
      })
      .catch(() => setLoadError("We couldn't reach the server."));
  }, []);

  async function verify() {
    setError("");
    setNoWallet(false);
    try {
      setStage("wallet-check");
      const wallet = await detectConcordiumWallet();
      if (!wallet) {
        setNoWallet(true);
        return;
      }
      await wallet.connect?.().catch(() => undefined);

      setStage("challenge");
      const c = await fetch(`${API_URL}/portal/kyb/challenge`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      const cj = (await c.json()) as { data?: { challenge: string; statements: unknown }; error?: { message?: string } };
      if (!c.ok || !cj.data) throw new Error(cj.error?.message ?? "We couldn't start verification.");

      setStage("wallet");
      let presentation: string;
      try {
        presentation = serialisePresentation(
          await wallet.requestVerifiablePresentation(cj.data.challenge, cj.data.statements),
        );
      } catch (e) {
        // The wallet refuses when it holds no identity that can answer: no
        // company identity yet, or one without an LEI when the LEI was asked.
        logToServer("[kyb-wallet]", e);
        throw new Error(
          (mode === "lei"
            ? "Your wallet didn't provide a company identity with an LEI. If your company was verified without one, choose “Use the registration number instead” and try again."
            : "Your wallet didn't provide a company identity.") +
            ` Pick an account created from your ${state?.network === "testnet" ? "Test IDP (Business)" : "Global FinReg"} company identity.`,
        );
      }

      setStage("verifying");
      const v = await fetch(`${API_URL}/portal/kyb/verify`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challenge: cj.data.challenge, presentation }),
      });
      const vj = (await v.json()) as { data?: KybState; error?: { message?: string } };
      if (!v.ok || !vj.data) throw new Error(vj.error?.message ?? "Verification failed.");
      setState(vj.data);
    } catch (e) {
      // Our own messages (the server's refusals, the wallet sentence above)
      // are written for the merchant. Anything else — a dropped connection,
      // a library error — becomes a plain sentence; its raw text is logged.
      setError(
        e instanceof Error && !(e instanceof TypeError) ? e.message : friendlyError(e, "Verification didn't complete. Please try again."),
      );
    } finally {
      setStage("idle");
    }
  }

  const header = <PageHeader kicker="Account" title="Live access" onBack={() => navigate("/settings")} />;

  if (loadError) {
    return (
      <>
        {header}
        <p style={{ padding: "26px 32px", color: "var(--color-accent-700)", fontSize: 13 }}>{loadError}</p>
      </>
    );
  }
  if (!state) {
    return (
      <>
        {header}
        <div style={{ padding: "26px 32px" }}>
          <div className="h-24 animate-pulse" style={{ background: "var(--color-neutral-200)", borderRadius: "var(--radius-md)", maxWidth: 680 }} />
        </div>
      </>
    );
  }

  // Verified: the badge, and nothing else.
  if (state.status === "verified") {
    return (
      <>
        {header}
        <section style={{ padding: "40px 32px" }}>
          <p className="m-0" style={{ fontSize: 22, fontWeight: 700, letterSpacing: "-0.02em" }}>Verified</p>
          <div style={{ marginTop: 10 }}>
            <VerifiedBusinessBadge size="md" />
          </div>
        </section>
      </>
    );
  }

  const busy = stage !== "idle";
  const testnet = state.network === "testnet";
  const provider = testnet ? "Test IDP (Business)" : "Global FinReg";

  return (
    <>
      {header}
      <section style={{ padding: "26px 32px", maxWidth: 720 }}>
        <h3 className="m-0" style={{ fontSize: 18, letterSpacing: "-0.02em" }}>
          {state.verification_required_for_live ? "Verify your business to go live" : "Verify your business"}
        </h3>
        <p className="m-0 mt-1.5" style={{ fontSize: 13.5, lineHeight: 1.6, color: "var(--color-neutral-700)" }}>
          {state.verification_required_for_live
            ? "Live plans and the external rail open as soon as your business is verified, and your checkouts show the Verified by Concordium badge. "
            : "Live access is automatic on the sandbox. Verifying here only tries the Verified by Concordium badge on your sandbox checkouts. "}
          You prove your company's identity from your Concordium wallet; no documents pass through Sweep.
        </p>

        {state.status === "revoked" && state.record && (
          <p className="m-0 mt-3" style={{ fontSize: 13, color: "var(--color-accent-700)" }}>
            Your business verification no longer holds
            {state.record.revoked_reason ? ` (${state.record.revoked_reason})` : ""}, so the verified mark is hidden from
            your checkouts. Verify again with a current company identity from {provider}.
          </p>
        )}

        {state.status === "expired" && state.record && (
          <p className="m-0 mt-3" style={{ fontSize: 13, color: "var(--color-accent-700)" }}>
            Your company identity expired on{" "}
            {new Date(new Date(state.record.valid_until).getTime() - 1).toLocaleDateString(undefined, {
              year: "numeric",
              month: "long",
              day: "numeric",
            })}
            , so the badge is hidden from your checkouts. Renew it with {provider}, then verify again.
          </p>
        )}

        <ol className="m-0 mt-5 space-y-2 pl-5" style={{ fontSize: 13.5, lineHeight: 1.55, color: "var(--color-neutral-800)" }}>
          <li>
            Install{" "}
            <a href={CONCORDIUM_WALLET_URL} target="_blank" rel="noreferrer" style={{ color: "var(--color-accent)" }}>
              Concordium Wallet for Web
            </a>{" "}
            and set it to <b>{testnet ? "Testnet" : "Mainnet"}</b>.
          </li>
          <li>
            In the wallet, go to <b>Identities → +</b> and choose <b>{provider}</b>.{" "}
            {testnet
              ? "Fill it in with test company details."
              : "Enter your company's LEI or details, upload registry documents no older than three months, and verify a director or beneficial owner."}
          </li>
          <li>Create an account from that company identity.</li>
          <li>
            Click <b>Verify with Concordium</b> below and approve the request in your wallet. It's free: nothing is sent on-chain.
          </li>
        </ol>

        <fieldset className="m-0 mt-5 p-0" style={{ border: 0 }}>
          <legend className="sr-only">What to prove</legend>
          <div className="flex flex-wrap gap-x-6 gap-y-2" style={{ fontSize: 13 }}>
            <label className="flex cursor-pointer items-center gap-2">
              <input type="radio" checked={mode === "lei"} onChange={() => setMode("lei")} disabled={busy} />
              My company has an LEI
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <input type="radio" checked={mode === "registry"} onChange={() => setMode("registry")} disabled={busy} />
              Use the registration number instead
            </label>
          </div>
        </fieldset>

        <div className="mt-5 flex flex-wrap items-center gap-3">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void verify()}
            disabled={busy}
            style={{ padding: "11px 18px", opacity: busy ? 0.6 : 1 }}
          >
            {busy ? "Verifying…" : "Verify with Concordium"}
          </button>
          {busy && <span style={{ fontSize: 12.5, color: "var(--color-neutral-600)" }}>{STAGE_TEXT[stage]}</span>}
        </div>

        {noWallet && (
          <p className="m-0 mt-3" style={{ fontSize: 13, color: "var(--color-accent-700)" }}>
            We couldn't find the Concordium wallet in this browser.{" "}
            <a href={CONCORDIUM_WALLET_URL} target="_blank" rel="noreferrer" style={{ color: "var(--color-accent)" }}>
              Install Concordium Wallet for Web
            </a>
            , then reload this page.
          </p>
        )}
        {error && (
          <p
            className="m-0 mt-3 whitespace-pre-wrap"
            style={{
              fontSize: 13,
              padding: "10px 12px",
              borderRadius: "var(--radius-sm)",
              background: "#FEF3F2",
              color: "#B42318",
              border: "1px solid #FECDCA",
            }}
          >
            {error}
          </p>
        )}

        <p className="m-0 mt-8" style={{ fontSize: 12, color: "var(--color-neutral-600)" }}>
          <Link to="/settings" style={{ color: "var(--color-accent)" }}>
            Back to Settings
          </Link>
        </p>
      </section>
    </>
  );
}
