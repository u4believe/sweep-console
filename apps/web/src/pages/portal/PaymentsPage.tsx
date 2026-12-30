import { useState } from "react";
import { Link } from "react-router-dom";
import { PageHeader } from "@/components/portal/PageHeader";
import {
  EmptyNote,
  ErrorNote,
  KpiBand,
  Mono,
  Pager,
  Section,
  StatusTag,
  TableSkeleton,
} from "@/components/portal/primitives";
import { usePagedList } from "@/lib/usePagedList";

interface Payment {
  id: string;
  amount: number;
  currency: string;
  status: string;
  type: string;
  planName: string | null;
  txHash: string | null;
  createdAt: string;
}

/** Figures for every payment, not only the rows loaded so far. */
interface Totals {
  settled: number;
  renewals: number;
  initial: number;
  failed: number;
}

const TYPE_LABELS: Record<string, string> = {
  initial: "Initial", renewal: "Renewal",
};

/// Shows the hash truncated (a full one blows out the column) but copies the
/// whole thing — a partial hash is useless for looking a tx up on an explorer.
function TxHash({ hash }: { hash: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title={hash}
      aria-label={copied ? "Transaction hash copied" : `Copy transaction hash ${hash}`}
      onClick={() => {
        void navigator.clipboard.writeText(hash);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }}
      className="btn btn-ghost"
      style={{ fontSize: 12, fontFamily: "ui-monospace, Menlo, monospace", padding: "2px 4px" }}
    >
      {copied ? "Copied" : `${hash.slice(0, 8)}…`}
    </button>
  );
}

export function PaymentsPage() {
  const list = usePagedList<Payment, { totals: Totals }>("/portal/payments", "Failed to load payments");
  const { rows: payments, error } = list;
  const totals = list.summary?.totals;
  const kpis = totals
    ? [
        { label: "Settled total", value: (totals.settled / 1_000_000).toFixed(2), unit: "USDC" },
        { label: "Renewals", value: String(totals.renewals) },
        { label: "Failed", value: String(totals.failed), accent: totals.failed > 0 },
        { label: "First charges", value: String(totals.initial) },
      ]
    : [];

  return (
    <>
      <PageHeader kicker="Revenue" title="Subscription payments" />

      {error ? (
        <ErrorNote>{error}</ErrorNote>
      ) : (
        <>
          <KpiBand items={kpis} loading={!totals} size={34} />

          {/* This ledger is Payment rows: subscriptions Sweep bills on a schedule.
              A rail charge is a Charge and is deliberately not merged in — see the
              dashboard note. Without this line the absence reads as missing money. */}
          <div style={{ padding: "14px 32px 0" }}>
            <p className="m-0" style={{ fontSize: 12, color: "var(--color-neutral-600)" }}>
              Payments Sweep collected on a subscription schedule. Charges your own app made through the{" "}
              <Link to="/rail" style={{ color: "var(--color-accent)" }}>payment rail</Link> are listed separately and
              are not included here.
            </p>
          </div>

          <Section bordered={false}>
            {payments === null ? (
              <TableSkeleton cols={6} />
            ) : payments.length === 0 ? (
              <EmptyNote
                title="No payments yet."
                hint="Payments appear here after subscribers complete checkout. Rail charges are listed under Payment rail."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Amount</th>
                      <th>Type</th>
                      <th>Status</th>
                      <th>Plan</th>
                      <th>Date</th>
                      <th>Tx</th>
                    </tr>
                  </thead>
                  <tbody>
                    {payments.map((payment) => (
                      <tr key={payment.id}>
                        <td style={{ fontFamily: "var(--font-heading)", fontWeight: 700 }}>
                          {(payment.amount / 1_000_000).toFixed(2)}{" "}
                          <span style={{ fontSize: 11, fontWeight: 500, color: "var(--color-neutral-600)" }}>
                            {payment.currency}
                          </span>
                        </td>
                        <td>{TYPE_LABELS[payment.type] ?? payment.type}</td>
                        <td><StatusTag status={payment.status} /></td>
                        <td>{payment.planName ?? "—"}</td>
                        <td style={{ color: "var(--color-neutral-700)" }}>
                          {new Date(payment.createdAt).toLocaleDateString()}
                        </td>
                        <td style={{ color: "var(--color-neutral-700)" }}>
                          {payment.txHash ? <TxHash hash={payment.txHash} /> : <Mono>—</Mono>}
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
