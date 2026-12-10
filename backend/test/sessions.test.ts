/**
 * Sign-up, login, sessions and device binding.
 * Spec: B-6.1, B-6.2, B-6.41 to B-6.45, B-7.1, B-7.2, B-7.5.
 *
 * The tests that carry the most weight here:
 *
 *  - a reused refresh token ends the whole family (B-7.1). That is the
 *    difference between detecting theft and noticing it.
 *  - a PIN change ends sessions **immediately**, not when the access token
 *    expires fifteen minutes later (B-7.2).
 *  - a new device's debits are capped (B-7.5), which only works because every
 *    debit records its device.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { closePool, getPool, withTransaction } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { isMoneyError, type MoneyError } from "../src/ledger/errors.ts";
import {
  changePassword, changePin, confirmDevice, login, register, startSignup,
  verifySignupOtp,
} from "../src/auth/signup.ts";
import {
  authenticate, readAccessToken, rotateSession,
} from "../src/auth/tokens.ts";
import { verifyPin } from "../src/auth/credentials.ts";
import { listDevices, recordDevice } from "../src/auth/devices.ts";
import { OTP_MAX_ATTEMPTS, OTP_MAX_RESENDS, sendOtp } from "../src/auth/otp.ts";
import { postTransaction } from "../src/ledger/ledgerService.ts";
import { fundWallet, naira, resetDatabase, uuid } from "./helpers.ts";
import { FakeOtpSender } from "./fakeOtp.ts";

let sms: FakeOtpSender;

const PHONE = "+2348011112222";
const DEVICE = "device-aaa";
const PASSWORD = "correct horse battery";
const PIN = "1357";

before(async () => {
  process.env.AUTH_TOKEN_SECRET ??= "a-test-signing-secret-of-ample-length!!";
  await migrate();
});
beforeEach(async () => {
  await getPool().query(
    `TRUNCATE otp_challenges, signup_tokens, refresh_tokens, devices CASCADE`);
  await resetDatabase();
  sms = new FakeOtpSender();
});
after(async () => { await closePool(); });

async function caught(fn: () => Promise<unknown>): Promise<MoneyError> {
  try {
    await fn();
  } catch (error) {
    assert.ok(isMoneyError(error), `expected a MoneyError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected a rejection");
}

/** The whole B-6.41 → B-6.43 path, which most tests need as a precondition. */
async function signUp(phone = PHONE, deviceKey = DEVICE) {
  // Three transactions, because in production these are three requests. The
  // OTP check reads on its own connection (see src/auth/otp.ts), so a code
  // created in the same uncommitted transaction would be invisible to it.
  const started = await withTransaction((client) =>
    startSignup(client, sms, phone, "203.0.113.7"));
  const verified = await withTransaction((client) =>
    verifySignupOtp(client, phone, started.code!));
  return withTransaction((client) => register(client, {
    signupToken: verified.signupToken, password: PASSWORD, pin: PIN,
    deviceKey, deviceName: "Test phone",
  }));
}

// ------------------------------------------------------------ B-6.1 the OTP
describe("B-6.1 the OTP", () => {
  it("is six digits and expires in five minutes", async () => {
    const issued = await withTransaction((client) =>
      startSignup(client, sms, PHONE));

    assert.match(sms.last().code, /^\d{6}$/);
    const minutes = (issued.expiresAt.getTime() - Date.now()) / 60_000;
    assert.ok(minutes > 4 && minutes <= 5, `expiry was ${minutes} minutes`);
  });

  it("never stores the code", async () => {
    await withTransaction((client) => startSignup(client, sms, PHONE));
    const { rows } = await getPool().query<{ code_hash: string }>(
      `SELECT code_hash FROM otp_challenges`);
    assert.equal(rows[0]!.code_hash.includes(sms.last().code), false);
  });

  it("replaces the code on resend rather than leaving two live", async () => {
    await withTransaction((client) => startSignup(client, sms, PHONE));
    const first = sms.last().code;
    await withTransaction((client) => startSignup(client, sms, PHONE));

    const { rows } = await getPool().query(
      `SELECT 1 FROM otp_challenges WHERE consumed_at IS NULL`);
    assert.equal(rows.length, 1, "one live challenge, not two");

    const stale = await caught(() => withTransaction((client) =>
      verifySignupOtp(client, PHONE, first)));  // separate transaction
    assert.equal(stale.code, "OTP_INVALID");
  });

  it("allows three resends and then refuses", async () => {
    for (let i = 0; i <= OTP_MAX_RESENDS; i += 1) {
      await withTransaction((client) => startSignup(client, sms, PHONE));
    }
    const error = await caught(() => withTransaction((client) =>
      startSignup(client, sms, PHONE)));
    assert.equal(error.code, "OTP_RESEND_LIMIT");
  });

  it("caps wrong guesses, which the handoff does not", async () => {
    await withTransaction((client) => startSignup(client, sms, PHONE));

    for (let i = 0; i < OTP_MAX_ATTEMPTS; i += 1) {
      const error = await caught(() => withTransaction((client) =>
        verifySignupOtp(client, PHONE, "000000")));
      assert.equal(error.code, "OTP_INVALID");
    }

    // Even the right code now fails: the challenge is spent.
    const after_ = await caught(() => withTransaction((client) =>
      verifySignupOtp(client, PHONE, sms.last().code)));
    assert.equal(after_.code, "OTP_INVALID");
  });

  it("refuses an expired code", async () => {
    await withTransaction((client) => startSignup(client, sms, PHONE));
    await getPool().query(
      `UPDATE otp_challenges SET expires_at = now() - interval '1 minute'`);

    const error = await caught(() => withTransaction((client) =>
      verifySignupOtp(client, PHONE, sms.last().code)));
    assert.equal(error.code, "OTP_EXPIRED");
  });

  it("will not let one code be spent twice", async () => {
    await withTransaction((client) => startSignup(client, sms, PHONE));
    const code = sms.last().code;
    await withTransaction((client) => verifySignupOtp(client, PHONE, code));

    const replay = await caught(() => withTransaction((client) =>
      verifySignupOtp(client, PHONE, code)));
    assert.equal(replay.code, "OTP_INVALID");
  });

  it("rate-limits by phone", async () => {
    // Five in an hour, counting resends, then the phone is done.
    for (let i = 0; i < 5; i += 1) {
      await getPool().query(`UPDATE otp_challenges SET consumed_at = now()`);
      await withTransaction((client) => startSignup(client, sms, PHONE));
    }
    const error = await caught(() => withTransaction((client) =>
      startSignup(client, sms, PHONE)));
    assert.equal(error.code, "OTP_RESEND_LIMIT");
  });

  it("rate-limits by source address across different numbers", async () => {
    for (let i = 0; i < 20; i += 1) {
      await withTransaction((client) =>
        sendOtp(client, sms, `+23480000000${String(i).padStart(2, "0")}`,
                "signup", "198.51.100.9"));
    }
    const error = await caught(() => withTransaction((client) =>
      startSignup(client, sms, "+2348099999999", "198.51.100.9")));
    assert.equal(error.code, "OTP_RESEND_LIMIT");
  });
});

// --------------------------------------------------- B-6.42 / B-6.43 sign-up
describe("B-6.42 sign-up returns a token, not a session", () => {
  it("hands back a sign-up token on OTP verify", async () => {
    await withTransaction((client) => startSignup(client, sms, PHONE));
    const verified = await withTransaction((client) =>
      verifySignupOtp(client, PHONE, sms.last().code));

    assert.ok(verified.signupToken.length > 20);
    const { rows } = await getPool().query<{ hash: string }>(
      `SELECT token_hash AS hash FROM signup_tokens`);
    assert.equal(rows[0]!.hash.includes(verified.signupToken), false,
      "stored hashed, like every other bearer value");
  });

  it("creates no account until the password and PIN are set", async () => {
    await withTransaction((client) => startSignup(client, sms, PHONE));
    await withTransaction((client) => verifySignupOtp(client, PHONE, sms.last().code));

    const { rows } = await getPool().query(`SELECT 1 FROM users WHERE phone = $1`, [PHONE]);
    assert.equal(rows.length, 0, "an abandoned sign-up leaves nothing behind");
  });

  it("registers at tier 0, with a session and a trusted device", async () => {
    const registered = await signUp();

    const { rows } = await getPool().query<{ kyc_tier: number }>(
      `SELECT kyc_tier FROM users WHERE id = $1`, [registered.userId]);
    assert.equal(rows[0]!.kyc_tier, 0, "only a BVN or NIN match raises this (B-6.4)");

    const devices = await withTransaction((client) =>
      listDevices(client, registered.userId));
    assert.equal(devices.length, 1);
    assert.equal(devices[0]!.trusted, true, "it came through the OTP");
    assert.ok(registered.tokens.accessToken);
  });

  it("will not reuse a sign-up token", async () => {
    await withTransaction((client) => startSignup(client, sms, PHONE));
    const verified = await withTransaction((client) =>
      verifySignupOtp(client, PHONE, sms.last().code));
    const command = {
      signupToken: verified.signupToken, password: PASSWORD, pin: PIN,
      deviceKey: DEVICE,
    };
    await withTransaction((client) => register(client, command));

    const error = await caught(() => withTransaction((client) =>
      register(client, command)));
    assert.equal(error.code, "TOKEN_INVALID");
  });

  it("refuses a second account on the same number", async () => {
    await signUp();
    await getPool().query(`UPDATE otp_challenges SET consumed_at = now()`);

    const error = await caught(() => signUp());
    assert.equal(error.code, "PHONE_IN_USE");
  });

  it("does not say whether a number is already registered", async () => {
    await signUp();
    await getPool().query(`UPDATE otp_challenges SET consumed_at = now()`);
    // Sending a code to a registered number behaves exactly as for a new one.
    const again = await withTransaction((client) => startSignup(client, sms, PHONE));
    assert.ok(again.expiresAt);
  });
});

// ------------------------------------------------------------ B-6.44 login
describe("B-6.44 login", () => {
  it("issues a session on a known device", async () => {
    const registered = await signUp();

    const result = await withTransaction((client) =>
      login(client, sms, { phone: PHONE, password: PASSWORD, deviceKey: DEVICE }));

    assert.equal(result.outcome, "session");
    assert.equal(result.outcome === "session" && result.userId, registered.userId);
  });

  it("gives the same answer for a wrong password and an unknown number", async () => {
    await signUp();

    const wrong = await caught(() => withTransaction((client) =>
      login(client, sms, { phone: PHONE, password: "nope", deviceKey: DEVICE })));
    const unknown = await caught(() => withTransaction((client) =>
      login(client, sms, { phone: "+2348099998888", password: "nope", deviceKey: DEVICE })));

    assert.equal(wrong.code, unknown.code);
    assert.equal(wrong.message, unknown.message);
  });

  it("reports attempts remaining, for the client's countdown", async () => {
    await signUp();
    const error = await caught(() => withTransaction((client) =>
      login(client, sms, { phone: PHONE, password: "nope", deviceKey: DEVICE })));
    assert.equal(typeof error.details.attempts_remaining, "number");
  });

  it("demands an OTP from a device it has not seen (B-7.5)", async () => {
    await signUp();

    const result = await withTransaction((client) =>
      login(client, sms, {
        phone: PHONE, password: PASSWORD, deviceKey: "device-bbb",
      }));

    assert.equal(result.outcome, "device_otp_required");
    assert.equal(sms.last().purpose, "device");
  });

  it("issues the session once the new device proves the number", async () => {
    await signUp();
    await withTransaction((client) =>
      login(client, sms, { phone: PHONE, password: PASSWORD, deviceKey: "device-bbb" }));

    const confirmed = await withTransaction((client) =>
      confirmDevice(client, PHONE, sms.last().code, "device-bbb"));

    assert.ok(confirmed.tokens.accessToken);
    const devices = await withTransaction((client) =>
      listDevices(client, confirmed.userId));
    assert.equal(devices.length, 2);
    assert.equal(devices.filter((d) => d.trusted).length, 2);
  });
});

// ----------------------------------------------- B-7.1 tokens and rotation
describe("B-7.1 access and refresh tokens", () => {
  it("expires the access token in fifteen minutes", async () => {
    const registered = await signUp();
    const claims = readAccessToken(registered.tokens.accessToken);
    const minutes = (claims.expiresAt - claims.issuedAt) / 60_000;
    assert.equal(minutes, 15);
  });

  it("rejects a token whose signature does not verify", async () => {
    const registered = await signUp();
    const [version, body] = registered.tokens.accessToken.split(".");

    for (const forged of [
      `${version}.${body}.not-the-signature`,
      `${version}.${body}`,
      "nonsense",
    ]) {
      const error = await caught(async () => readAccessToken(forged));
      assert.equal(error.code, "TOKEN_INVALID");
    }
  });

  it("authenticates, and reports the tier fresh rather than from the token", async () => {
    const registered = await signUp();
    await getPool().query(`UPDATE users SET kyc_tier = 2 WHERE id = $1`,
                          [registered.userId]);

    const session = await withTransaction((client) =>
      authenticate(client, registered.tokens.accessToken));
    assert.equal(session.kycTier, 2);
  });

  it("rotates, and the old refresh token stops working", async () => {
    const registered = await signUp();

    const rotated = await rotateSession(registered.tokens.refreshToken);
    assert.notEqual(rotated.refreshToken, registered.tokens.refreshToken);

    const reuse = await caught(() => rotateSession(registered.tokens.refreshToken));
    assert.equal(reuse.code, "TOKEN_REUSED");
  });

  it("ends the whole family when a spent token is presented again", async () => {
    // The point of B-7.1's reuse detection: a copied token means the attacker
    // has one, so the session it belongs to has to go too.
    const registered = await signUp();
    const second = await rotateSession(registered.tokens.refreshToken);

    await caught(() => rotateSession(registered.tokens.refreshToken));

    const live = await caught(() => rotateSession(second.refreshToken));
    assert.equal(live.code, "TOKEN_REUSED",
      "the legitimate holder is logged out as well, on purpose");

    const { rows } = await getPool().query<{ reason: string }>(
      `SELECT DISTINCT revoked_reason AS reason FROM refresh_tokens
        WHERE revoked_at IS NOT NULL`);
    assert.match(rows[0]!.reason, /reuse detected/);
  });

  it("refuses an expired refresh token", async () => {
    const registered = await signUp();
    await getPool().query(
      `UPDATE refresh_tokens SET expires_at = now() - interval '1 day'`);

    const error = await caught(() => rotateSession(registered.tokens.refreshToken));
    assert.equal(error.code, "TOKEN_EXPIRED");
  });
});

// ------------------------------------------- B-7.2 credential change revokes
describe("B-7.2 a credential change ends every session", () => {
  it("rejects an access token issued before a PIN change, at once", async () => {
    const registered = await signUp();
    const session = () => withTransaction((client) =>
      authenticate(client, registered.tokens.accessToken));

    await session();                                  // works before
    await withTransaction((client) => changePin(client, registered.userId, "9753"));

    const error = await caught(session);
    assert.equal(error.code, "TOKEN_REVOKED",
      "immediately, not when the fifteen minutes are up");
  });

  it("revokes the refresh tokens too", async () => {
    const registered = await signUp();
    await withTransaction((client) =>
      changePassword(client, registered.userId, "a different long password"));

    const error = await caught(() => rotateSession(registered.tokens.refreshToken));
    assert.equal(error.code, "TOKEN_REUSED");
  });

  it("lets the new PIN authorise a debit and the old one not", async () => {
    const registered = await signUp();
    await withTransaction((client) => changePin(client, registered.userId, "9753"));

    const proof = await verifyPin(registered.userId, "9753");
    assert.equal(proof.userId, registered.userId);

    const error = await caught(() => verifyPin(registered.userId, PIN));
    assert.equal(error.code, "PIN_INVALID");
  });
});

// --------------------------------------------------- B-7.5 the device cap
describe("B-7.5 a new device's debits are capped", () => {
  async function userWithDevice(trusted: boolean, balance = naira(100_000)) {
    const registered = await signUp();
    // Registration lands at tier 0, which cannot transact at all until BVN or
    // NIN verification (B-6.4). These tests are about the device cap, so the
    // user is moved to a tier that has limits.
    await getPool().query(`UPDATE users SET kyc_tier = 3 WHERE id = $1`,
                          [registered.userId]);
    await withTransaction((client) => fundWallet(client, registered.userId, balance));
    const device = await withTransaction((client) =>
      recordDevice(client, registered.userId, trusted ? DEVICE : "device-new"));
    return { userId: registered.userId, deviceId: device.deviceId };
  }

  const debit = (userId: string, proof: Awaited<ReturnType<typeof verifyPin>>,
                 amount = naira(5_000)) =>
    withTransaction((client) => postTransaction(client, {
      rule: "bill_purchase", userId, amountKobo: amount,
      type: "bills.airtime", idempotencyKey: uuid(), pinVerification: proof,
    }));

  it("allows a debit under the cap", async () => {
    const { userId, deviceId } = await userWithDevice(false);
    const proof = await verifyPin(userId, PIN, deviceId);
    const posted = await debit(userId, proof, naira(10_000));
    assert.equal(posted.status, "successful");
  });

  it("refuses the debit that crosses the cap, and says by how much", async () => {
    const { userId, deviceId } = await userWithDevice(false);

    // The cap is 20,000 naira (migration 010, configuration).
    await debit(userId, await verifyPin(userId, PIN, deviceId), naira(15_000));
    const error = await caught(async () =>
      debit(userId, await verifyPin(userId, PIN, deviceId), naira(6_000)));

    assert.equal(error.code, "NEW_DEVICE_CAP");
    assert.equal(error.details.cap_kobo, naira(20_000));
    assert.equal(error.details.spent_kobo, naira(15_000));
    assert.equal(error.details.window_hours, 24);
  });

  it("reads the cap from configuration, not from code", async () => {
    const { userId, deviceId } = await userWithDevice(false);
    await getPool().query(
      `UPDATE fraud_settings SET value_kobo = $1 WHERE key = 'new_device_cap_kobo'`,
      [naira(1_000)]);

    const error = await caught(async () =>
      debit(userId, await verifyPin(userId, PIN, deviceId), naira(2_000)));
    assert.equal(error.code, "NEW_DEVICE_CAP");
  });

  it("does not cap a trusted device past its window", async () => {
    const { userId, deviceId } = await userWithDevice(true);
    await getPool().query(
      `UPDATE devices SET trusted = true, trusted_at = now() - interval '48 hours'
        WHERE id = $1`, [deviceId]);

    const posted = await debit(
      userId, await verifyPin(userId, PIN, deviceId), naira(60_000));
    assert.equal(posted.status, "successful");
  });

  it("still caps a device trusted only moments ago", async () => {
    // The window runs from trust, so verifying a device does not immediately
    // hand it the whole balance.
    const { userId, deviceId } = await userWithDevice(true);
    const error = await caught(async () =>
      debit(userId, await verifyPin(userId, PIN, deviceId), naira(60_000)));
    assert.equal(error.code, "NEW_DEVICE_CAP");
  });

  it("refuses a device id that does not resolve", async () => {
    const { userId } = await userWithDevice(false);
    const proof = { ...await verifyPin(userId, PIN), deviceId: uuid() };

    const error = await caught(() => debit(userId, proof as never));
    assert.equal(error.code, "DEVICE_NOT_TRUSTED");
  });
});
