// Is anyone working the other queue?
//
// With payments and events each in their own service, one of them being down is
// silent: the API keeps answering, charges are accepted, and nothing is
// collected, or nobody is told. Each service watches the queue it does not work.

import { prisma } from "../prisma";
import { sendEmail } from "../email";
import { adminNotificationRecipients } from "../portal/admin";
import { MAX_ATTEMPTS } from "../webhooks/delivery";
import { isMainnet } from "../gateway/chains";
import { jobNetwork, type JobQueue } from "./queue";

const LATE_MS = 5 * 60_000;
const REMIND_MS = 60 * 60_000;
const toldAt: Record<JobQueue, number> = { settlement: 0, events: 0 };

const SAYS: Record<JobQueue, { what: string; effect: string; fix: string }> = {
  settlement: {
    what: "payment job(s)",
    effect: "charges are not being collected",
    fix: "Check that the settlement service is running and that its JOB_QUEUES includes settlement. " +
      "Nothing is lost: waiting payments are collected once it is back.",
  },
  events: {
    what: "webhook(s) and email(s)",
    effect: "merchants and customers are not being told about payments",
    fix: "Check that the events service is running (SERVICE=events). " +
      "Payments are not affected, and what is waiting is sent once it is back.",
  },
};

async function countLate(queue: JobQueue, late: Date): Promise<number> {
  const jobs = await prisma.job.count({
    where: {
      queue,
      network: jobNetwork(),
      OR: [
        { status: "queued", runAt: { lt: late } },
        { status: "running", lockedUntil: { lt: late } },
      ],
    },
  });
  if (queue !== "events") return jobs;
  // Deliveries are a queue of their own. One in hand has its time pushed out, so
  // a time this far past means nobody took it.
  const deliveries = await prisma.webhookDelivery.count({
    where: {
      status: { in: ["pending", "failed"] },
      attempts: { lt: MAX_ATTEMPTS },
      nextRetryAt: { lt: late },
      endpoint: { isTestMode: !isMainnet(), isActive: true },
    },
  });
  return jobs + deliveries;
}

/** How much is stuck; -1 when it could not be checked. */
export async function checkQueueIsMoving(queue: JobQueue, now = new Date()): Promise<number> {
  try {
    const stuck = await countLate(queue, new Date(now.getTime() - LATE_MS));
    if (stuck === 0) {
      if (toldAt[queue]) console.log(`[${queue}-watch] the queue is moving again`);
      toldAt[queue] = 0;
      return 0;
    }
    const { what, effect, fix } = SAYS[queue];
    console.error(`[${queue}-watch] ${stuck} ${what} more than 5 minutes late. Is the ${queue} service running?`);
    if (now.getTime() - toldAt[queue] < REMIND_MS) return stuck;
    toldAt[queue] = now.getTime();
    const to = adminNotificationRecipients();
    if (to.length === 0) return stuck;
    const text = `${stuck} ${what} on ${jobNetwork()} have been waiting more than 5 minutes, so ${effect}. ${fix}`;
    // Sent from here, not queued: the queue may be what is stuck.
    await sendEmail({
      to: to.join(","),
      subject: queue === "settlement" ? "Sweep: payments are waiting" : "Sweep: webhooks and emails are waiting",
      text,
      html: `<p>${text}</p>`,
    });
    return stuck;
  } catch (e) {
    console.error(`[${queue}-watch] could not check:`, e instanceof Error ? e.message.split("\n")[0] : e);
    return -1;
  }
}
