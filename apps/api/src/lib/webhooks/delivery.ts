import { prisma, type AppPrismaClient } from "../prisma";
import { isMainnet } from "../gateway/chains";
import { wakeJobs } from "../jobs/queue";
import { signWebhook } from "./sign";
import { ids } from "../ids";
import type { WebhookEventType } from "./events";
import { assertDeliverableUrl } from "./url-guard";

export type { WebhookEventType } from "./events";

interface WebhookPayload {
  event_id: string;
  event_type: WebhookEventType;
  created_at: string;
  merchant_id: string;
  external_ref: string;
  data: Record<string, unknown>;
}

/** The client, or the transaction that makes the event true. */
export type WebhookWriter = {
  webhookEndpoint: Pick<AppPrismaClient["webhookEndpoint"], "findMany">;
  webhookDelivery: Pick<AppPrismaClient["webhookDelivery"], "createMany">;
};

export const MAX_ATTEMPTS = 5;
/** How long a delivery belongs to the process that took it. */
const DELIVERY_LEASE_MS = 2 * 60_000;

/**
 * Queue an event for the merchant's endpoints FOR THAT MODE.
 *
 * Writes the deliveries and returns; the events worker sends them. Pass `db`
 * the transaction that makes the event true and the two commit together. It
 * used to send from here, after the commit: a restart in between lost the event
 * for good, and a merchant's slow server held up whoever was calling, which on
 * a renewal pass was everyone else's renewal.
 *
 * `isTestMode` is required, and deliberately has no default. Every caller has
 * to say which mode the event belongs to, sourced from the object the event is
 * about — a test mandate's events are test events, whatever is happening
 * elsewhere. A default would be the quiet way for live endpoints to start
 * receiving test traffic, or worse.
 *
 * Endpoints are per-mode because their signing secret is: one endpoint serving
 * both would sign live and test deliveries with the same secret, and a
 * developer could not point staging and production at different URLs.
 */
export async function fireWebhook(
  merchantId: string,
  externalRef: string,
  merchantPublicId: string,
  eventType: WebhookEventType,
  data: Record<string, unknown>,
  isTestMode: boolean,
  db: WebhookWriter = prisma
) {
  const endpoints = await db.webhookEndpoint.findMany({
    where: { merchantId, isTestMode, isActive: true, events: { has: eventType } },
  });

  if (endpoints.length === 0) return;

  const payload: WebhookPayload = {
    event_id: ids.event(),
    event_type: eventType,
    created_at: new Date().toISOString(),
    merchant_id: merchantPublicId,
    external_ref: externalRef,
    data,
  };

  await db.webhookDelivery.createMany({
    data: endpoints.map((endpoint) => ({
      eventId: payload.event_id,
      endpointId: endpoint.id,
      eventType: payload.event_type,
      payload: payload as object,
      status: "pending",
      nextRetryAt: new Date(),
    })),
  });
  // Outside a transaction the rows are visible now. Inside one the caller wakes
  // the worker after the commit, or the next poll finds them.
  if (db === prisma) wakeJobs();
}

/**
 * Take up to `limit` due deliveries and start sending them.
 *
 * Taking one pushes its nextRetryAt out, so nobody else sees it, and if this
 * process dies it simply comes due again.
 */
export async function deliverDueWebhooks(limit: number): Promise<Array<Promise<void>>> {
  const now = new Date();
  const until = new Date(now.getTime() + DELIVERY_LEASE_MS);
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE "webhook_deliveries" SET "nextRetryAt" = ${until}::timestamptz AT TIME ZONE 'UTC'
    WHERE "id" IN (
      SELECT d."id" FROM "webhook_deliveries" d
      JOIN "webhook_endpoints" e ON e."id" = d."endpointId"
      WHERE d."status" IN ('pending', 'failed') AND d."attempts" < ${MAX_ATTEMPTS}
        AND d."nextRetryAt" <= ${now}::timestamptz AT TIME ZONE 'UTC'
        AND e."isTestMode" = ${!isMainnet()} AND e."isActive"
      ORDER BY d."nextRetryAt" LIMIT ${limit}
      FOR UPDATE OF d SKIP LOCKED)
    RETURNING "id"
  `;
  return rows.map((r) =>
    deliver(r.id).catch((e) => console.error(`[webhooks] delivery ${r.id} not recorded, will repeat:`, e))
  );
}

async function deliver(deliveryId: string): Promise<void> {
  const delivery = await prisma.webhookDelivery.findUnique({
    where: { id: deliveryId },
    include: { endpoint: true },
  });
  if (!delivery) return;
  const body = JSON.stringify(delivery.payload);

  let responseStatus: number | null = null;
  let responseBody: string | null = null;
  let ok = false;
  try {
    // Re-checked on every attempt, not just at registration: DNS can be
    // re-pointed at a private address long after an endpoint was accepted.
    await assertDeliverableUrl(delivery.endpoint.url);

    const res = await fetch(delivery.endpoint.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Sweep-Signature": signWebhook(body, delivery.endpoint.secret),
        "X-Sweep-Event": delivery.eventType,
        "X-Sweep-Event-Id": delivery.eventId,
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    responseStatus = res.status;
    ok = res.ok;
  } catch (e) {
    responseBody = String(e);
  }

  const attempts = delivery.attempts + 1;
  await prisma.webhookDelivery.update({
    where: { id: delivery.id },
    data: {
      status: ok ? "delivered" : "failed",
      attempts,
      lastAttemptAt: new Date(),
      responseStatus,
      responseBody,
      nextRetryAt: ok || attempts >= MAX_ATTEMPTS ? null : getNextRetryAt(attempts),
    },
  });
}

export function getNextRetryAt(attempt: number): Date {
  const delaysMinutes = [5, 30, 120, 300, 600];
  const delayMs = (delaysMinutes[attempt - 1] ?? 600) * 60 * 1000;
  return new Date(Date.now() + delayMs);
}
