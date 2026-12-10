-- 009_credentials.sql — password and PIN storage, and the PIN lockout counter.
-- Spec: BACKEND_DEV_SPEC.md B-7.3, B-7.4, B-7.7, B-7.8, B-6.2; handoff 7.1.

BEGIN;

-- `credentials` already exists (migration 001) with password_hash, pin_hash,
-- failed_attempts and locked_until. B-7.4 names the last two for the PIN, so
-- they stay the PIN's; the password gets its own pair. One shared counter would
-- mean a wrong password locking the PIN, and the two have different threat
-- models: a password is typed once a session, a PIN on every debit.
ALTER TABLE credentials
  ADD COLUMN password_failed_attempts smallint NOT NULL DEFAULT 0,
  ADD COLUMN password_locked_until    timestamptz,
  -- Which algorithm and parameters each hash was made with. Without this,
  -- raising the cost later means either rejecting every existing credential or
  -- guessing how each one was hashed.
  ADD COLUMN password_params jsonb,
  ADD COLUMN pin_params      jsonb,
  -- B-7.2: every session is revoked on a password or PIN change. The token
  -- layer compares its issue time against these.
  ADD COLUMN password_updated_at timestamptz,
  ADD COLUMN pin_updated_at      timestamptz,
  ADD COLUMN created_at          timestamptz NOT NULL DEFAULT now();

COMMENT ON COLUMN credentials.failed_attempts IS
  'Consecutive wrong PINs. B-7.4: five locks the PIN for 30 minutes. Reset '
  'only by a successful verification, and written in its own transaction so a '
  'rolled-back debit cannot roll back the count.';

COMMENT ON COLUMN credentials.pin_params IS
  'Hash algorithm and cost parameters, so the cost can be raised without '
  'invalidating credentials hashed under the old ones (B-7.8).';

GRANT SELECT, INSERT, UPDATE ON credentials TO wallet_app;
-- Deliberately no DELETE: removing a credential row would silently remove the
-- PIN requirement from every debit for that user.
REVOKE DELETE ON credentials FROM wallet_app;
-- The read-only role must never see a hash, even though it is a hash. It has
-- no reason to, and `wallet_readonly` is the role handed to reporting.
REVOKE ALL ON credentials FROM wallet_readonly;

COMMIT;
