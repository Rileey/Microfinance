-- 004_webhooks.sql — virtual accounts and inbound provider events.
-- Spec: BACKEND_DEV_SPEC.md B-4.3, B-4.6, B-5.2, B-6.9 to B-6.15; handoff 5.1, 6.2.

BEGIN;

-- ------------------------------------------------------- virtual accounts
-- The NUBAN shown to the user. The funding worker looks a user up by account
-- number on every inflow, so the unique index is load-bearing (B-4.6).
CREATE TABLE virtual_accounts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid NOT NULL REFERENCES users(id),
  provider            text NOT NULL,
  account_number      text NOT NULL,
  bank_name           text NOT NULL,
  account_name        text NOT NULL,
  provider_account_id text,
  status              text NOT NULL DEFAULT 'active',
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX virtual_accounts_number ON virtual_accounts (account_number);
CREATE INDEX virtual_accounts_user ON virtual_accounts (user_id);

-- --------------------------------------------------------- webhook events
-- How far an event has got. `processed_at` alone (handoff 5.1) cannot express
-- "seen but deliberately not credited", which handoff 6.2.5 requires for a
-- held credit and a suspense item. Implementation addition.
CREATE TYPE webhook_status AS ENUM (
  'received',    -- stored, not yet processed
  'processed',   -- posted to the ledger
  'duplicate',   -- a provider retry of an event already processed
  'rejected',    -- signature invalid; never processed
  'unconfirmed', -- the provider's verify API did not confirm it (B-0.7)
  'suspense',    -- inflow to an unknown account number (handoff 6.2.5)
  'held',        -- would breach the tier balance cap (handoff 6.2.5)
  'failed'       -- processing errored; retryable
);

CREATE TABLE webhook_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider        text NOT NULL,
  event_id        text NOT NULL,
  payload         jsonb NOT NULL,
  signature_valid boolean NOT NULL,
  status          webhook_status NOT NULL DEFAULT 'received',
  attempts        smallint NOT NULL DEFAULT 0,
  last_error      text,
  transaction_id  uuid REFERENCES transactions(id),
  -- When the provider says the event happened, as opposed to when we stored it.
  -- Lets a late or out-of-order delivery be recognised as such.
  occurred_at     timestamptz,
  received_at     timestamptz NOT NULL DEFAULT now(),
  processed_at    timestamptz
);

-- B-4.3: deduplication belongs in the schema, not in application logic.
CREATE UNIQUE INDEX webhook_events_identity ON webhook_events (provider, event_id);

-- The worker claims by this index.
CREATE INDEX webhook_events_queue ON webhook_events (status, received_at)
  WHERE status IN ('received', 'failed');

-- Ops queues: suspense items and held credits both need a human (ADMIN A-3.9).
CREATE INDEX webhook_events_ops ON webhook_events (status, received_at)
  WHERE status IN ('suspense', 'held', 'unconfirmed');

GRANT SELECT, INSERT, UPDATE, DELETE ON virtual_accounts, webhook_events TO wallet_app;
GRANT SELECT ON virtual_accounts, webhook_events TO wallet_readonly;

COMMIT;
