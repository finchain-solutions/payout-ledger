/**
 * Payouts: reserve the money first, send it once, and never guess when the provider does not answer.
 *
 *   created -> submitted -> paid -> returned
 *                        -> failed (the reservation is released)
 *
 * A timeout leaves the payout `submitted`. recover() asks the same rail what happened; it resubmits to the
 * same rail with the same id only if the provider says it never received it. Another rail is tried only
 * after a definite rejection, so one payout can never be paid twice.
 */
import { randomUUID } from "node:crypto";
import type { Queryable } from "./db.js";
import { Conflict, LedgerError, NotFound } from "./errors.js";
import type { Flows } from "./flows.js";
import { hash, type Ledger } from "./ledger.js";
import { format, toMinor } from "./money.js";
import { eligibleRails, validateDestination, type Destination, type Rail, type RailResult } from "./rails.js";

export type PayoutStatus = "created" | "submitted" | "paid" | "failed" | "returned";

export interface PayoutRequest {
  idempotencyKey: string;
  account: string; // e.g. "seller:acme"
  currency: string;
  amount: string;
  destination: Destination;
}

interface Row {
  id: string;
  request_hash: string;
  account_id: string;
  amount: string;
  currency: string;
  destination: Destination;
  status: PayoutStatus;
  rail: string | null;
  provider_ref: string | null;
  transfer_id: string;
  tried_rails: string[];
  failure: string | null;
}

export type Payout = Omit<Row, "request_hash" | "destination">;

export class Payouts {
  constructor(private readonly ledger: Ledger, private readonly flows: Flows, readonly rails: Rail[],
    private readonly settlementAccount = "cash:settlement") {}

  /** Reserve the funds and record the payout atomically, then send it. */
  async request(r: PayoutRequest): Promise<Payout> {
    if (!r.idempotencyKey) throw new LedgerError("idempotencyKey is required");
    validateDestination(r.destination);
    const amount = toMinor(r.amount, r.currency);
    if (amount <= 0n) throw new LedgerError("Amount must be positive");
    const source = this.flows.account(r.account, r.currency);
    if (source.type !== "liability") throw new LedgerError("Payouts are made from accounts the platform owes money on");
    if (eligibleRails(this.rails, amount, r.currency, r.destination).length === 0) {
      throw new LedgerError("No rail can pay this amount and currency to this destination");
    }
    const requestHash = hash({ account: r.account, currency: r.currency, amount, destination: r.destination });
    const existing = await this.byKey(r.idempotencyKey);
    if (existing) return this.replay(existing, requestHash);

    let id: string;
    try {
      id = await this.ledger.db.tx(async (q) => {
        const payoutId = `po_${randomUUID()}`;
        const transfer = await this.ledger.transferIn(q, {
          idempotencyKey: `payout:${r.idempotencyKey}`,
          flow: "payout",
          pending: true,
          metadata: { payout: payoutId },
          lines: [
            { ...source, direction: "debit", amount },
            { ...this.flows.account(this.settlementAccount, r.currency), direction: "credit", amount },
          ],
        });
        await q.query(
          `INSERT INTO payouts (id, idempotency_key, request_hash, account_id, amount, currency, destination, status, transfer_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'created',$8)`,
          [payoutId, r.idempotencyKey, requestHash, `${r.account}/${r.currency}`, amount.toString(), r.currency,
            JSON.stringify(r.destination), transfer.id]);
        return payoutId;
      });
    } catch (error) {
      // A concurrent request with the same key may have won the race.
      const winner = await this.byKey(r.idempotencyKey);
      if (winner) return this.replay(winner, requestHash);
      throw error;
    }
    return this.dispatch(id);
  }

  /** Send a `created` payout on the cheapest rail not yet tried. Only one caller can claim it. */
  async dispatch(id: string): Promise<Payout> {
    const row = await this.row(id);
    if (row.status !== "created") return this.view(row);
    const rail = eligibleRails(this.rails, BigInt(row.amount), row.currency, row.destination)
      .find((r) => !row.tried_rails.includes(r.name));
    if (!rail) return this.fail(id, row.failure ?? "no eligible rail left");
    const claimed = await this.ledger.db.query(
      `UPDATE payouts SET status = 'submitted', rail = $2, updated_at = now()
       WHERE id = $1 AND status = 'created' RETURNING id`, [id, rail.name]);
    if (claimed.rows.length === 0) return this.view(await this.row(id));
    return this.send(await this.row(id), rail);
  }

  private async send(row: Row, rail: Rail): Promise<Payout> {
    let result: RailResult;
    try {
      result = await rail.submit({ id: row.id, amount: BigInt(row.amount), currency: row.currency, destination: row.destination });
    } catch (error) {
      await this.ledger.db.query("UPDATE payouts SET failure = $2, updated_at = now() WHERE id = $1 AND status = 'submitted'",
        [row.id, `unknown outcome: ${(error as Error).message}`]);
      return this.view(await this.row(row.id));
    }
    return this.apply(rail.name, row.id, result);
  }

  /** Apply what a rail says (submit response, webhook or status poll). Safe to repeat and to reorder. */
  async apply(railName: string, id: string, result: RailResult): Promise<Payout> {
    const next = await this.ledger.db.tx(async (q) => {
      const row = await this.row(id, q, true);
      // Ignore news from a rail this payout is no longer on, and anything after a final failure.
      if (row.rail !== railName || row.status === "failed" || row.status === "returned") return "done";

      if (row.status === "paid") {
        if (result.state === "rejected") await this.reverse(q, row, result.reason ?? "returned by the bank");
        return "done";
      }
      if (row.status !== "submitted") return "done";
      if (result.state === "paid") {
        await this.ledger.resolve(q, row.transfer_id, "posted");
        await this.set(q, id, "paid", result.ref ?? row.provider_ref, null);
      } else if (result.state === "accepted") {
        await this.set(q, id, "submitted", result.ref ?? row.provider_ref, null);
      } else if (result.state === "rejected") {
        await q.query(
          `UPDATE payouts SET status = 'created', tried_rails = $2, failure = $3, rail = NULL, provider_ref = NULL,
             updated_at = now() WHERE id = $1`,
          [id, JSON.stringify([...row.tried_rails, railName]), result.reason ?? "rejected"]);
        return "retry";
      }
      return "done";
    });
    return next === "retry" ? this.dispatch(id) : this.view(await this.row(id));
  }

  /** Worker pass: finish payouts left `created`, and resolve `submitted` ones by asking their rail. */
  async recover(olderThanMs = 60_000): Promise<Payout[]> {
    const cutoff = new Date(Date.now() - olderThanMs + 1000).toISOString();
    const { rows } = await this.ledger.db.query<{ id: string; status: PayoutStatus }>(
      "SELECT id, status FROM payouts WHERE status IN ('created','submitted') AND updated_at <= $1 ORDER BY created_at", [cutoff]);
    const touched: Payout[] = [];
    for (const { id, status } of rows) {
      if (status === "created") {
        touched.push(await this.dispatch(id));
        continue;
      }
      const row = await this.row(id);
      const rail = this.rails.find((r) => r.name === row.rail);
      if (!rail) continue;
      let answer: RailResult;
      try {
        answer = await rail.status(id);
      } catch {
        continue; // provider still unreachable: keep the money reserved
      }
      touched.push(answer.state === "not_found" ? await this.send(row, rail) : await this.apply(rail.name, id, answer));
    }
    return touched;
  }

  async get(id: string): Promise<Payout> {
    return this.view(await this.row(id));
  }

  private async fail(id: string, reason: string): Promise<Payout> {
    await this.ledger.db.tx(async (q) => {
      const row = await this.row(id, q, true);
      if (row.status !== "created") return;
      await this.ledger.resolve(q, row.transfer_id, "voided");
      await this.set(q, id, "failed", null, reason);
    });
    return this.view(await this.row(id));
  }

  /** A paid payout came back (for example an ACH return): give the money back with a new, linked transfer. */
  private async reverse(q: Queryable, row: Row, reason: string): Promise<void> {
    const name = row.account_id.slice(0, row.account_id.lastIndexOf("/"));
    const amount = BigInt(row.amount);
    await this.ledger.transferIn(q, {
      idempotencyKey: `payout-return:${row.id}`,
      flow: "payout_return",
      metadata: { payout: row.id, reason },
      lines: [
        { ...this.flows.account(this.settlementAccount, row.currency), direction: "debit", amount },
        { ...this.flows.account(name, row.currency), direction: "credit", amount },
      ],
    });
    await this.set(q, row.id, "returned", null, reason);
  }

  private async set(q: Queryable, id: string, status: PayoutStatus, ref: string | null, failure: string | null) {
    await q.query(
      "UPDATE payouts SET status = $2, provider_ref = coalesce($3, provider_ref), failure = $4, updated_at = now() WHERE id = $1",
      [id, status, ref, failure]);
  }

  private async row(id: string, q: Queryable = this.ledger.db, lock = false): Promise<Row> {
    const row = (await q.query<Row>(`SELECT * FROM payouts WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [id])).rows[0];
    if (!row) throw new NotFound("Unknown payout");
    return row;
  }

  private async byKey(key: string): Promise<Row | undefined> {
    return (await this.ledger.db.query<Row>("SELECT * FROM payouts WHERE idempotency_key = $1", [key])).rows[0];
  }

  private replay(row: Row, requestHash: string): Payout {
    if (row.request_hash !== requestHash) throw new Conflict("Idempotency key was already used for a different request");
    return this.view(row);
  }

  private view(row: Row): Payout {
    return {
      id: row.id, account_id: row.account_id, amount: format(BigInt(row.amount), row.currency), currency: row.currency,
      status: row.status, rail: row.rail, provider_ref: row.provider_ref, transfer_id: row.transfer_id,
      tried_rails: row.tried_rails, failure: row.failure,
    };
  }
}
