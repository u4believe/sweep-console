// The events service: webhooks and emails, and nothing else.
//   pnpm --filter @sweep/api events:start   (on Railway: SERVICE=events)
//
// Its own process because it spends its time on other people's servers. A
// merchant's slow endpoint or an email outage should not share a process with
// the dashboard, or with anything that can move money. It needs no signing key
// and starts no renewal schedule.
import "dotenv/config";
import { startJobWorker } from "./lib/jobs/worker";
import { heldKeyVariables } from "./lib/chain/signers";
import { prisma } from "./lib/prisma";
import { appOrigin } from "./lib/app-url";

console.log(`[events] Starting Sweep Console events service (node ${process.version}, links=${appOrigin()})...`);

const held = heldKeyVariables();
if (held.length > 0) console.error(`[events] this service never signs. Remove: ${held.join(", ")}`);
if (!process.env.RESEND_API_KEY && !process.env.BREVO_API_KEY && !process.env.SMTP_HOST) {
  console.error("[events] no email provider is set (RESEND_API_KEY or BREVO_API_KEY). Emails will wait, then fail.");
}

const stopJobs = startJobWorker(["events"]);
let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    console.log(`[events] ${signal}`);
    void stopJobs(20_000)
      .then(() => prisma.$disconnect())
      .catch(() => undefined)
      .finally(() => process.exit(0));
  });
}
