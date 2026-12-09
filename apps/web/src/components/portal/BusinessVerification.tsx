import { useEffect, useState } from "react";
import { Kicker } from "@/components/portal/primitives";
import { VerifiedBusinessBadge } from "@/components/checkout/VerifiedBusinessBadge";
import {
  CONCORDIUM_WALLET_URL,
  detectConcordiumWallet,
  serialisePresentation,
} from "@/lib/concordiumWallet";

const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:4000";

type KybRecord = {
  legal_name: string;
  lei: string | null;
  legal_country: string;
  business_number: string | null;
  registration_authority: string | null;
  identity_provider: { index: number; name: string | null };
  concordium_account: string;
  verified_at: string;
  valid_until: string;
  gleif: null | {
    registration_status: string | null;
    entity_status: string | null;
    legal_name: string | null;
    name_matches: boolean | null;
  };
};

type KybState = {
  network: "mainnet" | "testnet";
  status: "verified" | "expired" | "unverified";
  record: KybRecord | null;
  accepted_identity_providers?: number[];
};

const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });

/** The last day an identity is valid: valid_until is the first instant after. */
const lastValidDay = (iso: string) => fmtDate(new Date(new Date(iso).getTime() - 1).toISOString());

/**
 * Settings → Business verification.
 *
 * The merchant proves its company identity from its Concordium wallet. The
 * identity itself was issued after KYB by a business identity provider —
 * Global FinReg on mainnet — so this page never collects documents: it asks
 * the wallet for a zero-knowledge proof of the company's legal details, and
 * the server checks that proof against the chain before saving it.
 */
export function BusinessVerification() {
  const [state, setState] = useState<KybState | null>(null);
  const [loadError, setLoadError] = useState("");
  const [mode, setMode] = useState<"lei" | "registry">("lei");
  const [stage, setStage] = useState<"idle" | "wallet-check" | "challenge" | "wallet" | "verifying">("idle");
  const [error, setError] = useState("");
  const [noWallet, setNoWallet] = useState(false);
  const [justVerified, setJustVerified] = useState(false);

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
    setJustVerified(false);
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
        /**
         * The wallet refuses when it holds no identity that can answer —
         * usually no company identity yet, or one without an LEI when the LEI
         * was asked for. Said in those terms, with the wallet's own words
         * after, since they are often the only clue.
         */
        const raw = e instanceof Error ? e.message : String(e);
        throw new Error(
          (mode === "lei"
            ? "Your wallet didn't provide a company identity with an LEI. If your company was verified without one, choose “Registration number” below and try again."
            : "Your wallet didn't provide a company identity.") +
            ` Make sure the account you pick was created from a business identity${
              state?.network === "testnet" ? " (Test IDP (Business) on testnet)" : " (Global FinReg)"
            }.` +
            (raw ? `\n\nWallet: ${raw}` : ""),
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
      setState((prev) => ({ ...vj.data!, accepted_identity_providers: prev?.accepted_identity_providers }));
      setJustVerified(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStage("idle");
    }
  }

  const busy = stage !== "idle";
  const stageText: Record<typeof stage, string> = {
    idle: "",
    "wallet-check": "Looking for your Concordium wallet…",
    challenge: "Preparing the request…",
    wallet: "Approve the request in your Concordium wallet…",
    verifying: "Checking your company identity on the Concordium network…",
  };

  if (loadError) {
    return (
      <section style={{ padding: "26px 32px", maxWidth: 820 }}>
        <p style={{ color: "var(--color-accent-700)", fontSize: 13 }}>{loadError}</p>
      </section>
    );
  }
  if (!state) {
    return (
      <section style={{ padding: "26px 32px", maxWidth: 820 }}>
        <div className="h-24 animate-pulse" style={{ background: "var(--color-neutral-200)", borderRadius: "var(--radius-md)" }} />
      </section>
    );
  }

  const r = state.record;
  const testnet = state.network === "testnet";
  const provider = testnet ? "Test IDP (Business)" : "Global FinReg";

  return (
    <section style={{ padding: "26px 32px", maxWidth: 820 }}>
      <h3 className="m-0" style={{ fontSize: 18, letterSpacing: "-0.02em" }}>
        Business verification
      </h3>
      <p className="m-0 mt-1.5" style={{ fontSize: 13.5, lineHeight: 1.6, color: "var(--color-neutral-700)" }}>
        Show payers a <b>Verified business</b> badge on your checkouts. You prove your company's identity from your
        Concordium wallet; we check the proof on the Concordium network. Only your company's legal name, LEI or
        registration number, and country are shared — no documents pass through Sweep.
      </p>

      {testnet && (
        <p
          className="m-0 mt-3"
          style={{
            fontSize: 12.5,
            padding: "8px 12px",
            borderRadius: "var(--radius-sm)",
            background: "var(--color-accent-100)",
            color: "var(--color-accent-700)",
          }}
        >
          Sandbox uses the Concordium <b>testnet</b>. Use a test company identity from <b>Test IDP (Business)</b> — it
          verifies on the sandbox only and never shows on live checkouts.
        </p>
      )}

      {/* ── Status ─────────────────────────────────────────────────────── */}
      <div
        className="mt-5"
        style={{
          border: "1px solid var(--color-divider)",
          borderRadius: "var(--radius-lg)",
          padding: "18px 20px",
          background: "var(--color-bg)",
        }}
      >
        {state.status === "verified" && r ? (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <VerifiedBusinessBadge verified={{ legal_name: r.legal_name, legal_country: r.legal_country, verified_at: r.verified_at }} />
              {justVerified && (
                <span style={{ fontSize: 12.5, color: "#05603A", fontWeight: 600 }}>
                  Verified — your checkouts now show this badge.
                </span>
              )}
            </div>
            <p className="m-0 mt-2" style={{ fontSize: 12, color: "var(--color-neutral-600)" }}>
              This is how payers see it on your hosted checkout and authorization pages.
            </p>
          </>
        ) : state.status === "expired" && r ? (
          <p className="m-0" style={{ fontSize: 13.5, color: "var(--color-accent-700)" }}>
            <b>Expired.</b> Your company identity was valid until {lastValidDay(r.valid_until)}, so the badge is hidden
            from your checkouts. Renew it with {provider}, then verify again.
          </p>
        ) : (
          <p className="m-0" style={{ fontSize: 13.5, color: "var(--color-neutral-700)" }}>
            <b>Not verified.</b> Your checkouts don't show a verification badge yet.
          </p>
        )}

        {r && (
          <dl
            className="m-0 mt-4 grid gap-y-1.5"
            style={{ gridTemplateColumns: "auto 1fr", columnGap: 20, fontSize: 13 }}
          >
            <Row k="Legal name" v={r.legal_name} />
            {r.lei && <Row k="LEI" v={r.lei} mono />}
            {r.business_number && <Row k="Registration number" v={r.business_number} mono />}
            {r.registration_authority && <Row k="Registered with" v={r.registration_authority} />}
            <Row k="Country" v={r.legal_country} />
            <Row k="Verified by" v={`${r.identity_provider.name ?? "Identity provider"} via Concordium`} />
            <Row k="Concordium account" v={r.concordium_account} mono />
            <Row k="Verified on" v={fmtDate(r.verified_at)} />
            <Row k="Valid through" v={lastValidDay(r.valid_until)} />
            {r.gleif && (
              <Row
                k="Global LEI registry"
                v={
                  r.gleif.registration_status
                    ? `${r.gleif.registration_status.toLowerCase()} · entity ${String(r.gleif.entity_status).toLowerCase()}${
                        r.gleif.name_matches === false ? ` · name there: ${r.gleif.legal_name}` : ""
                      }`
                    : "LEI not found in the registry"
                }
              />
            )}
          </dl>
        )}
      </div>

      {/* ── Verify ─────────────────────────────────────────────────────── */}
      <div className="mt-6">
        <Kicker>{r ? "Verify again" : "How to verify"}</Kicker>
        {!r && (
          <ol className="m-0 mt-1 space-y-1.5 pl-5" style={{ fontSize: 13, lineHeight: 1.55, color: "var(--color-neutral-800)" }}>
            <li>
              Install{" "}
              <a href={CONCORDIUM_WALLET_URL} target="_blank" rel="noreferrer" style={{ color: "var(--color-accent)" }}>
                Concordium Wallet for Web
              </a>
              {testnet && " and switch it to Testnet"}.
            </li>
            <li>
              In the wallet, go to <b>Identities → +</b> and choose <b>{provider}</b>.{" "}
              {testnet
                ? "Fill it in with test company details."
                : "Enter your company's LEI (or company details), upload registry documents no older than three months, and verify a director or beneficial owner."}
            </li>
            <li>Create an account from that company identity.</li>
            <li>Come back here and click <b>Verify with Concordium</b>.</li>
          </ol>
        )}
        {r && (
          <p className="m-0 mt-1" style={{ fontSize: 13, color: "var(--color-neutral-700)" }}>
            Verify again after renewing your company identity, or if your company's details have changed.
          </p>
        )}

        <fieldset className="m-0 mt-4 p-0" style={{ border: 0 }}>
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

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button
            type="button"
            className="btn"
            onClick={() => void verify()}
            disabled={busy}
            style={{
              padding: "10px 16px",
              fontSize: 13.5,
              background: "var(--color-accent)",
              color: "var(--color-accent-ink, #fff)",
              opacity: busy ? 0.6 : 1,
            }}
          >
            {busy ? "Verifying…" : r ? "Verify again" : "Verify with Concordium"}
          </button>
          {busy && <span style={{ fontSize: 12.5, color: "var(--color-neutral-600)" }}>{stageText[stage]}</span>}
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
      </div>
    </section>
  );
}

function Row({ k, v, mono = false }: { k: string; v: string; mono?: boolean }) {
  return (
    <>
      <dt style={{ color: "var(--color-neutral-600)" }}>{k}</dt>
      <dd
        className="m-0"
        style={{
          wordBreak: "break-all",
          ...(mono ? { fontFamily: "ui-monospace, Menlo, monospace", fontSize: 12 } : {}),
        }}
      >
        {v}
      </dd>
    </>
  );
}
