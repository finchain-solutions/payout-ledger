import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Conflict, InsufficientFunds, LedgerError, NotFound } from "../src/errors.js";
import { allocate, format, toMinor } from "../src/money.js";
import { fund, setup } from "./helpers.js";

describe("money", () => {
  it("parses strings only, with the right precision", () => {
    assert.equal(toMinor("19.99", "USD"), 1999n);
    assert.equal(toMinor("5", "JPY"), 5n);
    assert.equal(toMinor("0.000001", "USDC"), 1n);
    assert.equal(format(-5n, "USD"), "-0.05");
    for (const bad of [19.99, "19.999", "-1", "1e3", ""]) assert.throws(() => toMinor(bad, "USD"), LedgerError);
  });

  it("allocates without losing a unit", () => {
    for (let total = 0n; total < 200n; total += 7n) {
      const parts = allocate(total, [1n, 1n, 1n, 4n]);
      assert.equal(parts.reduce((a, b) => a + b, 0n), total);
    }
    assert.deepEqual(allocate(100n, [1n, 1n, 1n]), [34n, 33n, 33n]);
  });
});

describe("ledger", () => {
  let t: Awaited<ReturnType<typeof setup>>;
  before(async () => void (t = await setup()));
  after(() => t.db.close());

  const order = (key: string, amount = "100.00", seller = "acme") =>
    t.flows.run("order", { idempotencyKey: key, currency: "USD", amount, params: { seller } });

  it("splits an order into balanced lines", async () => {
    const transfer = await order("a1");
    assert.deepEqual(transfer.entries.map((e) => [e.direction, e.account, e.amount]), [
      ["debit", "psp:clearing/USD", "100.00"],
      ["credit", "platform:fees/USD", "10.30"],
      ["credit", "seller:acme/USD", "89.70"],
    ]);
  });

  it("is idempotent, and refuses a reused key with a different body", async () => {
    const first = await order("a2", "50.00", "idem");
    const second = await order("a2", "50.00", "idem");
    assert.equal(second.id, first.id);
    assert.equal(second.replayed, true);
    await assert.rejects(order("a2", "51.00", "idem"), Conflict);
    assert.equal((await t.ledger.balance("seller:idem", "USD")).posted, 4470n);
  });

  it("counts concurrent retries once", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => order("a3", "100.00", "race")));
    assert.equal(new Set(results.map((r) => r.id)).size, 1);
    assert.equal((await t.ledger.balance("seller:race", "USD")).posted, 8970n);
  });

  it("cannot be overdrawn by concurrent holds", async () => {
    await fund(t.flows, "busy", "100.00"); // 89.70 available
    const spend = (i: number) => t.ledger.transfer({
      idempotencyKey: `spend-${i}`, flow: "test", pending: true,
      lines: [
        { ...t.flows.account("seller:busy", "USD"), direction: "debit", amount: 2000n },
        { ...t.flows.account("cash:settlement", "USD"), direction: "credit", amount: 2000n },
      ],
    });
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => spend(i)));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 4);
    for (const r of results) if (r.status === "rejected") assert.ok(r.reason instanceof InsufficientFunds, String(r.reason));
    assert.equal((await t.ledger.balance("seller:busy", "USD")).available, 970n);
  });

  it("holds, captures and voids", async () => {
    const hold = await t.flows.run("order_escrow", { idempotencyKey: "h1", currency: "USD", amount: "80.00", params: { seller: "esc" } });
    assert.equal(hold.status, "pending");
    assert.deepEqual(await t.ledger.balance("seller:esc", "USD"), { posted: 0n, pendingIn: 7000n, pendingOut: 0n, available: 0n });
    assert.equal((await t.ledger.capture(hold.id)).status, "posted");
    assert.equal((await t.ledger.capture(hold.id)).replayed, true);
    await assert.rejects(t.ledger.voidTransfer(hold.id), Conflict);
    assert.equal((await t.ledger.balance("seller:esc", "USD")).available, 7000n);

    const second = await t.flows.run("order_escrow", { idempotencyKey: "h2", currency: "USD", amount: "80.00", params: { seller: "esc" } });
    await t.ledger.voidTransfer(second.id);
    assert.equal((await t.ledger.balance("seller:esc", "USD")).pendingIn, 0n);
    await assert.rejects(t.ledger.capture("trf_missing"), NotFound);
  });

  it("expires old holds", async () => {
    const hold = await t.ledger.transfer({
      idempotencyKey: "old", flow: "test", pending: true, expiresAt: new Date(Date.now() - 1000),
      lines: [
        { ...t.flows.account("psp:clearing", "USD"), direction: "debit", amount: 100n },
        { ...t.flows.account("seller:late", "USD"), direction: "credit", amount: 100n },
      ],
    });
    await assert.rejects(t.ledger.capture(hold.id), Conflict);
    assert.deepEqual(await t.ledger.expireHolds(), [hold.id]);
    assert.equal((await t.ledger.get(hold.id)).status, "voided");
  });

  it("splits a cart across sellers", async () => {
    const cart = await t.flows.run("cart", { idempotencyKey: "c1", currency: "USD", amount: "10.00", params: { items: { x: "3.00", y: "1.00" } } });
    assert.deepEqual(cart.entries.map((e) => e.amount), ["10.00", "0.80", "6.90", "2.30"]);
  });

  it("does not let parameters reach other accounts", async () => {
    await assert.rejects(order("p1", "10.00", "platform:fees"), LedgerError);
    await assert.rejects(order("p2", "10.00", "a/b"), LedgerError);
    await assert.rejects(t.flows.run("constructor", { idempotencyKey: "p3", currency: "USD", amount: "1.00" }), NotFound);
    await assert.rejects(order("p4", "0.10"), /Fees are larger/);
  });

  it("rejects unbalanced requests and protects entries inside Postgres", async () => {
    await assert.rejects(t.ledger.transfer({
      idempotencyKey: "u1", flow: "test",
      lines: [
        { ...t.flows.account("psp:clearing", "USD"), direction: "debit", amount: 100n },
        { ...t.flows.account("platform:fees", "USD"), direction: "credit", amount: 99n },
      ],
    }), /Unbalanced/);
    const real = await order("u2");
    await assert.rejects(t.db.query("UPDATE entries SET amount = amount + 1"), /append-only/);
    await assert.rejects(t.db.query("DELETE FROM entries"), /append-only/);
    await assert.rejects(t.db.query("UPDATE transfers SET status = 'voided' WHERE id = $1", [real.id]), /cannot be changed/);
    await assert.rejects(t.db.tx((q) => q.query(
      "INSERT INTO entries (transfer_id, account_id, direction, amount) VALUES ($1,'seller:acme/USD','credit',5)", [real.id])), /unbalanced/);
  });

  it("keeps its invariants, and notices a tampered balance", async () => {
    assert.deepEqual(await t.ledger.checkInvariants(), { ok: true, problems: [] });
    await t.db.query("UPDATE accounts SET posted = posted + 100 WHERE id = 'seller:acme/USD'");
    const result = await t.ledger.checkInvariants();
    assert.equal(result.ok, false);
    assert.match(result.problems[0]!, /seller:acme/);
  });
});
