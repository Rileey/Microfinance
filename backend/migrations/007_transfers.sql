-- 007_transfers.sql — bank transfers out: name enquiry, dispatch, requery,
-- saved beneficiaries and the new-beneficiary cooling-off.
-- Spec: BACKEND_DEV_SPEC.md B-6.26 to B-6.31, B-8.7, B-8.10; handoff 6.4, 7.4.

BEGIN;

-- ---------------------------------------------------------------- name enquiry
--
-- B-6.26 says the client "cannot proceed without" the resolved account name.
-- Enforcing that in the client only makes it a UI convention, so the resolution
-- is persisted here and POST /transfers requires the id of a live one that
-- matches the destination. A transfer to an unresolved account is then rejected
-- by the server, which is where B-0.2 says every rule about money belongs.
CREATE TABLE name_enquiries (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id),
  bank_code      text NOT NULL,
  account_number text NOT NULL,
  account_name   text NOT NULL,
  provider       text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- Short-lived on purpose: an account can be closed or renamed, and a stale
  -- name shown at the confirm screen is how money reaches the wrong person.
  expires_at     timestamptz NOT NULL
);

CREATE INDEX name_enquiries_lookup
  ON name_enquiries (user_id, bank_code, account_number, created_at DESC);

-- ---------------------------------------------------------------- beneficiaries
-- B-6.31: saved only when the user asks, after a successful transfer.
CREATE TABLE beneficiaries (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id),
  bank_code      text NOT NULL,
  account_number text NOT NULL,
  account_name   text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, bank_code, account_number)
);

-- ------------------------------------------------------------------- transfers
CREATE TYPE transfer_state AS ENUM (
  'cooling_off',  -- accepted, not yet dispatched, wallet NOT yet debited
  'dispatched',   -- wallet debited into transfers_pending, partner called
  'confirmed',    -- partner confirmed; transfers_pending -> bank_settlement
  'reversed',     -- partner confirmed failure; money back in the wallet
  'cancelled'     -- stopped during cooling-off; nothing was ever posted
);

CREATE TABLE transfer_orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id),
  -- NULL while cooling off: there is no ledger transaction until dispatch,
  -- because nothing has been posted yet.
  transaction_id  uuid UNIQUE REFERENCES transactions(id),
  state           transfer_state NOT NULL,
  amount_kobo     bigint NOT NULL CHECK (amount_kobo > 0),
  bank_code       text NOT NULL,
  account_number  text NOT NULL,
  -- The name the partner resolved, copied in at acceptance. The receipt has to
  -- show who the money was sent to as the bank saw it, not as the user typed it.
  account_name    text NOT NULL,
  narration       text,
  -- Our own reference. Every requery uses this same value (B-3.3, handoff 6.4).
  request_id      text NOT NULL UNIQUE,
  idempotency_key text NOT NULL,
  provider        text,
  provider_ref    text,
  provider_status text,
  -- B-8.7 cooling-off: when this order becomes dispatchable. NULL once it is.
  dispatch_after  timestamptz,
  -- Requery schedule for a dispatched transfer the partner has not resolved.
  attempts        smallint NOT NULL DEFAULT 0,
  next_requery_at timestamptz,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at     timestamptz,
  -- One key, one transfer. Without this a retried POST /transfers could create
  -- a second order before the first one has a transaction row to replay from.
  UNIQUE (user_id, idempotency_key)
);

CREATE INDEX transfer_orders_due_dispatch ON transfer_orders (dispatch_after)
  WHERE state = 'cooling_off';

CREATE INDEX transfer_orders_requery ON transfer_orders (next_requery_at)
  WHERE next_requery_at IS NOT NULL AND resolved_at IS NULL;

-- Answers "has this user successfully sent to this account before?", which is
-- the cooling-off question (B-8.7).
CREATE INDEX transfer_orders_destination
  ON transfer_orders (user_id, bank_code, account_number, state);

COMMENT ON COLUMN transfer_orders.state IS
  'cooling_off holds no ledger entries. Everything from dispatched onward has '
  'the wallet already debited into transfers_pending (B-6.28).';

-- -------------------------------------------------------------- fraud settings
--
-- B-8.10: every threshold is configuration, changeable without a deploy. Kept
-- as rows rather than constants for the same reason tier_limits is a table.
CREATE TABLE fraud_settings (
  key         text PRIMARY KEY,
  value_kobo  bigint,
  value_int   integer,
  note        text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO fraud_settings (key, value_kobo, value_int, note) VALUES
  ('new_beneficiary_threshold_kobo', 5000000, NULL,
   'First transfer to a never-used destination at or above this amount cools '
   'off. 50,000 naira placeholder — B-8.7 says the figure needs sign-off.'),
  ('new_beneficiary_delay_minutes', NULL, 30,
   'How long such a transfer is held before dispatch. Placeholder pending the '
   'same sign-off.');

GRANT SELECT, INSERT, UPDATE, DELETE
  ON name_enquiries, beneficiaries, transfer_orders TO wallet_app;
-- Thresholds are changed by an admin action through the audit path, not by the
-- request-serving role.
GRANT SELECT ON fraud_settings TO wallet_app;
GRANT SELECT
  ON name_enquiries, beneficiaries, transfer_orders, fraud_settings TO wallet_readonly;

COMMIT;
