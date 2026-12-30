import { createHash } from "node:crypto";
import { MemoryStore, type ClientRateLimitInfo, type Options, type Store } from "express-rate-limit";
import { prisma } from "../lib/prisma";
import { isMainnet } from "../lib/gateway/chains";

/** A limiter must not become the slow part of a request, or the part that fails it. */
const ANSWER_MS = 1_500;

/**
 * Request counts kept in Postgres, so every copy of the API adds to one total.
 *
 * Counted in memory, each copy has its own total and a caller gets the limit
 * once per copy, which for guesses at a password or a code is the limit.
 *
 * If the database does not answer, this copy counts by itself until it does:
 * looser than intended, but never unlimited, and never the reason a request
 * fails. Only a hash of the address or key is stored.
 */
export class SharedStore implements Store {
  readonly localKeys = false;
  private windowMs = 60_000;
  private readonly fallback = new MemoryStore();
  private warnedAt = 0;

  constructor(readonly prefix: string, private readonly db: Pick<typeof prisma, "$queryRaw" | "$executeRaw"> = prisma) {}

  init(options: Options): void {
    this.windowMs = options.windowMs;
    this.fallback.init(options);
  }

  /** Sandbox and Live share a database, so the network is part of the key. */
  private id(key: string): string {
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
    return `${isMainnet() ? "live" : "test"}:${this.prefix}:${hash}`;
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    const id = this.id(key);
    try {
      // One statement, on the database's clock: copies cannot lose each other's
      // counts, or disagree about when the window ends.
      const rows = await this.inTime(this.db.$queryRaw<{ hits: number; resetAt: Date }[]>`
        INSERT INTO "rate_limits" AS r ("id", "hits", "resetAt")
        VALUES (${id}, 1, (now() AT TIME ZONE 'UTC') + ${this.windowMs}::int * interval '1 millisecond')
        ON CONFLICT ("id") DO UPDATE SET
          "hits" = CASE WHEN r."resetAt" <= (now() AT TIME ZONE 'UTC') THEN 1 ELSE r."hits" + 1 END,
          "resetAt" = CASE WHEN r."resetAt" <= (now() AT TIME ZONE 'UTC') THEN EXCLUDED."resetAt" ELSE r."resetAt" END
        RETURNING "hits", "resetAt"`);
      if (Math.random() < 0.01) void this.sweep();
      return { totalHits: rows[0]!.hits, resetTime: rows[0]!.resetAt };
    } catch (e) {
      this.warn(e);
      return this.fallback.increment(key);
    }
  }

  async decrement(key: string): Promise<void> {
    await this.fallback.decrement(key);
    await this.db.$executeRaw`
      UPDATE "rate_limits" SET "hits" = GREATEST("hits" - 1, 0) WHERE "id" = ${this.id(key)}`.catch((e) => this.warn(e));
  }

  async resetKey(key: string): Promise<void> {
    await this.fallback.resetKey(key);
    await this.db.$executeRaw`DELETE FROM "rate_limits" WHERE "id" = ${this.id(key)}`.catch((e) => this.warn(e));
  }

  /** Finished windows, a few at a time. SKIP LOCKED so two copies never wait on each other. */
  async sweep(): Promise<void> {
    await this.db.$executeRaw`
      DELETE FROM "rate_limits" WHERE "id" IN (
        SELECT "id" FROM "rate_limits" WHERE "resetAt" < (now() AT TIME ZONE 'UTC') - interval '1 minute'
        LIMIT 500 FOR UPDATE SKIP LOCKED)`.catch((e) => this.warn(e));
  }

  private async inTime<T>(work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer in ${ANSWER_MS} ms`)), ANSWER_MS);
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private warn(e: unknown): void {
    if (Date.now() - this.warnedAt < 60_000) return;
    this.warnedAt = Date.now();
    console.warn(`[rate-limit] counting in this copy only: ${e instanceof Error ? e.message.trim().split("\n").pop() : e}`);
  }
}

/**
 * Shared on Live, which can run several copies; in memory everywhere else.
 * RATE_LIMIT_SHARED=true|false overrides.
 */
export function limitsAreShared(): boolean {
  const set = process.env.RATE_LIMIT_SHARED;
  return set ? set === "true" : isMainnet();
}

export const storeFor = (prefix: string): { store?: Store } => (limitsAreShared() ? { store: new SharedStore(prefix) } : {});
