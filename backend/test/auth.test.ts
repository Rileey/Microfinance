/**
 * The transaction PIN. Spec: B-7.3, B-7.4, B-7.6, B-6.18, B-6.27, B-6.60.
 *
 * The two tests that matter most here are easy to miss:
 *
 *  - a wrong PIN on a debit must still count towards the lockout, even though
 *    the debit's transaction rolls back. Written the obvious way, the counter
 *    rolls back with it and the lockout never engages.
 *  - a debit must be impossible without a verified PIN. That one is enforced by
 *    the type system as well, so the test covers the runtime half.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { closePool, getPool, withTransaction } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { isMoneyError, type MoneyError } from "../src/ledger/errors.ts";
import { computeBalance, ensureWalletAccount, postTransaction } from "../src/ledger/ledgerService.ts";
import {
  MAX_PIN_ATTEMPTS, setPassword, setPin, verifyPassword, verifyPin,
} from "../src/auth/credentials.ts";
import { currentParams, hashSecret, needsRehash, verifySecret } from "../src/auth/hashing.ts";
import { buyBill } from "../src/bills/purchase.ts";
import { createUser, fundWallet, naira, resetDatabase, TEST_PIN, uuid } from "./helpers.ts";
import { FakeBillsProvider } from "./fakeBills.ts";

let bills: FakeBillsProvider;

before(async () => { await migrate(); });
beforeEach(async () => {
  await getPool().query(`TRUNCATE bill_orders CASCADE`);
  await resetDatabase();
  bills = new FakeBillsProvider();
});
after(async () => { await closePool(); });

const fundedUser = (amount = naira(50_000), tier = 3) =>
  withTransaction(async (client) => {
    const userId = await createUser(client, { tier });
    await fundWallet(client, userId, amount);
    return userId;
  });

const balanceOf = (userId: string) =>
  withTransaction(async (client) =>
    computeBalance(client, await ensureWalletAccount(client, userId)));

const airtime = (userId: string, pin: string, amount = naira(1_000)) => ({
  userId, service: "airtime" as const, biller: "MTN",
  customerRef: "+2348012345678", amountKobo: amount,
  idempotencyKey: uuid(), pin,
});

const counters = async (userId: string) => (await getPool().query<{
  failed_attempts: number; locked: boolean;
  // COALESCE because a NULL locked_until makes the comparison NULL, not false.
}>(`SELECT failed_attempts, COALESCE(locked_until > now(), false) AS locked
      FROM credentials WHERE user_id = $1`, [userId])).rows[0]!;

async function caught(fn: () => Promise<unknown>): Promise<MoneyError> {
  try {
    await fn();
  } catch (error) {
    assert.ok(isMoneyError(error), `expected a MoneyError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected a rejection");
}

// ----------------------------------------------------------------- hashing
describe("B-7.8 hashing", () => {
  it("never stores the secret, and verifies it back", async () => {
    const stored = await hashSecret("1357");
    assert.equal(stored.hash.includes("1357"), false);
    assert.equal(await verifySecret("1357", stored.hash, stored.params), true);
    assert.equal(await verifySecret("1358", stored.hash, stored.params), false);
  });

  it("salts, so the same PIN hashes differently every time", async () => {
    const a = await hashSecret("1357");
    const b = await hashSecret("1357");
    assert.notEqual(a.hash, b.hash);
  });

  it("treats a missing or malformed stored hash as a failure, not a pass", async () => {
    assert.equal(await verifySecret("1357", null, null), false);
    assert.equal(await verifySecret("1357", "", null), false);
    assert.equal(await verifySecret("1357", "garbage", null), false);
    assert.equal(await verifySecret("1357", "aa:bb", null), false);
  });

  it("knows when a hash was made with cheaper parameters", () => {
    const current = currentParams();
    assert.equal(needsRehash(current), false);
    assert.equal(needsRehash({ ...current, N: current.N / 2 }), true);
    assert.equal(needsRehash(null), true);
  });
});

// ------------------------------------------------- B-6.65 weak PIN rejection
describe("B-6.65 weak PINs are rejected server-side", () => {
  const set = (pin: string) => withTransaction(async (client) => {
    const userId = await createUser(client, { pin: null });
    await setPin(client, userId, pin);
  });

  it("requires exactly four digits", async () => {
    for (const bad of ["123", "12345", "abcd", "12 4", ""]) {
      assert.equal((await caught(() => set(bad))).code, "PIN_WEAK", bad);
    }
  });

  it("rejects four identical digits and sequences", async () => {
    for (const bad of ["0000", "1111", "1234", "4321", "6789"]) {
      assert.equal((await caught(() => set(bad))).code, "PIN_WEAK", bad);
    }
  });

  it("accepts an ordinary PIN", async () => {
    await set("1357");
  });

  it("holds a password floor until the policy is agreed", async () => {
    const short = withTransaction(async (client) => {
      const userId = await createUser(client, { pin: null });
      await setPassword(client, userId, "short");
    });
    assert.equal((await caught(() => short)).code, "PASSWORD_WEAK");
  });
});

// --------------------------------------------------- B-7.3 the PIN gate
describe("B-7.3 every debit needs a verified PIN", () => {
  it("rejects a wallet debit posted without one", async () => {
    const userId = await fundedUser();

    const error = await caught(() => withTransaction((client) =>
      postTransaction(client, {
        rule: "bill_purchase", userId, amountKobo: naira(1_000),
        type: "bills.airtime", idempotencyKey: uuid(),
      })));

    assert.equal(error.code, "PIN_REQUIRED");
    assert.equal(await balanceOf(userId), naira(50_000), "nothing moved");
  });

  it("lets a credit through without one", async () => {
    // A refund and a reversal put money back. Demanding a PIN for that would
    // mean a user could be unable to receive their own money.
    const userId = await fundedUser();
    await withTransaction((client) => postTransaction(client, {
      rule: "bill_refund", userId, amountKobo: naira(1_000),
      type: "bills.refund", idempotencyKey: uuid(),
    }));
    assert.equal(await balanceOf(userId), naira(51_000));
  });

  it("refuses a verification belonging to another user", async () => {
    const userId = await fundedUser();
    const other = await fundedUser();
    const proof = await verifyPin(other, TEST_PIN);

    await assert.rejects(() => withTransaction((client) =>
      postTransaction(client, {
        rule: "bill_purchase", userId, amountKobo: naira(1_000),
        type: "bills.airtime", idempotencyKey: uuid(), pinVerification: proof,
      })), /different user/);
  });

  it("refuses a stale verification", async () => {
    const userId = await fundedUser();
    const proof = await verifyPin(userId, TEST_PIN);
    const stale = { ...proof, verifiedAt: Date.now() - 120_000 };

    const error = await caught(() => withTransaction((client) =>
      postTransaction(client, {
        rule: "bill_purchase", userId, amountKobo: naira(1_000),
        type: "bills.airtime", idempotencyKey: uuid(), pinVerification: stale,
      })));
    assert.equal(error.code, "PIN_REVERIFY");
  });

  it("records which verification authorised the debit", async () => {
    const userId = await fundedUser();
    const result = await buyBill(bills, airtime(userId, TEST_PIN));

    const { rows } = await getPool().query<{ id: string | null }>(
      `SELECT metadata ->> 'pin_verification_id' AS id
         FROM transactions WHERE id = $1`, [result.transactionId]);
    assert.ok(rows[0]!.id, "the authorisation is on the record");
  });

  it("names the waiver when no user is present", async () => {
    const userId = await fundedUser();
    const waive = "approved admin reversal, two signatures (B-6.38)";

    const posted = await withTransaction((client) => postTransaction(client, {
      rule: "bill_purchase", userId, amountKobo: naira(1_000),
      type: "admin.correction", idempotencyKey: uuid(),
      pinPolicy: { waive },
    }));

    const { rows } = await getPool().query<{ waiver: string }>(
      `SELECT metadata ->> 'pin_waiver' AS waiver FROM transactions WHERE id = $1`,
      [posted.transactionId]);
    assert.equal(rows[0]!.waiver, waive);
  });

  it("stops a purchase with the wrong PIN before any provider call", async () => {
    const userId = await fundedUser();

    const error = await caught(() => buyBill(bills, airtime(userId, "2468")));

    assert.equal(error.code, "PIN_INVALID");
    assert.equal(bills.purchaseCalls.length, 0);
    assert.equal(await balanceOf(userId), naira(50_000));
  });
});

// --------------------------------------------------- B-7.4 the lockout
describe("B-7.4 five wrong PINs lock it for thirty minutes", () => {
  it("counts down and reports attempts remaining", async () => {
    const userId = await fundedUser();

    for (let attempt = 1; attempt < MAX_PIN_ATTEMPTS; attempt += 1) {
      const error = await caught(() => verifyPin(userId, "2468"));
      assert.equal(error.code, "PIN_INVALID");
      assert.equal(error.details.attempts_remaining, MAX_PIN_ATTEMPTS - attempt,
        `after ${attempt} wrong attempts`);
    }

    const locked = await caught(() => verifyPin(userId, "2468"));
    assert.equal(locked.code, "PIN_LOCKED");
    assert.ok(locked.details.locked_until, "the client needs the time to count to");
    assert.equal((await counters(userId)).locked, true);
  });

  it("refuses the correct PIN while locked", async () => {
    const userId = await fundedUser();
    for (let i = 0; i < MAX_PIN_ATTEMPTS; i += 1) {
      await caught(() => verifyPin(userId, "2468"));
    }

    const error = await caught(() => verifyPin(userId, TEST_PIN));
    assert.equal(error.code, "PIN_LOCKED");
  });

  it("counts a wrong PIN on a debit even though the debit rolls back", async () => {
    // The whole reason the counter is written in its own transaction. Posted
    // inside the money transaction, the increment would roll back with the
    // failed debit and the lockout would never engage.
    const userId = await fundedUser();

    for (let i = 0; i < 3; i += 1) {
      await caught(() => buyBill(bills, airtime(userId, "2468")));
    }

    assert.equal((await counters(userId)).failed_attempts, 3,
      "three failures, three counted");
    assert.equal(await balanceOf(userId), naira(50_000));
  });

  it("resets the counter only on a successful verification", async () => {
    const userId = await fundedUser();
    await caught(() => verifyPin(userId, "2468"));
    await caught(() => verifyPin(userId, "2468"));
    assert.equal((await counters(userId)).failed_attempts, 2);

    await verifyPin(userId, TEST_PIN);
    assert.equal((await counters(userId)).failed_attempts, 0);
  });

  it("lets a deliberate PIN change clear a lockout", async () => {
    const userId = await fundedUser();
    for (let i = 0; i < MAX_PIN_ATTEMPTS; i += 1) {
      await caught(() => verifyPin(userId, "2468"));
    }

    await withTransaction((client) => setPin(client, userId, "9753"));

    const proof = await verifyPin(userId, "9753");
    assert.equal(proof.userId, userId);
    assert.equal((await counters(userId)).locked, false);
  });

  it("does not let five concurrent guesses all through", async () => {
    const userId = await fundedUser();

    const results = await Promise.allSettled(
      Array.from({ length: MAX_PIN_ATTEMPTS + 2 }, () => verifyPin(userId, "2468")));

    assert.equal(results.every((r) => r.status === "rejected"), true);
    // Every attempt was serialised by the row lock, so the count is exact
    // rather than whatever five racing readers happened to see.
    const row = await counters(userId);
    assert.equal(row.locked, true);
  });

  it("gives a user with no PIN set nothing to brute-force", async () => {
    const userId = await withTransaction((client) =>
      createUser(client, { pin: null }));

    const error = await caught(() => verifyPin(userId, "1357"));
    assert.equal(error.code, "PIN_INVALID");
    const { rows } = await getPool().query(
      `SELECT 1 FROM credentials WHERE user_id = $1`, [userId]);
    assert.equal(rows.length, 0, "no row is created by guessing at one");
  });
});

// ------------------------------------------------------------- the password
describe("the login password", () => {
  it("verifies, and reports attempts remaining without saying why", async () => {
    const userId = await withTransaction(async (client) => {
      const id = await createUser(client, { pin: null });
      await setPassword(client, id, "correct horse battery");
      return id;
    });

    assert.deepEqual(await verifyPassword(userId, "correct horse battery"), { ok: true });

    const wrong = await verifyPassword(userId, "wrong horse battery");
    assert.equal(wrong.ok, false);
    assert.equal(typeof wrong.attemptsRemaining, "number");
  });

  it("keeps its counter separate from the PIN's", async () => {
    // A wrong password must not lock the PIN. They are typed in different
    // places, at different rates, by different threats.
    const userId = await fundedUser();
    await withTransaction((client) => setPassword(client, userId, "correct horse battery"));

    await verifyPassword(userId, "nope");
    await verifyPassword(userId, "nope");

    assert.equal((await counters(userId)).failed_attempts, 0);
    const proof = await verifyPin(userId, TEST_PIN);
    assert.equal(proof.userId, userId);
  });
});
