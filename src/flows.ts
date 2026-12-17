/** Money flows as data: a YAML file says who pays whom and how an amount is split. */
import { parse } from "yaml";
import { LedgerError, NotFound } from "./errors.js";
import type { AccountSpec, AccountType, Line, Ledger, Transfer } from "./ledger.js";
import { allocate, bps, toMinor } from "./money.js";

interface SplitLine {
  account: string;
  percent?: string;
  plus?: Record<string, string>;
  remainder?: boolean;
  /** Name of a params entry holding {key: weight}: one line per key, `{key}` in `account` is replaced. */
  shares?: string;
}

interface FlowSpec {
  debit: string | SplitLine[];
  credit: string | SplitLine[];
  hold?: boolean;
  hold_ttl_hours?: number;
}

export interface Chart {
  accounts: Record<string, { type: AccountType; allow_negative?: boolean }>;
  flows: Record<string, FlowSpec>;
}

export interface FlowRequest {
  idempotencyKey: string;
  currency: string;
  amount: string;
  params?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

/** Values placed inside account names. No ':' so a caller can never address another account family. */
const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;

export class Flows {
  readonly chart: Chart;

  constructor(private readonly ledger: Ledger, yaml: string) {
    this.chart = parse(yaml) as Chart;
    this.validate();
  }

  account(name: string, currency: string): AccountSpec {
    const exact = Object.hasOwn(this.chart.accounts, name) ? this.chart.accounts[name] : undefined;
    const wildcard = Object.entries(this.chart.accounts).find(
      ([pattern]) => pattern.endsWith(":*") && name.startsWith(pattern.slice(0, -1)) && SEGMENT.test(name.slice(pattern.length - 1)),
    )?.[1];
    const spec = exact ?? wildcard;
    if (!spec) throw new LedgerError(`Account ${name} is not in the chart of accounts`);
    return { name, currency, type: spec.type, allowNegative: spec.allow_negative ?? false };
  }

  /** Turn a flow and its parameters into balanced ledger lines. Pure: nothing is written. */
  plan(name: string, request: Omit<FlowRequest, "idempotencyKey">): { lines: Line[]; hold: boolean; ttlHours?: number } {
    const flow = Object.hasOwn(this.chart.flows, name) ? this.chart.flows[name] : undefined;
    if (!flow) throw new NotFound(`Unknown flow: ${name}`);
    const total = toMinor(request.amount, request.currency);
    if (total <= 0n) throw new LedgerError("Amount must be positive");
    const params = request.params ?? {};
    const splitOnCredit = Array.isArray(flow.credit);
    const single = (splitOnCredit ? flow.debit : flow.credit) as string;
    const split = (splitOnCredit ? flow.credit : flow.debit) as SplitLine[];

    const lines: Line[] = [{
      ...this.account(this.fill(single, params), request.currency),
      direction: splitOnCredit ? "debit" : "credit",
      amount: total,
    }];
    const direction = splitOnCredit ? ("credit" as const) : ("debit" as const);
    const add = (template: string, values: Record<string, unknown>, amount: bigint) => {
      if (amount > 0n) lines.push({ ...this.account(this.fill(template, values), request.currency), direction, amount });
    };

    let used = 0n;
    for (const item of split.filter((i) => !i.remainder)) {
      let amount = item.percent ? bps(total, toMinor(item.percent, "USD")) : 0n; // "2.90" % = 290 basis points
      if (item.plus) {
        const fixed = item.plus[request.currency];
        if (fixed === undefined) throw new LedgerError(`Flow ${name} has no fixed fee for ${request.currency}`);
        amount += toMinor(fixed, request.currency);
      }
      used += amount;
      add(item.account, params, amount);
    }
    const rest = total - used;
    if (rest < 0n) throw new LedgerError("Fees are larger than the amount");

    const remainder = split.find((i) => i.remainder)!;
    if (remainder.shares) {
      const shares = params[remainder.shares];
      if (!shares || typeof shares !== "object" || Array.isArray(shares)) throw new LedgerError(`Parameter ${remainder.shares} must be an object`);
      const keys = Object.keys(shares).sort();
      const weights = keys.map((k) => toMinor((shares as Record<string, unknown>)[k], request.currency));
      allocate(rest, weights).forEach((amount, i) => add(remainder.account, { ...params, key: keys[i] }, amount));
    } else add(remainder.account, params, rest);
    return { lines, hold: flow.hold ?? false, ttlHours: flow.hold_ttl_hours };
  }

  async run(name: string, request: FlowRequest): Promise<Transfer> {
    const plan = this.plan(name, request);
    return this.ledger.transfer({
      idempotencyKey: request.idempotencyKey,
      flow: name,
      lines: plan.lines,
      pending: plan.hold,
      // The expiry is not part of the idempotency hash, so a retry later is still the same request.
      expiresAt: plan.hold && plan.ttlHours ? new Date(Date.now() + plan.ttlHours * 3_600_000) : undefined,
      metadata: request.metadata,
    });
  }

  private fill(template: string, params: Record<string, unknown>): string {
    return template.replace(/\{(\w+)\}/g, (_, key: string) => {
      const value = params[key];
      if (typeof value !== "string" || !SEGMENT.test(value)) throw new LedgerError(`Parameter ${key} is missing or invalid`);
      return value;
    });
  }

  private validate(): void {
    if (!this.chart?.accounts || !this.chart.flows) throw new LedgerError("The chart needs `accounts` and `flows`");
    for (const [name, flow] of Object.entries(this.chart.flows)) {
      const split = [flow.debit, flow.credit].filter(Array.isArray) as SplitLine[][];
      const single = [flow.debit, flow.credit].filter((s) => typeof s === "string");
      if (split.length !== 1 || single.length !== 1) throw new LedgerError(`Flow ${name}: one side is an account, the other a list`);
      if (split[0]!.filter((l) => l.remainder).length !== 1) throw new LedgerError(`Flow ${name}: exactly one line must be the remainder`);
      if (split[0]!.some((l) => l.shares && !l.remainder)) throw new LedgerError(`Flow ${name}: shares belong to the remainder line`);
    }
  }
}
