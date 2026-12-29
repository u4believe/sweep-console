// The job queue: a table, claimed with SKIP LOCKED.
//
// A table rather than a broker because the thing a queue must not do here is
// disagree with the database. `enqueue` takes the caller's transaction, so a
// charge and the job that collects it are committed together or not at all.
// With a separate broker that gap is where payments get lost.

import type { Prisma } from "@prisma/client";
import { randomUUID } from "crypto";
import { hostname } from "os";
import { prisma, type AppPrismaClient } from "../prisma";
import { isMainnet } from "../gateway/chains";
import type { Move } from "../earlier-wallet";
import type { SendOptions } from "../email";
import type { Hex } from "viem";

export type JobQueue = "settlement" | "events";

export interface JobPayloads {
  /** Collect one rail charge. */
  "charge.execute": { chargeDbId: string };
  /** Take a checkout's first payment and activate the subscription. */
  "checkout.activate": { sweepDbId: string };
  /** Retire the plans a new subscription replaces. */
  "subscription.retire_prior": {
    merchantId: string;
    merchantPublicId: string;
    customerDbId: string | null;
    subscriberEmail: string;
    exceptSubscriptionId: string;
  };
  /** Send a payer the gas for their account upgrade. The payer is waiting. */
  "gas.topup": {
    address: string;
    chainId: number;
    merchantId: string;
    ref: string;
    /** micro-USDC, as a string: JSON has no bigint. */
    periodAmount: string;
    offeredChainIds: number[];
    /** Epoch ms after which nobody is waiting any more. */
    expiresAt: number;
  };
  /** Submit a signed transfer out of a creator's earlier wallet. They are waiting. */
  "wallet.move": { move: Move; signature: Hex };
  /** A ready-written email. Never a code or a sign-in link: see lib/email/queue.ts. */
  "email.send": SendOptions;
  "email.charge_receipt": { chargeDbId: string };
  "email.payment_receipt": { paymentDbId: string };
}
export type JobKind = keyof JobPayloads;

const QUEUE_OF: Record<JobKind, JobQueue> = {
  "charge.execute": "settlement",
  "checkout.activate": "settlement",
  "subscription.retire_prior": "settlement",
  "gas.topup": "settlement",
  "wallet.move": "settlement",
  "email.send": "events",
  "email.charge_receipt": "events",
  "email.payment_receipt": "events",
};

/** The client or an open transaction: anything that can write a job. */
export type JobWriter = { job: Pick<AppPrismaClient["job"], "createMany"> };

export const jobNetwork = (): "mainnet" | "testnet" => (isMainnet() ? "mainnet" : "testnet");

/** This process, for telling whose lease is whose. */
export const WORKER_ID = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

/**
 * Queue work, once per `dedupeKey`. Pass the transaction that makes the work
 * necessary; call wakeJobs() after it commits to start at once.
 */
export async function enqueue<K extends JobKind>(
  db: JobWriter,
  kind: K,
  payload: JobPayloads[K],
  dedupeKey: string
): Promise<void> {
  // createMany + skipDuplicates is ON CONFLICT DO NOTHING. A caught unique
  // violation would not do: in Postgres it aborts the caller's transaction.
  await db.job.createMany({
    data: [{ queue: QUEUE_OF[kind], kind, payload: payload as unknown as Prisma.InputJsonValue, network: jobNetwork(), dedupeKey }],
    skipDuplicates: true,
  });
}

/** Long enough to outlive a slow chain; renewed while the job runs. */
export const LEASE_MS = 5 * 60_000;

export interface ClaimedJob {
  id: string;
  kind: JobKind;
  payload: unknown;
  attempts: number;
  maxAttempts: number;
}

/** Take up to `limit` due jobs, including any left behind by a dead process. */
export async function claimJobs(queue: JobQueue, limit: number): Promise<ClaimedJob[]> {
  const until = new Date(Date.now() + LEASE_MS);
  const now = new Date();
  return prisma.$queryRaw<ClaimedJob[]>`
    UPDATE "jobs" SET
      "status" = 'running', "attempts" = "attempts" + 1,
      "lockedUntil" = ${until}::timestamptz AT TIME ZONE 'UTC', "lockedBy" = ${WORKER_ID},
      "updatedAt" = ${now}::timestamptz AT TIME ZONE 'UTC'
    WHERE "id" IN (
      SELECT "id" FROM "jobs"
      WHERE "queue" = ${queue} AND "network" = ${jobNetwork()}
        AND (("status" = 'queued' AND "runAt" <= ${now}::timestamptz AT TIME ZONE 'UTC')
          OR ("status" = 'running' AND "lockedUntil" < ${now}::timestamptz AT TIME ZONE 'UTC'))
      ORDER BY "runAt" LIMIT ${limit}
      FOR UPDATE SKIP LOCKED)
    RETURNING "id", "kind", "payload", "attempts", "maxAttempts"
  `;
}

const mine = (id: string) => ({ id, lockedBy: WORKER_ID, status: "running" });

export async function renewLease(id: string): Promise<void> {
  await prisma.job.updateMany({ where: mine(id), data: { lockedUntil: new Date(Date.now() + LEASE_MS) } });
}

/** `forget` drops the payload, for work whose payload is someone's message. */
export async function finishJob(id: string, result?: unknown, forget = false): Promise<void> {
  await prisma.job.updateMany({
    where: mine(id),
    data: { status: "done", finishedAt: new Date(), lockedUntil: null, lockedBy: null, lastError: null,
      ...(forget ? { payload: {} } : {}),
      ...(result === undefined ? {} : { result: result as Prisma.InputJsonValue }) },
  });
}

/**
 * Queue work and wait for its answer, for the few things a person is waiting
 * on. Null means no answer in time: the work may still happen, so the caller
 * must be content either way.
 */
export async function runAndWait<K extends JobKind>(
  kind: K,
  payload: JobPayloads[K],
  timeoutMs: number
): Promise<unknown | null> {
  const dedupeKey = `${kind}:${randomUUID()}`;
  await enqueue(prisma, kind, payload, dedupeKey);
  wakeJobs();
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 500));
    const job = await prisma.job.findUnique({ where: { dedupeKey }, select: { status: true, result: true } });
    if (job?.status === "done") return job.result;
    if (job?.status === "dead") return null;
  }
  return null;
}

/** Put a job back for later. `countAttempt: false` when waiting, not failing. */
export async function deferJob(id: string, delayMs: number, why: string, countAttempt: boolean): Promise<void> {
  await prisma.job.updateMany({
    where: mine(id),
    data: {
      status: "queued",
      runAt: new Date(Date.now() + delayMs),
      lockedUntil: null,
      lockedBy: null,
      lastError: why.slice(0, 1000),
      ...(countAttempt ? {} : { attempts: { decrement: 1 } }),
    },
  });
}

export async function buryJob(id: string, why: string): Promise<void> {
  await prisma.job.updateMany({
    where: mine(id),
    data: { status: "dead", finishedAt: new Date(), lockedUntil: null, lockedBy: null, lastError: why.slice(0, 1000) },
  });
}

// ─── Waking the loops in this process ─────────────────────────────────────────
// Purely for latency: without it a job waits for the next poll. Work queued by
// another process is found by polling either way.
const wakers = new Set<() => void>();
export function onWake(fn: () => void): () => void {
  wakers.add(fn);
  return () => wakers.delete(fn);
}
export function wakeJobs(): void {
  for (const fn of wakers) fn();
}
