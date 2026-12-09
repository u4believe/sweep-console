/** What a checkout learns about a verified merchant: the fact, and when. */
export type VerifiedBusiness = { verified_at: string };

/**
 * "✓ Verified on CONCORDIUM" — our own mark, set in type.
 *
 * Deliberately NOT Concordium's "Verified by Concordium" badge artwork: their
 * brand kit reserves that badge for Agent Registry agents, and using it for
 * businesses needs their permission. Naming the network in plain text says
 * where the verification happened without borrowing their mark.
 *
 * Names no company. Shown only while the merchant's company identity is valid
 * on this deployment's Concordium network; the caller decides that.
 */
export function VerifiedBusinessBadge({ size = "sm" }: { size?: "sm" | "md" }) {
  const md = size === "md";
  return (
    <span
      title="This business verified its company identity on the Concordium network"
      className="inline-flex items-center"
      style={{ gap: md ? 7 : 6, fontSize: md ? 13 : 11.5, lineHeight: 1, color: "#475467", whiteSpace: "nowrap" }}
    >
      <svg width={md ? 16 : 14} height={md ? 16 : 14} viewBox="0 0 16 16" aria-hidden="true" style={{ flex: "none" }}>
        <circle cx="8" cy="8" r="8" fill="#2667FF" />
        <path d="M4.6 8.2l2.2 2.2 4.6-4.8" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span>Verified on</span>
      <span style={{ fontWeight: 800, letterSpacing: "0.12em", color: "#1B2735" }}>CONCORDIUM</span>
    </span>
  );
}
