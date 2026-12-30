import { prisma, withRetry } from "../prisma";
import { getCircleTokenSymbol, getCircleWalletById } from "../circle";
import { chainKeyForCircleCode } from "../gateway/chains";

/**
 * Circle's `transactions.outbound` notification, from its published schema.
 *
 * It names the token by id only. Reading a `token.symbol` that Circle never
 * sends is why no withdrawal was recorded before 2026-12-30.
 */
export interface OutboundNotification {
  id: string;
  walletId: string;
  userId?: string;
  blockchain: string;
  /** Null for anything that is not a transfer, such as a contract call. */
  tokenId: string | null;
  amounts: string[];
  destinationAddress?: string;
  state: string;
  txHash?: string;
}

/** Circle is finished with it. Notices can arrive out of order, so these stick. */
const FINAL = ["COMPLETE", "FAILED", "DENIED", "CANCELLED"];

/**
 * Whose wallet, and is it the live one?
 *
 * A wallet has a different Circle id on every chain and we store one of them,
 * so the id alone finds the owner only for that chain. The Circle user is the
 * same on all of them: `[live_]<merchant id>[_sca]`, or a ref we stored.
 */
async function ownerOf(n: OutboundNotification) {
  const userId = n.userId ?? (await getCircleWalletById(n.walletId))?.userId;
  const merchantDbId = userId?.replace(/^live_/, "").replace(/_sca$/, "");
  const merchant = await withRetry(() =>
    prisma.merchant.findFirst({
      where: {
        OR: [
          { circleWalletId: n.walletId },
          { liveCircleWalletId: n.walletId },
          ...(userId ? [{ circleUserRef: userId }, { liveCircleUserRef: userId }, { id: merchantDbId }] : []),
        ],
      },
      select: { id: true, liveCircleWalletId: true },
    })
  );
  if (!merchant) return null;
  const live = userId ? userId.startsWith("live_") : merchant.liveCircleWalletId === n.walletId;
  return { merchantId: merchant.id, isTestMode: !live };
}

/**
 * Record a withdrawal, or move one already recorded to its next state.
 *
 * Circle reports each transfer several times as it progresses, so the row is
 * keyed on Circle's own transaction id. Not on the hash, which a transfer that
 * failed early never gets, and a failure is what a creator most needs to see.
 */
export async function recordWithdrawal(n: OutboundNotification): Promise<void> {
  if (!n.tokenId || (await getCircleTokenSymbol(n.tokenId)) !== "USDC") return;

  const owner = await ownerOf(n);
  if (!owner) {
    console.warn(`[circle-webhook] no merchant found for Circle wallet ${n.walletId}`);
    return;
  }

  // A cross-chain withdrawal starts as a transfer to a deposit address, and has
  // its own row saying whether the money arrived. Not listed a second time.
  if (n.destinationAddress) {
    const crossChain = await withRetry(() =>
      prisma.crossChainPayout.findFirst({
        where: { merchantId: owner.merchantId, depositAddress: { equals: n.destinationAddress, mode: "insensitive" } },
        select: { id: true },
      })
    );
    if (crossChain) return;
  }

  const withdrawalId = `wdr_${n.id}`;
  const progress = {
    state: n.state,
    ...(n.txHash ? { txHash: n.txHash } : {}),
    ...(n.state === "CONFIRMED" || n.state === "COMPLETE" ? { confirmedAt: new Date() } : {}),
  };
  const { count } = await withRetry(() =>
    prisma.walletWithdrawal.createMany({
      data: [{
        withdrawalId,
        ...owner,
        amount: BigInt(Math.round(parseFloat(n.amounts[0] ?? "0") * 1_000_000)),
        destination: n.destinationAddress ?? null,
        circleWalletId: n.walletId,
        chain: chainKeyForCircleCode(n.blockchain),
        ...progress,
      }],
      skipDuplicates: true,
    })
  );
  if (count === 0) {
    const ended = n.state === "COMPLETE" || n.state === "FAILED" ? FINAL : [...FINAL, "CONFIRMED"];
    await withRetry(() =>
      prisma.walletWithdrawal.updateMany({ where: { withdrawalId, state: { notIn: ended } }, data: progress })
    );
  }
  console.log(`[circle-webhook] withdrawal ${withdrawalId} ${n.state} on ${n.blockchain} test=${owner.isTestMode}`);
}
