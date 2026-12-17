import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { api, sign } from "../src/api.js";
import { Conflict, InsufficientFunds, LedgerError } from "../src/errors.js";
import { eligibleRails, sandboxRails, validateDestination } from "../src/rails.js";
import { reconcile } from "../src/reconcile.js";
import { bank, card, fund, setup } from "./helpers.js";

describe("rails", () => {
  it("orders eligible rails by cost and respects limits", () => {
    const names = (amount: bigint) => eligibleRails(sandboxRails(), amount, "USD", bank).map((r) => r.name);
    assert.deepEqual(names(10_000n), ["ach", "rtp"]);
    assert.deepEqual(names(2_000_000_000n), ["ach"]);
    assert.deepEqual(eligibleRails(sandboxRails(), 100n, "EUR", bank), []);
  });

  it("never accepts a card number or a broken IBAN", () => {
    assert.throws(() => validateDestination({ type: "card", card_token: "4111111111111111" }), LedgerError);
    validateDestination({ type: "iban", iban: "DE89 3704 0044 0532 0130 00", name: "Acme" });
    assert.throws(() => validateDestination({ type: "iban", iban: "DE88370400440532013000", name: "Acme" }), /check digits/);
  });
});

describe("payouts", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  before(async () => void (t = await setup()));
  after(() => t.db.close());

  const balance = (seller: string) => t.ledger.balance(`seller:${seller}`, "USD");
  const request = (key: string, seller: string, amount: string, destination: any = bank) =>
    t.payouts.request({ idempotencyKey: key, account: `seller:${seller}`, currency: "USD", amount, destination });

  it("reserves, sends and posts when paid", async () => {
    await fund(t.flows, "s1");
    t.rail("ach").next("pay");
    const payout = await request("k1", "s1", "100.00");
    assert.equal(payout.status, "paid");
    assert.equal((await balance("s1")).posted, 89970n - 10000n);
    const again = await request("k1", "s1", "100.00");
    assert.equal(again.id, payout.id);
    await assert.rejects(request("k1", "s1", "101.00"), Conflict);
  });

  it("sends once when the same request arrives concurrently", async () => {
    await fund(t.flows, "s2");
    const before = t.rail("ach").submissions;
    const results = await Promise.all(Array.from({ length: 6 }, () => request("k2", "s2", "50.00")));
    assert.equal(new Set(results.map((r) => r.id)).size, 1);
    assert.equal(t.rail("ach").submissions - before, 1);
    assert.equal((await balance("s2")).pendingOut, 5000n);
  });

  it("refuses to overdraw and leaves nothing behind", async () => {
    await assert.rejects(request("k3", "nobody", "1.00"), InsufficientFunds);
    const { rows } = await t.db.query("SELECT 1 FROM payouts WHERE idempotency_key = 'k3'");
    assert.equal(rows.length, 0);
  });

  it("falls back to the next rail only after a definite rejection", async () => {
    await fund(t.flows, "s4");
    t.rail("ach").next("reject");
    const payout = await request("k4", "s4", "100.00");
    assert.equal(payout.rail, "rtp");
    assert.deepEqual(payout.tried_rails, ["ach"]);
  });

  it("releases the money when every rail rejects", async () => {
    await fund(t.flows, "s5");
    t.rail("ach").next("reject");
    t.rail("rtp").next("reject");
    const payout = await request("k5", "s5", "100.00");
    assert.equal(payout.status, "failed");
    assert.deepEqual(await balance("s5"), { posted: 89970n, pendingIn: 0n, pendingOut: 0n, available: 89970n });
  });

  it("does not send twice after a timeout the provider received", async () => {
    await fund(t.flows, "s6");
    t.rail("push_to_card").next("timeout_after_receipt");
    const payout = await request("k6", "s6", "100.00", card);
    assert.equal(payout.status, "submitted");
    assert.equal((await balance("s6")).pendingOut, 10000n);
    const submissions = t.rail("push_to_card").submissions;
    await t.payouts.recover(0);
    assert.equal(t.rail("push_to_card").submissions, submissions);
    assert.equal((await t.payouts.get(payout.id)).status, "submitted");
  });

  it("resubmits on the same rail when the provider never received it", async () => {
    await fund(t.flows, "s7");
    t.rail("ach").next("timeout_before_receipt", "pay");
    const payout = await request("k7", "s7", "100.00");
    assert.equal(payout.status, "submitted");
    await t.payouts.recover(0);
    const done = await t.payouts.get(payout.id);
    assert.deepEqual([done.status, done.rail, done.tried_rails], ["paid", "ach", []]);
  });

  it("returns money after a bank return, once, and ignores other rails", async () => {
    await fund(t.flows, "s8");
    t.rail("ach").next("pay");
    const payout = await request("k8", "s8", "100.00");
    await t.payouts.apply("rtp", payout.id, { state: "rejected" });
    assert.equal((await t.payouts.get(payout.id)).status, "paid");
    await t.payouts.apply("ach", payout.id, { state: "rejected", reason: "R01" });
    await t.payouts.apply("ach", payout.id, { state: "rejected", reason: "R01" });
    await t.payouts.apply("ach", payout.id, { state: "paid" });
    assert.equal((await t.payouts.get(payout.id)).status, "returned");
    assert.equal((await balance("s8")).posted, 89970n);
    assert.deepEqual(await t.ledger.checkInvariants(), { ok: true, problems: [] });
  });

  it("reconciles a provider report", async () => {
    await fund(t.flows, "s9");
    t.rail("stablecoin").next("pay", "pay");
    const wallet = { type: "wallet" as const, chain: "base", address: `0x${"ab".repeat(20)}` };
    const a = await request("k9a", "s9", "10.00", wallet);
    const b = await request("k9b", "s9", "20.00", wallet);
    const result = await reconcile(t.ledger, "stablecoin", [
      { payout_id: a.id, amount: "10.00", currency: "USD", status: "paid" },
      { payout_id: a.id, amount: "10.00", currency: "USD", status: "paid" },
      { payout_id: "po_ghost", amount: "5.00", currency: "USD", status: "paid" },
    ]);
    assert.equal(result.matched, 1);
    assert.deepEqual(result.differences.map((d) => [d.kind, d.payout_id]), [
      ["duplicate_in_report", a.id], ["unknown_to_us", "po_ghost"], ["missing_from_report", b.id],
    ]);
  });
});

describe("http api", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  let base = "";
  let server: ReturnType<typeof api>;
  const apiKey = "k".repeat(32);
  const webhookSecret = "w".repeat(32);

  before(async () => {
    t = await setup();
    server = api({ ...t, apiKey, webhookSecret });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    server.close();
    await t.db.close();
  });

  const call = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${apiKey}`, ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });

  it("runs an order, a payout and a signed webhook end to end", async () => {
    assert.equal((await fetch(`${base}/v1/invariants`)).status, 401);
    const order = await call("/v1/flows/order", { currency: "USD", amount: "100.00", params: { seller: "web" } }, { "idempotency-key": "w1" });
    assert.equal(order.status, 201);
    assert.equal((await call("/v1/flows/order", { currency: "USD", amount: 100, params: { seller: "web" } }, { "idempotency-key": "w2" })).status, 400);

    const payout: any = await (await call("/v1/payouts", { account: "seller:web", currency: "USD", amount: "40.00", destination: bank }, { "idempotency-key": "w3" })).json();
    assert.equal(payout.status, "submitted");

    const body = JSON.stringify({ payout_id: payout.id, state: "paid" });
    const now = Math.floor(Date.now() / 1000);
    const hook = (rail: string, signature: string) => call(`/v1/webhooks/${rail}`, body, { "x-signature": signature });
    assert.equal((await hook("ach", sign("x".repeat(32), "ach", body, now))).status, 401);
    assert.equal((await hook("ach", sign(webhookSecret, "rtp", body, now))).status, 401);
    assert.equal((await hook("ach", sign(webhookSecret, "ach", body, now - 3600))).status, 401);
    const accepted: any = await (await hook("ach", sign(webhookSecret, "ach", body, now))).json();
    assert.equal(accepted.status, "paid");

    const account: any = await (await call("/v1/accounts/seller:web/USD")).json();
    assert.equal(account.posted, "49.70");
    assert.equal(((await (await call("/v1/invariants")).json()) as any).ok, true);
    assert.equal((await call("/v1/flows/order", "not json", { "idempotency-key": "w4" })).status, 400);
    assert.equal((await call("/v1/nothing")).status, 404);
  });
});
