/**
 * The Concordium Wallet for Web extension, reached through `window.concordium`.
 *
 * No SDK in the browser: the page only relays a challenge and statement the
 * SERVER built, and returns the wallet's answer to the server to verify. That
 * keeps Concordium's WebAssembly out of the bundle, and keeps the definition
 * of "what counts as verified" on the server where a page cannot weaken it.
 */
export type ConcordiumProvider = {
  connect?: () => Promise<string | undefined>;
  requestVerifiablePresentation: (challenge: string, statements: unknown) => Promise<unknown>;
};

export const CONCORDIUM_WALLET_URL =
  "https://chromewebstore.google.com/detail/concordium-wallet/mnnkpffndmickbiakofclnpoiajlegmg";

/** Wait for the extension to inject itself, as Concordium's own helper does. */
export function detectConcordiumWallet(timeoutMs = 3000): Promise<ConcordiumProvider | null> {
  const w = window as unknown as { concordium?: ConcordiumProvider };
  return new Promise((resolve) => {
    if (w.concordium) return resolve(w.concordium);
    const t = setTimeout(() => resolve(w.concordium ?? null), timeoutMs);
    window.addEventListener(
      "concordium#initialized",
      () => {
        clearTimeout(t);
        resolve(w.concordium ?? null);
      },
      { once: true },
    );
  });
}

/**
 * The presentation as the JSON string the server parses: the wallet's object
 * serialises itself through toString(); anything else falls back to JSON.
 */
export function serialisePresentation(vp: unknown): string {
  const s = (vp as { toString?: () => string })?.toString?.();
  return s && s !== "[object Object]" ? s : JSON.stringify(vp);
}
