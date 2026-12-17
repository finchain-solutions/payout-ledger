/** `npm run demo`: a marketplace day on an embedded Postgres. No server, no network. */
import { readFileSync } from "node:fs";
import { embedded } from "./db.js";
import { Flows } from "./flows.js";
import { Ledger } from "./ledger.js";
import { format } from "./money.js";
import { Payouts } from "./payouts.js";
import { sandboxRails, type SandboxRail } from "./rails.js";
import { reconcile } from "./reconcile.js";

const ledger = new Ledger(await embedded());
await ledger.migrate();
const flows = new Flows(ledger, readFileSync(new URL("../../flows/marketplace.yaml", import.meta.url), "utf8"));
const rails = sandboxRails();
const rail = (name: string) => rails.find((r) => r.name === name) as SandboxRail;
const payouts = new Payouts(ledger, flows, rails);

const say = (text = "") => console.log(text);
const show = async (label: string, name: string) => {
  const b = await ledger.balance(name, "USD");
  const held = b.pendingIn ? ` (+${format(b.pendingIn, "USD")} held)` : "";
  const reserved = b.pendingOut ? ` (-${format(b.pendingOut, "USD")} reserved)` : "";
  say(`   ${label}: ${name}=${format(b.posted, "USD")}${held}${reserved}`);
};
const expectError = async (label: string, work: () => Promise<unknown>) => {
  try {
    await work();
    throw new Error("unexpectedly succeeded");
  } catch (error) {
    say(`   ${label}: refused - ${(error as Error).message}`);
  }
};

say("1) A 100.00 card order: 10% + 0.30 to the platform, the rest to the seller");
const request = { idempotencyKey: "order-1", currency: "USD", amount: "100.00", params: { seller: "acme" } };
const order = await flows.run("order", request);
for (const e of order.entries) say(`   ${e.direction.padEnd(6)} ${e.amount.padStart(8)}  ${e.account}`);
const again = await flows.run("order", request);
say(`   retried with the same key: replayed=${again.replayed}, same transfer=${again.id === order.id}`);
await expectError("same key, different amount", () => flows.run("order", { ...request, amount: "999.00" }));

say("\n2) One cart, three sellers: no cent is lost to rounding");
const cart = await flows.run("cart", { idempotencyKey: "cart-1", currency: "USD", amount: "100.00", params: { items: { acme: "1.00", bolt: "1.00", cora: "1.00" } } });
say(`   ${cart.entries.map((e) => `${e.account.split("/")[0]} ${e.amount}`).join(" | ")}`);

say("\n3) Escrow: money is held until the buyer confirms delivery");
const escrow = await flows.run("order_escrow", { idempotencyKey: "escrow-1", currency: "USD", amount: "400.00", params: { seller: "bolt" } });
await show("while held", "seller:bolt");
const boltCard = { type: "card" as const, card_token: "tok_bolt123" };
await expectError("paying out held money", () => payouts.request({ idempotencyKey: "early", account: "seller:bolt", currency: "USD", amount: "200.00", destination: boltCard }));
await ledger.capture(escrow.id);
await show("delivered", "seller:bolt");

say("\n4) Payout: the cheapest rail rejects, the next one pays");
rail("ach").next("reject");
rail("rtp").next("pay");
const bank = { type: "us_bank" as const, routing: "021000021", account_token: "tok_acme001" };
const p1 = await payouts.request({ idempotencyKey: "payout-1", account: "seller:acme", currency: "USD", amount: "80.00", destination: bank });
say(`   status=${p1.status} rail=${p1.rail} rejected_by=${JSON.stringify(p1.tried_rails)}`);

say("\n5) A payout times out: the money stays reserved and is never sent twice");
rail("push_to_card").next("timeout_after_receipt");
const p2 = await payouts.request({ idempotencyKey: "payout-2", account: "seller:bolt", currency: "USD", amount: "300.00", destination: boltCard });
say(`   status=${p2.status} (${p2.failure})`);
await show("reserved", "seller:bolt");
rail("push_to_card").received.get(p2.id)!.state = "paid";
const [recovered] = await payouts.recover(0);
say(`   recovery asked the rail: status=${recovered!.status}, submissions to the rail=${rail("push_to_card").submissions}`);

say("\n6) A bank return after the payout was paid");
const returned = await payouts.apply("rtp", p1.id, { state: "rejected", reason: "R02 account closed" });
say(`   status=${returned.status} (${returned.failure})`);
await show("returned to seller", "seller:acme");

say("\n7) Things the ledger refuses");
await expectError("overdraw", () => payouts.request({ idempotencyKey: "big", account: "seller:cora", currency: "USD", amount: "5000.00", destination: bank }));
await expectError("raw card number", () => payouts.request({ idempotencyKey: "pan", account: "seller:acme", currency: "USD", amount: "1.00", destination: { type: "card", card_token: "4111111111111111" } }));
await expectError("editing an entry in SQL", () => ledger.db.query("UPDATE entries SET amount = 1"));
await expectError("one-sided entry in SQL", () => ledger.db.tx(async (q) => {
  await q.query("INSERT INTO entries (transfer_id, account_id, direction, amount) VALUES ($1,'seller:acme/USD','credit',100000)", [order.id]);
}));

say("\n8) Reconciliation against the provider's report");
const result = await reconcile(ledger, "push_to_card", [{ payout_id: p2.id, amount: "299.00", currency: "USD", status: "paid" }]);
for (const d of result.differences) say(`   ${d.kind}: ours ${d.ours}, theirs ${d.theirs}`);

const invariants = await ledger.checkInvariants();
say(`\nInvariants (debits = credits, balances match entries): ${invariants.ok ? "OK" : invariants.problems.join("; ")}`);
await ledger.db.close();
