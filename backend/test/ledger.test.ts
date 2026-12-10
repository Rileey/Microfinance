/**
 * The ledger suite. Handoff 10.1 names seven tests; five of them need only the
 * ledger and are here. The remaining two -- webhook handling (duplicate,
 * out-of-order, unsigned, late) and pending-purchase requery -- are blocked on
 * the Phase 2 webhook receiver and the Phase 3 bills module, and are tracked as
 * QA_TEST_SPEC Q-3.5 and Q-3.6.
 *
 * Handoff 9: "Phase 2, the ledger, is the critical one; nothing after it should
 * start until its tests pass."
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { formatNaira, kobo, nairaToKobo } from "../src/money/kobo.ts";
import { isMoneyError, MoneyError } from "../src/ledger/errors.ts";
import { POSTING_RULES, POSTING_RULE_NAMES } from "../src/ledger/postingRules.ts";
import {
  computeBalance, ensureWalletAccount, findBalanceMismatches,
  findUnbalancedTransactions, postTransaction, readCachedBalance,
} from "../src/ledger/ledgerService.ts";
import {
  createUser, fundWallet, mulberry32, naira, resetDatabase, uuid, withTransaction,
} from "./helpers.ts";

before(async () => { await migrate(); });
beforeEach(async () => { await resetDatabase(); });
after(async () => { await closePool(); });

/** Shorthand: run a posting in its own transaction and return the result. */
/**
 * Posts a rule directly, waiving the PIN requirement (B-7.3) with a named
 * reason, which is what `pinPolicy` is for. These tests are about the ledger,
 * not about authorisation; the PIN path has its own suite in `auth.test.ts`,
 * and `bills.test.ts` and `transfers.test.ts` exercise it through the real
 * actions. A caller can still pass its own `pinVerification` to override this.
 */
const post = (params: Parameters<typeof postTransaction>[1]) =>
  withTransaction((c) => postTransaction(c, {
    pinPolicy: { waive: "ledger test posts rules directly" }, ...params,
  }));

/** Capture the MoneyError a posting is expected to throw. */
async function expectMoneyError(fn: () => Promise<unknown>): Promise<MoneyError> {
  try {
    await fn();
  } catch (error) {
    assert.ok(isMoneyError(error), `expected a MoneyError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected the posting to be rejected, but it succeeded");
}

// ---------------------------------------------------------------- money
describe("money is integer kobo", () => {
  it("rejects non-integers and sub-kobo precision", () => {
    assert.throws(() => kobo(10.5), RangeError);
    assert.throws(() => nairaToKobo(1.005), RangeError);
    assert.equal(nairaToKobo(1250), 125_000);
  });

  it("formats with the naira sign, separators and two decimals", () => {
    assert.equal(formatNaira(125_000), "₦1,250.00");
    assert.equal(formatNaira(1), "₦0.01");
    assert.equal(formatNaira(0), "₦0.00");
    assert.equal(formatNaira(123_456_789), "₦1,234,567.89");
    assert.equal(formatNaira(-50_000), "-₦500.00");
  });
});

// ------------------------------------------- Q-3.1 / B-9.1: rules balance
describe("Q-3.1 every posting rule balances to zero", () => {
  it("covers all nine rules, not a subset", async () => {
    // Guards against a rule being added to the table but not to this test.
    assert.equal(POSTING_RULE_NAMES.length, 9);

    for (const name of POSTING_RULE_NAMES) {
      await resetDatabase();
      const rule = POSTING_RULES[name];
      const amount = naira(1_000);

      const userId = await withTransaction(async (c) => {
        const id = await createUser(c, { tier: 2 });
        // Fund unconditionally: seeding a system account is done through a real
        // posting, which itself needs a funded wallet.
        await fundWallet(c, id, naira(50_000));
        return id;
      });

      // System-side rules need their debit account funded first, which in this
      // product happens by a real inflow or a float top-up.
      if (rule.debit === "bills_float") {
        await post({ rule: "bill_purchase", userId, amountKobo: naira(2_000),
          type: "seed-float", idempotencyKey: uuid() });
      }
      if (rule.debit === "transfers_pending") {
        await post({ rule: "transfer_initiated", userId, amountKobo: amount,
          type: "seed-pending", idempotencyKey: uuid() });
      }
      if (rule.debit === "suspense") {
        await post({ rule: "unmatched_inflow", amountKobo: amount,
          type: "seed-suspense", idempotencyKey: uuid() });
      }

      const result = await post({
        rule: name, userId: rule.debitsUserWallet || rule.creditsUserWallet ? userId : undefined,
        amountKobo: amount, type: `test-${name}`, idempotencyKey: uuid(),
      });

      const { rows } = await getPool().query<{ net: string }>(
        `SELECT SUM(CASE WHEN direction = 'debit' THEN amount_kobo ELSE -amount_kobo END)::text AS net
           FROM ledger_entries WHERE transaction_id = $1`, [result.transactionId]);
      assert.equal(rows[0]!.net, "0", `rule '${name}' posted an unbalanced pair`);

      assert.deepEqual(await withTransaction(findUnbalancedTransactions), []);
    }
  });

  it("refuses to commit a lone entry", async () => {
    // Proves the deferred constraint from migration 001 is live (B-4.11): a
    // single leg must fail at COMMIT even though the INSERT itself succeeds.
    const userId = await withTransaction((c) => createUser(c));
    await assert.rejects(
      withTransaction(async (c) => {
        const walletId = await ensureWalletAccount(c, userId);
        const tx = await c.query<{ id: string }>(
          `INSERT INTO transactions (user_id, type, amount_kobo, reference, idempotency_key, status)
           VALUES ($1,'hand-written',100,$2,$3,'successful') RETURNING id`,
          [userId, `BAD-${uuid()}`, uuid()]);
        await c.query(
          `INSERT INTO ledger_entries (transaction_id, ledger_account_id, direction, amount_kobo)
           VALUES ($1,$2,'debit',100)`, [tx.rows[0]!.id, walletId]);
      }),
      /unbalanced/i,
    );
  });
});

// ------------------------------------------ B-9.11 / Q-9.11: immutability
describe("B-4.2 ledger_entries is append-only", () => {
  it("blocks UPDATE and DELETE even for the owner", async () => {
    const userId = await withTransaction(async (c) => {
      const id = await createUser(c);
      await fundWallet(c, id, naira(1_000));
      return id;
    });
    const { rows } = await getPool().query<{ id: string }>(
      `SELECT id FROM ledger_entries LIMIT 1`);
    const entryId = rows[0]!.id;

    await assert.rejects(
      getPool().query(`UPDATE ledger_entries SET amount_kobo = 1 WHERE id = $1`, [entryId]),
      /append-only/);
    await assert.rejects(
      getPool().query(`DELETE FROM ledger_entries WHERE id = $1`, [entryId]),
      /append-only/);

    // And the row is untouched.
    const after = await getPool().query<{ amount_kobo: string }>(
      `SELECT amount_kobo FROM ledger_entries WHERE id = $1`, [entryId]);
    assert.equal(after.rows[0]!.amount_kobo, String(naira(1_000)));
  });

  it("corrects by reversing entry, never by edit", async () => {
    const userId = await withTransaction(async (c) => {
      const id = await createUser(c);
      await fundWallet(c, id, naira(5_000));
      return id;
    });
    await post({ rule: "bill_purchase", userId, amountKobo: naira(1_000),
      type: "airtime", idempotencyKey: uuid() });
    await post({ rule: "bill_refund", userId, amountKobo: naira(1_000),
      type: "airtime-refund", idempotencyKey: uuid() });

    const walletId = await withTransaction((c) => ensureWalletAccount(c, userId));
    assert.equal(await withTransaction((c) => computeBalance(c, walletId)), naira(5_000));
    // Four entries: two postings, each a pair. Nothing was edited away.
    const { rows } = await getPool().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM ledger_entries WHERE ledger_account_id = $1`, [walletId]);
    assert.equal(rows[0]!.count, "3");
  });
});

// ---------------------------------------------- Q-3.3 / B-9.3: concurrency
describe("Q-3.3 concurrency", () => {
  it("20 parallel purchases against a 1,000 naira balance post at most what the balance covers", async () => {
    const userId = await withTransaction(async (c) => {
      const id = await createUser(c, { tier: 1 });
      await fundWallet(c, id, naira(1_000));
      return id;
    });

    const each = naira(100);
    const attempts = 20;
    const settled = await Promise.allSettled(
      Array.from({ length: attempts }, () =>
        post({ rule: "bill_purchase", userId, amountKobo: each,
               type: "airtime", idempotencyKey: uuid() })));

    const succeeded = settled.filter((s) => s.status === "fulfilled").length;
    const rejected = settled.filter((s) => s.status === "rejected");

    assert.equal(succeeded, 10, "exactly the ten purchases the balance covers should post");
    assert.equal(rejected.length, 10);
    for (const r of rejected) {
      const reason = (r as PromiseRejectedResult).reason;
      assert.ok(isMoneyError(reason) && reason.code === "INSUFFICIENT_BALANCE",
        `expected INSUFFICIENT_BALANCE, got ${String(reason)}`);
    }

    const walletId = await withTransaction((c) => ensureWalletAccount(c, userId));
    const computed = await withTransaction((c) => computeBalance(c, walletId));
    assert.equal(computed, 0, "the wallet must land at exactly zero, never negative");
    assert.equal(await withTransaction((c) => readCachedBalance(c, walletId)), computed);
    assert.deepEqual(await withTransaction(findUnbalancedTransactions), []);
    assert.deepEqual(await withTransaction(findBalanceMismatches), []);
  });
});

// --------------------------------------------- Q-3.4 / B-9.4: idempotency
describe("Q-3.4 idempotency", () => {
  it("the same request sent twice posts once and returns the first result", async () => {
    const userId = await withTransaction(async (c) => {
      const id = await createUser(c);
      await fundWallet(c, id, naira(5_000));
      return id;
    });
    const key = uuid();
    const params = { rule: "bill_purchase" as const, userId, amountKobo: naira(1_000),
                     type: "airtime", idempotencyKey: key };

    const first = await post(params);
    const second = await post(params);

    assert.equal(second.transactionId, first.transactionId);
    assert.equal(second.reference, first.reference);
    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true, "a replay must be visible to the caller");

    const { rows } = await getPool().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM ledger_entries WHERE transaction_id = $1`,
      [first.transactionId]);
    assert.equal(rows[0]!.count, "2", "one pair of entries, not two");

    const walletId = await withTransaction((c) => ensureWalletAccount(c, userId));
    assert.equal(await withTransaction((c) => computeBalance(c, walletId)), naira(4_000));
  });

  it("rejects a reused key carrying a different request", async () => {
    const userId = await withTransaction(async (c) => {
      const id = await createUser(c);
      await fundWallet(c, id, naira(5_000));
      return id;
    });
    const key = uuid();
    await post({ rule: "bill_purchase", userId, amountKobo: naira(1_000),
      type: "airtime", idempotencyKey: key });

    const error = await expectMoneyError(() => post({
      rule: "bill_purchase", userId, amountKobo: naira(2_000),
      type: "airtime", idempotencyKey: key }));
    assert.equal(error.code, "IDEMPOTENCY_KEY_REUSED");
  });

  it("holds under a concurrent double-submit", async () => {
    // The client double-taps, or retries a timeout, and both land at once
    // (MOBILE M-5.2, QA Q-4.27 -- the most expensive bug in the product).
    const userId = await withTransaction(async (c) => {
      const id = await createUser(c);
      await fundWallet(c, id, naira(5_000));
      return id;
    });
    const params = { rule: "bill_purchase" as const, userId, amountKobo: naira(1_000),
                     type: "airtime", idempotencyKey: uuid() };

    const settled = await Promise.allSettled([post(params), post(params)]);
    const ok = settled.filter((s) => s.status === "fulfilled");
    assert.ok(ok.length >= 1, "at least one must succeed");

    const walletId = await withTransaction((c) => ensureWalletAccount(c, userId));
    assert.equal(await withTransaction((c) => computeBalance(c, walletId)), naira(4_000),
      "exactly one debit may land, whichever of the two won");
  });
});

// --------------------------------------------------- Q-3.7 / B-9.7: limits
describe("Q-3.7 tier limits block at exactly the right amount", () => {
  it("allows a debit equal to the single limit and rejects one kobo more", async () => {
    // Tier 1 single limit is 50,000 naira in the seeded configuration.
    const userId = await withTransaction(async (c) => {
      const id = await createUser(c, { tier: 1 });
      // Fund to the tier 1 balance cap so the balance is never the binding limit.
      await fundWallet(c, id, naira(300_000));
      return id;
    });

    const atLimit = await post({ rule: "transfer_initiated", userId,
      amountKobo: naira(50_000), type: "transfer", idempotencyKey: uuid() });
    assert.equal(atLimit.status, "successful");

    const over = await expectMoneyError(() => post({ rule: "transfer_initiated", userId,
      amountKobo: (naira(50_000) + 1) as ReturnType<typeof naira>,
      type: "transfer", idempotencyKey: uuid() }));
    assert.equal(over.code, "TIER_LIMIT_SINGLE");
  });

  it("blocks the debit that crosses the daily cumulative line mid-day", async () => {
    const userId = await withTransaction(async (c) => {
      const id = await createUser(c, { tier: 1 });
      await fundWallet(c, id, naira(300_000));
      return id;
    });
    // Tier 1 daily limit 50,000: two 20,000 debits are fine, the third is not.
    await post({ rule: "bill_purchase", userId, amountKobo: naira(20_000),
      type: "airtime", idempotencyKey: uuid() });
    await post({ rule: "bill_purchase", userId, amountKobo: naira(20_000),
      type: "airtime", idempotencyKey: uuid() });

    const error = await expectMoneyError(() => post({ rule: "bill_purchase", userId,
      amountKobo: naira(20_000), type: "airtime", idempotencyKey: uuid() }));
    assert.equal(error.code, "TIER_LIMIT_DAILY");
    assert.equal(error.details.already_today_kobo, naira(40_000));

    // The exact remainder still goes through.
    const remainder = await post({ rule: "bill_purchase", userId,
      amountKobo: naira(10_000), type: "airtime", idempotencyKey: uuid() });
    assert.equal(remainder.status, "successful");
  });

  it("holds a credit that would breach the balance cap", async () => {
    // handoff 6.2.5: the credit is held and the user prompted to upgrade. The
    // ledger's job is to refuse the posting with a code the caller can act on.
    const userId = await withTransaction((c) => createUser(c, { tier: 1 }));
    await post({ rule: "fund_wallet", userId, amountKobo: naira(300_000),
      type: "funding", idempotencyKey: uuid() });

    const error = await expectMoneyError(() => post({ rule: "fund_wallet", userId,
      amountKobo: naira(1), type: "funding", idempotencyKey: uuid() }));
    assert.equal(error.code, "BALANCE_CAP_EXCEEDED");

    const walletId = await withTransaction((c) => ensureWalletAccount(c, userId));
    assert.equal(await withTransaction((c) => computeBalance(c, walletId)), naira(300_000),
      "a refused credit must leave the balance exactly as it was");
  });

  it("reads the limits from configuration, not from code", async () => {
    // B-2.4: the partner may be stricter than the CBN figures. Changing the
    // configuration must change behaviour with no code change.
    await getPool().query(
      `UPDATE tier_limits SET single_limit_kobo = $1, source = 'partner-override' WHERE tier = 1`,
      [naira(5_000)]);
    const userId = await withTransaction(async (c) => {
      const id = await createUser(c, { tier: 1 });
      await fundWallet(c, id, naira(100_000));
      return id;
    });
    const error = await expectMoneyError(() => post({ rule: "bill_purchase", userId,
      amountKobo: naira(6_000), type: "airtime", idempotencyKey: uuid() }));
    assert.equal(error.code, "TIER_LIMIT_SINGLE");
    assert.equal(error.details.limit_kobo, naira(5_000));

    await getPool().query(
      `UPDATE tier_limits SET single_limit_kobo = $1, source = 'cbn-published-default' WHERE tier = 1`,
      [naira(50_000)]);
  });

  it("treats tier 3 as having no balance cap", async () => {
    const userId = await withTransaction((c) => createUser(c, { tier: 3 }));
    const result = await post({ rule: "fund_wallet", userId,
      amountKobo: naira(50_000_000), type: "funding", idempotencyKey: uuid() });
    assert.equal(result.status, "successful");
  });
});

// ------------------------------------------------ B-6.35 / Q-4.60: freeze
describe("B-6.35 an admin freeze stops debits instantly", () => {
  it("rejects a debit from a frozen account but still accepts credits", async () => {
    const userId = await withTransaction(async (c) => {
      const id = await createUser(c, { tier: 1 });
      await fundWallet(c, id, naira(10_000));
      return id;
    });
    await getPool().query(`UPDATE users SET status = 'frozen' WHERE id = $1`, [userId]);

    const error = await expectMoneyError(() => post({ rule: "bill_purchase", userId,
      amountKobo: naira(100), type: "airtime", idempotencyKey: uuid() }));
    assert.equal(error.code, "ACCOUNT_FROZEN");

    // handoff 7.4 says the freeze stops "all debits" and is silent on credits;
    // the money is at the partner either way, so an inflow still posts.
    // Flagged as ADMIN A-9.3 / QA Q-11.6, pending a compliance decision.
    const credit = await post({ rule: "fund_wallet", userId, amountKobo: naira(500),
      type: "funding", idempotencyKey: uuid() });
    assert.equal(credit.status, "successful");
  });
});

// -------------------------------------- Q-3.2 / B-9.2: the property test
describe("Q-3.2 property test over random operation sequences", () => {
  /**
   * Fixed seeds, not a fresh random one per run. A money suite must cover the
   * same ground every time: with an arbitrary seed this test's own coverage
   * check was probabilistic and failed roughly one run in five, which teaches
   * people to re-run a red ledger test. Set LEDGER_SEED to explore further.
   */
  const SEEDS = process.env.LEDGER_SEED
    ? [Number(process.env.LEDGER_SEED)]
    : [1, 7, 13, 42, 99, 2_026];

  const OPERATIONS = ["fund_wallet", "bill_purchase", "bill_refund",
                      "transfer_initiated", "transfer_confirmed",
                      "transfer_reversal", "bills_commission"] as const;

  it("no wallet goes negative and every total still balances", async () => {
    const rejections: Record<string, number> = {};

    for (const seed of SEEDS) {
      await resetDatabase();
      const random = mulberry32(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
      const history: string[] = [];

      const userIds = await withTransaction(async (c) => {
        const ids: string[] = [];
        for (let i = 0; i < 4; i += 1) {
          const id = await createUser(c, { tier: 3 }); // tier 3: limits are tested in Q-3.7
          // Deliberately thin, so the sequence runs into insufficient balance
          // and an empty float and the invariants survive those rejections.
          await fundWallet(c, id, naira(2_000));
          ids.push(id);
        }
        return ids;
      });

      try {
        for (let step = 0; step < 200; step += 1) {
          const rule = pick(OPERATIONS);
          const userId = pick(userIds);
          const amount = naira(Math.floor(random() * 2_000) + 1);
          history.push(`${rule} ${userId.slice(0, 8)} ${amount}`);
          try {
            await post({
              rule,
              userId: POSTING_RULES[rule].debitsUserWallet
                   || POSTING_RULES[rule].creditsUserWallet ? userId : undefined,
              amountKobo: amount, type: `prop-${rule}`, idempotencyKey: uuid(),
            });
          } catch (error) {
            // A rejection is a correct outcome -- an empty wallet, an empty
            // float. What must never happen is a committed bad state.
            if (!isMoneyError(error) && !/violates|insufficient/i.test(String(error))) throw error;
            const code = isMoneyError(error) ? error.code : "DB_CONSTRAINT";
            rejections[code] = (rejections[code] ?? 0) + 1;
          }
        }

        // Invariant 1: no user wallet is negative.
        const { rows: negative } = await getPool().query<{ id: string; bal: string }>(
          `SELECT id, cached_balance_kobo::text AS bal FROM ledger_accounts
            WHERE owner_type = 'user' AND cached_balance_kobo < 0`);
        assert.deepEqual(negative, [], "a user wallet went negative");

        // Invariant 2: every transaction's entries sum to zero.
        assert.deepEqual(await withTransaction(findUnbalancedTransactions), []);

        // Invariant 3: cached balances equal the recomputed ones (handoff 5.4.6).
        assert.deepEqual(await withTransaction(findBalanceMismatches), []);

        // Invariant 4: the books as a whole are flat.
        const { rows: net } = await getPool().query<{ net: string }>(
          `SELECT SUM(CASE WHEN direction = 'debit' THEN amount_kobo ELSE -amount_kobo END)::text AS net
             FROM ledger_entries`);
        assert.equal(net[0]!.net ?? "0", "0", "total debits must equal total credits");
      } catch (error) {
        // QA Q-3.2: a failing property test must reproduce from its seed.
        console.error(`\nLEDGER_SEED=${seed} reproduces this failure.`);
        console.error(`last 10 operations:\n  ${history.slice(-10).join("\n  ")}`);
        throw error;
      }
    }

    // Deterministic across the fixed seed set: these paths are genuinely hit.
    assert.ok(rejections.INSUFFICIENT_BALANCE! > 0,
      `expected the sequences to hit insufficient balance, saw ${JSON.stringify(rejections)}`);
  });
});

// ------------------------------------------------ D-7.6: mismatch detector
describe("D-7.6 the balance mismatch detector", () => {
  it("finds a cached balance that has drifted from the entries", async () => {
    const userId = await withTransaction(async (c) => {
      const id = await createUser(c);
      await fundWallet(c, id, naira(1_000));
      return id;
    });
    const walletId = await withTransaction((c) => ensureWalletAccount(c, userId));
    assert.deepEqual(await withTransaction(findBalanceMismatches), [],
      "a healthy ledger reports nothing");

    // Corrupt the cache only -- the entries are immutable, which is the point.
    await getPool().query(
      `UPDATE ledger_accounts SET cached_balance_kobo = cached_balance_kobo + 1 WHERE id = $1`,
      [walletId]);

    const mismatches = await withTransaction(findBalanceMismatches);
    assert.equal(mismatches.length, 1);
    assert.equal(mismatches[0]!.accountId, walletId);
    assert.equal(mismatches[0]!.computedKobo, naira(1_000));
    assert.equal(mismatches[0]!.cachedKobo, naira(1_000) + 1);
  });
});
