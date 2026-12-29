/**
 * Daily re-check of verified businesses.
 *
 * A verification is a proof at one moment. This keeps it honest afterwards:
 *   - the company credential must still be on its Concordium account (a
 *     credential removed from its account is how revocation shows on-chain);
 *   - its validity is re-read, so validUntil follows the chain;
 *   - where an LEI was proven, GLEIF must not show the company retired,
 *     annulled, merged or dissolved.
 * A failure revokes the record: the checkout mark disappears and Settings asks
 * the merchant to re-verify. Live access is NOT withdrawn — that would fail
 * renewals for the merchant's subscribers — but the operators are emailed so
 * a person can decide.
 *
 * Only a definite answer revokes. A timeout, an unreachable node or a GLEIF
 * outage leaves the record alone and is tried again on the next run.
 */
import { prisma, withRetry } from "../lib/prisma";
import { kybNetwork, recheckCredential, checkGleif, gleifRevocationReason } from "../lib/kyb/concordium";
import { adminNotificationRecipients } from "../lib/portal/admin";
import { queueEmail } from "../lib/email/queue";

/** Re-checked at most this often, so a restart does not re-run the batch. */
const RECHECK_EVERY_MS = 20 * 3600_000;

export async function recheckKybOnce(now = new Date()): Promise<{ checked: number; revoked: number; errors: number }> {
  const rows = await withRetry(() =>
    prisma.merchantKyb.findMany({
      where: {
        network: kybNetwork(),
        revokedAt: null,
        validUntil: { gt: now },
        OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: new Date(now.getTime() - RECHECK_EVERY_MS) } }],
      },
      include: { merchant: { select: { merchantId: true, name: true, email: true } } },
    })
  );

  let revoked = 0;
  let errors = 0;
  for (const row of rows) {
    const chain = await recheckCredential(row.credentialId);
    if (chain.state === "error") {
      errors++;
      console.warn(`[kyb-recheck] ${row.merchant.merchantId}: chain unreadable, will retry: ${chain.message}`);
      continue;
    }

    let reason: string | null = chain.state === "removed" ? "credential removed from its Concordium account" : null;
    const update: Record<string, unknown> = { lastCheckedAt: now };
    if (chain.state === "active") update.validUntil = chain.validUntil;

    if (!reason && row.lei) {
      const g = await checkGleif(row.lei, row.legalName);
      if (g.found && !g.error) {
        update.gleifStatus = g.registrationStatus;
        update.gleifEntityState = g.entityStatus;
        update.gleifLegalName = g.legalName;
        update.gleifNameMatches = g.nameMatches;
      }
      reason = gleifRevocationReason(g);
    }

    if (reason) {
      update.revokedAt = now;
      update.revokedReason = reason;
    }
    await withRetry(() => prisma.merchantKyb.update({ where: { id: row.id }, data: update }));

    if (reason) {
      revoked++;
      console.error(
        `[kyb-recheck] REVOKED ${row.merchant.merchantId} (${row.legalName}): ${reason}. ` +
          `Checkout mark hidden; account left live.`
      );
      const to = adminNotificationRecipients();
      if (to.length) {
        await queueEmail({
          to: to.join(", "),
          subject: `Business verification revoked — ${row.merchant.name}`,
          html:
            `<p>The daily re-check revoked the business verification of <strong>${row.merchant.name}</strong> ` +
            `&lt;${row.merchant.email}&gt; (${row.merchant.merchantId}).</p>` +
            `<p>Reason: <strong>${reason}</strong><br>Legal name: ${row.legalName}<br>` +
            `${row.lei ? `LEI: ${row.lei}<br>` : ""}Concordium account: ${row.concordiumAccount}</p>` +
            `<p>Their checkouts no longer show the verified mark and they are asked to re-verify. ` +
            `The account is still live — deactivate it from the operator screen if it should not be.</p>`,
          text:
            `Business verification revoked for ${row.merchant.name} (${row.merchant.merchantId}): ${reason}. ` +
            `Account still live; deactivate from the operator screen if needed.`,
        }).catch((e) => console.error("[kyb-recheck] notice failed:", e));
      }
    }
  }

  if (rows.length) {
    console.log(`[kyb-recheck] checked ${rows.length}, revoked ${revoked}, unreadable ${errors}`);
  }
  return { checked: rows.length, revoked, errors };
}
