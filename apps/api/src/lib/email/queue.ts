import { randomUUID } from "crypto";
import { prisma } from "../prisma";
import { enqueue, wakeJobs, type JobWriter } from "../jobs/queue";
import type { SendOptions } from "../email";

/**
 * Send an email nobody is waiting on. The events service sends it, and tries
 * again if the provider is down; sent directly, a restart or an outage lost it.
 *
 * Never for codes, reset links or anything else that lets someone in: the
 * message waits in the database, and the person is waiting on the page.
 */
export async function queueEmail(opts: SendOptions, db: JobWriter = prisma): Promise<void> {
  await enqueue(db, "email.send", opts, `email.send:${randomUUID()}`);
  if (db === prisma) wakeJobs();
}
