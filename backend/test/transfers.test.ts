/**
 * Transfers out. Spec: BACKEND_DEV_SPEC.md B-6.26 to B-6.31, B-8.7;
 * handoff 6.4, 7.4.
 *
 * Two rules carry most of these tests:
 *
 *  - B-6.28: the wallet is debited into `transfers_pending` before the partner
 *    is called, so the money is always in exactly one nameable place.
 *  - B-6.29: it leaves `transfers_pending` only on an answer. A timeout is not
 *    an answer, and reversing on one can pay the recipient and refund the
 *    sender from a single instruction.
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
import { MAX_REQUERY_ATTEMPTS } from "../src/providers/requery.ts";
import { resolveAccountName } from "../src/transfers/nameEnquiry.ts";
import { cancelHeldTransfer, sendTransfer } from "../src/transfers/send.ts";
import {
  listBeneficiaries, saveBeneficiaryFromTransfer,
} from "../src/transfers/beneficiaries.ts";
import {
  runCoolingOffDispatcher, runTransfersRequeryWorker, stuckPendingTransfers,
} from "../src/workers/transfersWorker.ts";
import { recordDevice, trustDevice } from "../src/auth/devices.ts";
import { createUser, fundWallet, naira, resetDatabase, TEST_PIN, uuid } from "./helpers.ts";
import { FakeTransfersProvider } from "./fakeTransfers.ts";

let partner: FakeTransfersProvider;

const BANK = "058";
const ACCOUNT = "0123456789";
/** A second destination, for the cases that need two of them. */
const OTHER_ACCOUNT = "0123456780";

before(async () => { await migrate(); });
beforeEach(async () => {
  await getPool().query(
    `TRUNCATE transfer_orders, name_enquiries, beneficiaries CASCADE`);
  await resetDatabase();
  partner = new FakeTransfersProvider();
});
after(async () => { await closePool(); });

async function fundedUser(amount = naira(100_000), tier = 3): Promise<string> {
  return withTransaction(async (client) => {
    const userId = await createUser(client, { tier });
    await fundWallet(client, userId, amount);
    return userId;
  });
}

const balanceOf = (userId: string) =>
  withTransaction(async (client) =>
    computeBalance(client, await ensureWalletAccount(client, userId)));

const systemBalance = (code: string) =>
  withTransaction(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM ledger_accounts WHERE code = $1`, [code]);
    return computeBalance(client, rows[0]!.id);
  });

/** Resolve the destination the way the client must before it can send. */
const enquire = (userId: string, account = ACCOUNT) =>
  withTransaction((client) =>
    resolveAccountName(client, partner, userId, BANK, account));

async function command(
  userId: string, amountKobo = naira(1_000), account = ACCOUNT,
) {
  const resolved = await enquire(userId, account);
  return {
    userId, bankCode: BANK, accountNumber: account, amountKobo,
    enquiryId: resolved.enquiryId, idempotencyKey: uuid(), pin: TEST_PIN,
    narration: "rent",
  };
}

const orderRow = async (orderId: string) => (await getPool().query<{
  state: string; attempts: number; resolved: boolean; due: boolean;
  last_error: string | null; status: string | null; request_id: string;
}>(`SELECT o.state::text AS state, o.attempts,
           o.resolved_at IS NOT NULL AS resolved,
           o.next_requery_at IS NOT NULL AS due,
           o.last_error, o.request_id, t.status::text AS status
      FROM transfer_orders o
      LEFT JOIN transactions t ON t.id = o.transaction_id
     WHERE o.id = $1`, [orderId])).rows[0]!;

/** Make every due requery fire now rather than waiting out the back-off. */
const clearBackoff = () => getPool().query(
  `UPDATE transfer_orders SET next_requery_at = now() - interval '1 second'
    WHERE resolved_at IS NULL AND state = 'dispatched'`);

/** Jump a held order to the end of its cooling-off. */
const endCoolingOff = () => getPool().query(
  `UPDATE transfer_orders SET dispatch_after = now() - interval '1 second'
    WHERE state = 'cooling_off'`);

const ledgerIsSound = async () => withTransaction(async (client) => {
  assert.deepEqual(await findUnbalancedTransactions(client), []);
  assert.deepEqual(await findBalanceMismatches(client), []);
});

// ------------------------------------------------- B-6.26 the name enquiry
describe("B-6.26 name enquiry", () => {
  it("stores the partner's name and hands back an id to quote", async () => {
    const userId = await fundedUser();
    const resolved = await enquire(userId);

    assert.equal(resolved.accountName, "CHIDI NWOSU");
    assert.equal(partner.enquiryCalls.length, 1);
    assert.ok(resolved.expiresAt.getTime() > Date.now());
  });

  it("refuses an account the partner cannot resolve, and stores nothing", async () => {
    const userId = await fundedUser();
    partner.enquiry = { resolved: false, reason: "account not found" };

    await assert.rejects(() => enquire(userId), (error: unknown) => {
      assert.ok(isMoneyError(error));
      assert.equal(error.code, "NAME_ENQUIRY_FAILED");
      return true;
    });

    const { rows } = await getPool().query(`SELECT 1 FROM name_enquiries`);
    assert.equal(rows.length, 0, "an unresolved account leaves no id to quote");
  });

  it("will not send without one", async () => {
    const userId = await fundedUser();

    await assert.rejects(() => sendTransfer(partner, {
      userId, bankCode: BANK, accountNumber: ACCOUNT, amountKobo: naira(1_000),
      enquiryId: uuid(), idempotencyKey: uuid(), pin: TEST_PIN,
    }), (error: unknown) => {
      assert.ok(isMoneyError(error));
      assert.equal(error.code, "NAME_ENQUIRY_REQUIRED");
      return true;
    });

    assert.equal(await balanceOf(userId), naira(100_000));
    assert.equal(partner.transferCalls.length, 0);
  });

  it("will not let an enquiry for one account pay another", async () => {
    const userId = await fundedUser();
    const resolved = await enquire(userId, "0123456789");

    await assert.rejects(() => sendTransfer(partner, {
      userId, bankCode: BANK, accountNumber: "9999999999",
      amountKobo: naira(1_000), enquiryId: resolved.enquiryId,
      idempotencyKey: uuid(), pin: TEST_PIN,
    }), (error: unknown) => {
      assert.ok(isMoneyError(error));
      assert.equal(error.code, "NAME_ENQUIRY_REQUIRED");
      return true;
    });

    assert.equal(partner.transferCalls.length, 0);
  });

  it("will not reuse a stale one", async () => {
    const userId = await fundedUser();
    const cmd = await command(userId);
    await getPool().query(
      `UPDATE name_enquiries SET expires_at = now() - interval '1 minute'`);

    await assert.rejects(() => sendTransfer(partner, cmd), (error: unknown) => {
      assert.ok(isMoneyError(error));
      assert.equal(error.code, "NAME_ENQUIRY_REQUIRED");
      return true;
    });
  });
});

// ------------------------------------------------ B-6.28 / B-6.29 happy path
describe("a confirmed transfer", () => {
  it("debits the wallet, then settles transfers_pending flat", async () => {
    const userId = await fundedUser();
    const result = await sendTransfer(partner, await command(userId));

    assert.equal(result.state, "confirmed");
    assert.equal(result.accountName, "CHIDI NWOSU");
    assert.equal(await balanceOf(userId), naira(99_000));
    assert.equal(await systemBalance("transfers_pending"), 0,
      "a confirmed transfer leaves nothing in the pending account");
    await ledgerIsSound();

    const order = await orderRow(result.orderId);
    assert.equal(order.state, "confirmed");
    assert.equal(order.status, "successful");
    assert.equal(order.due, false, "a settled transfer is never requeried");
  });

  it("sends the partner the resolved name and our own reference", async () => {
    const userId = await fundedUser();
    await sendTransfer(partner, await command(userId));

    const call = partner.transferCalls[0]!;
    assert.equal(call.accountName, "CHIDI NWOSU");
    assert.match(call.requestId, /^TRF-/);
    assert.equal(call.narration, "rent");
  });

  it("holds the money in transfers_pending while the partner is silent", async () => {
    const userId = await fundedUser();
    partner.transferBehaviour = { kind: "unclear", reason: "processing" };

    const result = await sendTransfer(partner, await command(userId));

    assert.equal(result.state, "dispatched");
    assert.equal(await balanceOf(userId), naira(99_000), "debited, per B-6.28");
    assert.equal(await systemBalance("transfers_pending"), naira(1_000));
    await ledgerIsSound();
  });
});

// ------------------------------------------- B-6.29 a confirmed failure reverses
describe("B-6.29 a confirmed failure", () => {
  it("returns the money to the wallet, to the kobo, exactly once", async () => {
    const userId = await fundedUser();
    partner.transferBehaviour = { kind: "failure", reason: "beneficiary bank declined" };

    const result = await sendTransfer(partner, await command(userId));

    assert.equal(result.state, "reversed");
    assert.equal(await balanceOf(userId), naira(100_000));
    assert.equal(await systemBalance("transfers_pending"), 0);
    await ledgerIsSound();

    const order = await orderRow(result.orderId);
    assert.equal(order.status, "failed");
    assert.equal(order.last_error, "beneficiary bank declined");
  });

  it("is not blocked by the sender's balance cap", async () => {
    // The reversal credits a wallet, and a tier cap lower than the balance
    // would refuse that credit -- stranding the user's own money in
    // transfers_pending. The waiver in applyTransferResult exists for this.
    const userId = await fundedUser(naira(40_000), 2);
    await getPool().query(
      `UPDATE tier_limits SET balance_cap_kobo = $1 WHERE tier = 2`,
      [naira(40_000)]);
    partner.transferBehaviour = { kind: "failure", reason: "declined" };

    const result = await sendTransfer(partner, await command(userId, naira(5_000)));

    assert.equal(result.state, "reversed");
    assert.equal(await balanceOf(userId), naira(40_000));
    await ledgerIsSound();
  });
});

// ------------------------------------------ B-6.29 an unanswered transfer
describe("B-6.29 the partner does not answer", () => {
  it("stays pending on a timeout and reverses nothing", async () => {
    const userId = await fundedUser();
    partner.transferBehaviour = { kind: "timeout" };

    const result = await sendTransfer(partner, await command(userId));

    assert.equal(result.state, "dispatched");
    assert.equal(await balanceOf(userId), naira(99_000),
      "no reversal without a confirmed failure");
    assert.equal(await systemBalance("transfers_pending"), naira(1_000));

    const order = await orderRow(result.orderId);
    assert.equal(order.status, "pending");
    assert.equal(order.due, true, "scheduled for requery");
  });

  it("confirms on requery, without crediting anyone twice", async () => {
    const userId = await fundedUser();
    partner.transferBehaviour = { kind: "timeout" };
    const result = await sendTransfer(partner, await command(userId));

    partner.transferBehaviour = { kind: "success" };
    await clearBackoff();
    const [report] = await runTransfersRequeryWorker(partner);

    assert.equal(report!.outcome, "confirmed");
    assert.equal(await balanceOf(userId), naira(99_000));
    assert.equal(await systemBalance("transfers_pending"), 0);
    await ledgerIsSound();
    assert.equal((await orderRow(result.orderId)).state, "confirmed");
  });

  it("reverses on requery when the partner finally confirms failure", async () => {
    const userId = await fundedUser();
    partner.transferBehaviour = { kind: "timeout" };
    const result = await sendTransfer(partner, await command(userId));

    partner.transferBehaviour = { kind: "failure", reason: "name mismatch" };
    await clearBackoff();
    const [report] = await runTransfersRequeryWorker(partner);

    assert.equal(report!.outcome, "reversed");
    assert.equal(await balanceOf(userId), naira(100_000), "now, and not before");
    assert.equal(await systemBalance("transfers_pending"), 0);
    await ledgerIsSound();
    assert.equal((await orderRow(result.orderId)).state, "reversed");
  });

  it("requeries with the same reference every time", async () => {
    const userId = await fundedUser();
    partner.transferBehaviour = { kind: "unclear", reason: "processing" };
    const result = await sendTransfer(partner, await command(userId));
    const requestId = (await orderRow(result.orderId)).request_id;

    for (let i = 0; i < 2; i += 1) {
      await clearBackoff();
      await runTransfersRequeryWorker(partner);
    }

    assert.equal(partner.requeryCalls.length, 2);
    assert.deepEqual(new Set(partner.requeryCalls), new Set([requestId]));
  });

  it("gives up after the whole back-off and hands it to ops, still debited", async () => {
    const userId = await fundedUser();
    partner.transferBehaviour = { kind: "unclear", reason: "processing" };
    const result = await sendTransfer(partner, await command(userId));

    for (let i = 0; i < MAX_REQUERY_ATTEMPTS; i += 1) {
      await clearBackoff();
      const [report] = await runTransfersRequeryWorker(partner);
      assert.equal(report!.outcome, "pending", `attempt ${i + 1} must stay pending`);
    }

    await clearBackoff();
    const [final] = await runTransfersRequeryWorker(partner);
    assert.equal(final!.outcome, "exhausted");
    assert.equal(partner.requeryCalls.length, MAX_REQUERY_ATTEMPTS);

    const order = await orderRow(result.orderId);
    assert.equal(order.state, "dispatched", "no guessed reversal");
    assert.equal(order.status, "pending");
    assert.equal(order.due, false, "requery has stopped");
    assert.match(order.last_error!, /awaiting ops decision/);

    assert.equal(await balanceOf(userId), naira(99_000));
    assert.equal(await systemBalance("transfers_pending"), naira(1_000));
    await ledgerIsSound();

    const stuck = await withTransaction((client) => stuckPendingTransfers(client));
    assert.equal(stuck.count, 1);
    assert.equal(stuck.totalKobo, naira(1_000));
  });
});

// ----------------------------------------------------- B-6.27 the gate checks
describe("B-6.27 checks before dispatch", () => {
  it("refuses a transfer the wallet cannot cover, and calls no partner", async () => {
    const userId = await fundedUser(naira(500));

    await assert.rejects(
      async () => sendTransfer(partner, await command(userId, naira(1_000))),
      (error: unknown) => {
        assert.ok(isMoneyError(error));
        assert.equal(error.code, "INSUFFICIENT_BALANCE");
        return true;
      });

    assert.equal(partner.transferCalls.length, 0);
    assert.equal(await balanceOf(userId), naira(500));
  });

  it("refuses a frozen account", async () => {
    const userId = await fundedUser();
    const cmd = await command(userId);
    await getPool().query(`UPDATE users SET status = 'frozen' WHERE id = $1`, [userId]);

    await assert.rejects(() => sendTransfer(partner, cmd), (error: unknown) => {
      assert.ok(isMoneyError(error));
      assert.equal(error.code, "ACCOUNT_FROZEN");
      return true;
    });
    assert.equal(partner.transferCalls.length, 0);
  });

  it("applies the single-transaction tier limit", async () => {
    const userId = await fundedUser(naira(100_000), 1);

    await assert.rejects(
      async () => sendTransfer(partner, await command(userId, naira(60_000))),
      (error: unknown) => {
        assert.ok(isMoneyError(error));
        assert.equal(error.code, "TIER_LIMIT_SINGLE");
        return true;
      });
  });

  it("serves a repeated idempotency key from the first transfer", async () => {
    const userId = await fundedUser();
    const cmd = await command(userId);

    const first = await sendTransfer(partner, cmd);
    const second = await sendTransfer(partner, cmd);

    assert.equal(second.replayed, true);
    assert.equal(second.orderId, first.orderId);
    assert.equal(partner.transferCalls.length, 1, "the partner is called once");
    assert.equal(await balanceOf(userId), naira(99_000));
  });
});

// ------------------------------------- B-6.30 / B-8.7 new-beneficiary cooling-off
describe("B-8.7 the new-beneficiary cooling-off", () => {
  it("holds a large first transfer without debiting the wallet", async () => {
    const userId = await fundedUser();
    const result = await sendTransfer(partner, await command(userId, naira(60_000)));

    assert.equal(result.state, "cooling_off");
    assert.ok(result.dispatchAfter, "the app can tell the user when it goes");
    assert.equal(result.transactionId, null);
    assert.equal(partner.transferCalls.length, 0);
    assert.equal(await balanceOf(userId), naira(100_000),
      "a held transfer posts nothing, so there is nothing to reverse if cancelled");
    await ledgerIsSound();
  });

  it("lets a small first transfer straight through", async () => {
    const userId = await fundedUser();
    const result = await sendTransfer(partner, await command(userId, naira(1_000)));
    assert.equal(result.state, "confirmed");
  });

  it("does not hold a destination the user has already paid", async () => {
    const userId = await fundedUser();
    await sendTransfer(partner, await command(userId, naira(1_000)));

    const second = await sendTransfer(partner, await command(userId, naira(60_000)));
    assert.equal(second.state, "confirmed", "the destination is no longer new");
  });

  it("reads the threshold from configuration, not from code", async () => {
    const userId = await fundedUser();
    await getPool().query(
      `UPDATE fraud_settings SET value_kobo = $1
        WHERE key = 'new_beneficiary_threshold_kobo'`, [naira(500)]);

    const result = await sendTransfer(partner, await command(userId, naira(1_000)));
    assert.equal(result.state, "cooling_off");
  });

  it("leaves it alone until the delay has run", async () => {
    const userId = await fundedUser();
    await sendTransfer(partner, await command(userId, naira(60_000)));

    assert.deepEqual(await runCoolingOffDispatcher(partner), []);
    assert.equal(partner.transferCalls.length, 0);
  });

  it("dispatches it once the delay has run", async () => {
    const userId = await fundedUser();
    const held = await sendTransfer(partner, await command(userId, naira(60_000)));

    await endCoolingOff();
    const [report] = await runCoolingOffDispatcher(partner);

    assert.equal(report!.outcome, "confirmed");
    assert.equal(await balanceOf(userId), naira(40_000));
    assert.equal(await systemBalance("transfers_pending"), 0);
    await ledgerIsSound();

    const order = await orderRow(held.orderId);
    assert.equal(order.state, "confirmed");
    assert.match(order.request_id, /^TRF-/, "the reference is minted at dispatch");
  });

  it("re-checks the balance at dispatch rather than at acceptance", async () => {
    const userId = await fundedUser();
    const held = await sendTransfer(partner, await command(userId, naira(60_000)));

    // The user spends the money during the hold.
    await sendTransfer(partner, await command(userId, naira(49_000), "0555555555"));

    await endCoolingOff();
    const [report] = await runCoolingOffDispatcher(partner);

    assert.equal(report!.outcome, "blocked");
    assert.equal(report!.reason, "INSUFFICIENT_BALANCE");

    const order = await orderRow(held.orderId);
    assert.equal(order.state, "cooling_off", "still held, not silently dropped");
    assert.match(order.last_error!, /INSUFFICIENT_BALANCE/);
    await ledgerIsSound();
  });

  it("can be cancelled while it is held, posting nothing either way", async () => {
    const userId = await fundedUser();
    const held = await sendTransfer(partner, await command(userId, naira(60_000)));

    const cancelled = await withTransaction((client) =>
      cancelHeldTransfer(client, userId, held.orderId));
    assert.equal(cancelled!.state, "cancelled");

    await endCoolingOff();
    assert.deepEqual(await runCoolingOffDispatcher(partner), []);
    assert.equal(partner.transferCalls.length, 0);
    assert.equal(await balanceOf(userId), naira(100_000));
    await ledgerIsSound();
  });

  it("cannot be cancelled once it has been dispatched", async () => {
    const userId = await fundedUser();
    partner.transferBehaviour = { kind: "unclear", reason: "processing" };
    const sent = await sendTransfer(partner, await command(userId, naira(1_000)));

    const cancelled = await withTransaction((client) =>
      cancelHeldTransfer(client, userId, sent.orderId));
    assert.equal(cancelled, null, "money already in flight is not cancellable");
  });
});

// --------------------------------------------------- B-6.31 beneficiaries
describe("B-6.31 saved beneficiaries", () => {
  it("saves one on request after a confirmed transfer", async () => {
    const userId = await fundedUser();
    const result = await sendTransfer(partner, await command(userId));

    const saved = await withTransaction((client) =>
      saveBeneficiaryFromTransfer(client, userId, result.orderId));

    assert.equal(saved!.accountNumber, ACCOUNT);
    assert.equal(saved!.accountName, "CHIDI NWOSU",
      "the name the bank resolved, not one the client sent");

    const list = await withTransaction((client) => listBeneficiaries(client, userId));
    assert.equal(list.length, 1);
  });

  it("will not save one from a transfer that has not confirmed", async () => {
    const userId = await fundedUser();
    partner.transferBehaviour = { kind: "unclear", reason: "processing" };
    const result = await sendTransfer(partner, await command(userId));

    const saved = await withTransaction((client) =>
      saveBeneficiaryFromTransfer(client, userId, result.orderId));
    assert.equal(saved, null);
  });

  it("will not save another user's transfer", async () => {
    const userId = await fundedUser();
    const other = await fundedUser();
    const result = await sendTransfer(partner, await command(userId));

    const saved = await withTransaction((client) =>
      saveBeneficiaryFromTransfer(client, other, result.orderId));
    assert.equal(saved, null);
  });

  it("does not by itself excuse the cooling-off", async () => {
    // A beneficiary row can be added seconds before the transfer, which is
    // exactly what happens when someone else is driving the phone. Only a
    // confirmed transfer counts as having paid the destination before.
    const userId = await fundedUser();
    await getPool().query(
      `INSERT INTO beneficiaries (user_id, bank_code, account_number, account_name)
       VALUES ($1, $2, $3, 'CHIDI NWOSU')`, [userId, BANK, ACCOUNT]);

    const result = await sendTransfer(partner, await command(userId, naira(60_000)));
    assert.equal(result.state, "cooling_off");
  });
});

// --------------------------------------------- B-7.5 the new-device cap
describe("B-7.5 the new-device cap on transfers", () => {
  /** Register a device the way a login does, so it is as new as a real one. */
  const deviceFor = (userId: string) =>
    withTransaction(async (client) => {
      const device = await recordDevice(client, userId, `device-${uuid()}`);
      await trustDevice(client, userId, device.deviceId);
      return device.deviceId;
    });

  it("refuses a transfer above the cap from a device registered minutes ago",
    async () => {
      const userId = await fundedUser();
      const deviceId = await deviceFor(userId);

      // ₦60,000 is over the ₦20,000 device cap *and* over the cooling-off
      // threshold. Before this check existed, the hold was reached first, the
      // order was accepted, and a worker dispatched it half an hour later with
      // no device to check -- so the cap was skipped by going over it.
      const attempt = { ...await command(userId, naira(60_000)), deviceId };
      await assert.rejects(
        () => sendTransfer(partner, attempt),
        (error: Error & { code?: string }) => {
          assert.equal(error.code, "NEW_DEVICE_CAP");
          return true;
        });

      assert.equal(partner.transferCalls.length, 0);
      assert.equal(await balanceOf(userId), naira(100_000));
      const { rows } = await getPool().query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM transfer_orders WHERE user_id = $1`,
        [userId]);
      assert.equal(rows[0]!.count, "0", "nothing was accepted");
      await ledgerIsSound();
    });

  it("lets a transfer within the cap through, and records the device on it",
    async () => {
      const userId = await fundedUser();
      const deviceId = await deviceFor(userId);

      const result = await sendTransfer(
        partner, { ...await command(userId, naira(1_000)), deviceId });
      assert.equal(result.state, "confirmed");

      const { rows } = await getPool().query<{ device_id: string | null }>(
        `SELECT device_id FROM transactions WHERE id = $1`, [result.transactionId]);
      assert.equal(rows[0]!.device_id, deviceId,
        "the debit records its device, which is what makes the cap countable");
    });

  it("carries the device through a cooling-off dispatch", async () => {
    const userId = await fundedUser();
    const deviceId = await deviceFor(userId);
    // A threshold below the cap, so the transfer is held *and* within the cap:
    // the only way to reach a dispatch from a new device at all.
    await getPool().query(
      `UPDATE fraud_settings SET value_kobo = $1
        WHERE key = 'new_beneficiary_threshold_kobo'`, [naira(500)]);

    const held = await sendTransfer(
      partner, { ...await command(userId, naira(1_000)), deviceId });
    assert.equal(held.state, "cooling_off");

    const stored = await getPool().query<{ device_id: string | null }>(
      `SELECT device_id FROM transfer_orders WHERE id = $1`, [held.orderId]);
    assert.equal(stored.rows[0]!.device_id, deviceId,
      "a held order remembers its device, or the cap cannot be applied later");

    await endCoolingOff();
    const [report] = await runCoolingOffDispatcher(partner);
    assert.equal(report?.outcome, "confirmed");

    const debit = await getPool().query<{ device_id: string | null }>(
      `SELECT t.device_id FROM transactions t
         JOIN transfer_orders o ON o.transaction_id = t.id
        WHERE o.id = $1`, [held.orderId]);
    assert.equal(debit.rows[0]!.device_id, deviceId,
      "the dispatch debit is attributed to the device that accepted it");
  });

  it("counts what the device has already spent, not just this transfer",
    async () => {
      const userId = await fundedUser();
      const deviceId = await deviceFor(userId);

      // Two transfers, each under the cap, together over it. The second must be
      // refused: a cap that only looked at one request would be no cap at all.
      await sendTransfer(partner, { ...await command(userId, naira(15_000)), deviceId });
      const second = { ...await command(userId, naira(15_000), OTHER_ACCOUNT), deviceId };
      await assert.rejects(() => sendTransfer(partner, second), /device is new/);
      await ledgerIsSound();
    });
});
