import { addDays, addSeconds } from "date-fns";
import { prisma } from "../lib/prisma";
import { fireWebhook } from "../lib/webhooks/delivery";
import { sendPaymentReceipt } from "../lib/email/receipt";
import { ids } from "../lib/ids";
import { claimPeriod, releaseClaim, periodKeyFor } from "./claims";

const MAX_RETRIES = 7;

const intervalDays: Record<string, number> = { daily: 1, weekly: 7, monthly: 30, yearly: 365 };

// ─── Settlement sweep ─────────────────────────────────────────────────────────
// Escrowed first payments whose settlement window has closed are PUSHED to the
// merchant payout address (merchant share + platform fee in one transaction).

// ─── Trial conversions ────────────────────────────────────────────────────────
// A trial ends by becoming DUE, not by being charged here.
//
// It used to convert with an allowance pull and an escrowed first payment.
// There is no allowance and no escrow now, so this flips the status and leaves
// currentPeriodEnd at the trial's end — which is in the past, so the delegated
// renewal pass picks it up on its next run and collects it the same way it
// collects every other due period. One charging mechanism, not two.

export async function transitionTrials() {
  const now = new Date();
  console.log("[billing] transitionTrials starting");

  const expiredTrials = await prisma.subscription.findMany({
    where: { status: "trialing", trialEnd: { lte: now } },
    include: { plan: true, merchant: true },
  });

  console.log(`[billing] ${expiredTrials.length} trials to convert`);

  for (const sub of expiredTrials) {
    await prisma.subscription.update({
      where: { id: sub.id },
      data: { status: "active" },
    });
    console.log(`[billing] trial ended for ${sub.subscriptionId} — now due, the renewal pass will collect it`);
  }
}

// ─── Webhook retry queue ──────────────────────────────────────────────────────


