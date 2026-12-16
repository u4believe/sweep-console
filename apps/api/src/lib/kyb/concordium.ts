/**
 * Know-Your-Business through Concordium company identities.
 *
 * PROOF OF CONCEPT, TESTNET BY DEFAULT. This exists to establish one fact
 * before a KYB page is designed around it: that a company account in a
 * Concordium wallet answers a proof request, and that the proof verifies here.
 *
 * How it works:
 *   1. A company obtains a Concordium identity from a BUSINESS identity
 *      provider (Global FinReg on mainnet), which performs the KYB itself —
 *      registry documents, beneficial owner or signatory, LEI.
 *   2. We issue a one-time challenge and a statement: "reveal legalName, lei
 *      and legalCountry, from an identity issued by one of THESE providers".
 *   3. The wallet answers with a zero-knowledge presentation bound to that
 *      challenge.
 *   4. We verify it against the chain: the credential exists and is active,
 *      the issuer recorded on-chain is the one the proof names, the proof is
 *      cryptographically valid, and the revealed values are the ones the
 *      issuer committed to.
 *
 * THE ISSUER CHECK IS WHAT GIVES THE RESULT MEANING. Anyone can prove
 * attributes of an identity they hold; what makes this KYB rather than ID is
 * that the identity came from a provider that verifies businesses. A proof
 * from Notabene (individuals) is a valid proof and still not a verified
 * company, so it is refused here regardless of what it reveals.
 *
 * Nothing in this module moves funds or writes to the chain.
 */
import { randomBytes } from "crypto";
import { prisma } from "../prisma";
import { isMainnet } from "../gateway/chains";

/** The SDK is ES-module-only; this API is CommonJS. */
type Sdk = typeof import("@concordium/web-sdk");
// Typed through the file path: this tsconfig's "node" resolution does not
// read package "exports", so the "/nodejs" subpath only resolves at runtime.
type SdkNode = typeof import("@concordium/web-sdk/lib/esm/pub/nodejs");

/**
 * Loaded with a real dynamic import.
 *
 * TypeScript compiles `await import(x)` to `require(x)` in a CommonJS build,
 * which only loads an ES module on Node versions that support require(esm)
 * and only when the module is synchronous. Wrapping it in Function keeps it a
 * genuine import() on every Node version Railway might run.
 */
const esmImport = new Function("m", "return import(m)") as <T>(m: string) => Promise<T>;
let sdkPromise: Promise<{ sdk: Sdk; node: SdkNode }> | null = null;
function loadSdk() {
  sdkPromise ??= Promise.all([
    esmImport<Sdk>("@concordium/web-sdk"),
    esmImport<SdkNode>("@concordium/web-sdk/nodejs"),
  ]).then(([sdk, node]) => ({ sdk, node }));
  return sdkPromise;
}

type NetworkName = "testnet" | "mainnet";

/**
 * Identity providers whose identities count as a verified BUSINESS.
 *
 * Read from the live chains on 2026-12-08:
 *   mainnet  3 = Global FinReg
 *   testnet  2 = Test IDP (Business), 4 = Global FinReg Testnet
 *
 * Notabene, Digital Trust Solutions and Dataspike are deliberately absent:
 * they verify people. Overridable with CONCORDIUM_KYB_IDPS (comma-separated)
 * so a provider Concordium adds later does not need a release.
 */
const BUSINESS_IDPS: Record<NetworkName, number[]> = {
  mainnet: [3],
  testnet: [2, 4],
};

const GRPC: Record<NetworkName, { host: string; port: number }> = {
  mainnet: { host: "grpc.mainnet.concordium.software", port: 20000 },
  testnet: { host: "grpc.testnet.concordium.com", port: 20000 },
};

/**
 * Mainnet on a mainnet deployment unless explicitly overridden.
 *
 * This defaulted to testnet everywhere, which was fine for a test and wrong
 * for a badge: Live, with the variable unset, would have accepted testnet
 * identities — which a test provider issues to anyone — as verified
 * businesses on real checkouts. Following ARC_NETWORK makes the safe answer
 * the default; CONCORDIUM_NETWORK still overrides it either way.
 */
export function kybNetwork(): NetworkName {
  const o = process.env.CONCORDIUM_NETWORK;
  if (o === "mainnet" || o === "testnet") return o;
  return isMainnet() ? "mainnet" : "testnet";
}

export function businessIdps(): number[] {
  const raw = (process.env.CONCORDIUM_KYB_IDPS ?? "").trim();
  if (!raw) return BUSINESS_IDPS[kybNetwork()];
  return raw.split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 0);
}

/**
 * What a company proves.
 *
 * Two shapes, because Global FinReg can issue an identity WITHOUT an LEI
 * ("alternatively, you can enter the entity details") — and a wallet cannot
 * satisfy a statement that reveals an attribute its identity does not have.
 *   lei      — legal name, LEI, legal country. Preferred: the LEI can be
 *              checked independently against GLEIF.
 *   registry — legal name, registration number, registering authority,
 *              legal country. For a company identified by its registry entry.
 */
export type ProofMode = "lei" | "registry";
const ATTRIBUTES: Record<ProofMode, string[]> = {
  lei: ["legalName", "lei", "legalCountry"],
  registry: ["legalName", "businessNumber", "registrationAuth", "legalCountry"],
};

/**
 * One-time challenges, in the database: a restart or a second API instance
 * must not lose a request the merchant is halfway through approving.
 */
const CHALLENGE_TTL_MS = 10 * 60_000;

/**
 * A challenge and the exact statement the wallet is asked to prove.
 *
 * The statement is built HERE, not by the page. If the page built it, a
 * merchant could ask its wallet for a weaker proof and present the result as
 * KYB; the verifier would then have to re-derive what should have been asked.
 */
export async function createKybChallenge(merchantId: string, mode: ProofMode = "lei") {
  const { sdk } = await loadSdk();
  // 32 bytes, hex: the size the wallet expects a challenge to be.
  const challenge = randomBytes(32).toString("hex");
  const statements = new sdk.Web3StatementBuilder()
    .addForIdentityCredentials(businessIdps(), (b) => {
      for (const attr of ATTRIBUTES[mode]) b.revealAttribute(attr as never);
    })
    .getStatements();
  await prisma.kybChallenge.create({
    data: {
      challenge,
      merchantId,
      network: kybNetwork(),
      mode,
      expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
    },
  });
  return {
    challenge,
    statements,
    network: kybNetwork(),
    acceptedIdentityProviders: businessIdps(),
    requestedAttributes: ATTRIBUTES[mode],
    expiresInSeconds: CHALLENGE_TTL_MS / 1000,
  };
}

export type KybVerification = {
  verified: true;
  network: NetworkName;
  /** Revealed and proven: legalName, lei/businessNumber/registrationAuth, legalCountry. */
  attributes: Record<string, string>;
  identityProvider: { index: number; name: string | null };
  /** The account credential that proved it — identifies the company's account. */
  credentialId: string;
  accountAddress: string | null;
  /** The chain state the proof was checked against. */
  block: string;
  /** Independent check of the LEI against the global registry, when one was proven. */
  gleif: GleifCheck | null;
  /** When the company identity stops being valid (validTo is inclusive). */
  validUntil: Date;
  /** The merchant the request was issued to. */
  merchantId: string;
};

export class KybRefusal extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "KybRefusal";
  }
}

/**
 * Verify a presentation the wallet returned.
 *
 * Every step refuses rather than degrades: a KYB result that is "probably
 * fine" is worth less than none, because the badge it drives is a claim to
 * payers about who they are paying.
 */
export async function verifyKybPresentation(
  presentationJson: string,
  challenge: string,
  merchantId: string,
): Promise<KybVerification> {
  /**
   * Consume the request atomically, before anything can fail: unused,
   * unexpired, issued to THIS merchant and on THIS network. One UPDATE, so two
   * submissions of the same proof cannot both pass.
   */
  const consumed = await prisma.kybChallenge.updateMany({
    where: { challenge, merchantId, network: kybNetwork(), usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  if (consumed.count !== 1) {
    throw new KybRefusal("This verification request has expired or was already used. Start again.", "challenge_unknown");
  }
  const pending = await prisma.kybChallenge.findUniqueOrThrow({
    where: { challenge },
    select: { mode: true },
  }) as { mode: ProofMode };

  const { sdk, node } = await loadSdk();
  let vp: InstanceType<Sdk["VerifiablePresentation"]>;
  try {
    vp = sdk.VerifiablePresentation.fromString(presentationJson);
  } catch {
    throw new KybRefusal("The wallet's response is not a valid Concordium presentation.", "malformed");
  }
  if (vp.presentationContext !== challenge) {
    throw new KybRefusal("This proof was made for a different request.", "challenge_mismatch");
  }
  if (vp.verifiableCredential.length !== 1) {
    throw new KybRefusal("Expected exactly one company credential.", "credential_count");
  }

  const network = kybNetwork();
  const sdkNetwork = network === "mainnet" ? "Mainnet" : "Testnet";
  const { host, port } = GRPC[network];
  const client = new node.ConcordiumGRPCNodeClient(host, port, node.credentials.createSsl());
  const block = (await client.getConsensusStatus()).lastFinalizedBlock;

  // ── Issuer: must be a BUSINESS identity provider ──────────────────────────
  const cred = vp.verifiableCredential[0]!;
  let issuer: { network: string; index: number };
  try {
    issuer = sdk.IdentityProviderDID.fromJSON(cred.issuer as never) as never;
  } catch {
    throw new KybRefusal("This proof did not come from an identity credential.", "not_identity");
  }
  if (!businessIdps().includes(issuer.index)) {
    throw new KybRefusal(
      "This identity was not issued by a business identity provider, so it cannot verify a company.",
      "issuer_not_business",
    );
  }

  // ── On-chain data: exists, active, issuer matches what is recorded ────────
  let publicData: Awaited<ReturnType<Sdk["getPublicData"]>>;
  try {
    publicData = await sdk.getPublicData(client, sdkNetwork, vp, block);
  } catch (e) {
    console.warn("[kyb] getPublicData failed:", e);
    throw new KybRefusal(
      "We couldn't confirm your company credential on the Concordium network. Please try again in a moment.",
      "onchain",
    );
  }
  /**
   * Validity, computed HERE with the protocol's meaning — not the SDK's status.
   *
   * concordium-base defines `validTo` as "the latest month and year where the
   * credential is still valid": inclusive. The SDK's verifyCredentialMetadata
   * turns it into the FIRST instant of that month (`new Date(year, month)`)
   * and calls the credential expired once that has passed — so an identity
   * valid "to 2026-12" was refused as expired on 8 December. Test IDP
   * (Business) issues identities valid for the current month only, so every
   * one of them failed on the day it was made.
   *
   * Account credentials have no revocation in this sense (that is a CIS-4
   * notion for web3 credentials, which this verifier does not accept), so the
   * window is the whole of it. Computed in UTC, which the SDK also did not.
   */
  const credIdForWindow = String(cred.credentialSubject.id).split(":").pop() ?? "";
  const holder = await client.getAccountInfo(sdk.CredentialRegistrationId.fromHexString(credIdForWindow), block);
  const holderCred = Object.values(holder.accountCredentials).find(
    (x) => (x.value.type === "initial" ? x.value.contents.regId : x.value.contents.credId) === credIdForWindow,
  );
  const policy = (holderCred?.value.contents as { policy?: { createdAt: string; validTo: string } } | undefined)?.policy;
  if (!policy) {
    throw new KybRefusal("The credential's validity could not be read from the chain.", "onchain");
  }
  const { blockSlotTime } = await client.getBlockInfo(block);
  const window = credentialWindow(policy);
  const ym = (v: string) => `${v.slice(0, 4)}-${v.slice(4)}`;
  if (!window || blockSlotTime < window.from || blockSlotTime >= window.untilExclusive) {
    const state = window && blockSlotTime < window.from ? "not yet active" : "expired";
    throw new KybRefusal(
      `This company credential is ${state}. It came from account ${String(holder.accountAddress)}, ` +
        `whose identity is valid from ${ym(policy.createdAt)} to ${ym(policy.validTo)} (through the end of that month); ` +
        `checked at ${blockSlotTime.toISOString().slice(0, 16)}Z. ` +
        `If that is not the account you meant, choose the right one when the wallet asks.`,
      "credential_inactive",
    );
  }

  // ── The proof itself ──────────────────────────────────────────────────────
  const globalContext = await client.getCryptographicParameters(block);
  let request: { challenge: string };
  try {
    request = sdk.verifyPresentation(vp, globalContext, publicData.map((p) => p.inputs)) as never;
  } catch (e) {
    console.warn("[kyb] verifyPresentation failed:", e);
    throw new KybRefusal(
      "Your wallet's proof didn't check out. Please try again, and pick the account created from your company identity.",
      "invalid_proof",
    );
  }
  if (request.challenge !== challenge) {
    throw new KybRefusal("This proof was made for a different request.", "challenge_mismatch");
  }

  // ── What was proven ───────────────────────────────────────────────────────
  /**
   * Pair each statement with its proof. Verification above established that
   * the revealed values are the ones the identity provider committed to, so
   * from here they are facts, not claims.
   *
   * The required attributes are checked AFTER verification and against what
   * was proven, not what was asked: a wallet is free to answer a different
   * statement, and a valid proof of the wrong thing must not pass.
   */
  const statement = cred.credentialSubject.statement;
  const proofs = cred.credentialSubject.proof.proofValue;
  const attributes: Record<string, string> = {};
  statement.forEach((s, i) => {
    const p = proofs[i] as { type: string; attribute?: unknown } | undefined;
    if (s.type === "RevealAttribute" && p && p.attribute !== undefined) {
      attributes[String(s.attributeTag)] = String(p.attribute);
    }
  });
  const missing = ATTRIBUTES[pending.mode].filter((a) => !attributes[a]);
  if (missing.length > 0) {
    throw new KybRefusal(`The proof does not reveal: ${missing.join(", ")}.`, "attributes_missing");
  }

  // ── The account behind it, for display and to bind the merchant later ────
  const credentialId = String(cred.credentialSubject.id).split(":").pop() ?? "";
  const accountAddress: string | null = String(holder.accountAddress);

  let idpName: string | null = null;
  try {
    for await (const ip of client.getIdentityProviders(block)) {
      if (ip.ipIdentity === issuer.index) idpName = ip.ipDescription?.name ?? null;
    }
  } catch {
    /* informational */
  }

  const gleif = attributes.lei ? await checkGleif(attributes.lei, attributes.legalName ?? "") : null;

  return {
    verified: true,
    network,
    attributes,
    identityProvider: { index: issuer.index, name: idpName },
    credentialId,
    accountAddress,
    block: String(block),
    gleif,
    validUntil: window.untilExclusive,
    merchantId,
  };
}

/**
 * A credential's validity window, from its on-chain YYYYMM months, in UTC.
 * `from` is the first instant of the createdAt month; `untilExclusive` is the
 * first instant of the month AFTER validTo, since validTo is inclusive.
 */
export function credentialWindow(policy: { createdAt: string; validTo: string }) {
  const parse = (v: string) => {
    const m = /^(\d{4})(\d{2})$/.exec(v);
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]) - 1;
    return month >= 0 && month <= 11 ? { year, month } : null;
  };
  const a = parse(policy.createdAt);
  const b = parse(policy.validTo);
  if (!a || !b) return null;
  return {
    from: new Date(Date.UTC(a.year, a.month, 1)),
    untilExclusive: new Date(Date.UTC(b.year, b.month + 1, 1)),
  };
}

export type GleifCheck = {
  found: boolean;
  /** GLEIF's registration status: ISSUED is current; LAPSED means not renewed. */
  registrationStatus: string | null;
  /** ACTIVE, or INACTIVE for a dissolved entity. */
  entityStatus: string | null;
  legalName: string | null;
  country: string | null;
  nextRenewal: string | null;
  /** The name GLEIF holds matches the name Concordium proved. */
  nameMatches: boolean | null;
  error?: string;
};

/**
 * An independent check of the proven LEI against GLEIF, the global LEI
 * registry. Public, free, no key.
 *
 * Reported, not enforced: a lapsed LEI does not undo a KYB a regulated
 * provider performed, but a dissolved entity or a name that no longer matches
 * is exactly what a badge should not keep claiming. The real page decides
 * what to do with it.
 */
export async function checkGleif(lei: string, provenName: string): Promise<GleifCheck> {
  const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
  try {
    const r = await fetch(`https://api.gleif.org/api/v1/lei-records/${encodeURIComponent(lei)}`, {
      headers: { Accept: "application/vnd.api+json" },
    });
    if (r.status === 404) {
      return { found: false, registrationStatus: null, entityStatus: null, legalName: null, country: null, nextRenewal: null, nameMatches: null };
    }
    if (!r.ok) throw new Error(`GLEIF ${r.status}`);
    const a = ((await r.json()) as { data: { attributes: any } }).data.attributes;
    const legalName: string | null = a?.entity?.legalName?.name ?? null;
    return {
      found: true,
      registrationStatus: a?.registration?.status ?? null,
      entityStatus: a?.entity?.status ?? null,
      legalName,
      country: a?.entity?.legalAddress?.country ?? null,
      nextRenewal: a?.registration?.nextRenewalDate ?? null,
      nameMatches: legalName && provenName ? norm(legalName) === norm(provenName) : null,
    };
  } catch (e) {
    return {
      found: false, registrationStatus: null, entityStatus: null, legalName: null,
      country: null, nextRenewal: null, nameMatches: null, error: String(e),
    };
  }
}

export type CredentialRecheck =
  | { state: "active"; validUntil: Date; account: string }
  | { state: "removed" }
  | { state: "error"; message: string };

/**
 * Is a verified company credential still on the chain, and until when?
 *
 * Read at the last finalized block. "removed" ONLY when the node answers
 * NOT_FOUND for the credential — it was taken off its account, or never
 * existed there. Anything else (timeout, node unavailable, a parse failure)
 * is "error": a flaky connection must never cost a merchant its badge.
 *
 * Account credentials have no on-chain revocation flag of their own;
 * removal from the account is what revoking one looks like.
 */
export async function recheckCredential(credentialId: string): Promise<CredentialRecheck> {
  try {
    const { sdk, node } = await loadSdk();
    const { host, port } = GRPC[kybNetwork()];
    const client = new node.ConcordiumGRPCNodeClient(host, port, node.credentials.createSsl(), { timeout: 15_000 });
    let info: Awaited<ReturnType<typeof client.getAccountInfo>>;
    try {
      info = await client.getAccountInfo(sdk.CredentialRegistrationId.fromHexString(credentialId));
    } catch (e) {
      if ((e as { code?: string })?.code === "NOT_FOUND") return { state: "removed" };
      throw e;
    }
    const cred = Object.values(info.accountCredentials).find(
      (x) => (x.value.type === "initial" ? x.value.contents.regId : x.value.contents.credId) === credentialId,
    );
    if (!cred) return { state: "removed" };
    const policy = (cred.value.contents as { policy?: { createdAt: string; validTo: string } }).policy;
    const window = policy ? credentialWindow(policy) : null;
    if (!window) return { state: "error", message: "credential validity unreadable" };
    return { state: "active", validUntil: window.untilExclusive, account: String(info.accountAddress) };
  } catch (e) {
    return { state: "error", message: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * GLEIF states that mean the verified company no longer stands as verified.
 * LAPSED is NOT among them: it means the LEI's yearly fee was not paid, which
 * many live companies let happen — the company itself is unchanged.
 */
export function gleifRevocationReason(g: GleifCheck): string | null {
  if (!g.found || g.error) return null; // unknown is not revoked
  const reg = (g.registrationStatus ?? "").toUpperCase();
  if (["ANNULLED", "RETIRED", "DUPLICATE", "MERGED"].includes(reg)) return `LEI registration ${reg.toLowerCase()}`;
  if ((g.entityStatus ?? "").toUpperCase() === "INACTIVE") return "company inactive in the LEI registry";
  return null;
}
