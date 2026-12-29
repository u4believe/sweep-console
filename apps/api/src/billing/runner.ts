// Standalone billing-worker entrypoint. Run as its own process / Railway service:
//   pnpm --filter @sweep/api billing:start   (prod: node dist/billing/runner.js)
//   pnpm --filter @sweep/api billing:run      (dev: tsx)
// For a single-service deploy, set BILLING_IN_PROCESS=true instead and the API
// process starts the same engine — don't run both, or the crons double up.
import "dotenv/config";
import { startBillingEngine } from "./scheduler";
import { queuesFor, startJobWorker } from "../lib/jobs/worker";
import { logSignerSetup } from "../lib/chain/signers";
import { logGasTopUpStatus } from "../lib/gas-topup";

console.log(`[billing-runner] Starting Sweep Console billing engine (standalone, node ${process.version})...`);
startBillingEngine();

// Set JOB_QUEUES on this service to have it collect charges and send webhooks
// as well (or instead of the API). It takes none by default.
const queues = queuesFor("worker");
// Always a signer: the renewal pass runs here whatever queues it works.
logSignerSetup(true);
if (queues.includes("settlement")) void logGasTopUpStatus(true);
const stopJobs = startJobWorker(queues);
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    console.log(`[billing-runner] ${signal}`);
    void stopJobs(20_000).finally(() => process.exit(0));
  });
}
