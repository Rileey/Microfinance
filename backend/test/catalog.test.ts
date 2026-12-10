/**
 * The catalogue, the verify step, history and receipts — the read side.
 * Spec: B-6.16, B-6.17, B-6.24, B-6.50, B-6.51.
 *
 * The rule most of the catalogue tests defend is the second half of B-6.16:
 * "never block a purchase on a catalogue refresh". A stale list beats no list,
 * because a user who cannot see the networks cannot buy airtime at all.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { closePool, getPool, withTransaction } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { isMoneyError } from "../src/ledger/errors.ts";
import { computeBalance, ensureWalletAccount } from "../src/ledger/ledgerService.ts";
import type { BillService } from "../src/providers/bills.ts";
import { readCatalog, refreshCatalog } from "../src/bills/catalog.ts";
import { verifyBillCustomer } from "../src/bills/verify.ts";
import { buyBill } from "../src/bills/purchase.ts";
import { getReceipt, listTransactions } from "../src/transactions/history.ts";
import { resolveAccountName } from "../src/transfers/nameEnquiry.ts";
import { sendTransfer } from "../src/transfers/send.ts";
import { createUser, fundWallet, naira, resetDatabase, TEST_PIN, uuid } from "./helpers.ts";
import { FakeBillsProvider } from "./fakeBills.ts";
import { FakeTransfersProvider } from "./fakeTransfers.ts";

let bills: FakeBillsProvider;
let partner: FakeTransfersProvider;

before(async () => { await migrate(); });
beforeEach(async () => {
  await getPool().query(
    `TRUNCATE bill_orders, bill_catalog, transfer_orders, name_enquiries CASCADE`);
  await resetDatabase();
  bills = new FakeBillsProvider();
  partner = new FakeTransfersProvider();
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

const catalogOf = (service: BillService = "airtime", biller?: string) =>
  withTransaction((client) => readCatalog(client, bills, service, biller));

const goStale = () => getPool().query(
  `UPDATE bill_catalog SET fresh_until = now() - interval '1 minute'`);

// --------------------------------------------------------- B-6.16 catalogue
describe("B-6.16 the catalogue", () => {
  it("fetches once and serves the cached copy afterwards", async () => {
    const first = await catalogOf();
    const second = await catalogOf();

    assert.equal(first.entries.length, 2);
    assert.equal(first.stale, false);
    assert.deepEqual(second.entries, first.entries);
    assert.equal(bills.catalogCalls.length, 1, "a fresh copy is not re-fetched");
  });

  it("keeps plans per biller apart", async () => {
    await catalogOf("data", "MTN");
    await catalogOf("data", "AIRTEL");
    assert.equal(bills.catalogCalls.length, 2);

    const { rows } = await getPool().query<{ cache_key: string }>(
      `SELECT cache_key FROM bill_catalog ORDER BY cache_key`);
    assert.deepEqual(rows.map((r) => r.cache_key), ["data:AIRTEL", "data:MTN"]);
  });

  it("refetches once the copy goes stale", async () => {
    await catalogOf();
    await goStale();

    bills.catalogEntries = [{ code: "GLO", name: "Glo Nigeria" }];
    const refreshed = await catalogOf();

    assert.deepEqual(refreshed.entries.map((e) => e.code), ["GLO"]);
    assert.equal(refreshed.stale, false);
    assert.equal(bills.catalogCalls.length, 2);
  });

  it("serves a stale copy, flagged, when the aggregator is down", async () => {
    await catalogOf();
    await goStale();
    bills.catalogEntries = null;          // throws

    const served = await catalogOf();

    assert.equal(served.stale, true, "the client can say the list is old");
    assert.equal(served.entries.length, 2, "and the user still has a list");
  });

  it("serves a stale copy rather than an empty answer", async () => {
    await catalogOf();
    await goStale();
    bills.catalogEntries = [];            // answers, with nothing

    const served = await catalogOf();
    assert.equal(served.entries.length, 2);
  });

  it("fails only when there is nothing cached at all", async () => {
    bills.catalogEntries = null;

    await assert.rejects(() => catalogOf(), (error: unknown) => {
      assert.ok(isMoneyError(error));
      assert.equal(error.code, "BILLER_UNAVAILABLE");
      return true;
    });
  });

  it("does not stand between a user and a purchase", async () => {
    const userId = await fundedUser();
    bills.catalogEntries = null;          // the catalogue is unavailable

    const result = await buyBill(bills, {
      userId, service: "airtime", biller: "MTN",
      customerRef: "+2348012345678", amountKobo: naira(1_000),
      idempotencyKey: uuid(), pin: TEST_PIN,
    });

    assert.equal(result.status, "successful");
    assert.equal(bills.catalogCalls.length, 0, "the purchase path never asks");
  });

  it("leaves the previous copy alone when a scheduled refresh fails", async () => {
    await catalogOf();
    bills.catalogEntries = null;

    const refreshed = await withTransaction((client) =>
      refreshCatalog(client, bills, "airtime"));

    assert.equal(refreshed, null);
    assert.equal((await catalogOf()).entries.length, 2);
  });

  it("re-parses cached amounts as integer kobo", async () => {
    bills.catalogEntries = [
      { code: "MTN-1GB", name: "1GB Monthly", amountKobo: naira(1_000) },
    ];
    await catalogOf("data", "MTN");
    await goStale();
    bills.catalogEntries = null;

    const served = await catalogOf("data", "MTN");
    assert.equal(served.entries[0]!.amountKobo, naira(1_000));
    assert.equal(Number.isInteger(served.entries[0]!.amountKobo), true);
  });
});

// ------------------------------------------------------- B-6.17 verify step
describe("B-6.17 verifying a meter or smartcard", () => {
  const verify = (service: "electricity" | "tv", ref = "04123456789") =>
    withTransaction((client) =>
      verifyBillCustomer(client, bills, service, "IKEDC", ref));

  it("returns the customer name for electricity and TV", async () => {
    const verified = await verify("electricity");
    assert.equal(verified.customerName, "ADAEZE OKONKWO");
    assert.equal(verified.customerRef, "04123456789");
  });

  it("rejects a number the biller does not know", async () => {
    bills.lookup = { found: false, reason: "no such meter" };

    await assert.rejects(() => verify("electricity"), (error: unknown) => {
      assert.ok(isMoneyError(error));
      assert.equal(error.code, "INVALID_METER");
      return true;
    });
  });

  it("tells an unreachable biller apart from a wrong number", async () => {
    bills.lookup = { found: true };
    const broken = new FakeBillsProvider();
    broken.verifyCustomer = async () => { throw new Error("gateway timeout"); };

    await assert.rejects(
      () => withTransaction((client) =>
        verifyBillCustomer(client, broken, "tv", "DStv", "1234567890")),
      (error: unknown) => {
        assert.ok(isMoneyError(error));
        assert.equal(error.code, "BILLER_UNAVAILABLE");
        return true;
      });
  });

  it("refuses to pretend airtime has a verify step", async () => {
    await assert.rejects(
      () => withTransaction((client) =>
        verifyBillCustomer(client, bills, "airtime", "MTN", "+2348012345678")),
      RangeError);
  });
});

// ----------------------------------------------------- B-6.24 commission
describe("B-6.24 aggregator commission", () => {
  it("posts it as income without touching what the user paid", async () => {
    const userId = await fundedUser();
    bills.purchaseBehaviour = { kind: "success", commissionKobo: naira(20) };

    const result = await buyBill(bills, {
      userId, service: "airtime", biller: "MTN",
      customerRef: "+2348012345678", amountKobo: naira(1_000),
      idempotencyKey: uuid(), pin: TEST_PIN,
    });

    assert.equal(await balanceOf(userId), naira(49_000),
      "the user pays the amount they agreed, not amount minus commission");

    const { rows } = await getPool().query<{ amount_kobo: string; type: string }>(
      `SELECT amount_kobo, type FROM transactions
        WHERE type = 'bills.commission'`);
    assert.equal(rows.length, 1);
    assert.equal(Number(rows[0]!.amount_kobo), naira(20));

    const revenue = await withTransaction(async (client) => {
      const { rows: acc } = await client.query<{ id: string }>(
        `SELECT id FROM ledger_accounts WHERE code = 'fees_revenue'`);
      return computeBalance(client, acc[0]!.id);
    });
    assert.equal(revenue, naira(20));

    // It is not part of the user's transaction, so it is not on their receipt.
    const receipt = await withTransaction((client) =>
      getReceipt(client, userId, result.transactionId));
    assert.equal(receipt!.amountKobo, naira(1_000));
  });

  it("posts nothing when the aggregator reports none", async () => {
    const userId = await fundedUser();
    await buyBill(bills, {
      userId, service: "airtime", biller: "MTN",
      customerRef: "+2348012345678", amountKobo: naira(1_000),
      idempotencyKey: uuid(), pin: TEST_PIN,
    });

    const { rows } = await getPool().query(
      `SELECT 1 FROM transactions WHERE type = 'bills.commission'`);
    assert.equal(rows.length, 0);
  });
});

// --------------------------------------------- B-6.50 / B-6.51 history
describe("B-6.50 history", () => {
  async function spendTwice(userId: string) {
    const airtime = (amount: number) => buyBill(bills, {
      userId, service: "airtime" as const, biller: "MTN",
      customerRef: "+2348012345678", amountKobo: amount as never,
      idempotencyKey: uuid(), pin: TEST_PIN,
    });
    await airtime(naira(1_000));
    await airtime(naira(2_000));
  }

  it("reads newest first, with funding shown as money in", async () => {
    const userId = await fundedUser();
    await spendTwice(userId);

    const page = await withTransaction((client) => listTransactions(client, userId));

    assert.equal(page.entries.length, 3);
    assert.equal(page.entries[0]!.amountKobo, naira(2_000));
    assert.equal(page.entries[0]!.direction, "out");
    assert.equal(page.entries[2]!.type, "funding");
    assert.equal(page.entries[2]!.direction, "in");
    assert.equal(page.nextCursor, null, "a short page needs no cursor");
  });

  it("pages without repeating or skipping a row", async () => {
    const userId = await fundedUser();
    await spendTwice(userId);

    const first = await withTransaction((client) =>
      listTransactions(client, userId, { limit: 2 }));
    assert.equal(first.entries.length, 2);
    assert.ok(first.nextCursor);

    const second = await withTransaction((client) =>
      listTransactions(client, userId, { limit: 2, cursor: first.nextCursor! }));

    const seen = [...first.entries, ...second.entries].map((e) => e.id);
    assert.equal(new Set(seen).size, 3);
    assert.equal(second.nextCursor, null);
  });

  it("filters by type and by date", async () => {
    const userId = await fundedUser();
    await spendTwice(userId);

    const bills_ = await withTransaction((client) =>
      listTransactions(client, userId, { type: "bills.airtime" }));
    assert.equal(bills_.entries.length, 2);

    const future = await withTransaction((client) =>
      listTransactions(client, userId, { from: new Date(Date.now() + 60_000) }));
    assert.equal(future.entries.length, 0);
  });

  it("shows nobody else's transactions", async () => {
    const userId = await fundedUser();
    const other = await fundedUser();
    await spendTwice(userId);

    const page = await withTransaction((client) => listTransactions(client, other));
    assert.equal(page.entries.length, 1, "their own funding, and nothing else");
  });

  it("reads a reversed transfer as money out that came back", async () => {
    const userId = await fundedUser();
    partner.transferBehaviour = { kind: "failure", reason: "declined" };
    const resolved = await withTransaction((client) =>
      resolveAccountName(client, partner, userId, "058", "0123456789"));
    await sendTransfer(partner, {
      userId, bankCode: "058", accountNumber: "0123456789",
      amountKobo: naira(1_000), enquiryId: resolved.enquiryId,
      idempotencyKey: uuid(), pin: TEST_PIN,
    });

    const page = await withTransaction((client) => listTransactions(client, userId));
    const transfer = page.entries[0]!;
    assert.equal(transfer.direction, "out");
    assert.equal(transfer.status, "failed");
    assert.equal(await balanceOf(userId), naira(50_000), "the money is back");
  });

  it("rejects a malformed cursor instead of serving page one", async () => {
    const userId = await fundedUser();
    await assert.rejects(
      () => withTransaction((client) =>
        listTransactions(client, userId, { cursor: "not-a-cursor" })),
      RangeError);
  });
});

describe("B-6.51 receipts", () => {
  it("carries the electricity token and the total paid", async () => {
    const userId = await fundedUser();
    bills.purchaseBehaviour = { kind: "success", token: "1234-5678-9012-3456" };

    const result = await buyBill(bills, {
      userId, service: "electricity", biller: "IKEDC",
      customerRef: "04123456789", amountKobo: naira(5_000),
      idempotencyKey: uuid(), pin: TEST_PIN,
    });

    const receipt = await withTransaction((client) =>
      getReceipt(client, userId, result.transactionId));

    assert.equal(receipt!.token, "1234-5678-9012-3456");
    assert.equal(receipt!.billerName, "IKEDC");
    assert.equal(receipt!.customerRef, "04123456789");
    assert.equal(receipt!.totalKobo, naira(5_000));
    assert.equal(receipt!.reference, result.reference);
    assert.ok(receipt!.completedAt);
  });

  it("carries the resolved payee name for a transfer", async () => {
    const userId = await fundedUser();
    const resolved = await withTransaction((client) =>
      resolveAccountName(client, partner, userId, "058", "0123456789"));
    const sent = await sendTransfer(partner, {
      userId, bankCode: "058", accountNumber: "0123456789",
      amountKobo: naira(1_000), enquiryId: resolved.enquiryId,
      idempotencyKey: uuid(), pin: TEST_PIN, narration: "school fees",
    });

    const receipt = await withTransaction((client) =>
      getReceipt(client, userId, sent.transactionId!));

    assert.equal(receipt!.accountName, "CHIDI NWOSU");
    assert.equal(receipt!.accountNumber, "0123456789");
    assert.equal(receipt!.bankCode, "058");
    assert.equal(receipt!.narration, "school fees");
  });

  it("records why a purchase failed", async () => {
    const userId = await fundedUser();
    bills.purchaseBehaviour = { kind: "failure", reason: "biller rejected the number" };
    const result = await buyBill(bills, {
      userId, service: "airtime", biller: "MTN",
      customerRef: "+2348012345678", amountKobo: naira(1_000),
      idempotencyKey: uuid(), pin: TEST_PIN,
    });

    const receipt = await withTransaction((client) =>
      getReceipt(client, userId, result.transactionId));
    assert.equal(receipt!.status, "failed");
    assert.equal(receipt!.failureReason, "biller rejected the number");
  });

  it("will not serve another user's receipt, or say whether it exists", async () => {
    const userId = await fundedUser();
    const other = await fundedUser();
    const result = await buyBill(bills, {
      userId, service: "airtime", biller: "MTN",
      customerRef: "+2348012345678", amountKobo: naira(1_000),
      idempotencyKey: uuid(), pin: TEST_PIN,
    });

    const theirs = await withTransaction((client) =>
      getReceipt(client, other, result.transactionId));
    const missing = await withTransaction((client) =>
      getReceipt(client, other, uuid()));

    assert.equal(theirs, null);
    assert.equal(missing, null, "indistinguishable, on purpose");
  });
});
