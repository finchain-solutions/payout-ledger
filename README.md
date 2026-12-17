# Payout Ledger

[![tests](https://github.com/finchain-solutions/payout-ledger/actions/workflows/tests.yml/badge.svg)](https://github.com/finchain-solutions/payout-ledger/actions/workflows/tests.yml)
![node](https://img.shields.io/badge/node-20%2B-blue)
![license](https://img.shields.io/badge/license-MIT-green)

**Double-entry ledger and payout engine for marketplaces, PayFacs and creator platforms.** TypeScript + Postgres.

Take one payment, split it between sellers and the platform, hold it in escrow, pay it out over the cheapest rail,
and prove every day that no cent was created or lost.

```bash
npm ci
npm run demo      # a marketplace day on an embedded Postgres: no server, no network
```

## The problems it solves

| What goes wrong in real payment systems | How this project handles it |
|---|---|
| A retry charges or pays twice | Every write takes an idempotency key, bound to a hash of the request. Concurrent retries count once |
| Two payouts spend the same balance | Accounts are row-locked in a fixed order; a `CHECK` constraint forbids overdraft |
| A provider times out and someone "just retries" on another rail | The money stays reserved. The same rail is asked what happened; it is resubmitted only if never received |
| Rounding loses a cent in a three-way split | Exactly one remainder line, and largest-remainder allocation |
| A bug writes a one-sided entry | A deferred constraint trigger rejects any transfer that does not balance per currency |
| Someone "fixes" history in the database | Entries are append-only; transfers can only go `pending → posted` or `pending → voided` |
| A payout is returned by the bank days later | A new, linked reversing transfer; history is never edited |
| The provider's report does not match | Reconciliation lists unknown, missing, mismatched and duplicated payouts |

The rules that must never break live **in Postgres**, not only in application code.

## Money flows are data

`flows/marketplace.yaml` describes who pays whom. A new fee or split is a change to this file, not to the code:

```yaml
order_escrow:                 # held until the buyer confirms delivery
  hold: true
  hold_ttl_hours: 336
  debit: psp:clearing
  credit:
    - { account: platform:fees, percent: "12.5" }
    - { account: "seller:{seller}", remainder: true }
```

```ts
const hold = await flows.run("order_escrow", {
  idempotencyKey: "order-42", currency: "USD", amount: "400.00", params: { seller: "bolt" },
});
await ledger.capture(hold.id);            // or voidTransfer(hold.id)

await payouts.request({
  idempotencyKey: "payout-42", account: "seller:bolt", currency: "USD", amount: "300.00",
  destination: { type: "card", card_token: "tok_bolt123" },
});
```

Amounts are strings in the API and `bigint` minor units inside. Floats are refused. Parameters placed in account
names are restricted, so a caller cannot reach `platform:fees` through a `seller` field.

## Payout lifecycle

```
            reserve (pending transfer)
request ──► created ──► submitted ──► paid ──► returned (reversing transfer)
               ▲            │
               │            ├─ definite rejection ─► next eligible rail
               └────────────┘
                            ├─ no rail left ───────► failed (reservation released)
                            └─ timeout ────────────► stays submitted; recover() asks the same rail
```

Rails implement one interface (`submit`, `status`). The router picks the cheapest rail that supports the
currency, destination type and amount.

> **The included rails (ACH, RTP, SEPA Instant, push-to-card, stablecoin) are sandbox adapters.** They model
> limits, rejections and timeouts, and move no money. Production needs an adapter for your bank, acquirer or
> wallet provider.

## Run the server

```bash
export DATABASE_URL=postgres://user:pass@localhost:5432/payouts
export API_KEY=$(openssl rand -hex 32) WEBHOOK_SECRET=$(openssl rand -hex 32)
export PAYOUT_RAILS=sandbox
npm run build && npm start        # http://127.0.0.1:8080, plus a worker every 30 s
```

| Endpoint | Purpose |
|---|---|
| `POST /v1/flows/{flow}` | run a money flow (`Idempotency-Key` header) |
| `POST /v1/transfers/{id}/capture` · `/void` | two-phase transfers |
| `GET /v1/transfers/{id}` · `GET /v1/accounts/{name}/{currency}` | read |
| `POST /v1/payouts` · `GET /v1/payouts/{id}` | payouts (`Idempotency-Key` header) |
| `POST /v1/webhooks/{rail}` | `X-Signature: t=…,v1=HMAC-SHA256("rail.t.body")`, 5-minute window |
| `POST /v1/reconcile/{rail}` | compare a settlement report |
| `GET /v1/invariants` | debits equal credits, balances match entries |

All other calls need `Authorization: Bearer $API_KEY`.

## Tests

```bash
npm test                                   # embedded Postgres
DATABASE_URL=postgres://... npm test       # a real server
```

24 tests cover splits and rounding, idempotency under concurrency, overdraft attempts, holds and expiry, database
triggers, rail fallback, timeouts, bank returns, reconciliation, webhook signatures and the HTTP API. CI runs them
on the embedded database (Node 20 and 22) and on Postgres 16.

## Before production

- Write real rail adapters and test their failure modes in the provider's sandbox.
- One API key is not enough: add per-client credentials, roles and approval limits for large payouts.
- Store destination data encrypted or tokenised; keep card data with a PCI-compliant provider.
- Add KYC/KYB of sellers and sanctions screening before paying out
  (see [aml-transaction-monitor](https://github.com/finchain-solutions/aml-transaction-monitor)).
- Holding customer funds is a regulated activity in most markets: check your licensing model.
- Use versioned schema migrations instead of the startup script.

## Built by FinChain Solutions

Payments, fintech and blockchain engineering. Need payouts, a ledger or a PayFac back end?
[finchain-solutions.com](https://finchain-solutions.com)

MIT licensed.
