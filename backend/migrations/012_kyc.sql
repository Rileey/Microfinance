-- 012_kyc.sql — identity verification, consent, and the virtual-account job.
-- Spec: B-2.6, B-4.10, B-6.3 to B-6.8, B-8.2, B-8.3; handoff 6.1, 7.2.

BEGIN;

CREATE TYPE kyc_record_type AS ENUM ('bvn', 'nin', 'id_document', 'selfie', 'address');
CREATE TYPE kyc_record_status AS ENUM ('pending', 'verified', 'mismatch', 'failed');

CREATE TABLE kyc_records (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type          kyc_record_type NOT NULL,
  status        kyc_record_status NOT NULL DEFAULT 'pending',
  provider      text NOT NULL,
  provider_ref  text,
  -- B-8.3: the identifier is stored masked (221****8901) and never in full.
  -- The full value's only job is the provider lookup, which happens in the
  -- request that receives it; keeping it afterwards adds risk and no capability.
  identifier_masked text,
  -- B-4.10 requires a managed key service for this, which is infrastructure
  -- this code does not have yet. So it stays NULL rather than holding
  -- plaintext under a column named "encrypted": a field that lies about being
  -- encrypted is worse than an empty one. See the backend README.
  encrypted_payload bytea,
  -- What the comparison decided, with no identity data in it. B-6.4 forbids
  -- returning the record's name, DOB or any partial-match detail to the
  -- client; this is for staff, and it holds booleans, not values.
  match_summary jsonb,
  verified_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX kyc_records_user ON kyc_records (user_id, created_at DESC);
-- One verified identity record of each kind per user.
CREATE UNIQUE INDEX kyc_records_verified_identity
  ON kyc_records (user_id, type) WHERE status = 'verified';

-- B-2.6 / B-6.7: consent and lawful basis, as a stored event. Append-only,
-- because a consent record that can be edited is not evidence of anything.
CREATE TABLE consent_records (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose      text NOT NULL,
  lawful_basis text NOT NULL,
  policy_version text NOT NULL,
  granted_at   timestamptz NOT NULL DEFAULT now(),
  request_ip   inet
);

CREATE INDEX consent_records_user ON consent_records (user_id, granted_at DESC);

CREATE OR REPLACE FUNCTION consent_records_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION
    'consent_records is append-only: % blocked. Withdrawal is a new record (B-2.6).',
    TG_OP USING ERRCODE = 'restrict_violation';
END; $$;

CREATE TRIGGER consent_records_no_update BEFORE UPDATE ON consent_records
  FOR EACH ROW EXECUTE FUNCTION consent_records_immutable();
CREATE TRIGGER consent_records_no_delete BEFORE DELETE ON consent_records
  FOR EACH ROW EXECUTE FUNCTION consent_records_immutable();

-- ------------------------------------------------- the virtual-account job
--
-- B-6.8: creating the account at the partner can fail after KYC has already
-- succeeded, and a user must never be stranded as "tier 1 with no account
-- number". So it is a job with a visible state and a retry schedule, not a
-- call inside the KYC request.
CREATE TYPE provisioning_status AS ENUM ('pending', 'succeeded', 'failed');

CREATE TABLE virtual_account_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  status        provisioning_status NOT NULL DEFAULT 'pending',
  -- Our own reference, so a retry asks the partner about the same request
  -- rather than creating a second account for one user.
  request_id    text NOT NULL UNIQUE,
  attempts      smallint NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz
);

CREATE INDEX virtual_account_requests_queue
  ON virtual_account_requests (next_attempt_at)
  WHERE status = 'pending';

-- One virtual account per user. Without this a retry that cannot see the
-- first account would quietly give a user two NUBANs, and an inflow to the
-- forgotten one would look like an unmatched payment.
CREATE UNIQUE INDEX virtual_accounts_one_per_user
  ON virtual_accounts (user_id) WHERE status = 'active';

GRANT SELECT, INSERT, UPDATE ON kyc_records TO wallet_app;
GRANT SELECT, INSERT ON consent_records TO wallet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON virtual_account_requests TO wallet_app;
-- Reporting may see that a record exists and what it decided; never a payload.
GRANT SELECT (id, user_id, type, status, provider, provider_ref,
              identifier_masked, verified_at, created_at)
  ON kyc_records TO wallet_readonly;
GRANT SELECT ON consent_records, virtual_account_requests TO wallet_readonly;

COMMIT;
