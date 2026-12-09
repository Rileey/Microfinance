-- 006_bills.sql — bill orders and the requery schedule for pending purchases.
-- Spec: BACKEND_DEV_SPEC.md B-6.16 to B-6.25; handoff 5.1, 6.3.

BEGIN;

CREATE TYPE bill_service AS ENUM ('airtime', 'data', 'electricity', 'tv');

CREATE TABLE bill_orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id  uuid NOT NULL UNIQUE REFERENCES transactions(id),
  service         bill_service NOT NULL,
  biller          text NOT NULL,              -- MTN, IKEDC, DStv ...
  customer_ref    text NOT NULL,              -- phone, meter or smartcard
  -- Prepaid electricity returns a token the user must key into the meter.
  -- It is the whole value of the purchase to them, so it is stored, not logged.
  token           text,
  provider_status text,
  -- The aggregator is called with our own reference so a requery is always
  -- possible with the same request_id (B-3.3 / handoff 6.3.5).
  request_id      text NOT NULL UNIQUE,
  -- Requery schedule for a purchase left pending (handoff 6.3.8).
  attempts        smallint NOT NULL DEFAULT 0,
  next_requery_at timestamptz,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at     timestamptz
);

CREATE INDEX bill_orders_requery ON bill_orders (next_requery_at)
  WHERE next_requery_at IS NOT NULL AND resolved_at IS NULL;

CREATE INDEX bill_orders_service ON bill_orders (service, created_at DESC);

COMMENT ON COLUMN bill_orders.next_requery_at IS
  'When to ask the aggregator again about a pending purchase. NULL once '
  'resolved. Backed off 1/5/15/60 minutes per handoff 6.3.8.';

GRANT SELECT, INSERT, UPDATE, DELETE ON bill_orders TO wallet_app;
GRANT SELECT ON bill_orders TO wallet_readonly;

COMMIT;
