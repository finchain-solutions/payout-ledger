/**
 * The rules that must never break are enforced by Postgres itself, not only by the application:
 *  - every transfer balances to zero per currency (deferred constraint trigger);
 *  - ledger entries are append-only;
 *  - a transfer only moves pending -> posted or pending -> voided;
 *  - accounts that may not go negative cannot (CHECK constraint).
 */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id            text PRIMARY KEY,
  name          text NOT NULL,
  currency      text NOT NULL,
  type          text NOT NULL CHECK (type IN ('asset','liability','revenue','expense')),
  allow_negative boolean NOT NULL DEFAULT false,
  posted        bigint NOT NULL DEFAULT 0,
  pending_in    bigint NOT NULL DEFAULT 0 CHECK (pending_in >= 0),
  pending_out   bigint NOT NULL DEFAULT 0 CHECK (pending_out >= 0),
  CONSTRAINT no_overdraft CHECK (allow_negative OR posted - pending_out >= 0)
);

CREATE TABLE IF NOT EXISTS transfers (
  id              text PRIMARY KEY,
  idempotency_key text NOT NULL UNIQUE,
  request_hash    text NOT NULL,
  flow            text NOT NULL,
  status          text NOT NULL CHECK (status IN ('pending','posted','voided')),
  metadata        jsonb NOT NULL DEFAULT '{}',
  expires_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at     timestamptz
);
CREATE INDEX IF NOT EXISTS transfers_pending ON transfers (expires_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS entries (
  id          bigserial PRIMARY KEY,
  transfer_id text NOT NULL REFERENCES transfers(id),
  account_id  text NOT NULL REFERENCES accounts(id),
  direction   text NOT NULL CHECK (direction IN ('debit','credit')),
  amount      bigint NOT NULL CHECK (amount > 0)
);
CREATE INDEX IF NOT EXISTS entries_transfer ON entries (transfer_id);
CREATE INDEX IF NOT EXISTS entries_account ON entries (account_id);

CREATE OR REPLACE FUNCTION check_transfer_balances() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM entries e JOIN accounts a ON a.id = e.account_id
    WHERE e.transfer_id = NEW.transfer_id
    GROUP BY a.currency
    HAVING sum(CASE e.direction WHEN 'debit' THEN e.amount ELSE -e.amount END) <> 0
  ) THEN
    RAISE EXCEPTION 'unbalanced transfer %', NEW.transfer_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger entries are append-only' USING ERRCODE = 'check_violation';
END $$;

CREATE OR REPLACE FUNCTION guard_transfer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status <> 'pending' OR NEW.status = 'pending'
     OR NEW.id <> OLD.id OR NEW.idempotency_key <> OLD.idempotency_key THEN
    RAISE EXCEPTION 'transfer % cannot be changed', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS entries_balance ON entries;
CREATE CONSTRAINT TRIGGER entries_balance AFTER INSERT ON entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_transfer_balances();
DROP TRIGGER IF EXISTS entries_append_only ON entries;
CREATE TRIGGER entries_append_only BEFORE UPDATE OR DELETE ON entries
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
DROP TRIGGER IF EXISTS transfers_guard ON transfers;
CREATE TRIGGER transfers_guard BEFORE UPDATE OR DELETE ON transfers
  FOR EACH ROW EXECUTE FUNCTION guard_transfer();

CREATE TABLE IF NOT EXISTS payouts (
  id              text PRIMARY KEY,
  idempotency_key text NOT NULL UNIQUE,
  request_hash    text NOT NULL,
  account_id      text NOT NULL REFERENCES accounts(id),
  amount          bigint NOT NULL CHECK (amount > 0),
  currency        text NOT NULL,
  destination     jsonb NOT NULL,
  status          text NOT NULL CHECK (status IN ('created','submitted','paid','failed','returned')),
  rail            text,
  provider_ref    text,
  transfer_id     text NOT NULL REFERENCES transfers(id),
  tried_rails     jsonb NOT NULL DEFAULT '[]',
  failure         text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payouts_open ON payouts (status) WHERE status IN ('created','submitted');
`;
