/**
 * Test fixtures. Every money test runs against a real PostgreSQL -- the
 * concurrency test exists to prove `SELECT ... FOR UPDATE`, which a mock
 * cannot exercise (QA_TEST_SPEC Q-3.3 / D-5.2).
 */
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { getPool, withTransaction } from "../src/db/pool.ts";
import { kobo, nairaToKobo, type Kobo } from "../src/money/kobo.ts";
import { postTransaction } from "../src/ledger/ledgerService.ts";
import { setPin } from "../src/auth/credentials.ts";

// Lowers the scrypt cost (src/auth/hashing.ts). Set here rather than in the
// npm script so a direct `node --test` run is not accidentally slow.
process.env.NODE_ENV ??= "test";

process.env.DATABASE_URL ??= process.env.TEST_DATABASE_URL
  ?? "postgres://localhost:5432/wallet_test";
// The concurrency test needs more clients than the default pool allows, or the
// pool serialises the very contention the test is trying to create.
process.env.PG_POOL_MAX ??= "30";

export { kobo, nairaToKobo, withTransaction };
export const naira = nairaToKobo;

export async function resetDatabase(): Promise<void> {
  // TRUNCATE rather than DELETE: ledger_entries blocks per-row DELETE by design
  // (B-4.2), and wallet_app is not granted TRUNCATE either.
  await getPool().query(
    `TRUNCATE ledger_entries, idempotency_records, transactions, credentials, users CASCADE`);
  // Not reached by the CASCADE above: an OTP challenge is keyed by phone and
  // IP, not by a user that exists yet. Left behind, yesterday's run counts
  // against today's per-IP limit (B-6.1, twenty an hour from 127.0.0.1) and
  // fails tests that have nothing to do with rate limiting.
  await getPool().query(`TRUNCATE otp_challenges`);
  await getPool().query(
    `DELETE FROM ledger_accounts WHERE owner_type = 'user'`);
  await getPool().query(`UPDATE ledger_accounts SET cached_balance_kobo = 0`);
  // Tier limits are configuration, and a test that overrides them must not
  // leak into the next test -- or the next run. Restored to the seeded CBN
  // defaults every time (B-2.4 / migration 002).
  await getPool().query(`
    UPDATE tier_limits SET single_limit_kobo = v.single, daily_limit_kobo = v.daily,
                           balance_cap_kobo = v.cap, source = 'cbn-published-default'
      FROM (VALUES (1,   5000000::bigint,   5000000::bigint,  30000000::bigint),
                   (2,  20000000::bigint,  20000000::bigint,  50000000::bigint),
                   (3, 500000000::bigint, 500000000::bigint,  NULL::bigint))
           AS v(tier, single, daily, cap)
     WHERE tier_limits.tier = v.tier`);
  // Fraud thresholds are configuration too (B-8.10), and a test that lowers one
  // must not change what the next test is measuring -- or what the *next run*
  // measures, since these rows are seeded by a migration and never truncated.
  //
  // Every row in `fraud_settings` has to be listed here. A row left out leaks
  // across runs, which is how the device cap came to be a hundredth of its
  // seeded value and two unrelated tests started failing.
  await getPool().query(`
    UPDATE fraud_settings SET value_kobo = v.kobo, value_int = v.int
      FROM (VALUES ('new_beneficiary_threshold_kobo', 5000000::bigint, NULL::int),
                   ('new_beneficiary_delay_minutes',  NULL::bigint,    30),
                   ('new_device_cap_kobo',            2000000::bigint, NULL),
                   ('new_device_trust_hours',         NULL::bigint,    24))
           AS v(key, kobo, int)
     WHERE fraud_settings.key = v.key`);

  // A guard, so the next person who adds a setting finds out here rather than
  // through a puzzling failure in an unrelated suite.
  const { rows } = await getPool().query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM fraud_settings`);
  if (Number(rows[0]!.count) !== 4) {
    throw new Error(
      `fraud_settings has ${rows[0]!.count} rows; resetDatabase restores 4. `
      + `Add the new setting to test/helpers.ts or it will leak between runs.`);
  }
}

/** Every test user gets this PIN. Debits need one (B-7.3). */
export const TEST_PIN = "1357";

export async function createUser(
  client: PoolClient,
  opts: { tier?: number; status?: string; pin?: string | null } = {},
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO users (phone, kyc_tier, status, first_name, last_name)
     VALUES ($1, $2, $3, 'Test', 'User') RETURNING id`,
    [`+234${Math.floor(Math.random() * 9_000_000_000 + 1_000_000_000)}`,
     opts.tier ?? 1, opts.status ?? "active"]);
  const userId = rows[0]!.id;
  // `pin: null` makes a user with no PIN set, for the tests that need one.
  if (opts.pin !== null) await setPin(client, userId, opts.pin ?? TEST_PIN);
  return userId;
}

/** Put money in a wallet the way the product does: a partner inflow. */
export async function fundWallet(
  client: PoolClient, userId: string, amount: Kobo,
): Promise<void> {
  await postTransaction(client, {
    rule: "fund_wallet", userId, amountKobo: amount,
    type: "funding", idempotencyKey: randomUUID(),
  });
}

/** A seeded PRNG so a property-test failure reproduces from its printed seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const uuid = randomUUID;
