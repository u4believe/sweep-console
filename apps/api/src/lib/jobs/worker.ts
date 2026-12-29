// Runs queued work. Any number of processes may run it at once.

import { IS_DEV } from "../env";
import { deliverDueWebhooks } from "../webhooks/delivery";
import { JOB_HANDLERS } from "./handlers";
import {
  buryJob, claimJobs, deferJob, finishJob, jobNetwork, LEASE_MS, onWake, renewLease,
  type ClaimedJob, type JobQueue,
} from "./queue";
import { RetryLater } from "./retry";
import { checkQueueIsMoving } from "./watch";

/// Settlement is polled more often: payers wait on some of its work.
const IDLE_MS: Record<JobQueue, number> = { settlement: 1_000, events: 3_000 };
const CONCURRENCY: Record<JobQueue, number> = { settlement: 3, events: 5 };

/**
 * Which queues this process works, from JOB_QUEUES: "settlement,events", "all"
 * or "none".
 *
 * Unset, the API takes both, so a deployment that sets nothing keeps
 * collecting. Except in development, where the default is none: a laptop's
 * .env often points at a shared database, and it must not start working
 * through what it finds there.
 */
export function queuesFor(role: "api" | "worker"): JobQueue[] {
  const raw = process.env.JOB_QUEUES?.trim().toLowerCase();
  if (raw === undefined || raw === "") return role === "api" && !IS_DEV ? ["settlement", "events"] : [];
  if (raw === "none") return [];
  if (raw === "all") return ["settlement", "events"];
  const known = raw.split(",").map((q) => q.trim()).filter((q): q is JobQueue => q === "settlement" || q === "events");
  if (known.length === 0) throw new Error(`JOB_QUEUES="${raw}" names no queue. Use settlement, events, all or none.`);
  return [...new Set(known)];
}

/** Run one claimed job and record how it went. Never throws. */
export async function runJob(job: ClaimedJob): Promise<void> {
  const beat = setInterval(() => void renewLease(job.id).catch(() => undefined), LEASE_MS / 5);
  beat.unref();
  try {
    const handler = JOB_HANDLERS[job.kind] as ((payload: unknown) => Promise<unknown>) | undefined;
    if (!handler) throw new Error(`no handler for ${job.kind}`);
    await finishJob(job.id, await handler(job.payload), job.kind === "email.send");
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    try {
      if (e instanceof RetryLater) {
        await deferJob(job.id, e.delayMs, why, false);
      } else if (job.attempts >= job.maxAttempts) {
        console.error(`[jobs] DEAD ${job.kind} ${job.id} after ${job.attempts} attempts, needs a person:`, e);
        await buryJob(job.id, why);
      } else {
        // 5s, 10s, 20s … at most 10 minutes.
        const delay = Math.min(5_000 * 2 ** (job.attempts - 1), 10 * 60_000);
        console.error(`[jobs] ${job.kind} ${job.id} failed (attempt ${job.attempts}), again in ${delay / 1000}s:`, e);
        await deferJob(job.id, delay, why, true);
      }
    } catch (dbError) {
      // The lease lapses and another claim picks it up.
      console.error(`[jobs] could not record the outcome of ${job.kind} ${job.id}:`, dbError);
    }
  } finally {
    clearInterval(beat);
  }
}

/** Start working `queues`. The returned function stops and waits for what is running. */
export function startJobWorker(queues: JobQueue[]): (graceMs: number) => Promise<void> {
  if (queues.length === 0) {
    console.warn("[jobs] this process works no queues; another one must, or charges and webhooks will wait");
    return async () => undefined;
  }
  console.log(`[jobs] working ${queues.join(" + ")} on ${jobNetwork()}`);

  let stopping = false;
  const running = new Set<Promise<void>>();
  const stops: Array<() => void> = [];

  const loop = (take: (free: number) => Promise<Array<Promise<void>>>, slots: number, idleMs: number) => {
    let mineRunning = 0;
    let polling = false;
    let again = false;
    const poll = async () => {
      if (stopping) return;
      if (polling) {
        again = true;
        return;
      }
      polling = true;
      try {
        do {
          again = false;
          const free = slots - mineRunning;
          if (free <= 0) break;
          const started = await take(free);
          for (const p of started) {
            mineRunning++;
            const tracked = p.finally(() => {
              mineRunning--;
              running.delete(tracked);
              void poll(); // a slot is free
            });
            running.add(tracked);
          }
        } while (again && !stopping);
      } catch (e) {
        console.error("[jobs] poll failed:", e instanceof Error ? e.message.split("\n")[0] : e);
      } finally {
        polling = false;
      }
    };
    const timer = setInterval(() => void poll(), idleMs);
    const off = onWake(() => void poll());
    stops.push(() => {
      clearInterval(timer);
      off();
    });
    void poll();
  };

  for (const queue of queues) {
    loop(async (free) => (await claimJobs(queue, free)).map(runJob), CONCURRENCY[queue], IDLE_MS[queue]);
  }
  // Webhook deliveries are their own queue: the delivery row is the job.
  if (queues.includes("events")) loop((free) => deliverDueWebhooks(free), 10, IDLE_MS.events);

  // Each service keeps an eye on the queue it does not work.
  for (const other of (["settlement", "events"] as const).filter((q) => !queues.includes(q))) {
    const watch = setInterval(() => void checkQueueIsMoving(other), 60_000);
    stops.push(() => clearInterval(watch));
  }

  return async (graceMs) => {
    stopping = true;
    for (const stop of stops) stop();
    if (running.size === 0) return;
    console.log(`[jobs] finishing ${running.size} running job(s)`);
    // Whatever does not finish in time is picked up again once its lease ends.
    await Promise.race([Promise.allSettled([...running]), new Promise((r) => setTimeout(r, graceMs))]);
  };
}
