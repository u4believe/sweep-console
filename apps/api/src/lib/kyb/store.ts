/**
 * Business verification (KYB) records: saving a verified proof, and reading a
 * merchant's status for the Console and for checkouts.
 *
 * Every read is for THIS deployment's Concordium network only (see
 * kybNetwork). A testnet verification — which anyone can obtain from the
 * test provider — therefore never shows on a mainnet deployment's checkout.
 */
import type { MerchantKyb } from "@prisma/client";
import { prisma, withRetry } from "../prisma";
import { kybNetwork, type KybVerification } from "./concordium";

export type KybStatus = "verified" | "expired" | "revoked" | "unverified";

/** Save or replace the merchant's verification on this network. */
export async function saveKybVerification(v: KybVerification): Promise<MerchantKyb> {
  const data = {
    legalName: v.attributes.legalName!,
    lei: v.attributes.lei ?? null,
    legalCountry: v.attributes.legalCountry!,
    businessNumber: v.attributes.businessNumber ?? null,
    registrationAuth: v.attributes.registrationAuth ?? null,
    identityProvider: v.identityProvider.index,
    identityProviderName: v.identityProvider.name,
    concordiumAccount: v.accountAddress ?? "",
    credentialId: v.credentialId,
    verifiedBlock: v.block,
    verifiedAt: new Date(),
    validUntil: v.validUntil,
    gleifStatus: v.gleif?.registrationStatus ?? null,
    gleifEntityState: v.gleif?.entityStatus ?? null,
    gleifLegalName: v.gleif?.legalName ?? null,
    gleifNameMatches: v.gleif?.nameMatches ?? null,
    // A fresh verification replaces whatever a re-check found wrong before.
    revokedAt: null,
    revokedReason: null,
    lastCheckedAt: new Date(),
  };
  return withRetry(() =>
    prisma.merchantKyb.upsert({
      where: { merchantId_network: { merchantId: v.merchantId, network: v.network } },
      create: { merchantId: v.merchantId, network: v.network, ...data },
      update: data,
    }),
  );
}

export function statusOf(row: MerchantKyb | null, now = new Date()): KybStatus {
  if (!row) return "unverified";
  if (row.revokedAt) return "revoked";
  return row.validUntil > now ? "verified" : "expired";
}

/** The Console's view: everything proven, plus the status right now. */
export async function getKybForMerchant(merchantId: string) {
  const network = kybNetwork();
  const row = await withRetry(() =>
    prisma.merchantKyb.findUnique({ where: { merchantId_network: { merchantId, network } } }),
  );
  return {
    network,
    status: statusOf(row),
    record: row
      ? {
          legal_name: row.legalName,
          lei: row.lei,
          legal_country: row.legalCountry,
          business_number: row.businessNumber,
          registration_authority: row.registrationAuth,
          identity_provider: { index: row.identityProvider, name: row.identityProviderName },
          concordium_account: row.concordiumAccount,
          verified_at: row.verifiedAt.toISOString(),
          valid_until: row.validUntil.toISOString(),
          revoked_reason: row.revokedAt ? row.revokedReason : null,
          gleif: row.lei
            ? {
                registration_status: row.gleifStatus,
                entity_status: row.gleifEntityState,
                legal_name: row.gleifLegalName,
                name_matches: row.gleifNameMatches,
              }
            : null,
        }
      : null,
  };
}

/**
 * Whether a checkout shows the Verified by Concordium badge.
 *
 * Only the fact and its date: the badge names no company, and the legal name,
 * registry details and Concordium account stay in the Console. Null unless
 * verified on this deployment's network and still within the identity's
 * validity and not revoked by the daily re-check — so a lapsed or revoked
 * identity drops the badge by itself.
 */
export async function publicKybBadge(merchantId: string): Promise<{ verified_at: string } | null> {
  try {
    const row = await prisma.merchantKyb.findUnique({
      where: { merchantId_network: { merchantId, network: kybNetwork() } },
      select: { verifiedAt: true, validUntil: true, revokedAt: true },
    });
    if (!row || row.revokedAt || row.validUntil <= new Date()) return null;
    return { verified_at: row.verifiedAt.toISOString() };
  } catch (e) {
    // A badge is an addition to a checkout, never a reason for it to fail:
    // a lookup error shows no badge rather than breaking the payment page.
    console.warn(`[kyb] badge lookup failed for ${merchantId}:`, e);
    return null;
  }
}
