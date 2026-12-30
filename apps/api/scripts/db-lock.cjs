// Run db-push.sh while holding a database lock, so services building at the
// same moment update the schema one after another instead of at once.
//
// The lock only orders them. If it cannot be had, the push runs anyway:
// db-push.sh still copes with losing a race, as it did before this existed.
const { spawn } = require("node:child_process");

const LOCK = 7_302_026;
const WAIT_MS = 3 * 60_000;
const HOLD_MS = 10 * 60_000;

const push = () =>
  new Promise((resolve) => {
    const child = spawn("sh", ["scripts/db-push.sh"], { stdio: "inherit", env: { ...process.env, DB_PUSH_LOCKED: "1" } });
    child.on("error", (e) => { console.error(`[db:push] ${e.message}`); resolve(1); });
    child.on("exit", (code) => resolve(code ?? 1));
  });

async function main() {
  let started;
  const run = () => (started ??= push());
  try {
    const { PrismaClient } = require("@prisma/client");
    const db = new PrismaClient({ datasources: { db: { url: process.env.DIRECT_URL || process.env.DATABASE_URL } } });
    // Held by a transaction, not a session: a pooled connection can hand a
    // session's lock to someone else.
    await db.$transaction(async (tx) => {
      const until = Date.now() + WAIT_MS;
      for (let said = false; ; said = true) {
        const [{ got }] = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(${LOCK}::bigint) AS got`;
        if (got) break;
        if (Date.now() > until) throw new Error("another service held the lock too long");
        if (!said) console.log("[db:push] another service is updating the database; waiting for it");
        await new Promise((r) => setTimeout(r, 1_000));
      }
      await run();
    }, { maxWait: 20_000, timeout: HOLD_MS });
    void db.$disconnect().catch(() => {});
  } catch (e) {
    console.warn(`[db:push] lock: ${String(e && e.message).trim().split("\n").pop()}${started ? "" : "; continuing without it"}`);
  }
  process.exit(await run());
}
main();
