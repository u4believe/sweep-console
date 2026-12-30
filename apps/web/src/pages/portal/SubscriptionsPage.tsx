import { useState } from "react";
import { PageHeader } from "@/components/portal/PageHeader";
import {
  EmptyNote,
  ErrorNote,
  FilterTabs,
  Mono,
  Pager,
  Section,
  StatusTag,
  TableSkeleton,
  shortAddress,
} from "@/components/portal/primitives";
import { usePagedList } from "@/lib/usePagedList";

interface Subscription {
  id: string;
  externalRef: string;
  email: string | null;
  planName: string;
  status: string;
  currentPeriodEnd: string;
  walletAddress: string;
  isTestMode: boolean;
  price: number;
  /// Their signed cap no longer covers the price — nothing is collected until
  /// they approve the new amount, and no payment "fails" while that is true.
  needsReauthorization: boolean;
}

type Filter = "all" | "active" | "trialing" | "past_due" | "cancelled";

const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "trialing", label: "Trialing" },
  { id: "past_due", label: "Past due" },
  { id: "cancelled", label: "Cancelled" },
];

export function SubscriptionsPage() {
  const [filter, setFilter] = useState<Filter>("all");
  // The API filters and counts: this page only ever holds part of the list.
  const list = usePagedList<Subscription, { counts: Record<string, number> }>(
    filter === "all" ? "/portal/subscriptions" : `/portal/subscriptions?status=${filter}`,
    "Failed to load subscriptions"
  );
  const { rows: subs, error } = list;
  const counts = list.summary?.counts;

  return (
    <>
      <PageHeader kicker="Customers" title="Subscriptions" />

      {error ? (
        <ErrorNote>{error}</ErrorNote>
      ) : (
        <>
          <FilterTabs
            tabs={FILTERS.map((f) => ({ ...f, count: counts ? counts[f.id] ?? 0 : undefined }))}
            active={filter}
            onSelect={setFilter}
          />

          <Section bordered={false}>
            {subs === null ? (
              <TableSkeleton cols={6} />
            ) : subs.length === 0 ? (
              <EmptyNote
                title={filter === "all" ? "No subscriptions yet." : `No ${FILTERS.find((f) => f.id === filter)?.label.toLowerCase()} subscriptions.`}
                hint={filter === "all" ? "Subscribers appear here once they complete checkout." : undefined}
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Subscriber</th>
                      <th>Plan</th>
                      <th>Status</th>
                      <th>Renews</th>
                      <th>Wallet</th>
                      <th>ID</th>
                    </tr>
                  </thead>
                  <tbody>
                    {subs.map((sub) => (
                      <tr key={sub.id}>
                        <td>
                          <p className="m-0">{sub.email ?? "—"}</p>
                          <Mono size={11}>
                            <span style={{ color: "var(--color-neutral-600)" }}>{sub.externalRef}</span>
                          </Mono>
                        </td>
                        <td>{sub.planName}</td>
                        <td>
                          <StatusTag status={sub.status} />
                          {sub.needsReauthorization && (
                            <p className="m-0 mt-1" style={{ fontSize: 11, color: "var(--color-accent-700)" }}>
                              awaiting re-authorization
                            </p>
                          )}
                        </td>
                        <td style={{ color: "var(--color-neutral-700)" }}>
                          {new Date(sub.currentPeriodEnd).toLocaleDateString()}
                        </td>
                        <td style={{ color: "var(--color-neutral-700)" }}>
                          <Mono>{shortAddress(sub.walletAddress)}</Mono>
                        </td>
                        <td style={{ color: "var(--color-neutral-700)" }}>
                          <Mono>{sub.id}</Mono>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <Pager {...list.pager} />
          </Section>
        </>
      )}
    </>
  );
}
