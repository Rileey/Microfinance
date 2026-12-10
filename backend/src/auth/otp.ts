/**
 * Phone OTP. Spec: BACKEND_DEV_SPEC.md B-6.1, B-6.41, B-6.42, B-7.5;
 * handoff 6.1.
 *
 * B-6.1 gives four numbers and they are all here: six digits, five minutes,
 * three resends, rate-limited by phone and by IP. One thing it does not give is
 * a cap on wrong guesses, which is added and flagged -- a six-digit code with
 * unlimited attempts is not a six-digit code.
 */
import { randomInt } from "node:crypto";
import type { PoolClient } from "pg";
import { withTransaction } from "../db/pool.ts";
import { MoneyError } from "../ledger/errors.ts";
import { hashSecret, verifySecret, type HashParams } from "./hashing.ts";

const CODE_DIGITS = 6;
const TTL_MINUTES = 5;
const MAX_RESENDS = 3;
/** Not in the handoff. Flagged with B-6.1. */
const MAX_ATTEMPTS = 5;
/** B-6.1 rate limits; the figures are a proposal. */
const PER_PHONE_PER_HOUR = 5;
const PER_IP_PER_HOUR = 20;

export type OtpPurpose = "signup" | "login" | "device";

export interface OtpChallenge {
  readonly challengeId: string;
  readonly expiresAt: Date;
  readonly resendsLeft: number;
  /**
   * Only ever non-null when the sender is a stub. A real SMS provider is given
   * the code and it never comes back here -- returning it would make the OTP
   * decorative, and a test that reads it from the response is testing nothing.
   */
  readonly code?: string | undefined;
}

/** What actually sends the message. Provider choice is still open. */
export interface OtpSender {
  readonly name: string;
  send(phone: string, code: string, purpose: OtpPurpose): Promise<void>;
  /** True for a test or staging stub, which may reveal the code. */
  readonly revealsCode?: boolean | undefined;
}

export async function sendOtp(
  client: PoolClient,
  sender: OtpSender,
  phone: string,
  purpose: OtpPurpose,
  requestIp?: string | undefined,
): Promise<OtpChallenge> {
  await assertWithinRateLimits(client, phone, requestIp);

  const existing = await liveChallenge(client, phone, purpose);
  if (existing && existing.resend_count >= MAX_RESENDS) {
    throw new MoneyError("OTP_RESEND_LIMIT",
      "too many codes requested; wait for the current one to expire",
      { expires_at: existing.expires_at.toISOString() });
  }

  const code = String(randomInt(0, 10 ** CODE_DIGITS)).padStart(CODE_DIGITS, "0");
  const stored = await hashSecret(code);

  // A resend replaces the code rather than adding a second live one. Two valid
  // codes doubles the guessing surface for no benefit to the user.
  const { rows } = await client.query<{ id: string; expires_at: Date; resend_count: number }>(
    `INSERT INTO otp_challenges
       (phone, purpose, code_hash, code_params, expires_at, request_ip)
     VALUES ($1, $2::otp_purpose, $3, $4::jsonb,
             now() + ($5 || ' minutes')::interval, $6)
     ON CONFLICT (phone, purpose) WHERE consumed_at IS NULL DO UPDATE
       SET code_hash = EXCLUDED.code_hash, code_params = EXCLUDED.code_params,
           expires_at = EXCLUDED.expires_at,
           resend_count = otp_challenges.resend_count + 1,
           attempts = 0, request_ip = EXCLUDED.request_ip
     RETURNING id, expires_at, resend_count`,
    [phone, purpose, stored.hash, JSON.stringify(stored.params), TTL_MINUTES,
     requestIp ?? null]);

  const row = rows[0]!;
  await sender.send(phone, code, purpose);

  return {
    challengeId: row.id,
    expiresAt: row.expires_at,
    resendsLeft: Math.max(MAX_RESENDS - row.resend_count, 0),
    code: sender.revealsCode ? code : undefined,
  };
}

/**
 * Check a code and consume it. A code is single-use: verifying it twice must
 * not work, or an intercepted code stays usable after the user has spent it.
 */
/**
 * Owns its transaction rather than joining the caller's, for the same reason
 * the PIN counter does (auth/credentials.ts): a wrong code throws, and if the
 * increment were part of the caller's transaction it would roll back with the
 * rejection. The cap would then never engage and a six-digit code would be
 * guessable without limit. Found by a test that exhausted the attempts and
 * then succeeded with the right code.
 *
 * One consequence to know: this cannot see a challenge created by an
 * uncommitted transaction. In production that never arises -- sending and
 * verifying are two requests -- but a test that does both in one
 * `withTransaction` will not find the code.
 */
export async function verifyOtp(
  phone: string, purpose: OtpPurpose, code: string,
): Promise<void> {
  const outcome = await withTransaction((client) =>
    checkAndCount(client, phone, purpose, code));

  if (outcome.kind === "expired") {
    throw new MoneyError("OTP_EXPIRED", "that code has expired; request another", {});
  }
  if (outcome.kind === "none") {
    throw new MoneyError("OTP_INVALID", "no code was requested for this number", {});
  }
  if (outcome.kind === "exhausted") {
    throw new MoneyError("OTP_INVALID", "too many wrong attempts; request another code", {});
  }
  if (outcome.kind === "wrong") {
    throw new MoneyError("OTP_INVALID", "that code is not correct",
      { attempts_remaining: outcome.attemptsRemaining });
  }
}

type OtpOutcome =
  | { kind: "ok" } | { kind: "none" } | { kind: "expired" }
  | { kind: "exhausted" } | { kind: "wrong"; attemptsRemaining: number };

async function checkAndCount(
  client: PoolClient, phone: string, purpose: OtpPurpose, code: string,
): Promise<OtpOutcome> {
  // Locked for the check so concurrent guesses cannot each see the same count.
  const { rows } = await client.query<{
    id: string; code_hash: string; code_params: HashParams;
    expires_at: Date; attempts: number;
  }>(`SELECT id, code_hash, code_params, expires_at, attempts
        FROM otp_challenges
       WHERE phone = $1 AND purpose = $2::otp_purpose AND consumed_at IS NULL
       FOR UPDATE`, [phone, purpose]);

  const row = rows[0];
  if (!row) return { kind: "none" };
  if (row.expires_at <= new Date()) return { kind: "expired" };

  if (row.attempts >= MAX_ATTEMPTS) {
    // Consumed, not merely refused: leaving it live would let an attacker wait
    // out a counter that never resets.
    await client.query(
      `UPDATE otp_challenges SET consumed_at = now() WHERE id = $1`, [row.id]);
    return { kind: "exhausted" };
  }

  if (!(await verifySecret(code, row.code_hash, row.code_params))) {
    await client.query(
      `UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = $1`, [row.id]);
    return { kind: "wrong", attemptsRemaining: MAX_ATTEMPTS - (row.attempts + 1) };
  }

  await client.query(
    `UPDATE otp_challenges SET consumed_at = now() WHERE id = $1`, [row.id]);
  return { kind: "ok" };
}

async function liveChallenge(
  client: PoolClient, phone: string, purpose: OtpPurpose,
): Promise<{ resend_count: number; expires_at: Date } | null> {
  const { rows } = await client.query<{ resend_count: number; expires_at: Date }>(
    `SELECT resend_count, expires_at FROM otp_challenges
      WHERE phone = $1 AND purpose = $2::otp_purpose AND consumed_at IS NULL`,
    [phone, purpose]);
  return rows[0] ?? null;
}

/**
 * B-6.1: by phone and by IP. Counted from the challenge rows themselves, so
 * there is no second store to keep in step -- and a resend counts, because an
 * attacker enumerating numbers does it through resends.
 */
async function assertWithinRateLimits(
  client: PoolClient, phone: string, requestIp?: string | undefined,
): Promise<void> {
  const { rows } = await client.query<{ by_phone: string; by_ip: string }>(
    `SELECT
       COUNT(*) FILTER (WHERE phone = $1)::text AS by_phone,
       COUNT(*) FILTER (WHERE $2::inet IS NOT NULL AND request_ip = $2::inet)::text AS by_ip
       FROM otp_challenges
      WHERE created_at > now() - interval '1 hour'`, [phone, requestIp ?? null]);

  const row = rows[0]!;
  if (Number(row.by_phone) >= PER_PHONE_PER_HOUR) {
    throw new MoneyError("OTP_RESEND_LIMIT", "too many codes for this number", {});
  }
  if (Number(row.by_ip) >= PER_IP_PER_HOUR) {
    // Same code to the client: telling a caller which limit it hit tells it how
    // to spread the attack.
    throw new MoneyError("OTP_RESEND_LIMIT", "too many codes from this source", {});
  }
}

export { MAX_ATTEMPTS as OTP_MAX_ATTEMPTS, MAX_RESENDS as OTP_MAX_RESENDS };
