/**
 * Payout rails behind one interface, and a router that picks the cheapest eligible one.
 *
 * The rails shipped here are SANDBOX adapters with realistic limits and failure modes. A production
 * adapter implements `Rail` against your bank, acquirer or wallet provider.
 */
import { LedgerError } from "./errors.js";
import { bps, toMinor } from "./money.js";

export type Destination =
  | { type: "us_bank"; routing: string; account_token: string }
  | { type: "iban"; iban: string; name: string }
  | { type: "card"; card_token: string }
  | { type: "wallet"; chain: string; address: string };

export interface PayoutInstruction {
  id: string; // also the provider-side idempotency key
  amount: bigint;
  currency: string;
  destination: Destination;
}

export interface RailResult {
  state: "accepted" | "paid" | "rejected" | "not_found";
  ref?: string;
  reason?: string;
}

export interface Rail {
  name: string;
  destination: Destination["type"];
  currencies: string[];
  maxAmount?: string;
  cost: { fixed: string; percent: string };
  /** Must be idempotent on `instruction.id`. Throw when the outcome is unknown (timeout, 5xx). */
  submit(instruction: PayoutInstruction): Promise<RailResult>;
  /** Look a payout up by our id. `not_found` means the provider never received it. */
  status(payoutId: string): Promise<RailResult>;
}

/** Reject raw card numbers and malformed destinations before anything is stored. */
export function validateDestination(d: Destination): void {
  const bad = (why: string): never => {
    throw new LedgerError(`Invalid destination: ${why}`);
  };
  if (!d || typeof d !== "object") bad("missing");
  if (d.type === "card") {
    if (!/^tok_[A-Za-z0-9]{6,}$/.test(d.card_token ?? "")) bad("card_token must be a provider token, never a card number");
  } else if (d.type === "us_bank") {
    if (!/^\d{9}$/.test(d.routing ?? "") || !/^tok_[A-Za-z0-9]{6,}$/.test(d.account_token ?? "")) bad("routing and account_token are required");
  } else if (d.type === "iban") {
    const iban = (d.iban ?? "").replace(/\s/g, "");
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban) || !d.name) bad("iban and name are required");
    const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
    if (BigInt(digits) % 97n !== 1n) bad("IBAN check digits are wrong");
  } else if (d.type === "wallet") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(d.address ?? "") || !d.chain) bad("chain and a 0x address are required");
  } else bad("unknown type");
}

export function cost(rail: Rail, amount: bigint, currency: string): bigint {
  return toMinor(rail.cost.fixed, currency) + bps(amount, toMinor(rail.cost.percent, "USD"));
}

export function eligibleRails(rails: Rail[], amount: bigint, currency: string, destination: Destination): Rail[] {
  return rails
    .filter((r) => r.destination === destination.type && r.currencies.includes(currency))
    .filter((r) => !r.maxAmount || amount <= toMinor(r.maxAmount, currency))
    .sort((a, b) => Number(cost(a, amount, currency) - cost(b, amount, currency)));
}

export type SandboxBehaviour = "accept" | "pay" | "reject" | "timeout_after_receipt" | "timeout_before_receipt";

export class SandboxRail implements Rail {
  readonly name: string;
  readonly destination: Destination["type"];
  readonly currencies: string[];
  readonly maxAmount?: string;
  readonly cost: { fixed: string; percent: string };
  /** What the provider knows, keyed by our payout id. */
  readonly received = new Map<string, RailResult & { amount: bigint; currency: string }>();
  submissions = 0;
  private script: SandboxBehaviour[] = [];

  constructor(spec: Pick<Rail, "name" | "destination" | "currencies" | "maxAmount" | "cost">,
    private readonly fallback: SandboxBehaviour = "accept") {
    this.name = spec.name;
    this.destination = spec.destination;
    this.currencies = spec.currencies;
    this.maxAmount = spec.maxAmount;
    this.cost = spec.cost;
  }

  /** Script the outcomes of the next submissions. */
  next(...behaviours: SandboxBehaviour[]): this {
    this.script.push(...behaviours);
    return this;
  }

  async submit(i: PayoutInstruction): Promise<RailResult> {
    this.submissions += 1;
    const known = this.received.get(i.id);
    if (known) return { state: known.state, ref: known.ref, reason: known.reason };
    const behaviour = this.script.shift() ?? this.fallback;
    if (behaviour === "timeout_before_receipt") throw new Error("connect timeout");
    const result: RailResult =
      behaviour === "reject" ? { state: "rejected", reason: "account closed" }
      : { state: behaviour === "pay" ? "paid" : "accepted", ref: `${this.name}_${i.id.slice(-12)}` };
    this.received.set(i.id, { ...result, amount: i.amount, currency: i.currency });
    if (behaviour === "timeout_after_receipt") throw new Error("read timeout");
    return result;
  }

  async status(payoutId: string): Promise<RailResult> {
    const known = this.received.get(payoutId);
    return known ? { state: known.state, ref: known.ref, reason: known.reason } : { state: "not_found" };
  }
}

export function sandboxRails(): SandboxRail[] {
  return [
    new SandboxRail({ name: "ach", destination: "us_bank", currencies: ["USD"], cost: { fixed: "0.25", percent: "0" } }),
    new SandboxRail({ name: "rtp", destination: "us_bank", currencies: ["USD"], maxAmount: "10000000.00", cost: { fixed: "0.45", percent: "0" } }),
    new SandboxRail({ name: "sepa_instant", destination: "iban", currencies: ["EUR"], cost: { fixed: "0.20", percent: "0" } }),
    new SandboxRail({ name: "push_to_card", destination: "card", currencies: ["USD", "EUR", "GBP"], maxAmount: "25000.00", cost: { fixed: "0.10", percent: "1" } }),
    new SandboxRail({ name: "stablecoin", destination: "wallet", currencies: ["USD"], cost: { fixed: "0.05", percent: "0" } }),
  ];
}
