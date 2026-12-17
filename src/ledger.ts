import { createHash, randomUUID } from "node:crypto";
import type { Db, Queryable } from "./db.js";
import { Conflict, InsufficientFunds, LedgerError, NotFound } from "./errors.js";
import { exponent, format } from "./money.js";
import { SCHEMA } from "./schema.js";

export type AccountType = "asset" | "liability" | "revenue" | "expense";
export type Direction = "debit" | "credit";

export interface AccountSpec {
  name: string;
  currency: string;
  type: AccountType;
  allowNegative?: boolean;
}

export interface Line extends AccountSpec {
  direction: Direction;
  amount: bigint;
}

export interface TransferRequest {
  idempotencyKey: string;
  flow: string;
  lines: Line[];
  /** true = two-phase: funds are reserved now and move on capture(). */
  pending?: boolean;
  expiresAt?: Date;
  metadata?: Record<string, unknown>;
}

export interface Transfer {
  id: string;
  flow: string;
  status: "pending" | "posted" | "voided";
  metadata: Record<string, unknown>;
  entries: { account: string; direction: Direction; amount: string; currency: string }[];
  replayed?: boolean;
}

export const accountId = (name: string, currency: string) => `${name}/${currency}`;

/** Debits increase assets and expenses; credits increase liabilities and revenue. */
const increases = (type: AccountType, direction: Direction) =>
  (type === "asset" || type === "expense") === (direction === "debit");

/** Stable JSON (sorted keys) so the same request always hashes the same. */
export function canonical(value: unknown): string {
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

interface AccountRow {
  id: string;
  currency: string;
  type: AccountType;
  allow_negative: boolean;
  posted: string | number | bigint;
  pending_in: string | number | bigint;
  pending_out: string | number | bigint;
}

export class Ledger {
  constructor(readonly db: Db) {}

  async migrate(): Promise<void> {
    await this.db.exec(SCHEMA);
  }

  async transfer(request: TransferRequest): Promise<Transfer> {
    return this.db.tx((q) => this.transferIn(q, request));
  }

  /** Same as transfer(), inside a caller's transaction (used by payouts to stay atomic). */
  async transferIn(q: Queryable, request: TransferRequest): Promise<Transfer> {
    this.validate(request);
    const requestHash = hash({ flow: request.flow, lines: request.lines, pending: !!request.pending, metadata: request.metadata ?? {} });
    const id = `trf_${randomUUID()}`;
    const status = request.pending ? "pending" : "posted";

    // ON CONFLICT makes concurrent retries with one key safe: exactly one insert wins.
    const inserted = await q.query(
      `INSERT INTO transfers (id, idempotency_key, request_hash, flow, status, metadata, expires_at, resolved_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [id, request.idempotencyKey, requestHash, request.flow, status, JSON.stringify(request.metadata ?? {}),
        request.expiresAt?.toISOString() ?? null, request.pending ? null : new Date().toISOString()],
    );
    if (inserted.rows.length === 0) {
      const { rows } = await q.query<{ id: string; request_hash: string }>(
        "SELECT id, request_hash FROM transfers WHERE idempotency_key = $1", [request.idempotencyKey]);
      if (rows[0]!.request_hash !== requestHash) throw new Conflict("Idempotency key was already used for a different request");
      return { ...(await this.get(rows[0]!.id, q)), replayed: true };
    }

    const accounts = await this.lockAccounts(q, request.lines);
    const changes = new Map<string, { posted: bigint; pendingIn: bigint; pendingOut: bigint }>();
    for (const line of request.lines) {
      const key = accountId(line.name, line.currency);
      const account = accounts.get(key)!;
      const change = changes.get(key) ?? { posted: 0n, pendingIn: 0n, pendingOut: 0n };
      const up = increases(account.type, line.direction);
      if (request.pending) {
        if (up) change.pendingIn += line.amount;
        else change.pendingOut += line.amount;
      } else change.posted += up ? line.amount : -line.amount;
      changes.set(key, change);
    }
    await this.apply(q, accounts, changes);
    for (const line of request.lines) {
      await q.query("INSERT INTO entries (transfer_id, account_id, direction, amount) VALUES ($1,$2,$3,$4)",
        [id, accountId(line.name, line.currency), line.direction, line.amount.toString()]);
    }
    return this.get(id, q);
  }

  /** Post a pending transfer (capture an authorisation, release escrow). Safe to repeat. */
  async capture(transferId: string): Promise<Transfer> {
    return this.db.tx((q) => this.resolve(q, transferId, "posted"));
  }

  /** Release a pending transfer without moving money. Safe to repeat. */
  async voidTransfer(transferId: string): Promise<Transfer> {
    return this.db.tx((q) => this.resolve(q, transferId, "voided"));
  }

  async resolve(q: Queryable, transferId: string, target: "posted" | "voided"): Promise<Transfer> {
    const { rows } = await q.query<{ status: string; expires_at: string | Date | null }>(
      "SELECT status, expires_at FROM transfers WHERE id = $1 FOR UPDATE", [transferId]);
    const transfer = rows[0];
    if (!transfer) throw new NotFound("Unknown transfer");
    if (transfer.status === target) return { ...(await this.get(transferId, q)), replayed: true };
    if (transfer.status !== "pending") throw new Conflict(`Transfer is already ${transfer.status}`);
    if (target === "posted" && transfer.expires_at && new Date(transfer.expires_at) <= new Date()) {
      throw new Conflict("The hold has expired and cannot be captured");
    }

    const lines = (await q.query<{ account_id: string; direction: Direction; amount: string; type: AccountType; currency: string; name: string }>(
      `SELECT e.account_id, e.direction, e.amount, a.type, a.currency, a.name
       FROM entries e JOIN accounts a ON a.id = e.account_id WHERE e.transfer_id = $1`, [transferId])).rows;
    const accounts = await this.lockAccounts(q, lines.map((l) => ({ name: l.name, currency: l.currency, type: l.type })));
    const changes = new Map<string, { posted: bigint; pendingIn: bigint; pendingOut: bigint }>();
    for (const line of lines) {
      const change = changes.get(line.account_id) ?? { posted: 0n, pendingIn: 0n, pendingOut: 0n };
      const up = increases(line.type, line.direction);
      const amount = BigInt(line.amount);
      if (up) change.pendingIn -= amount;
      else change.pendingOut -= amount;
      if (target === "posted") change.posted += up ? amount : -amount;
      changes.set(line.account_id, change);
    }
    await this.apply(q, accounts, changes);
    await q.query("UPDATE transfers SET status = $2, resolved_at = now() WHERE id = $1", [transferId, target]);
    return this.get(transferId, q);
  }

  /** Void every hold past its expiry. Run it on a schedule. */
  async expireHolds(now = new Date()): Promise<string[]> {
    const { rows } = await this.db.query<{ id: string }>(
      "SELECT id FROM transfers WHERE status = 'pending' AND expires_at <= $1", [now.toISOString()]);
    const expired: string[] = [];
    for (const { id } of rows) {
      try {
        await this.voidTransfer(id);
        expired.push(id);
      } catch (error) {
        if (!(error instanceof Conflict)) throw error;
      }
    }
    return expired;
  }

  async get(transferId: string, q: Queryable = this.db): Promise<Transfer> {
    const transfer = (await q.query<{ id: string; flow: string; status: Transfer["status"]; metadata: Record<string, unknown> }>(
      "SELECT id, flow, status, metadata FROM transfers WHERE id = $1", [transferId])).rows[0];
    if (!transfer) throw new NotFound("Unknown transfer");
    const entries = (await q.query<{ account_id: string; direction: Direction; amount: string; currency: string }>(
      `SELECT e.account_id, e.direction, e.amount, a.currency FROM entries e
       JOIN accounts a ON a.id = e.account_id WHERE e.transfer_id = $1 ORDER BY e.id`, [transferId])).rows;
    return {
      ...transfer,
      entries: entries.map((e) => ({ account: e.account_id, direction: e.direction, currency: e.currency, amount: format(BigInt(e.amount), e.currency) })),
    };
  }

  async balance(name: string, currency: string): Promise<{ posted: bigint; available: bigint; pendingIn: bigint; pendingOut: bigint }> {
    const row = (await this.db.query<AccountRow>("SELECT * FROM accounts WHERE id = $1", [accountId(name, currency)])).rows[0];
    if (!row) return { posted: 0n, available: 0n, pendingIn: 0n, pendingOut: 0n };
    const posted = BigInt(row.posted);
    const pendingOut = BigInt(row.pending_out);
    return { posted, pendingOut, pendingIn: BigInt(row.pending_in), available: posted - pendingOut };
  }

  /** Recompute everything from the entries. Any problem listed here means money was created or lost. */
  async checkInvariants(): Promise<{ ok: boolean; problems: string[] }> {
    const problems: string[] = [];
    const unbalanced = await this.db.query<{ currency: string; diff: string }>(
      `SELECT a.currency, sum(CASE e.direction WHEN 'debit' THEN e.amount ELSE -e.amount END)::text AS diff
       FROM entries e JOIN accounts a ON a.id = e.account_id JOIN transfers t ON t.id = e.transfer_id
       WHERE t.status = 'posted' GROUP BY a.currency
       HAVING sum(CASE e.direction WHEN 'debit' THEN e.amount ELSE -e.amount END) <> 0`);
    for (const r of unbalanced.rows) problems.push(`debits and credits differ by ${r.diff} in ${r.currency}`);
    const drift = await this.db.query<{ id: string }>(
      `WITH computed AS (
         SELECT a.id,
           coalesce(sum(CASE WHEN t.status = 'posted' THEN
             CASE WHEN (a.type IN ('asset','expense')) = (e.direction = 'debit') THEN e.amount ELSE -e.amount END END), 0) AS posted,
           coalesce(sum(CASE WHEN t.status = 'pending' AND (a.type IN ('asset','expense')) = (e.direction = 'debit') THEN e.amount END), 0) AS pending_in,
           coalesce(sum(CASE WHEN t.status = 'pending' AND (a.type IN ('asset','expense')) <> (e.direction = 'debit') THEN e.amount END), 0) AS pending_out
         FROM accounts a LEFT JOIN entries e ON e.account_id = a.id LEFT JOIN transfers t ON t.id = e.transfer_id
         GROUP BY a.id)
       SELECT a.id FROM accounts a JOIN computed c ON c.id = a.id
       WHERE a.posted <> c.posted OR a.pending_in <> c.pending_in OR a.pending_out <> c.pending_out`);
    for (const r of drift.rows) problems.push(`stored balance of ${r.id} does not match its entries`);
    return { ok: problems.length === 0, problems };
  }

  private validate(request: TransferRequest): void {
    if (!request.idempotencyKey || request.idempotencyKey.length > 200) throw new LedgerError("idempotencyKey is required");
    if (request.lines.length < 2) throw new LedgerError("A transfer needs at least two lines");
    const sums = new Map<string, bigint>();
    for (const line of request.lines) {
      exponent(line.currency);
      if (line.amount <= 0n) throw new LedgerError("Line amounts must be positive");
      sums.set(line.currency, (sums.get(line.currency) ?? 0n) + (line.direction === "debit" ? line.amount : -line.amount));
    }
    for (const [currency, sum] of sums) {
      if (sum !== 0n) throw new LedgerError(`Unbalanced transfer in ${currency}: ${format(sum, currency)}`);
    }
  }

  /** Create missing accounts, then lock them in id order so concurrent transfers cannot deadlock. */
  private async lockAccounts(q: Queryable, specs: AccountSpec[]): Promise<Map<string, AccountRow>> {
    const unique = new Map(specs.map((s) => [accountId(s.name, s.currency), s]));
    const ids = [...unique.keys()].sort();
    const locked = new Map<string, AccountRow>();
    for (const id of ids) {
      const spec = unique.get(id)!;
      await q.query(
        `INSERT INTO accounts (id, name, currency, type, allow_negative) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
        [id, spec.name, spec.currency, spec.type, spec.allowNegative ?? false]);
      const row = (await q.query<AccountRow>("SELECT * FROM accounts WHERE id = $1 FOR UPDATE", [id])).rows[0]!;
      if (row.type !== spec.type) throw new Conflict(`Account ${id} is ${row.type}, not ${spec.type}`);
      locked.set(id, row);
    }
    return locked;
  }

  private async apply(q: Queryable, accounts: Map<string, AccountRow>,
    changes: Map<string, { posted: bigint; pendingIn: bigint; pendingOut: bigint }>): Promise<void> {
    for (const [id, change] of changes) {
      const account = accounts.get(id)!;
      const posted = BigInt(account.posted) + change.posted;
      const pendingOut = BigInt(account.pending_out) + change.pendingOut;
      const available = posted - pendingOut;
      // Only refuse movements that make the position worse; a clawback account may already be below zero.
      if (!account.allow_negative && available < 0n) {
        throw new InsufficientFunds(`Insufficient funds in ${id}: short by ${format(-available, account.currency)}`);
      }
      await q.query(
        "UPDATE accounts SET posted = posted + $2, pending_in = pending_in + $3, pending_out = pending_out + $4 WHERE id = $1",
        [id, change.posted.toString(), change.pendingIn.toString(), change.pendingOut.toString()]);
    }
  }
}
