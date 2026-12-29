// The keys this platform signs with, and how a stored mandate finds the one that
// can redeem it.
//
// Three roles, which today may all resolve to the same private key:
//
//   platform  — the relayer on Arc. It no longer holds any contract role: the
//               SubscriptionManager is retired, so on Arc this key only submits
//               CCTP mints (receiveOnArc) and pays their gas. Every mandate
//               granted before the rail existed still names this address, which
//               is why it must stay resolvable forever.
//   hosted    — the delegate that subscribers coming through Sweep's own checkout
//               grant to. Falls back to the platform key, which is what every
//               mandate granted so far names.
//   external  — the delegate for mandates created through the public rail. Falls
//               back to the hosted delegate until its own key is configured.
//
// Why a registry rather than one getter: a mandate's delegate address is baked
// into the signed ERC-7710 context at grant time and can never be changed. Every
// mandate granted to date names the platform address, so that key must remain
// resolvable forever, no matter what new relayer keys are introduced later. Giving
// the external rail its own key is therefore only possible for NEW mandates, with
// the signer chosen per row from RenewalDelegation.delegateAddress — which is what
// accountForDelegate() below is for.

import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { getAddress, isAddress, type LocalAccount } from "viem";
import { kmsSignerFromEnv, toKmsAccount } from "./kms-signer";
import type { Address, Hex } from "viem";

export type RelayerMode = "hosted" | "external";

// privateKeyToAccount does real secp256k1 work, so derive each account once.
const cache = new Map<string, PrivateKeyAccount>();

// A key pasted into a Railway variable straight out of a wallet export often has
// no 0x and sometimes trailing whitespace. viem rejects both, and because keys are
// only derived at the first send, an unprefixed key boots fine and then fails at
// the first redeem — hours later, on a real charge. Normalise, and say which
// variable is wrong when it still cannot be read.
/**
 * A role's signing account, from a KMS when one is configured.
 *
 * Checked before the private key so that configuring a KMS actually takes
 * effect — a fallback that quietly preferred the local key would leave the
 * thing a KMS exists to prevent in place while the configuration suggested
 * otherwise. kmsSignerFromEnv throws rather than returning null when it is
 * half-configured, for the same reason.
 */
function kmsAccountFor(role: "hosted" | "external" | "settlement"): LocalAccount | null {
  const signer = kmsSignerFromEnv(role);
  return signer ? toKmsAccount(signer) : null;
}

function accountFor(privateKey: string, name: string): PrivateKeyAccount {
  const cached = cache.get(privateKey);
  if (cached) return cached;
  const trimmed = privateKey.trim();
  const hex = (trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`) as Hex;
  let account: PrivateKeyAccount;
  try {
    account = privateKeyToAccount(hex);
  } catch {
    throw new Error(`${name} is not a valid 32-byte private key`);
  }
  cache.set(privateKey, account);
  return account;
}

function platformKey(): string {
  const pk = process.env.PLATFORM_PRIVATE_KEY;
  if (!pk) throw new Error("PLATFORM_PRIVATE_KEY is not set");
  return pk;
}

/// The platform relayer on Arc — submits CCTP mints and pays their gas.
export function getPlatformAccount(): LocalAccount {
  return accountFor(platformKey(), "PLATFORM_PRIVATE_KEY");
}

/**
 * The delegate a NEW mandate in this mode should be granted to.
 *
 * Both fall through to the platform key when unset, so an unconfigured deployment
 * behaves exactly as it did before this module existed.
 */
export function getRelayerAccount(mode: RelayerMode = "hosted"): LocalAccount {
  const kms = kmsAccountFor(mode);
  if (kms) return kms;
  if (mode === "external" && process.env.EXTERNAL_RELAYER_PRIVATE_KEY) {
    return accountFor(process.env.EXTERNAL_RELAYER_PRIVATE_KEY, "EXTERNAL_RELAYER_PRIVATE_KEY");
  }
  const renewal = process.env.RENEWAL_DELEGATE_PRIVATE_KEY;
  return renewal
    ? accountFor(renewal, "RENEWAL_DELEGATE_PRIVATE_KEY")
    : accountFor(platformKey(), "PLATFORM_PRIVATE_KEY");
}

/**
 * The account that SUBMITS transactions and pays their gas, when that is not
 * the key being protected.
 *
 * WHY THIS IS SEPARATE FROM THE OWNER. A self-bundled redeem needs two
 * different things from two different places: a SIGNATURE over the
 * UserOperation, which only the MSCA's owner can give, and NATIVE TOKEN to
 * send the transaction and seed the EntryPoint deposit. Nothing requires them
 * to be the same account — handleOps is permissionless and depositTo is
 * payable by anyone — and keeping them together forces the owner key to hold
 * a balance on every chain.
 *
 * That matters most when the owner is a KMS key. A KMS key that must be
 * topped up is an operational liability on every chain it signs for; one that
 * only ever signs is a key, and nothing else. Funding moves to an ordinary
 * EOA that holds no user funds and can be replaced at will, because no grant
 * names it — grants name the DELEGATE, and the delegate is the MSCA.
 *
 * Returns null when unconfigured, and the caller then submits from the owner
 * exactly as it did before this existed.
 */
export function getGasRelayerAccount(): LocalAccount | null {
  const kms = kmsSignerFromEnv("gas");
  if (kms) return toKmsAccount(kms);
  const pk = process.env.GAS_RELAYER_PRIVATE_KEY;
  return pk ? accountFor(pk, "GAS_RELAYER_PRIVATE_KEY") : null;
}

// ─── Addresses, without the keys ─────────────────────────────────────────────
//
// The public API has to KNOW these addresses: a grant names the delegate, the
// operator screen lists what needs funding. It never has to sign as them. So
// once settlement runs as its own service the API is given the addresses, in
// SIGNER_ADDRESSES, and holds none of the keys.

export type SignerRole = "platform" | "hosted" | "external" | "settlement" | "gas";
const ROLES: SignerRole[] = ["platform", "hosted", "external", "settlement", "gas"];

function givenAddresses(): Partial<Record<SignerRole, Address>> | null {
  const raw = process.env.SIGNER_ADDRESSES?.trim();
  if (!raw) return null;
  const out: Partial<Record<SignerRole, Address>> = {};
  for (const part of raw.split(",")) {
    const [role, address] = part.split("=").map((x) => x.trim());
    if (!ROLES.includes(role as SignerRole) || !isAddress(address ?? "", { strict: false })) {
      throw new Error(
        `SIGNER_ADDRESSES has "${part.trim()}", which is not role=0xaddress. Copy the line the ` +
          `settlement service prints when it starts.`
      );
    }
    out[role as SignerRole] = getAddress(address!);
  }
  return out;
}

function accountForRole(role: SignerRole): LocalAccount | null {
  switch (role) {
    case "platform": return getPlatformAccount();
    case "hosted": return getRelayerAccount("hosted");
    case "external": return getRelayerAccount("external");
    case "settlement": return getSettlementAccount();
    case "gas": return getGasRelayerAccount();
  }
}

/**
 * A role's address: from SIGNER_ADDRESSES when it is set, else from the key.
 *
 * Never falls from one to the other for a missing entry. The wrong delegate in
 * a grant is a subscriber who can never be charged, so a gap has to stop here.
 */
export function signerAddress(role: SignerRole): Address {
  const given = givenAddresses();
  const address = given ? given[role] : accountForRole(role)?.address;
  if (!address) throw new Error(`no address for the ${role} signer${given ? " in SIGNER_ADDRESSES" : ""}`);
  return address;
}

/// The address checkout shows the subscriber, so the grant names the right delegate.
export function getRelayerAddress(mode: RelayerMode = "hosted"): Address {
  return signerAddress(mode);
}

/// Who pays for gas: the gas relayer when there is one, else the delegate's key.
export function gasPayerAddress(mode: RelayerMode = "hosted"): Address {
  const given = givenAddresses();
  if (given) return given.gas ?? signerAddress(mode);
  return (getGasRelayerAccount() ?? getRelayerAccount(mode)).address;
}

/** Variables that let a process sign or pay. Only settlement needs any of them. */
const KEY_VARIABLES =
  /^(PLATFORM|RENEWAL_DELEGATE|EXTERNAL_RELAYER|SETTLEMENT|GAS_RELAYER|GAS_TOPUP)_PRIVATE_KEY$|^KMS_(PROVIDER|REGION|KEY_\w+)$|^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)$/;

/** The signing-key variables this process carries. */
export const heldKeyVariables = (): string[] =>
  Object.keys(process.env).filter((k) => KEY_VARIABLES.test(k) && process.env[k]).sort();

/**
 * Say at start-up what this process can sign as, and what it should not hold.
 *
 * Settlement prints the exact SIGNER_ADDRESSES value the API needs, derived from
 * the keys, so nobody has to work an address out by hand. An API that has given
 * settlement away lists the key variables it still carries.
 */
export function logSignerSetup(worksSettlement: boolean): void {
  if (worksSettlement) {
    const derived: Array<readonly [SignerRole, Address]> = [];
    for (const role of ROLES) {
      try {
        const address = accountForRole(role)?.address;
        if (address) derived.push([role, address]);
      } catch (e) {
        console.error(`[signers] this service collects payments but cannot sign as ${role}: ${(e as Error).message}`);
      }
    }
    console.log(`[signers] this service signs. For the API: SIGNER_ADDRESSES=${derived.map(([r, a]) => `${r}=${a}`).join(",")}`);
    const given = givenAddresses();
    for (const [role, address] of derived) {
      if (given && given[role] !== address) {
        throw new Error(`SIGNER_ADDRESSES names ${given[role] ?? "nothing"} for ${role}, but this service's key is ${address}`);
      }
    }
    return;
  }
  const held = heldKeyVariables();
  if (!givenAddresses()) {
    console.warn(
      `[signers] settlement runs elsewhere, but SIGNER_ADDRESSES is not set here. Set it, from the settlement ` +
        `service's own log, before removing any key.`
    );
  } else if (held.length > 0) {
    console.warn(`[signers] this service no longer signs. Remove: ${held.join(", ")}`);
  } else {
    console.log("[signers] this service holds no signing keys");
  }
}

/**
 * Where redeemed funds land, and the key that then spends them.
 *
 * Separate from the delegate on purpose. The delegate signs redeemDelegations and
 * nothing else; this account receives the pull, burns it for CCTP and pays the
 * platform fee onward. New grants pin `payee` to this address, so a delegate key
 * on its own can move a subscriber's USDC only into here — an account the holder
 * of that key cannot spend from.
 *
 * Falls back to the hosted relayer when unset, which is the pre-split behaviour:
 * one key doing both jobs. That keeps an unconfigured deployment working rather
 * than failing at the first redemption, but it also means the split is not in
 * effect until SETTLEMENT_PRIVATE_KEY is set — see settlementIsSeparate().
 */
export function getSettlementAccount(): LocalAccount {
  const kms = kmsAccountFor("settlement");
  if (kms) return kms;
  const key = process.env.SETTLEMENT_PRIVATE_KEY;
  return key ? accountFor(key, "SETTLEMENT_PRIVATE_KEY") : getRelayerAccount("hosted");
}

export function getSettlementAddress(): Address {
  return signerAddress("settlement");
}

/**
 * True when settlement really is a different key from every delegate.
 *
 * Pinning `payee` to an address the delegate key also controls buys nothing — a
 * thief redeems into it and spends from it with the same key. Callers use this to
 * avoid claiming a protection that is not there.
 */
export function settlementIsSeparate(): boolean {
  const settlement = getSettlementAddress().toLowerCase();
  return !knownDelegates().some((d) => d.toLowerCase() === settlement);
}

/// Every delegate address this deployment signs as.
export function knownDelegates(): Address[] {
  const seen = new Map<string, Address>();
  for (const role of ["platform", "hosted", "external"] as const) {
    const address = signerAddress(role);
    seen.set(address.toLowerCase(), address);
  }
  return [...seen.values()];
}

/**
 * The key that can redeem a mandate granted to `delegate`.
 *
 * Throws loudly rather than falling back to a default. A mandate whose delegate we
 * hold no key for is unredeemable by anyone — silently signing with a different
 * key would produce a confusing on-chain revert instead of naming the real problem,
 * which is a relayer key that was rotated or removed while grants still pointed at it.
 */
export function accountForDelegate(delegate: Address): LocalAccount {
  const want = delegate.toLowerCase();
  for (const account of [
    getPlatformAccount(),
    getRelayerAccount("hosted"),
    getRelayerAccount("external"),
    getSettlementAccount(),
  ]) {
    if (account.address.toLowerCase() === want) return account;
  }
  throw new Error(
    `No signing key held for delegate ${delegate}. Mandates granted to it cannot be ` +
      `redeemed until that key is restored. Keys currently held: ${knownDelegates().join(", ")}`
  );
}
