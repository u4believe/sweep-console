/**
 * "Verified business" — shown to payers when the merchant has proved its
 * company identity through Concordium.
 *
 * It names the VERIFIED LEGAL NAME, not just a tick. The display name a
 * merchant chooses ("Northwind") can differ from the legal entity
 * ("NORTHWIND STUDIO LTD"), and the legal name is the thing that was checked —
 * the one a payer can recognise on a bank statement or a registry.
 *
 * Wording is precise on purpose: this says the company's identity was verified
 * by a regulated KYB provider, not that the merchant is trustworthy.
 *
 * Text only, no Concordium logo, until Concordium has agreed to its mark being
 * used in a badge.
 */
export type VerifiedBusiness = {
  legal_name: string;
  legal_country: string;
  verified_at: string;
};

export function VerifiedBusinessBadge({
  verified,
  compact = false,
}: {
  verified: VerifiedBusiness | null | undefined;
  compact?: boolean;
}) {
  if (!verified) return null;
  const since = new Date(verified.verified_at).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  return (
    <span
      className="inline-flex items-center gap-1.5"
      title={`Business identity verified through Concordium on ${since}: ${verified.legal_name} (${verified.legal_country}).`}
      style={{
        fontSize: compact ? 11 : 12,
        fontWeight: 600,
        lineHeight: 1.2,
        padding: compact ? "3px 8px" : "4px 10px",
        borderRadius: 999,
        background: "#ECFDF3",
        color: "#05603A",
        border: "1px solid #ABEFC6",
        maxWidth: "100%",
      }}
    >
      <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" style={{ flex: "none" }}>
        <circle cx="8" cy="8" r="8" fill="#12B76A" />
        <path d="M4.5 8.2l2.3 2.3 4.7-4.9" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span className="truncate">
        Verified business{compact ? "" : ` · ${verified.legal_name}`}
      </span>
      <span style={{ fontWeight: 500, opacity: 0.75, flex: "none" }}>· Concordium</span>
    </span>
  );
}
