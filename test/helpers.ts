import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { embedded, postgres, type Db } from "../src/db.js";
import { Flows } from "../src/flows.js";
import { Ledger } from "../src/ledger.js";
import { Payouts } from "../src/payouts.js";
import { sandboxRails, type SandboxRail } from "../src/rails.js";

export const YAML = readFileSync(new URL("../../flows/marketplace.yaml", import.meta.url), "utf8");

/** With DATABASE_URL set (CI), tests run on a real Postgres server, each in its own schema. */
export async function database(): Promise<Db> {
  const url = process.env.DATABASE_URL;
  return url ? postgres(url, `t_${randomBytes(6).toString("hex")}`) : embedded();
}

export async function setup() {
  const db = await database();
  const ledger = new Ledger(db);
  await ledger.migrate();
  const flows = new Flows(ledger, YAML);
  const rails = sandboxRails();
  const payouts = new Payouts(ledger, flows, rails);
  const rail = (name: string) => rails.find((r) => r.name === name) as SandboxRail;
  return { db, ledger, flows, payouts, rail };
}

export const bank = { type: "us_bank" as const, routing: "021000021", account_token: "tok_seller01" };
export const card = { type: "card" as const, card_token: "tok_card0001" };

let counter = 0;
/** Give a seller money the normal way: through a card order. */
export async function fund(flows: Flows, seller: string, amount = "1000.00") {
  counter += 1;
  return flows.run("order", { idempotencyKey: `fund-${counter}`, currency: "USD", amount, params: { seller } });
}
