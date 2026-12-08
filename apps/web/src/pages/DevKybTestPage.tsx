/**
 * Dev-only: KYB through a Concordium company identity, end to end.
 *
 * Proof of concept for the KYB page. It answers one question before anything
 * is designed around it: does a company account in the Concordium wallet
 * answer a proof request for its company attributes, and does that proof
 * verify on our server?
 *
 * Talks to the Concordium Wallet for Web extension directly through
 * `window.concordium`, which the extension injects. No SDK in the browser: the
 * page only relays a challenge and statement the SERVER built, and hands the
 * wallet's answer back to the server to verify. Testnet unless the API is told
 * otherwise.
 */
import { useState } from "react";

const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:4000";

type ConcordiumProvider = {
  connect?: () => Promise<string | undefined>;
  requestVerifiablePresentation: (challenge: string, statements: unknown) => Promise<unknown>;
};

/** Wait for the extension to inject itself, as its own helper does. */
function detectWallet(timeoutMs = 5000): Promise<ConcordiumProvider> {
  const w = window as unknown as { concordium?: ConcordiumProvider };
  return new Promise((resolve, reject) => {
    if (w.concordium) return resolve(w.concordium);
    const t = setTimeout(() => (w.concordium ? resolve(w.concordium) : reject(new Error("not found"))), timeoutMs);
    window.addEventListener(
      "concordium#initialized",
      () => {
        if (w.concordium) {
          clearTimeout(t);
          resolve(w.concordium);
        }
      },
      { once: true },
    );
  });
}

/**
 * The presentation as the JSON string the server parses.
 *
 * The wallet returns a VerifiablePresentation object whose own toString() is
 * its canonical JSON; anything else falls back to JSON.stringify.
 */
function serialise(vp: unknown): string {
  const s = (vp as { toString?: () => string })?.toString?.();
  return s && s !== "[object Object]" ? s : JSON.stringify(vp);
}

type Verified = {
  network: string;
  attributes: Record<string, string>;
  identityProvider: { index: number; name: string | null };
  credentialId: string;
  accountAddress: string | null;
  block: string;
  gleif: null | {
    found: boolean;
    registrationStatus: string | null;
    entityStatus: string | null;
    legalName: string | null;
    country: string | null;
    nextRenewal: string | null;
    nameMatches: boolean | null;
    error?: string;
  };
};

const LABEL: Record<string, string> = {
  legalName: "Legal name",
  lei: "LEI",
  legalCountry: "Legal country",
  businessNumber: "Registration number",
  registrationAuth: "Registering authority",
};

/**
 * `portal` is the deployed test: the signed-in merchant routes, sending the
 * session cookie. `dev` is the local harness behind ENABLE_DEV_ROUTES.
 */
export function DevKybTestPage({ via = "dev" }: { via?: "dev" | "portal" }) {
  const base = via === "portal" ? `${API_URL}/portal/kyb` : `${API_URL}/dev/kyb`;
  const withSession: RequestInit = via === "portal" ? { credentials: "include" } : {};
  const [net, setNet] = useState<{ network: string; idps: number[] } | null>(null);
  const [mode, setMode] = useState<"lei" | "registry">("lei");
  const [account, setAccount] = useState<string | null>(null);
  const [stage, setStage] = useState<"idle" | "connecting" | "challenge" | "wallet" | "verifying">("idle");
  const [statementShown, setStatementShown] = useState("");
  const [result, setResult] = useState<Verified | null>(null);
  const [error, setError] = useState("");
  const [raw, setRaw] = useState("");

  const connect = async () => {
    setError("");
    setStage("connecting");
    try {
      const w = await detectWallet();
      const addr = (await w.connect?.()) ?? null;
      setAccount(addr ?? "connected");
    } catch {
      setError(
        "Concordium Wallet for Web was not found. Install it from the Chrome Web Store, switch it to Testnet, and reload.",
      );
    } finally {
      setStage("idle");
    }
  };

  const verify = async () => {
    setError("");
    setResult(null);
    setRaw("");
    try {
      const w = await detectWallet();

      setStage("challenge");
      const c = await fetch(`${base}/challenge`, {
        ...withSession,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, ref: "dev-kyb-test" }),
      });
      const cj = (await c.json()) as {
        data?: { challenge: string; statements: unknown; network: string; acceptedIdentityProviders: number[] };
        error?: { message?: string };
      };
      if (!c.ok || !cj.data) throw new Error(cj.error?.message ?? `Challenge failed (${c.status})`);
      setNet({ network: cj.data.network, idps: cj.data.acceptedIdentityProviders });
      setStatementShown(JSON.stringify(cj.data.statements, null, 2));

      setStage("wallet");
      const vp = await w.requestVerifiablePresentation(cj.data.challenge, cj.data.statements);
      const presentation = serialise(vp);
      setRaw(presentation);

      setStage("verifying");
      const v = await fetch(`${base}/verify`, {
        ...withSession,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challenge: cj.data.challenge, presentation }),
      });
      const vj = (await v.json()) as { data?: Verified; error?: { message?: string; code?: string } };
      if (!v.ok || !vj.data) {
        throw new Error(`${vj.error?.message ?? `Verification failed (${v.status})`}${vj.error?.code ? ` [${vj.error.code}]` : ""}`);
      }
      setResult(vj.data);
    } catch (e) {
      // The wallet's own refusal text is the most useful thing to see here:
      // this page exists to find out what the wallet does with the request.
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStage("idle");
    }
  };

  const busy = stage !== "idle";
  const stageText: Record<typeof stage, string> = {
    idle: "",
    connecting: "Looking for the Concordium wallet…",
    challenge: "Getting a challenge from the server…",
    wallet: "Approve the proof request in the Concordium wallet…",
    verifying: "Verifying the proof against the chain…",
  };

  return (
    <div className="mx-auto max-w-2xl space-y-5 p-8 text-sm">
      <div>
        <h1 className="text-xl font-bold">KYB test — Concordium company identity</h1>
        <p className="mt-1 text-gray-600">
          A test. Proves a company account in the Concordium wallet can reveal its verified company details, and that
          our server verifies the proof on-chain. Nothing is saved and no badge is turned on.
        </p>
        {/* Reported by the server, not assumed: the deployed services choose
            their network with CONCORDIUM_NETWORK. */}
        {net && (
          <p className="mt-1 font-medium">
            Network: {net.network} · accepted identity providers: {net.idps.join(", ")}
          </p>
        )}
      </div>

      <ol className="list-decimal space-y-1 pl-5 text-gray-700">
        <li>
          Install Concordium Wallet for Web and switch it to the same network as this server (Testnet unless it says
          otherwise above after your first try).
        </li>
        <li>
          Identities → <b>+</b> → choose a business provider (<b>Test IDP (Business)</b> on Testnet,{" "}
          <b>Global FinReg</b> on Mainnet), complete it, then create an account from that identity.
        </li>
        <li>Connect, choose what to prove, and click Verify.</li>
      </ol>

      <div className="flex flex-wrap items-center gap-3">
        <button onClick={connect} disabled={busy} className="rounded bg-gray-800 px-4 py-2 font-medium text-white disabled:opacity-50">
          {account ? "Reconnect wallet" : "Connect Concordium wallet"}
        </button>
        {account && <span className="font-mono text-xs text-gray-600">{account}</span>}
      </div>

      <div className="flex items-center gap-4">
        <label className="flex items-center gap-2">
          <input type="radio" checked={mode === "lei"} onChange={() => setMode("lei")} /> LEI (name, LEI, country)
        </label>
        <label className="flex items-center gap-2">
          <input type="radio" checked={mode === "registry"} onChange={() => setMode("registry")} /> Registry (name,
          number, authority, country)
        </label>
      </div>

      <button onClick={verify} disabled={busy} className="rounded bg-indigo-600 px-4 py-2 font-medium text-white disabled:opacity-50">
        Verify business
      </button>
      {busy && <p className="text-gray-600">{stageText[stage]}</p>}

      {error && <p className="whitespace-pre-wrap rounded border border-red-200 bg-red-50 p-3 text-red-700">{error}</p>}

      {result && (
        <div className="space-y-3 rounded border border-green-300 bg-green-50 p-4">
          {/* A preview of the badge the checkouts would show. */}
          <span className="inline-flex items-center gap-1.5 rounded-full bg-white px-3 py-1 text-xs font-semibold text-green-800 ring-1 ring-green-300">
            ✓ Verified business · Concordium
          </span>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            {Object.entries(result.attributes).map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-gray-600">{LABEL[k] ?? k}</dt>
                <dd className="font-medium">{v}</dd>
              </div>
            ))}
            <dt className="text-gray-600">Issued by</dt>
            <dd>
              {result.identityProvider.name ?? "Identity provider"} (#{result.identityProvider.index}, {result.network})
            </dd>
            <dt className="text-gray-600">Account</dt>
            <dd className="break-all font-mono text-xs">{result.accountAddress ?? "—"}</dd>
            <dt className="text-gray-600">Checked at block</dt>
            <dd className="break-all font-mono text-xs">{result.block}</dd>
          </dl>
          {result.gleif && (
            <p className="text-xs text-gray-700">
              GLEIF:{" "}
              {result.gleif.found
                ? `${result.gleif.legalName} (${result.gleif.country}) · LEI ${result.gleif.registrationStatus} · entity ${result.gleif.entityStatus} · name ${result.gleif.nameMatches ? "matches" : "DOES NOT match"}`
                : result.gleif.error
                  ? `could not check (${result.gleif.error})`
                  : "LEI not found in the global registry"}
            </p>
          )}
        </div>
      )}

      {statementShown && (
        <details>
          <summary className="cursor-pointer text-gray-600">Statement sent to the wallet</summary>
          <pre className="mt-1 overflow-auto rounded bg-gray-900 p-3 text-xs text-gray-100">{statementShown}</pre>
        </details>
      )}
      {raw && (
        <details>
          <summary className="cursor-pointer text-gray-600">Raw presentation from the wallet</summary>
          <pre className="mt-1 max-h-72 overflow-auto rounded bg-gray-900 p-3 text-xs text-gray-100">{raw}</pre>
        </details>
      )}
    </div>
  );
}
