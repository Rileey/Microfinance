/**
 * Sign-up and login. Spec: B-6.1, B-6.2, B-6.41 to B-6.45, B-7.1, B-7.2,
 * B-7.5; handoff 6.1, 7.1.
 *
 * The order in B-6.2 is deliberate and kept: OTP verify returns a **sign-up
 * token, not a full session**. Someone who can receive one SMS has proved they
 * hold the number, which is enough to set a password and a PIN. It is not
 * enough to be logged in.
 */
import { randomBytes, createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { MoneyError } from "../ledger/errors.ts";
import { setPassword, setPin } from "./credentials.ts";
import { verifyPassword } from "./credentials.ts";
import { recordDevice, trustDevice } from "./devices.ts";
import { sendOtp, verifyOtp, type OtpSender } from "./otp.ts";
import { revokeAllSessions, startSession, type SessionTokens } from "./tokens.ts";

const SIGNUP_TOKEN_TTL_MINUTES = 30;

/** Sign-up tokens are hashed at rest like every other bearer value. SHA-256
 *  rather than scrypt: the value is 32 random bytes, so there is nothing to
 *  brute-force and nothing to slow an attacker down about. */
const hashOpaque = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

export interface OtpIssued {
  readonly expiresAt: Date;
  readonly resendsLeft: number;
  /** Only from a stub sender. See otp.ts. */
  readonly code?: string | undefined;
}

/** B-6.41. */
export async function startSignup(
  client: PoolClient, sender: OtpSender, phone: string, requestIp?: string,
): Promise<OtpIssued> {
  // Deliberately does not reveal whether the number is already registered. An
  // endpoint that does is a user-enumeration oracle, and the next screen is
  // the same either way.
  const challenge = await sendOtp(client, sender, phone, "signup", requestIp);
  return {
    expiresAt: challenge.expiresAt,
    resendsLeft: challenge.resendsLeft,
    code: challenge.code,
  };
}

/** B-6.42: a sign-up token, not a session. */
export async function verifySignupOtp(
  client: PoolClient, phone: string, code: string,
): Promise<{ signupToken: string; expiresAt: Date }> {
  await verifyOtp(phone, "signup", code);

  const token = randomBytes(32).toString("base64url");
  const { rows } = await client.query<{ expires_at: Date }>(
    `INSERT INTO signup_tokens (phone, token_hash, expires_at)
     VALUES ($1, $2, now() + ($3 || ' minutes')::interval)
     RETURNING expires_at`,
    [phone, hashOpaque(token), SIGNUP_TOKEN_TTL_MINUTES]);

  return { signupToken: token, expiresAt: rows[0]!.expires_at };
}

export interface RegisterCommand {
  readonly signupToken: string;
  readonly password: string;
  readonly pin: string;
  readonly deviceKey: string;
  readonly deviceName?: string | undefined;
}

export interface RegisteredUser {
  readonly userId: string;
  readonly phone: string;
  readonly tokens: SessionTokens;
}

/**
 * B-6.43: set the password and PIN, and only now create the account.
 *
 * The user row is created here rather than at OTP verify, so an abandoned
 * sign-up leaves no account that cannot be logged into and no phone number
 * reserved against its owner. The tier is 0: B-6.4 raises it to 1 on a
 * successful BVN or NIN match, and nothing else may.
 */
export async function register(
  client: PoolClient, command: RegisterCommand,
): Promise<RegisteredUser> {
  const { rows } = await client.query<{ id: string; phone: string }>(
    `UPDATE signup_tokens SET consumed_at = now()
      WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now()
      RETURNING id, phone`, [hashOpaque(command.signupToken)]);

  const claim = rows[0];
  if (!claim) {
    throw new MoneyError("TOKEN_INVALID",
      "that sign-up token is not valid; verify the code again", {});
  }

  const existing = await client.query<{ id: string }>(
    `SELECT id FROM users WHERE phone = $1`, [claim.phone]);
  if (existing.rows[0]) {
    throw new MoneyError("PHONE_IN_USE", "that number already has an account", {});
  }

  const userId = (await client.query<{ id: string }>(
    `INSERT INTO users (phone, kyc_tier, status) VALUES ($1, 0, 'active')
     RETURNING id`, [claim.phone])).rows[0]!.id;

  // Both before any session exists, so there is no window in which an account
  // is reachable without a PIN.
  await setPassword(client, userId, command.password);
  await setPin(client, userId, command.pin);

  // This device came through the OTP, so it is trusted from the start. B-7.5's
  // cap is for devices that appear later.
  const device = await recordDevice(client, userId, command.deviceKey, command.deviceName);
  await trustDevice(client, userId, device.deviceId);

  return {
    userId,
    phone: claim.phone,
    tokens: await startSession(client, userId, device.deviceId),
  };
}

export interface LoginCommand {
  readonly phone: string;
  readonly password: string;
  readonly deviceKey: string;
  readonly deviceName?: string | undefined;
  readonly requestIp?: string | undefined;
}

export type LoginResult =
  | { readonly outcome: "session"; readonly userId: string; readonly tokens: SessionTokens }
  /** B-7.5: an unfamiliar device has to prove the phone again. */
  | { readonly outcome: "device_otp_required"; readonly otp: OtpIssued };

/** B-6.44. */
export async function login(
  client: PoolClient, sender: OtpSender, command: LoginCommand,
): Promise<LoginResult> {
  const { rows } = await client.query<{ id: string; status: string }>(
    `SELECT id, status FROM users WHERE phone = $1`, [command.phone]);
  const user = rows[0];

  // A wrong number and a wrong password give the same answer. Distinguishing
  // them tells an attacker which numbers have accounts.
  if (!user) {
    throw new MoneyError("PIN_INVALID", "those details do not match an account", {});
  }

  const check = await verifyPassword(user.id, command.password);
  if (!check.ok) {
    if (check.lockedUntil) {
      throw new MoneyError("PIN_LOCKED", "too many failed attempts", {
        locked_until: check.lockedUntil.toISOString(),
      });
    }
    // B-6.60: the client's countdown needs the number.
    throw new MoneyError("PIN_INVALID", "those details do not match an account", {
      attempts_remaining: check.attemptsRemaining ?? 0,
    });
  }

  if (user.status === "closed") {
    throw new MoneyError("TOKEN_REVOKED", "this account is closed", {});
  }

  const device = await recordDevice(
    client, user.id, command.deviceKey, command.deviceName);

  if (!device.trusted) {
    const otp = await sendOtp(client, sender, command.phone, "device", command.requestIp);
    return {
      outcome: "device_otp_required",
      otp: { expiresAt: otp.expiresAt, resendsLeft: otp.resendsLeft, code: otp.code },
    };
  }

  return {
    outcome: "session",
    userId: user.id,
    tokens: await startSession(client, user.id, device.deviceId),
  };
}

/** The second half of a login from a new device (B-7.5). */
export async function confirmDevice(
  client: PoolClient, phone: string, code: string, deviceKey: string,
): Promise<{ userId: string; tokens: SessionTokens }> {
  await verifyOtp(phone, "device", code);

  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM users WHERE phone = $1`, [phone]);
  const user = rows[0];
  if (!user) throw new MoneyError("OTP_INVALID", "no account for that number", {});

  const device = await recordDevice(client, user.id, deviceKey);
  await trustDevice(client, user.id, device.deviceId);

  return {
    userId: user.id,
    tokens: await startSession(client, user.id, device.deviceId),
  };
}

/**
 * B-7.2: changing either credential ends every session, including the one
 * making the change. The caller logs in again, which is the point: if the
 * change was made by someone else, their session goes too.
 */
export async function changePin(
  client: PoolClient, userId: string, newPin: string,
): Promise<void> {
  await setPin(client, userId, newPin);
  await revokeAllSessions(client, userId, "PIN changed (B-7.2)");
}

export async function changePassword(
  client: PoolClient, userId: string, newPassword: string,
): Promise<void> {
  await setPassword(client, userId, newPassword);
  await revokeAllSessions(client, userId, "password changed (B-7.2)");
}
