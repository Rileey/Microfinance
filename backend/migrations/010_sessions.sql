-- 010_sessions.sql — OTP challenges, devices, and the refresh-token families.
-- Spec: BACKEND_DEV_SPEC.md B-6.1, B-6.2, B-7.1, B-7.2, B-7.5; handoff 6.1, 7.1.

BEGIN;

-- ------------------------------------------------------------------- the OTP
CREATE TYPE otp_purpose AS ENUM ('signup', 'login', 'device');

CREATE TABLE otp_challenges (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone        text NOT NULL,
  purpose      otp_purpose NOT NULL,
  -- Hashed, not stored. A six-digit code is a credential: a leaked database
  -- dump with live codes in it is an account takeover for everyone mid-signup.
  code_hash    text NOT NULL,
  code_params  jsonb NOT NULL,
  -- B-6.1: expires in 5 minutes, max 3 resends.
  expires_at   timestamptz NOT NULL,
  resend_count smallint NOT NULL DEFAULT 0,
  -- Not in the handoff. Without it a code is guessable at 1-in-a-million per
  -- try with unlimited tries, which is not 1-in-a-million.
  attempts     smallint NOT NULL DEFAULT 0,
  consumed_at  timestamptz,
  -- B-6.1 rate-limits by phone AND by IP, so the IP has to be recorded.
  request_ip   inet,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- One live challenge per phone and purpose; a resend updates it rather than
-- adding a second code that would also still work.
CREATE UNIQUE INDEX otp_challenges_live
  ON otp_challenges (phone, purpose) WHERE consumed_at IS NULL;

CREATE INDEX otp_challenges_by_phone ON otp_challenges (phone, created_at DESC);
CREATE INDEX otp_challenges_by_ip ON otp_challenges (request_ip, created_at DESC)
  WHERE request_ip IS NOT NULL;

-- ------------------------------------------------------- the sign-up token
-- B-6.42 returns a sign-up token on OTP verify, "not a full session". It
-- authorises exactly one thing: setting a password and PIN (B-6.43).
CREATE TABLE signup_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone       text NOT NULL,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------- devices
CREATE TABLE devices (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- The client's own identifier for the install. Treated as a label, never as
  -- proof: anyone can send any value, which is why a new one costs an OTP.
  device_key   text NOT NULL,
  name         text,
  -- B-7.5: debits from an untrusted device are capped for the first 24 hours.
  trusted      boolean NOT NULL DEFAULT false,
  trusted_at   timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, device_key)
);

CREATE INDEX devices_user ON devices (user_id, last_seen_at DESC);

-- -------------------------------------------------------- refresh families
--
-- B-7.1: rotating refresh tokens, and reuse of a spent token revokes the whole
-- family. A family is one login on one device; `replaced_by` makes the chain
-- walkable, which is what turns "this token was already used" into "revoke
-- everything descended from that login".
CREATE TABLE refresh_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id   uuid NOT NULL,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id   uuid REFERENCES devices(id) ON DELETE SET NULL,
  token_hash  text NOT NULL UNIQUE,
  issued_at   timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  revoked_at  timestamptz,
  revoked_reason text,
  replaced_by uuid REFERENCES refresh_tokens(id)
);

CREATE INDEX refresh_tokens_family ON refresh_tokens (family_id);
CREATE INDEX refresh_tokens_user ON refresh_tokens (user_id, issued_at DESC);

-- B-7.2: a password or PIN change revokes every session. Access tokens are
-- stateless for their 15 minutes, so revoking the refresh rows alone would
-- leave a stolen access token working for up to a quarter of an hour. Tokens
-- issued before this stamp are rejected, which makes the revocation immediate.
ALTER TABLE users
  ADD COLUMN sessions_valid_from timestamptz NOT NULL DEFAULT now();

COMMENT ON COLUMN users.sessions_valid_from IS
  'B-7.2: bumped on password or PIN change. Any access token issued earlier is '
  'refused, so revocation does not wait for the token to expire.';

-- B-7.5 / B-8.10: the cap and the trust window are configuration.
INSERT INTO fraud_settings (key, value_kobo, value_int, note) VALUES
  ('new_device_cap_kobo', 2000000, NULL,
   'Total debits allowed from an untrusted device in its first window. '
   '20,000 naira placeholder — B-7.5 does not give a figure.'),
  ('new_device_trust_hours', NULL, 24,
   'B-7.5 says 24 hours. Kept as configuration so it can be tightened.');

GRANT SELECT, INSERT, UPDATE, DELETE
  ON otp_challenges, signup_tokens, devices, refresh_tokens TO wallet_app;
-- No hashes for the reporting role; it can see that a device exists.
GRANT SELECT ON devices TO wallet_readonly;

COMMIT;
