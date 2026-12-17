/** `npm start`: the API server plus a worker that recovers payouts and expires holds. */
import { readFileSync } from "node:fs";
import { api } from "./api.js";
import { postgres } from "./db.js";
import { Flows } from "./flows.js";
import { Ledger } from "./ledger.js";
import { Payouts } from "./payouts.js";
import { sandboxRails } from "./rails.js";

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Environment variable ${name} is not set`);
  return value;
};

// Only sandbox rails ship with the project: refuse to start unless that is understood.
if (env("PAYOUT_RAILS") !== "sandbox") throw new Error("Implement your rail adapters, or set PAYOUT_RAILS=sandbox");

const ledger = new Ledger(await postgres(env("DATABASE_URL")));
await ledger.migrate();
const flows = new Flows(ledger, readFileSync(process.env.FLOWS_FILE ?? "flows/marketplace.yaml", "utf8"));
const payouts = new Payouts(ledger, flows, sandboxRails());

setInterval(() => {
  Promise.all([payouts.recover(), ledger.expireHolds()]).catch((error) => console.error("worker pass failed", error));
}, 30_000).unref();

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? "127.0.0.1";
api({ ledger, flows, payouts, apiKey: env("API_KEY"), webhookSecret: env("WEBHOOK_SECRET") })
  .listen(port, host, () => console.log(`payout-ledger on http://${host}:${port}`));
