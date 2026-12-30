import type { Request } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";

/** What portalScope(req) returns: every query here must carry both halves. */
interface Scope {
  merchantId: string;
  isTestMode: boolean;
}

/**
 * Totals are returned per quarter hour and the browser adds them into days.
 *
 * A day starts at the merchant's own midnight, which only their browser knows,
 * and every time zone is a whole number of quarter hours from UTC. So any day
 * is exact without the server being told a time zone.
 */
const quarterHour = (column: Prisma.Sql) =>
  Prisma.sql`to_timestamp(floor(extract(epoch from ${column}) / 900) * 900)`;

/** Settled money over the last 31 days: every payment counted, however many. */
export async function settledTotals(scope: Scope, source: "hosted" | "rail") {
  const from =
    source === "rail"
      ? Prisma.sql`charges WHERE true`
      : Prisma.sql`payments WHERE type <> 'refund'`;
  const rows = await prisma.$queryRaw<{ at: Date; amount: bigint }[]>`
    SELECT ${quarterHour(Prisma.sql`"createdAt"`)} AS at, sum(amount)::bigint AS amount
    FROM ${from}
      AND "merchantId" = ${scope.merchantId} AND "isTestMode" = ${scope.isTestMode}
      AND status = 'succeeded'
      AND "createdAt" >= (now() AT TIME ZONE 'UTC') - interval '31 days'
    GROUP BY 1 ORDER BY 1`;
  return rows.map((r) => ({ createdAt: r.at.toISOString(), amount: Number(r.amount) }));
}

/**
 * Renewals due from the earliest one onwards, for just over a day: enough for
 * the browser to count the first local day, 25-hour ones included.
 */
export async function nextRenewals(scope: Scope) {
  const rows = await prisma.$queryRaw<{ at: Date; count: number }[]>`
    WITH due AS (
      SELECT "currentPeriodEnd" AS ends FROM subscriptions
      WHERE "merchantId" = ${scope.merchantId} AND "isTestMode" = ${scope.isTestMode}
        AND status IN ('active', 'trialing')
    )
    SELECT ${quarterHour(Prisma.sql`ends`)} AS at, count(*)::int AS count FROM due
    WHERE ends < (SELECT min(ends) FROM due) + interval '25 hours'
    GROUP BY 1 ORDER BY 1`;
  return rows.map((r) => ({ at: r.at.toISOString(), count: r.count }));
}

/** `?limit=`, or the default when it is missing or not a number. */
export function pageSize(req: Request, fallback: number, max: number): number {
  const n = Number(req.query.limit);
  return req.query.limit !== undefined && Number.isFinite(n)
    ? Math.min(Math.max(Math.trunc(n), 1), max)
    : fallback;
}

/** Newest first. The id settles ties, so no row lands on two pages or none. */
export const NEWEST_FIRST = [{ createdAt: "desc" as const }, { id: "desc" as const }];

/** Where `?page=` starts, never past the last page: rows can go between clicks. */
export function pageOf(req: Request, take: number, total: number) {
  const pages = Math.max(Math.ceil(total / take), 1);
  const asked = Math.trunc(Number(req.query.page));
  const page = Math.min(Math.max(Number.isFinite(asked) ? asked : 1, 1), pages);
  return { page, pages, skip: (page - 1) * take };
}
