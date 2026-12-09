import verifiedByConcordium from "@/assets/brand/verified-by-concordium.svg";

/** What a checkout learns about a verified merchant: the fact, and when. */
export type VerifiedBusiness = { verified_at: string };

/**
 * Concordium's own "Verified by Concordium" badge, from their brand kit's badge
 * pack, used as supplied: their rules forbid recolouring, stretching or adding
 * effects, so it is an image at its own proportions, never redrawn.
 *
 * Names no company. Shown only while the merchant's company identity is valid
 * on this deployment's Concordium network; the caller decides that.
 */
export function VerifiedBusinessBadge({ height = 40 }: { height?: number }) {
  return (
    <img
      src={verifiedByConcordium}
      alt="Verified by Concordium"
      title="This business verified its company identity with Concordium"
      height={height}
      width={Math.round((height * 316) / 88)}
      style={{ display: "block", height, width: "auto" }}
    />
  );
}
