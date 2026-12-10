/**
 * The transaction PIN and the account password.
 * Spec: BACKEND_DEV_SPEC.md B-7.2 to B-7.4, B-7.7, B-6.2, B-6.60; handoff 7.1.
 *
 * Three rules shape this file.
 *
 * **B-7.3: the PIN authorises every debit, with no grace window.** So there is
 * no "PIN entered recently" flag and no session bit. Each debit carries a
 * `PinVerification`, which only `verifyPin` can produce, and `postTransaction`
 * refuses a wallet debit without one. A new money path cannot forget the PIN
 * because it cannot compile without it.
 *
 * **B-7.4: five wrong PINs lock it for 30 minutes.** The counter is written in
 * its own transaction, deliberately. If it were written inside the money
 * transaction, throwing `PIN_INVALID` would roll the increment back with
 * everything else and the lockout would never engage -- the control would look
 * implemented and do nothing.
 *
 * **B-7.6: the server never accepts "biometric verified" in place of a PIN.**
 * There is no parameter here that would let it.
 */
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { withTransaction } from "../db/pool.ts";
import { MoneyError } from "../ledger/errors.ts";
import {
  hashSecret, needsRehash, verifySecret, type HashParams,
} from "./hashing.ts";

/** B-7.4. */
const MAX_PIN_ATTEMPTS = 5;
const PIN_LOCK_MINUTES = 30;
const MAX_PASSWORD_ATTEMPTS = 10;
const PASSWORD_LOCK_MINUTES = 15;

/**
 * How long a verification authorises a debit. Not a grace window: it covers the
 * gap between verifying and posting inside one request, nothing more. A second
 * debit needs a second PIN entry.
 */
const VERIFICATION_TTL_MS = 60_000;

/**
 * Proof that a PIN was checked. The brand is unexported, so no caller can
 * construct one -- it has to come from `verifyPin`.
 */
declare const verified: unique symbol;

export interface PinVerification {
  readonly userId: string;
  /**
   * The device the PIN was entered on. Carried here rather than passed
   * separately so B-7.5's cap cannot be bypassed by a caller that forgets to
   * mention the device: the proof a debit must have is also the thing that says
   * where it came from. `null` only for a context with no device -- an admin
   * action or a worker.
   */
  readonly deviceId: string | null;
  readonly verifiedAt: number;
  readonly id: string;
  readonly [verified]: true;
}

export function assertFreshVerification(
  proof: PinVerification, userId: string,
): void {
  if (proof.userId !== userId) {
    throw new Error("PIN verification belongs to a different user");
  }
  if (Date.now() - proof.verifiedAt > VERIFICATION_TTL_MS) {
    throw new MoneyError("PIN_REVERIFY", "the PIN check has expired; ask again", {});
  }
}

/** ------------------------------------------------------------- setting them */

/** B-6.2: set at sign-up, both hashed. Returns nothing -- there is nothing safe
 *  to return. */
export async function setPin(
  client: PoolClient, userId: string, pin: string,
): Promise<void> {
  assertPinShape(pin);
  const stored = await hashSecret(pin);
  await client.query(
    `INSERT INTO credentials (user_id, pin_hash, pin_params, pin_updated_at,
                              failed_attempts, locked_until)
     VALUES ($1, $2, $3::jsonb, now(), 0, NULL)
     ON CONFLICT (user_id) DO UPDATE
       SET pin_hash = EXCLUDED.pin_hash, pin_params = EXCLUDED.pin_params,
           pin_updated_at = now(),
           -- B-7.4's counter resets on a deliberate change, not only on a
           -- successful entry: a user who has forgotten their PIN and reset it
           -- should not still be locked out.
           failed_attempts = 0, locked_until = NULL`,
    [userId, stored.hash, JSON.stringify(stored.params)]);
}

export async function setPassword(
  client: PoolClient, userId: string, password: string,
): Promise<void> {
  assertPasswordShape(password);
  const stored = await hashSecret(password);
  await client.query(
    `INSERT INTO credentials (user_id, password_hash, password_params,
                              password_updated_at)
     VALUES ($1, $2, $3::jsonb, now())
     ON CONFLICT (user_id) DO UPDATE
       SET password_hash = EXCLUDED.password_hash,
           password_params = EXCLUDED.password_params,
           password_updated_at = now(),
           password_failed_attempts = 0, password_locked_until = NULL`,
    [userId, stored.hash, JSON.stringify(stored.params)]);
}

/**
 * B-6.65 asks whether weak-PIN rejection is server-enforced. It is, and these
 * are the rules: four digits, not all the same, not a run. The handoff does not
 * list them, so they are a proposal -- but a server that accepts `0000` has
 * made the PIN decorative.
 */
function assertPinShape(pin: string): void {
  if (!/^\d{4}$/.test(pin)) {
    throw new MoneyError("PIN_WEAK", "the PIN must be exactly four digits", {});
  }
  if (/^(\d)\1{3}$/.test(pin)) {
    throw new MoneyError("PIN_WEAK", "the PIN cannot be four identical digits", {});
  }
  const runs = ["0123", "1234", "2345", "3456", "4567", "5678", "6789", "7890",
                "9876", "8765", "7654", "6543", "5432", "4321", "3210", "0987"];
  if (runs.includes(pin)) {
    throw new MoneyError("PIN_WEAK", "the PIN cannot be a sequence", {});
  }
}

function assertPasswordShape(password: string): void {
  // B-6.65 leaves the policy open. A length floor is the one rule worth more
  // than all the character-class rules together, so that is what is enforced
  // until the policy is agreed.
  if (password.length < 8) {
    throw new MoneyError("PASSWORD_WEAK", "the password must be at least 8 characters", {});
  }
}

/** ----------------------------------------------------------- verifying them */

interface CredentialRow {
  pin_hash: string | null;
  pin_params: HashParams | null;
  failed_attempts: number;
  locked_until: Date | null;
}

/**
 * Check a PIN and return proof. Throws `PIN_LOCKED` or `PIN_INVALID`, the
 * latter carrying `attempts_remaining` so the client can count down (B-6.60).
 *
 * Runs in its own transaction, for the reason given at the top of the file.
 */
export async function verifyPin(
  userId: string, pin: string, deviceId: string | null = null,
): Promise<PinVerification> {
  const outcome = await withTransaction(async (client) => {
    // The row is locked for the whole check, so five concurrent guesses cannot
    // each read `failed_attempts = 4` and all be allowed through.
    const { rows } = await client.query<CredentialRow>(
      `SELECT pin_hash, pin_params, failed_attempts, locked_until
         FROM credentials WHERE user_id = $1 FOR UPDATE`, [userId]);

    const row = rows[0];
    if (row?.locked_until && row.locked_until > new Date()) {
      return { kind: "locked" as const, lockedUntil: row.locked_until };
    }

    const ok = await verifySecret(pin, row?.pin_hash ?? null, row?.pin_params ?? null);

    if (!ok) {
      // No row at all still counts an attempt, if there is a row to count it
      // on. A user with no PIN set cannot be brute-forced into one.
      const attempts = (row?.failed_attempts ?? 0) + 1;
      const lock = attempts >= MAX_PIN_ATTEMPTS;
      if (row) {
        await client.query(
          `UPDATE credentials
              SET failed_attempts = $2,
                  locked_until = CASE WHEN $3 THEN now() + ($4 || ' minutes')::interval
                                      ELSE locked_until END
            WHERE user_id = $1`,
          [userId, lock ? 0 : attempts, lock, PIN_LOCK_MINUTES]);
      }
      return {
        kind: "invalid" as const,
        attemptsRemaining: Math.max(MAX_PIN_ATTEMPTS - attempts, 0),
        locked: lock,
      };
    }

    // B-7.4: the counter resets only here.
    await client.query(
      `UPDATE credentials SET failed_attempts = 0, locked_until = NULL
        WHERE user_id = $1`, [userId]);
    return { kind: "ok" as const, rehash: needsRehash(row!.pin_params) };
  });

  if (outcome.kind === "locked") {
    throw new MoneyError("PIN_LOCKED", "too many wrong PIN attempts", {
      locked_until: outcome.lockedUntil.toISOString(),
    });
  }

  if (outcome.kind === "invalid") {
    if (outcome.locked) {
      throw new MoneyError("PIN_LOCKED", "too many wrong PIN attempts", {
        locked_until: new Date(Date.now() + PIN_LOCK_MINUTES * 60_000).toISOString(),
      });
    }
    throw new MoneyError("PIN_INVALID", "that PIN is not correct", {
      attempts_remaining: outcome.attemptsRemaining,
    });
  }

  // A correct PIN hashed under older, cheaper parameters is upgraded in place
  // -- this is the only moment the plaintext is available to do it.
  if (outcome.rehash) {
    await withTransaction((client) => setPin(client, userId, pin));
  }

  return {
    userId, deviceId, verifiedAt: Date.now(), id: randomUUID(),
  } as PinVerification;
}

export interface PasswordCheck {
  readonly ok: boolean;
  readonly attemptsRemaining?: number | undefined;
  readonly lockedUntil?: Date | undefined;
}

/**
 * Check a password for login. Returns rather than throws: the caller decides
 * what to say, and a login endpoint must not distinguish "wrong password" from
 * "no such user" in its response (B-7.x, and the same reasoning as receipts).
 */
export async function verifyPassword(
  userId: string, password: string,
): Promise<PasswordCheck> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<{
      password_hash: string | null; password_params: HashParams | null;
      password_failed_attempts: number; password_locked_until: Date | null;
    }>(`SELECT password_hash, password_params, password_failed_attempts,
               password_locked_until
          FROM credentials WHERE user_id = $1 FOR UPDATE`, [userId]);

    const row = rows[0];
    if (row?.password_locked_until && row.password_locked_until > new Date()) {
      return { ok: false, lockedUntil: row.password_locked_until };
    }

    const ok = await verifySecret(
      password, row?.password_hash ?? null, row?.password_params ?? null);

    if (!ok) {
      const attempts = (row?.password_failed_attempts ?? 0) + 1;
      const lock = attempts >= MAX_PASSWORD_ATTEMPTS;
      if (row) {
        await client.query(
          `UPDATE credentials
              SET password_failed_attempts = $2,
                  password_locked_until = CASE WHEN $3
                    THEN now() + ($4 || ' minutes')::interval
                    ELSE password_locked_until END
            WHERE user_id = $1`,
          [userId, lock ? 0 : attempts, lock, PASSWORD_LOCK_MINUTES]);
      }
      return {
        ok: false,
        attemptsRemaining: Math.max(MAX_PASSWORD_ATTEMPTS - attempts, 0),
      };
    }

    await client.query(
      `UPDATE credentials
          SET password_failed_attempts = 0, password_locked_until = NULL
        WHERE user_id = $1`, [userId]);
    return { ok: true };
  });
}

export { MAX_PIN_ATTEMPTS };
