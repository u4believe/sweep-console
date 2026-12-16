import { friendlyError } from "@/lib/errors";
import { useState } from "react";
import { ExternalWalletVerify } from "./ExternalWalletVerify";
import { ErrorNote } from "./primitives";
import { apiFetch, messageOf, wasCancelled } from "@/lib/stepup";
import { loadCircleSdk } from "@/lib/circleSdk";

interface Props {
  initialAddress: string | null;
  walletType: string;
  addressVerifiedAt: string | null;
}

type Mode = "view" | "link-external" | "relinking";

export function WalletSettings({ initialAddress, walletType, addressVerifiedAt }: Props) {
  const [address, setAddress] = useState(initialAddress);
  /**
   * The wallet TYPE has to be state, not the prop.
   *
   * hasCircleWallet read the prop directly, and unlink only cleared the
   * address — so after unlinking the component still believed a Circle
   * wallet was there until a page reload. It offered "Upgrade to smart
   * wallet" and "Re-link Circle wallet" for a wallet that no longer existed,
   * and Re-link then hit a server that correctly answered "No Circle wallet
   * is associated with this account".
   *
   * The parent passes the type once and never refetches, so every action
   * here that changes it has to say so locally.
   */
  const [type, setType] = useState(walletType);
  const [verifiedAt, setVerifiedAt] = useState(addressVerifiedAt);
  const [mode, setMode] = useState<Mode>("view");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  /**
   * A Circle wallet that actually EXISTS — type and address both.
   *
   * Type alone was not enough: an unlinked row keeps a type until something
   * overwrites it, and the Circle actions are meaningless without an address
   * to act on.
   */
  const hasCircleWallet = type === "circle" && Boolean(address);
  /**
   * Two clicks, not one.
   *
   * The upgrade gives the creator a NEW payout address, and the address is
   * pinned into every subscriber's grant — so every subscriber has to
   * re-approve before their renewals can be collected again. That is not
   * something to do on a mis-click beside "Re-link".
   */
  const [confirmSca, setConfirmSca] = useState(false);

  /**
   * Move this account's payout wallet to a smart contract account.
   *
   * Circle fixes a user's account type at initialization, so this provisions
   * a NEW Circle user and a new wallet on every chain — then the same PIN
   * challenge and /wallet/circle/confirm pair the first-time setup uses,
   * which overwrites the stored address for THIS MODE only.
   */
  async function handleUpgradeSca() {
    setMode("relinking");
    clearError();
    try {
      const res = await apiFetch(`/portal/wallet/circle/upgrade-sca`, { method: "POST" });
      const body = await res.json();
      if (!res.ok) {
        setError(body.error?.message ?? "Couldn't start the upgrade");
        setMode("view");
        return;
      }
      const d = (body.data ?? {}) as {
        userToken?: string; encryptionKey?: string; challengeId?: string; appId?: string;
      };
      if (!d.challengeId || !d.userToken || !d.encryptionKey) {
        setError("We couldn't start wallet setup. Please try again, or contact support.");
        setMode("view");
        return;
      }

      const { W3SSdk } = await loadCircleSdk();
      const sdk = new W3SSdk();
      sdk.setAppSettings({ appId: import.meta.env.VITE_CIRCLE_APP_ID ?? d.appId ?? "" });
      sdk.setAuthentication({ userToken: d.userToken, encryptionKey: d.encryptionKey });

      sdk.execute(d.challengeId, async (err) => {
        if (err) {
          setError(`Upgrade failed: ${err.message ?? "the PIN step was cancelled"}`);
          setMode("view");
          return;
        }
        try {
          const confirm = await apiFetch(`/portal/wallet/circle/confirm`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ challengeId: d.challengeId }),
          });
          const done = await confirm.json();
          if (!confirm.ok) {
            setError(done.error?.message ?? "Couldn't save your new wallet");
          } else {
            setAddress(done.walletAddress as string);
            setVerifiedAt(new Date().toISOString());
            setType("circle");
            setError(
              "Upgraded. This is a new payout address, so existing subscribers must re-approve " +
                "their renewals before those can be collected again."
            );
          }
        } catch {
          setError("Couldn't save your new wallet");
        } finally {
          setConfirmSca(false);
          setMode("view");
        }
      });
    } catch (e) {
      setError(friendlyError(e, "Couldn't start the upgrade. Please try again."));
      setMode("view");
    }
  }
  const isLinked = !!address;
  const isVerified = !!verifiedAt;

  /**
   * Clears the message, and DISARMS the upgrade confirm.
   *
   * The confirm was a one-shot flag that only cleared on the upgrade's own
   * completion, so arming it and then doing something else left it armed —
   * and the next click would move the payout address with no second thought.
   * handleUpgradeSca is unaffected: its branch is decided in the onClick,
   * before this runs.
   */
  function clearError() {
    setError("");
    setConfirmSca(false);
  }

  async function handleUnlink() {
    // No window.confirm here: apiFetch raises the step-up prompt, which names
    // the action and demands the authenticator. A native dialog in front of it
    // was a second, weaker confirmation for the same click.
    setLoading(true);
    clearError();
    const res = await apiFetch(`/portal/wallet/unlink`, { method: "POST" });
    setLoading(false);
    if (!res.ok) {
      // Guarded — leaving the payout address unset holds every future payout,
      // so a stolen session must not be able to do it silently.
      if (!(await wasCancelled(res))) setError(await messageOf(res, "Failed to unlink. Please try again."));
      return;
    }
    setAddress(null);
    setVerifiedAt(null);
    // The server wrote "external"; say so here or the Circle actions linger.
    setType("external");
    setMode("view");
  }

  /**
   * Re-link, or create one if there is nothing to re-link to.
   *
   * The server answers two shapes. A creator whose wallet still exists at
   * Circle gets `walletAddress` and is done. A creator with none — which is
   * what unlinking leaves, and what a live account that was never set up
   * looks like — gets a PIN challenge instead, because creating a wallet
   * needs the creator present. Circle signals "no wallets" with a 404 on its
   * own list endpoint, which used to surface here as "Circle API error (404):
   * Resource not found".
   *
   * The created wallet covers every chain this deployment pays on, not the
   * one chain the old wallet sat on.
   */
  async function handleRelinkCircle() {
    setMode("relinking");
    clearError();
    try {
      const res = await apiFetch(`/portal/wallet/relink-circle`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error?.message ?? "Failed to re-link wallet");
        setMode("view");
        return;
      }

      if (!data.created) {
        setAddress(data.walletAddress as string);
        setType("circle");
        setVerifiedAt(new Date().toISOString());
        setMode("view");
        // A re-link that MOVED the payout address is not a neutral refresh:
        // grants pin the address when they are signed, so anything pinning
        // the old one can no longer be collected.
        if (data.addressChanged) {
          setError(
            "Your payout address changed. Existing subscribers must re-approve their renewals " +
              "before those can be collected again."
          );
        }
        return;
      }

      const { userToken, encryptionKey, challengeId, appId } = data as {
        userToken: string; encryptionKey: string; challengeId: string; appId?: string;
      };
      const { W3SSdk } = await loadCircleSdk();
      const sdk = new W3SSdk();
      sdk.setAppSettings({ appId: import.meta.env.VITE_CIRCLE_APP_ID ?? appId ?? "" });
      sdk.setAuthentication({ userToken, encryptionKey });

      sdk.execute(challengeId, async (err) => {
        if (err) {
          setError(`Wallet setup failed: ${err.message ?? "Unknown error"}`);
          setMode("view");
          return;
        }
        // Circle has the PIN; the server now stores the address, having first
        // checked it is the same on every chain.
        try {
          const confirm = await apiFetch(`/portal/wallet/circle/confirm`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ challengeId }),
          });
          const done = await confirm.json();
          if (!confirm.ok) {
            setError(done.error?.message ?? "Couldn't save your new wallet");
          } else {
            setAddress(done.walletAddress as string);
            setType("circle");
            setVerifiedAt(new Date().toISOString());
          }
        } catch {
          setError("Couldn't save your new wallet");
        } finally {
          setMode("view");
        }
      });
    } catch (e) {
      setError(friendlyError(e, "Couldn't re-link your wallet. Please try again."));
      setMode("view");
    }
  }

  const verifiedLabel = verifiedAt
    ? `Verified ${new Date(verifiedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`
    : "Unverified";

  return (
    <div>
      <div className="flex flex-wrap items-start gap-4" style={{ marginBottom: 18 }}>
        <div className="min-w-0">
          <h3 className="m-0" style={{ fontSize: 20, letterSpacing: "-0.02em", marginBottom: 4 }}>
            Payout wallet
          </h3>
          <p className="m-0" style={{ fontSize: 13, color: "var(--color-neutral-700)" }}>
            Every settled charge lands here. Sweep Console never custodies your balance.
          </p>
        </div>
        {isLinked && (
          <div className="ml-auto flex shrink-0 flex-wrap gap-1.5">
            <span className="tag tag-neutral">{hasCircleWallet ? "Circle" : "External"}</span>
            <span className={`tag ${isVerified ? "tag-accent" : "tag-outline"}`}>{verifiedLabel}</span>
          </div>
        )}
      </div>

      {error && <div style={{ marginBottom: 16 }}><ErrorNote>{error}</ErrorNote></div>}

      {/* ── Linked state ── */}
      {isLinked && (
        <div style={{ border: "1px solid var(--color-divider)", background: "var(--color-surface)", padding: 20 }}>
          <div className="flex flex-wrap items-center gap-3">
            <span style={{ width: 10, height: 10, flex: "none", display: "block", background: "var(--color-accent)" }} />
            <span style={{ fontFamily: "ui-monospace, Menlo, monospace", fontSize: 13, wordBreak: "break-all" }}>
              {address}
            </span>
          </div>

          {!isVerified && !hasCircleWallet && (
            <p
              className="m-0"
              style={{
                fontSize: 12.5, color: "var(--color-neutral-800)", lineHeight: 1.6,
                marginTop: 14, paddingLeft: 12, borderLeft: "3px solid var(--color-accent)",
              }}
            >
              This address was linked before ownership verification existed. Funds cannot be pushed
              to it until you verify it — use &ldquo;Use a different address&rdquo; below and sign
              with this wallet.
            </p>
          )}

          <div
            className="flex flex-wrap gap-2.5"
            style={{ marginTop: 16, borderTop: "1px solid var(--color-divider)", paddingTop: 16 }}
          >
            {mode !== "link-external" && (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ padding: "9px 14px" }}
                onClick={() => { setMode("link-external"); clearError(); }}
              >
                Use a different address
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost"
              style={{ fontSize: 12.5, color: "var(--color-neutral-700)" }}
              onClick={handleUnlink}
              disabled={loading}
            >
              {loading ? "Unlinking…" : "Unlink wallet"}
            </button>
          </div>
        </div>
      )}

      {/* ── Unlinked state ── */}
      {!isLinked && mode !== "link-external" && (
        <div style={{ border: "1px solid var(--color-divider)", background: "var(--color-surface)", padding: 20 }}>
          <p className="m-0" style={{ fontSize: 13, lineHeight: 1.6 }}>
            <strong style={{ fontFamily: "var(--font-heading)", fontWeight: 700 }}>No wallet linked.</strong>{" "}
            <span style={{ color: "var(--color-neutral-800)" }}>
              Revenue is held until you add one — nothing is lost in the meantime.
            </span>
          </p>
          <div
            className="flex flex-wrap gap-2.5"
            style={{ marginTop: 16, borderTop: "1px solid var(--color-divider)", paddingTop: 16 }}
          >
            {hasCircleWallet && (
              <button
                type="button"
                className="btn btn-primary"
                style={{ padding: "9px 14px" }}
                onClick={handleRelinkCircle}
                disabled={mode === "relinking"}
              >
                {mode === "relinking" ? "Re-linking…" : "Re-link Circle wallet"}
              </button>
            )}
            {hasCircleWallet && (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ padding: "9px 14px" }}
                onClick={() => (confirmSca ? void handleUpgradeSca() : setConfirmSca(true))}
                disabled={mode === "relinking"}
                title="A smart contract wallet lets us sponsor your withdrawal gas"
              >
                {confirmSca ? "Confirm — subscribers must re-approve" : "Upgrade to smart wallet"}
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary"
              style={{ padding: "9px 14px" }}
              onClick={() => { setMode("link-external"); clearError(); }}
            >
              Link wallet address
            </button>
          </div>
        </div>
      )}

      {/* ── Link external: connect + sign-nonce ownership verification ── */}
      {mode === "link-external" && (
        <div style={{ marginTop: isLinked ? 18 : 0 }}>
          <ExternalWalletVerify
            onLinked={(a) => {
              setAddress(a);
              setType("external");
              setVerifiedAt(new Date().toISOString());
              setMode("view");
            }}
            onCancel={() => { setMode("view"); clearError(); }}
          />
        </div>
      )}
    </div>
  );
}
