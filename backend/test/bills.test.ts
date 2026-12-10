/**
 * Bill purchases. This carries handoff 10.1's seventh and last test --
 * "a mocked aggregator timeout stays pending, then resolves correctly on
 * requery for both success and failure" -- which closes the 10.1 suite.
 *
 * The rule under test, handoff 6.3.8: never refund a pending purchase until the
 * aggregator confirms failure, or the user gets both the airtime and the money
 * back.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { closePool, getPool, withTransaction } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { isMoneyError } from "../src/ledger/errors.ts";
import {
  computeBalance, ensureWalletAccount, findBalanceMismatches,
  findUnbalancedTransactions,
} from "../src/ledger/ledgerService.ts";
import {
  buyBill, requiresVerification,
} from "../src/bills/purchase.ts";
import {
  runBillsRequeryWorker, stuckPendingPurchases,
} from "../src/workers/billsRequeryWorker.ts";
import { MAX_REQUERY_ATTEMPTS } from "../src/providers/requery.ts";
import { recordDevice, trustDevice } from "../src/auth/devices.ts";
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

async function fundedUser(amount = naira(10_000), tier = 2): Promise<string> {
  return withTransaction(async (client) => {
    const userId = await createUser(client, { tier });
    await fundWallet(client, userId, amount);
    return userId;
  });
}

const balanceOf = (userId: string) =>
  withTransaction(async (client) =>
    computeBalance(client, await ensureWalletAccount(client, userId)));

const airtime = (userId: string, amount = naira(1_000)) => ({
  userId, service: "airtime" as const, biller: "MTN",
  customerRef: "+2348012345678", amountKobo: amount, idempotencyKey: uuid(), pin: TEST_PIN,
});

/** Make every due requery fire now, rather than waiting out the back-off. */
const clearBackoff = () => getPool().query(
  `UPDATE bill_orders SET next_requery_at = now() - interval '1 second'
    WHERE resolved_at IS NULL`);

const orderRow = async (transactionId: string) => (await getPool().query<{
  attempts: number; token: string | null; resolved: boolean;
  due: boolean; last_error: string | null; status: string;
}>(`SELECT o.attempts, o.token, o.resolved_at IS NOT NULL AS resolved,
           o.next_requery_at IS NOT NULL AS due, o.last_error, t.status::text
      FROM bill_orders o JOIN transactions t ON t.id = o.transaction_id
     WHERE o.transaction_id = $1`, [transactionId])).rows[0]!;

// ------------------------------------------------------- the happy path
describe("a successful purchase", () => {
  it("debits once, marks successful and stores the token", async () => {
    const userId = await fundedUser();
    bills.purchaseBehaviour = { kind: "success", token: "1234-5678-9012-3456" };

    const result = await buyBill(bills, {
      ...airtime(userId), service: "electricity", biller: "IKEDC",
      customerRef: "04123456789",
    });

    assert.equal(result.status, "successful");
    assert.equal(result.token, "1234-5678-9012-3456");
    assert.equal(await balanceOf(userId), naira(9_000));

    const order = await orderRow(result.transactionId);
    assert.equal(order.status, "successful");
    assert.equal(order.token, "1234-5678-9012-3456");
    assert.equal(order.resolved, true);
    assert.equal(order.due, false, "a resolved order is never requeried again");
  });

  it("calls the aggregator with our own request id", async () => {
    const userId = await fundedUser();
    const result = await buyBill(bills, airtime(userId));
    assert.equal(bills.purchaseCalls.length, 1);
    assert.match(bills.purchaseCalls[0]!.requestId, /^BILL-/);
    assert.equal(result.status, "successful");
  });

  it("verifies the customer for electricity and TV only", () => {
    assert.equal(requiresVerification("electricity"), true);
    assert.equal(requiresVerification("tv"), true);
    assert.equal(requiresVerification("airtime"), false);
    assert.equal(requiresVerification("data"), false);
  });
});

// --------------------------------------------- a clear failure refunds
describe("handoff 6.3.7 a clear failure refunds", () => {
  it("restores the balance exactly once and marks the purchase failed", async () => {
    const userId = await fundedUser();
    bills.purchaseBehaviour = { kind: "failure", reason: "biller rejected the number" };

    const result = await buyBill(bills, airtime(userId));

    assert.equal(result.status, "failed");
    assert.equal(result.reason, "biller rejected the number");
    assert.equal(await balanceOf(userId), naira(10_000), "money back, to the kobo");

    const order = await orderRow(result.transactionId);
    assert.equal(order.status, "failed");
    assert.equal(order.resolved, true);
    assert.equal(order.due, false);

    // The refund is a new reversing pair, not an edit (handoff 5.4.5).
    const { rows } = await getPool().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM transactions WHERE user_id = $1`, [userId]);
    assert.equal(rows[0]!.count, "3", "funding, purchase, refund");
    assert.deepEqual(await withTransaction(findUnbalancedTransactions), []);
  });
});

// ------------------------- Q-3.6 / B-9.6: the handoff 10.1 test
describe("Q-3.6 a timeout stays pending and resolves on requery", () => {
  it("leaves the purchase pending and refunds nothing", async () => {
    const userId = await fundedUser();
    bills.purchaseBehaviour = { kind: "timeout" };

    const result = await buyBill(bills, airtime(userId));

    assert.equal(result.status, "pending");
    assert.equal(await balanceOf(userId), naira(9_000),
      "the debit stands: refunding here would hand over the airtime and the money");

    const order = await orderRow(result.transactionId);
    assert.equal(order.status, "pending");
    assert.equal(order.resolved, false);
    assert.equal(order.due, true, "a requery is scheduled");

    // No refund transaction exists.
    const { rows } = await getPool().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM transactions
        WHERE user_id = $1 AND type = 'bills.refund'`, [userId]);
    assert.equal(rows[0]!.count, "0");
  });

  it("resolves a pending purchase as successful on requery", async () => {
    const userId = await fundedUser();
    bills.purchaseBehaviour = { kind: "timeout" };
    const result = await buyBill(bills, airtime(userId));
    assert.equal(result.status, "pending");

    // The aggregator had in fact delivered.
    bills.requeryBehaviour = { kind: "success", token: "TOKEN-OK" };
    await clearBackoff();
    const reports = await runBillsRequeryWorker(bills);

    assert.equal(reports.length, 1);
    assert.equal(reports[0]!.outcome, "successful");
    assert.equal(await balanceOf(userId), naira(9_000),
      "no refund, and no second debit");

    const order = await orderRow(result.transactionId);
    assert.equal(order.status, "successful");
    assert.equal(order.token, "TOKEN-OK");
    assert.equal(order.resolved, true);
  });

  it("resolves a pending purchase as failed on requery, and only then refunds", async () => {
    const userId = await fundedUser();
    bills.purchaseBehaviour = { kind: "timeout" };
    const result = await buyBill(bills, airtime(userId));
    assert.equal(await balanceOf(userId), naira(9_000), "still debited while pending");

    // Now the aggregator confirms it never delivered.
    bills.requeryBehaviour = { kind: "failure", reason: "not delivered" };
    await clearBackoff();
    const reports = await runBillsRequeryWorker(bills);

    assert.equal(reports[0]!.outcome, "failed");
    assert.equal(await balanceOf(userId), naira(10_000),
      "the refund happens here, after confirmed failure, and not before");

    const order = await orderRow(result.transactionId);
    assert.equal(order.status, "failed");
    assert.equal(order.resolved, true);
  });

  it("requeries with the same request id every time", async () => {
    const userId = await fundedUser();
    bills.purchaseBehaviour = { kind: "timeout" };
    await buyBill(bills, airtime(userId));
    const requestId = bills.purchaseCalls[0]!.requestId;

    bills.requeryBehaviour = { kind: "unclear", reason: "still processing" };
    for (let i = 0; i < 3; i += 1) {
      await clearBackoff();
      await runBillsRequeryWorker(bills);
    }

    assert.equal(bills.requeryCalls.length, 3);
    assert.deepEqual(new Set(bills.requeryCalls), new Set([requestId]),
      "a fresh id would ask about a different purchase and could double-deliver");
  });

  it("keeps an unclear answer pending across the whole back-off, refunding nothing", async () => {
    const userId = await fundedUser();
    bills.purchaseBehaviour = { kind: "unclear", reason: "processing" };
    const result = await buyBill(bills, airtime(userId));
    bills.requeryBehaviour = { kind: "unclear", reason: "processing" };

    for (let i = 0; i < MAX_REQUERY_ATTEMPTS; i += 1) {
      await clearBackoff();
      const reports = await runBillsRequeryWorker(bills);
      assert.equal(reports[0]!.outcome, "pending", `attempt ${i + 1} must stay pending`);
      assert.equal(await balanceOf(userId), naira(9_000));
    }

    // Back-off spent. The purchase is handed to ops, still pending, still
    // debited -- B-6.25 is an open decision and must not be guessed.
    await clearBackoff();
    const final = await runBillsRequeryWorker(bills);
    assert.equal(final[0]!.outcome, "exhausted");
    assert.equal(await balanceOf(userId), naira(9_000),
      "no automatic refund at the end of the schedule");

    const order = await orderRow(result.transactionId);
    assert.equal(order.status, "pending");
    assert.equal(order.due, false, "requerying has stopped");
    assert.match(order.last_error!, /B-6\.25/);

    const stuck = await withTransaction(stuckPendingPurchases);
    assert.equal(stuck.count, 1);
    assert.equal(stuck.totalKobo, naira(1_000));
  });

  it("does not requery a purchase that already resolved", async () => {
    const userId = await fundedUser();
    await buyBill(bills, airtime(userId));          // succeeds outright
    await clearBackoff();
    assert.deepEqual(await runBillsRequeryWorker(bills), []);
    assert.equal(bills.requeryCalls.length, 0);
  });
});

// --------------------------------------------------- guards before the debit
describe("checks that run before any provider call", () => {
  it("refuses a purchase the balance cannot cover and calls nobody", async () => {
    const userId = await fundedUser(naira(500));
    await assert.rejects(
      buyBill(bills, airtime(userId, naira(1_000))),
      (error: unknown) => isMoneyError(error) && error.code === "INSUFFICIENT_BALANCE");

    assert.equal(bills.purchaseCalls.length, 0, "no aggregator call, no float spent");
    assert.equal(await balanceOf(userId), naira(500));
    const { rows } = await getPool().query(`SELECT 1 FROM bill_orders`);
    assert.equal(rows.length, 0);
  });

  it("refuses a purchase over the tier's single limit", async () => {
    const userId = await fundedUser(naira(300_000), 1);   // tier 1: 50,000 single
    await assert.rejects(
      buyBill(bills, airtime(userId, naira(50_001))),
      (error: unknown) => isMoneyError(error) && error.code === "TIER_LIMIT_SINGLE");
    assert.equal(bills.purchaseCalls.length, 0);
  });

  it("refuses a purchase from a frozen account", async () => {
    const userId = await fundedUser();
    await getPool().query(`UPDATE users SET status = 'frozen' WHERE id = $1`, [userId]);
    await assert.rejects(
      buyBill(bills, airtime(userId)),
      (error: unknown) => isMoneyError(error) && error.code === "ACCOUNT_FROZEN");
    assert.equal(bills.purchaseCalls.length, 0);
  });
});

// ------------------------------------------------------------ idempotency
describe("Q-3.4 idempotency on the purchase path", () => {
  it("a retried purchase debits once and calls the aggregator once", async () => {
    // The client times out and retries with the same key (MOBILE M-5.2).
    const userId = await fundedUser();
    const command = airtime(userId);

    const first = await buyBill(bills, command);
    const second = await buyBill(bills, command);

    assert.equal(second.transactionId, first.transactionId);
    assert.equal(second.replayed, true);
    assert.equal(bills.purchaseCalls.length, 1, "the aggregator is not called twice");
    assert.equal(await balanceOf(userId), naira(9_000), "one debit, not two");

    const { rows } = await getPool().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM bill_orders`);
    assert.equal(rows[0]!.count, "1");
  });

  it("a concurrent double-submit debits once", async () => {
    const userId = await fundedUser();
    const command = airtime(userId);

    const settled = await Promise.allSettled([
      buyBill(bills, command), buyBill(bills, command),
    ]);
    assert.ok(settled.some((s) => s.status === "fulfilled"));
    assert.equal(await balanceOf(userId), naira(9_000));
  });
});

// ------------------------------------------------------------- integrity
describe("the books stay straight across every outcome", () => {
  it("balances after a success, a refund and a pending purchase", async () => {
    const userId = await fundedUser(naira(50_000));

    bills.purchaseBehaviour = { kind: "success" };
    await buyBill(bills, airtime(userId));

    bills.purchaseBehaviour = { kind: "failure", reason: "rejected" };
    await buyBill(bills, airtime(userId));

    bills.purchaseBehaviour = { kind: "timeout" };
    await buyBill(bills, airtime(userId));

    assert.equal(await balanceOf(userId), naira(48_000),
      "one delivered purchase and one still pending");
    assert.deepEqual(await withTransaction(findUnbalancedTransactions), []);
    assert.deepEqual(await withTransaction(findBalanceMismatches), []);
  });
});

// --------------------------------------------- B-7.5 the new-device cap
describe("B-7.5 a purchase from a new device", () => {
  it("is capped, and the cap counts what the device already spent", async () => {
    const userId = await fundedUser(naira(50_000));
    const deviceId = await withTransaction(async (client) => {
      const device = await recordDevice(client, userId, `device-${uuid()}`);
      await trustDevice(client, userId, device.deviceId);
      return device.deviceId;
    });

    // Under the ₦20,000 cap: allowed, and the debit records its device.
    const first = await buyBill(bills, { ...airtime(userId, naira(15_000)), deviceId });
    assert.equal(first.status, "successful");
    const { rows } = await getPool().query<{ device_id: string | null }>(
      `SELECT device_id FROM transactions WHERE id = $1`, [first.transactionId]);
    assert.equal(rows[0]!.device_id, deviceId);

    // The second would take the device over the cap. A cap that looked only at
    // one request would be no cap at all.
    const second = { ...airtime(userId, naira(15_000)), deviceId };
    await assert.rejects(() => buyBill(bills, second),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, "NEW_DEVICE_CAP");
        return true;
      });
    assert.equal(await balanceOf(userId), naira(35_000), "nothing moved");
  });
});
