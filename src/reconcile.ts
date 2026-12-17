/** Compare a provider's settlement report with our payouts and list every difference. */
import { LedgerError } from "./errors.js";
import type { Ledger } from "./ledger.js";
import { format, toMinor } from "./money.js";

export interface ReportLine {
  payout_id: string;
  amount: string;
  currency: string;
  status: "paid" | "failed" | "returned";
}

export interface Difference {
  payout_id: string;
  kind: "unknown_to_us" | "missing_from_report" | "amount_mismatch" | "status_mismatch" | "duplicate_in_report";
  ours?: string;
  theirs?: string;
}

export async function reconcile(ledger: Ledger, rail: string, report: ReportLine[], since = new Date(0)):
  Promise<{ matched: number; differences: Difference[] }> {
  const { rows } = await ledger.db.query<{ id: string; amount: string; currency: string; status: string }>(
    "SELECT id, amount, currency, status FROM payouts WHERE rail = $1 AND created_at >= $2", [rail, since.toISOString()]);
  const ours = new Map(rows.map((r) => [r.id, r]));
  const seen = new Set<string>();
  const differences: Difference[] = [];
  let matched = 0;
  const money = (minor: string, currency: string) => `${format(BigInt(minor), currency)} ${currency}`;
  for (const line of report) {
    if (!line || typeof line.payout_id !== "string") throw new LedgerError("Every report line needs a payout_id");
    const id = line.payout_id;
    if (seen.has(id)) {
      differences.push({ payout_id: id, kind: "duplicate_in_report", theirs: `${line.amount} ${line.currency}` });
      continue;
    }
    seen.add(id);
    const row = ours.get(id);
    if (!row) differences.push({ payout_id: id, kind: "unknown_to_us", theirs: `${line.amount} ${line.currency}` });
    else if (line.currency !== row.currency || toMinor(line.amount, row.currency) !== BigInt(row.amount)) {
      differences.push({ payout_id: id, kind: "amount_mismatch", ours: money(row.amount, row.currency), theirs: `${line.amount} ${line.currency}` });
    } else if (line.status !== row.status) {
      differences.push({ payout_id: id, kind: "status_mismatch", ours: row.status, theirs: line.status });
    } else matched += 1;
  }
  for (const row of ours.values()) {
    if (row.status === "paid" && !seen.has(row.id)) {
      differences.push({ payout_id: row.id, kind: "missing_from_report", ours: money(row.amount, row.currency) });
    }
  }
  return { matched, differences };
}
