import { Router } from "express";
import express from "express";
import { createPublicKey, verify as cryptoVerify } from "crypto";
import { prisma, withRetry } from "../lib/prisma";
import { IS_PRODUCTION } from "../lib/env";
import { getWebhookPublicKey, getCircleWalletBalances, circleBlockchain, usdcOnSettlementChain } from "../lib/circle";
import { recordWithdrawal, type OutboundNotification } from "../lib/portal/withdrawals";
import { walletWrite } from "../lib/merchant-wallet";

export const circleWebhooksRouter = Router();

// Raw body required for signature verification — must be mounted before express.json()
circleWebhooksRouter.use(express.raw({ type: "application/json" }));

// Circle's fixed sender IP addresses (from their docs)
const CIRCLE_IPS = new Set(["54.243.112.156", "100.24.191.35", "54.165.52.248", "54.87.106.46"]);

// Cache public keys by keyId — static per ID, safe to keep in memory
const pubKeyCache = new Map<string, ReturnType<typeof createPublicKey>>();

async function getVerifyKey(keyId: string): Promise<ReturnType<typeof createPublicKey>> {
  const cached = pubKeyCache.get(keyId);
  if (cached) return cached;
  const base64Key = await getWebhookPublicKey(keyId);
  const key = createPublicKey({ key: Buffer.from(base64Key, "base64"), format: "der", type: "spki" });
  pubKeyCache.set(keyId, key);
  return key;
}

interface TransferNotification {
  walletId: string;
  destinationAddress: string;
  amounts: string[];
  txHash: string;
  state: string;        // "CONFIRMED" | "COMPLETE"
  operation: string;    // "INBOUND" | "OUTBOUND"
  token: { id: string; symbol: string; decimals: number; blockchain?: string };
  /**
   * Circle's own code for the chain — "BASE", "ARB", "MONAD".
   *
   * Optional because this interface is OUR declaration of what we read, not
   * Circle's contract, and a field we have not seen is better absent than
   * assumed. The token carries one too; either will do, and the withdrawal
   * falls back to Arc when neither arrives — which is what every row written
   * before direct settlement actually was.
   */
  blockchain?: string;
}

interface WebhookPayload {
  subscriptionId?: string;
  notificationId: string;
  notificationType: string;
  notification?: TransferNotification;
  timestamp: string;
  version: number;
}

circleWebhooksRouter.post("/", (req, res) => {
  // IP allowlist is ADVISORY only. Circle rotates its sender IPs and Railway (and
  // most hosts) proxy the request, so hard-blocking on IP rejects real + test
  // deliveries. The ECDSA signature check below is the actual security gate.
  const clientIp =
    (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0].trim() ??
    req.socket.remoteAddress ??
    "";
  if (IS_PRODUCTION && clientIp && !CIRCLE_IPS.has(clientIp)) {
    console.warn(`[circle-webhook] sender IP not in known list (not blocking): ${clientIp}`);
  }

  const rawBody = req.body as Buffer;
  if (!Buffer.isBuffer(rawBody)) {
    return res.status(400).json({ error: "Unexpected body type" });
  }

  // ACK immediately with 2xx so Circle's connection test + deliveries always
  // succeed; verification + processing happen out of band below.
  res.status(200).json({ ok: true });

  const signature = req.headers["x-circle-signature"] as string | undefined;
  const keyId     = req.headers["x-circle-key-id"]     as string | undefined;

  void (async () => {
    // Only ACT on cryptographically verified events.
    if (!signature || !keyId) {
      console.warn("[circle-webhook] missing signature headers — not processing");
      return;
    }
    let verified = false;
    try {
      const publicKey = await getVerifyKey(keyId);
      verified = cryptoVerify("sha256", rawBody, publicKey, Buffer.from(signature, "base64"));
    } catch (e) {
      console.error("[circle-webhook] signature verification error:", (e as Error).message);
      return;
    }
    if (!verified) {
      console.warn("[circle-webhook] invalid signature — ignoring event");
      return;
    }

    let payload: WebhookPayload;
    try {
      payload = JSON.parse(rawBody.toString("utf-8")) as WebhookPayload;
    } catch {
      return;
    }
    console.log(`[circle-webhook] ${payload.notificationType} | id=${payload.notificationId}`);

    /**
     * A CHALLENGE OUTCOME IS THE ONLY PLACE ITS FAILURE IS REPORTED.
     *
     * Creating a wallet is a challenge the browser executes: the SDK callback
     * says "no error" once Circle accepts the PIN, which is NOT the same as
     * the wallet having been created. If creation then fails on Circle's
     * side, nothing in the request path ever learns why — the next read just
     * returns no wallets.
     *
     * That is exactly what happened to a creator on 2026-11-07:
     * /user/wallets answered 201, the PIN was accepted, this notification
     * arrived, and /user/wallets still returned 404. Logging only the type
     * and id meant the reason was in Circle's payload and nowhere in ours.
     *
     * Logged whole, because the useful field is whichever one Circle chose to
     * explain itself in — errorCode, errorMessage, status or state — and
     * safeBody already redacts credentials.
     */
    if (payload.notificationType?.startsWith("challenges.")) {
      console.log(
        `[circle-webhook] ${payload.notificationType} outcome:`,
        JSON.stringify(payload.notification ?? {})
      );
    }

    const n = payload.notification;
    const isInboundUsdc =
      payload.notificationType === "transactions.inbound" &&
      n?.operation === "INBOUND" &&
      (n?.state === "CONFIRMED" || n?.state === "COMPLETE") &&
      n?.token?.symbol === "USDC";
    if (isInboundUsdc) await handleInboundDeposit(n!);

    // Money LEAVING a payout wallet, for the dashboard's recent activity.
    if (payload.notificationType === "transactions.outbound" && n) {
      await recordWithdrawal(n as unknown as OutboundNotification).catch((e) =>
        console.error("[circle-webhook] could not record a withdrawal:", e)
      );
    }
  })();
});

async function handleInboundDeposit(n: TransferNotification): Promise<void> {
  const { walletId, amounts, txHash, state } = n;
  console.log(
    `[circle-webhook] Inbound ${amounts[0] ?? "?"} USDC to wallet ${walletId} | state=${state} | tx=${txHash}`
  );

  try {
    const merchant = await withRetry(() =>
      prisma.merchant.findFirst({
        // Either half. A merchant holds a Circle wallet per environment, and
        // searching only the test column means a live wallet's webhook finds
        // no merchant and the balance is never refreshed — silently, because
        // "no merchant for this wallet" is a warning, not an error.
        where: { OR: [{ circleWalletId: walletId }, { liveCircleWalletId: walletId }] },
        select: { id: true, email: true, circleWalletId: true },
      })
    );

    if (!merchant) {
      console.warn(`[circle-webhook] No merchant found for Circle wallet ${walletId}`);
      return;
    }

    const read = await getCircleWalletBalances(walletId);

    // A webhook says the balance CHANGED, so a failed read here is the one
    // moment the cache is most certainly wrong. Leaving the old value is still
    // better than writing a zero that Circle never reported: the next read
    // refreshes it, and a false zero would survive until then.
    if (!read.ok) {
      console.warn(`[circle-webhook] balance read failed for ${walletId}: ${read.reason}`);
      return;
    }

    /**
     * Same selection the portal makes, for the same reason — and here it
     * matters more, because this runs unattended.
     *
     * A wallet registered on the wrong chain reports no USDC on ours, and
     * writing the "0" that follows would cache a false zero over real money
     * with nobody watching. The warning above about not writing zeros Circle
     * never reported applies just as much to zeros Circle reported for the
     * wrong chain.
     */
    const pick        = usdcOnSettlementChain(read.balances);
    if (!pick.found && pick.elsewhere.length > 0) {
      const where = pick.elsewhere.map((b) => `${b.amount} on ${b.token.blockchain}`).join(", ");
      console.warn(
        `[circle-webhook] ${walletId} holds USDC on the wrong chain (${where}); this deployment ` +
          `settles to ${circleBlockchain()} — not writing a balance. Check CIRCLE_BLOCKCHAIN.`
      );
      return;
    }
    const newBalance  = pick.found?.amount ?? "0";

    await withRetry(() =>
      prisma.merchant.update({
        where: { id: merchant.id },
        // Write back to the half that matched, not to test by default.
        data: walletWrite(merchant.circleWalletId === walletId, {
          usdcBalance: newBalance,
          balanceUpdatedAt: new Date(),
        }),
      })
    );

    console.log(`[circle-webhook] Merchant ${merchant.id} (${merchant.email}) balance updated to ${newBalance} USDC`);
  } catch (e) {
    console.error("[circle-webhook] Failed to process deposit:", e);
  }
}
