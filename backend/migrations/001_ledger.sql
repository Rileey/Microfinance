-- 001_ledger.sql — core tables and the double-entry ledger.
-- Spec: BACKEND_DEV_SPEC.md §4 (B-4.1 .. B-4.11), handoff §5.1-§5.4.
-- Forward-only (B-1.12). Money is BIGINT kobo everywhere (B-0.4 / §5.4.1).

BEGIN;

-- ---------------------------------------------------------------- users
CREATE TYPE user_status AS ENUM ('active', 'frozen', 'closed');

CREATE TABLE users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone       text NOT NULL UNIQUE,
  email       text UNIQUE,
  first_name  text,
  last_name   text,
  dob         date,
  kyc_tier    smallint NOT NULL DEFAULT 0 CHECK (kyc_tier BETWEEN 0 AND 3),
  status      user_status NOT NULL DEFAULT 'active',
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Auth secrets kept apart from profile data (§5.1).
CREATE TABLE credentials (
  user_id        uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  password_hash  text,
  pin_hash       text,
  failed_attempts smallint NOT NULL DEFAULT 0,
  locked_until   timestamptz
);

-- ------------------------------------------------------- ledger accounts
CREATE TYPE ledger_owner_type AS ENUM ('user', 'system');

-- Which side increases this account. A user wallet is our liability to the
-- customer, so a credit increases it; money held at the partner is an asset,
-- so a debit increases it. Without this, "balance" has no unambiguous sign
-- and the posting rules in handoff 5.3 cannot be read back consistently.
-- (Implementation addition: handoff 5.1 lists no such column.)
CREATE TYPE ledger_normal_side AS ENUM ('debit', 'credit');

CREATE TABLE ledger_accounts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_type ledger_owner_type NOT NULL,
  owner_id   uuid,
  code       text NOT NULL,
  currency   char(3) NOT NULL DEFAULT 'NGN' CHECK (currency = 'NGN'),
  normal_side ledger_normal_side NOT NULL,
  -- Cached balance for fast reads; the entries remain the truth (B-4.18 / §5.4.6).
  cached_balance_kobo bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A user account must name its owner; a system account must not.
  CONSTRAINT ledger_accounts_owner_shape CHECK (
    (owner_type = 'user'   AND owner_id IS NOT NULL) OR
    (owner_type = 'system' AND owner_id IS NULL)
  )
);

-- B-4.7
CREATE UNIQUE INDEX ledger_accounts_identity
  ON ledger_accounts (owner_type, COALESCE(owner_id, '00000000-0000-0000-0000-000000000000'::uuid), code, currency);

-- --------------------------------------------------------- transactions
CREATE TYPE transaction_status AS ENUM ('pending', 'successful', 'failed');

CREATE TABLE transactions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid REFERENCES users(id),
  type            text NOT NULL,
  status          transaction_status NOT NULL DEFAULT 'pending',
  amount_kobo     bigint NOT NULL CHECK (amount_kobo > 0),
  fee_kobo        bigint NOT NULL DEFAULT 0 CHECK (fee_kobo >= 0),
  reference       text NOT NULL UNIQUE,                 -- B-4.5
  idempotency_key text NOT NULL,
  provider        text,
  provider_ref    text,
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz
);

-- B-4.4: scoped per user, since keys are client-generated.
CREATE UNIQUE INDEX transactions_idempotency
  ON transactions (COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid), idempotency_key);

-- B-4.8 / B-4.9
CREATE INDEX transactions_user_recent ON transactions (user_id, created_at DESC);
CREATE INDEX transactions_status_age  ON transactions (status, created_at);

-- Replay store for Idempotency-Key (B-4.16): the first response, and a hash of
-- the request body so a repeated key with a different body is rejected.
CREATE TABLE idempotency_records (
  scope          text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash   text NOT NULL,
  transaction_id uuid REFERENCES transactions(id),
  response       jsonb NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, idempotency_key)
);

-- -------------------------------------------------------- ledger entries
CREATE TYPE ledger_direction AS ENUM ('debit', 'credit');

CREATE TABLE ledger_entries (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id    uuid NOT NULL REFERENCES transactions(id),
  ledger_account_id uuid NOT NULL REFERENCES ledger_accounts(id),
  direction         ledger_direction NOT NULL,
  -- B-4.1: direction carries the sign, never the amount.
  amount_kobo       bigint NOT NULL CHECK (amount_kobo > 0),
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX ledger_entries_account_time ON ledger_entries (ledger_account_id, created_at);
CREATE INDEX ledger_entries_transaction  ON ledger_entries (transaction_id);

-- B-4.2 / D-3.5: the table is immutable. A trigger blocks UPDATE and DELETE for
-- every role, including a superuser who bypasses the grants in 002.
CREATE OR REPLACE FUNCTION ledger_entries_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION
    'ledger_entries is append-only: % blocked. Corrections are new reversing entries (handoff 5.4.5).',
    TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER ledger_entries_no_update
  BEFORE UPDATE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entries_immutable();

CREATE TRIGGER ledger_entries_no_delete
  BEFORE DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entries_immutable();

-- B-4.11: debits must equal credits per transaction. Checked at COMMIT, so a
-- posting function may insert the two legs in either order inside one
-- transaction, but can never commit an unbalanced pair.
CREATE OR REPLACE FUNCTION ledger_transaction_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  net bigint;
BEGIN
  SELECT COALESCE(SUM(CASE WHEN direction = 'debit' THEN amount_kobo ELSE -amount_kobo END), 0)
    INTO net
    FROM ledger_entries
   WHERE transaction_id = NEW.transaction_id;

  IF net <> 0 THEN
    RAISE EXCEPTION
      'transaction % is unbalanced: debits minus credits = % kobo (handoff 5.4.2)',
      NEW.transaction_id, net
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER ledger_entries_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_transaction_balanced();

COMMIT;
