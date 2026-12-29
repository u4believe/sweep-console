// Is anyone collecting payments?
//
// With settlement in its own service, that service being down is silent: the
// API keeps answering, charges are accepted, and nothing is collected. The other
// services notice the queue is not moving and say so.

import { prisma } from "../prisma";
import { sendEmail } from "../email";
import { adminNotificationRecipients } from "../portal/admin";
import { jobNetwork } from "./queue";

const LATE_MS = 5 * 60_000;
const REMIND_MS = 60 * 60_000;
let toldAt = 0;

export async function checkSettlementIsRunning(now = new Date()): Promise<number> {
  try {
    const late = new Date(now.getTime() - LATE_MS);
    const stuck = await prisma.job.count({
      where: {
        queue: "settlement",
        network: jobNetwork(),
        OR: [
          { status: "queued", runAt: { lt: late } },
          { status: "running", lockedUntil: { lt: late } },
        ],
      },
    });
    if (stuck === 0) {
      if (toldAt) console.log("[settlement-watch] the queue is moving again");
      toldAt = 0;
      return 0;
    }
    console.error(`[settlement-watch] ${stuck} payment job(s) more than 5 minutes late. Is the settlement service running?`);
    if (now.getTime() - toldAt < REMIND_MS) return stuck;
    toldAt = now.getTime();
    const to = adminNotificationRecipients();
    if (to.length === 0) return stuck;
    const text =
      `${stuck} payment job(s) on ${jobNetwork()} have been waiting more than 5 minutes, so charges are not being ` +
      `collected. Check that the settlement service is running and that its JOB_QUEUES includes settlement. ` +
      `Nothing is lost: waiting payments are collected once it is back.`;
    await sendEmail({ to: to.join(","), subject: "Sweep: payments are waiting", text, html: `<p>${text}</p>` });
    return stuck;
  } catch (e) {
    console.error("[settlement-watch] could not check:", e instanceof Error ? e.message.split("\n")[0] : e);
    return -1;
  }
}
