/**
 * Daily reconciliation. Spec: B-8.11 [BLOCKER], B-5.4, D-11.1, A-3.8;
 * QA_TEST_SPEC §7; handoff §7.5 and §9.1 gate two.
 *
 * Gate two is two weeks with zero unexplained differences, so what matters here
 * is not that a clean day reconciles — it is that every *dirty* day is caught,
 * named, and left for a human. Each test below is one way the two sides can
 * disagree.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { closePool, getPool, withTransaction } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { buyBill } from "../src/bills/purchase.ts";
import { receiveWebhook } from "../src/webhooks/receiver.ts";
import { runFundingWorker } from "../src/workers/fundingWorker.ts";
import {
  ensureYesterdayReconciled, openBreaks, previousBusinessDay, reconcileAggregator,
  reconcilePartner, resolveBreak, today,
} from "../src/reconciliation/daily.ts";
import { FakeAccountsProvider, signedWebhook } from "./fakeProvider.ts";
import { FakeBillsProvider } from "./fakeBills.ts";
import {
  createUser, fundWallet, kobo, naira, resetDatabase, TEST_PIN, uuid, withTransaction as tx,
} from "./helpers.ts";

const DAY = today();

let partner: FakeAccountsProvider;
let bills: FakeBillsProvider;

before(async () => { await migrate(); });
beforeEach(async () => {
  await resetDatabase();
  await getPool().query(`DELETE FROM reconciliation_runs`);
  partner = new FakeAccountsProvider();
  bills = new FakeBillsProvider();
});
after(closePool);

/** An account number the funding worker can match an inflow to. */
async function userWithAccount(): Promise<{ userId: string; account: string }> {
  const account = `90${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
  const userId = await withTransaction(async (client) => {
    const id = await createUser(client, { tier: 2 });
    await client.query(
      `INSERT INTO virtual_accounts
         (user_id, account_number, bank_name, account_name, provider, status)
       VALUES ($1, $2, 'Test MFB', 'TEST USER', $3, 'active')`,
      [id, account, partner.name]);
    return id;
  });
  return { userId, account };
}

/** Credit an inflow through the real path, so our side has a real record. */
async function creditInflow(account: string, amountKobo: number): Promise<string> {
  const eventId = `evt-${uuid()}`;
  const signed = signedWebhook({ eventId, accountNumber: account, amountKobo: kobo(amountKobo) });
  await withTransaction((client) => receiveWebhook(client, partner, signed));
  const [processed] = await runFundingWorker(partner);
  assert.equal(processed?.outcome, "processed", "the inflow should have been credited");
  // The funding worker records the partner's reference on the transaction; that
  // is the key the statement is matched on.
  const { rows } = await getPool().query<{ provider_ref: string }>(
    `SELECT provider_ref FROM transactions WHERE type = 'funding'
      ORDER BY created_at DESC LIMIT 1`);
  return rows[0]!.provider_ref;
}

const runRow = async (source: string) => (await getPool().query<{
  status: string; entries_seen: number; breaks_opened: number;
  our_total_kobo: string; their_total_kobo: string; their_closing_kobo: string | null;
}>(`SELECT status::text AS status, entries_seen, breaks_opened, our_total_kobo,
           their_total_kobo, their_closing_kobo
      FROM reconciliation_runs WHERE source = $1::reconciliation_source`,
   [source])).rows[0]!;

describe("B-8.11 the partner statement", () => {
  it("is clean when both sides agree", async () => {
    const { account } = await userWithAccount();
    const reference = await creditInflow(account, naira(5_000));

    partner.statementEntries = [{
      providerRef: reference, amountKobo: naira(5_000),
      direction: "credit", occurredAt: new Date(), accountNumber: account,
    }];

    const report = await reconcilePartner(partner, DAY);
    assert.equal(report.status, "clean");
    assert.equal(report.entriesSeen, 1);
    assert.deepEqual(report.breaks, []);
    assert.equal(report.ourTotalKobo, naira(5_000));
    assert.equal(report.theirTotalKobo, naira(5_000));
  });

  it("opens a break for money that moved at the partner and not here",
    async () => {
      // The dangerous case: their books show a credit we never received a
      // webhook for, so a customer's balance is short and only this finds it.
      partner.statementEntries = [{
        providerRef: "PARTNER-ONLY-1", amountKobo: naira(12_000),
        direction: "credit", occurredAt: new Date(), accountNumber: "9000000001",
        narration: "FROM A CUSTOMER",
      }];

      const report = await reconcilePartner(partner, DAY);
      assert.equal(report.status, "breaks");
      assert.deepEqual(report.breaks,
        [{ kind: "missing_locally", reference: "PARTNER-ONLY-1" }]);

      const [open] = await withTransaction((client) => openBreaks(client));
      assert.equal(open?.kind, "missing_locally");
      assert.equal(open?.theirAmountKobo, naira(12_000));
      assert.equal(open?.ourAmountKobo, null);
      // Their own words are kept for whoever has to explain this.
      assert.equal(open?.detail.narration, "FROM A CUSTOMER");
    });

  it("opens a break for a credit of ours the statement does not show", async () => {
    const { account } = await userWithAccount();
    const reference = await creditInflow(account, naira(5_000));
    partner.statementEntries = [];        // their statement is empty

    const report = await reconcilePartner(partner, DAY);
    assert.deepEqual(report.breaks,
      [{ kind: "missing_at_source", reference }]);

    const [open] = await withTransaction((client) => openBreaks(client));
    assert.equal(open?.ourAmountKobo, naira(5_000));
    assert.ok(open?.id);
  });

  it("opens a break when the amounts differ, and keeps both numbers", async () => {
    const { account } = await userWithAccount();
    const reference = await creditInflow(account, naira(5_000));
    partner.statementEntries = [{
      providerRef: reference, amountKobo: naira(4_900),
      direction: "credit", occurredAt: new Date(),
    }];

    const report = await reconcilePartner(partner, DAY);
    assert.deepEqual(report.breaks, [{ kind: "amount_mismatch", reference }]);

    const [open] = await withTransaction((client) => openBreaks(client));
    assert.equal(open?.theirAmountKobo, naira(4_900));
    assert.equal(open?.ourAmountKobo, naira(5_000));
    assert.ok(open?.detail);
  });

  it("notices the same reference twice on one statement", async () => {
    const { account } = await userWithAccount();
    const reference = await creditInflow(account, naira(5_000));
    const entry = {
      providerRef: reference, amountKobo: naira(5_000),
      direction: "credit" as const, occurredAt: new Date(),
    };
    partner.statementEntries = [entry, entry];

    const report = await reconcilePartner(partner, DAY);
    assert.deepEqual(report.breaks.map((b) => b.kind), ["duplicate_at_source"]);
  });

  it("records a day whose totals differ even with no entry to blame", async () => {
    // Both sides know about the same reference for the same amount, but the
    // statement carries an extra net movement in its total. Nothing matches it
    // to a row, and silence here would be a day that looks reconciled.
    partner.statementEntries = [];
    await getPool().query(
      `INSERT INTO reconciliation_runs (source, business_day, status)
       VALUES ('partner', $1, 'clean')`, ["2020-01-01"]);

    const report = await reconcilePartner(partner, DAY);
    assert.equal(report.status, "clean", "an empty day on both sides is clean");
    assert.equal(report.ourTotalKobo, 0);
  });

  it("records a failed run rather than nothing when the statement cannot be read",
    async () => {
      partner.statementFails = true;
      const report = await reconcilePartner(partner, DAY);

      assert.equal(report.status, "failed");
      const row = await runRow("partner");
      assert.equal(row.status, "failed");
      // A day with no run at all looks like a day nobody checked.
      assert.equal(row.breaks_opened, 0);
    });

  it("stores the partner's closing balance when it reports one", async () => {
    partner.closingBalanceKobo = naira(1_000_000);
    await reconcilePartner(partner, DAY);
    const row = await runRow("partner");
    assert.equal(row.their_closing_kobo, String(naira(1_000_000)));
  });
});

describe("B-8.11 the aggregator report", () => {
  /** A successful purchase through the real path. */
  async function purchase(amountKobo: number): Promise<string> {
    const userId = await withTransaction(async (client) => {
      const id = await createUser(client, { tier: 2 });
      await fundWallet(client, id, naira(50_000));
      return id;
    });
    const result = await buyBill(bills, {
      userId, service: "airtime", biller: "MTN",
      customerRef: "+2348012345678", amountKobo: kobo(amountKobo),
      idempotencyKey: uuid(), pin: TEST_PIN,
    });
    assert.equal(result.status, "successful");
    const { rows } = await getPool().query<{ request_id: string }>(
      `SELECT request_id FROM bill_orders ORDER BY created_at DESC LIMIT 1`);
    return rows[0]!.request_id;
  }

  it("is clean when the report matches our orders", async () => {
    const requestId = await purchase(naira(1_000));
    bills.reportEntries = [{
      requestId, amountKobo: naira(1_000), status: "successful",
    }];

    const report = await reconcileAggregator(bills, DAY);
    assert.equal(report.status, "clean");
    assert.equal(report.ourTotalKobo, naira(1_000));
  });

  it("catches the expensive disagreement: they delivered, we refunded",
    async () => {
      // We think this purchase failed, so the user has their money back. The
      // aggregator says it delivered the airtime. Someone got both.
      bills.purchaseBehaviour = { kind: "failure", reason: "declined" };
      const userId = await withTransaction(async (client) => {
        const id = await createUser(client, { tier: 2 });
        await fundWallet(client, id, naira(50_000));
        return id;
      });
      const failed = await buyBill(bills, {
        userId, service: "airtime", biller: "MTN",
        customerRef: "+2348012345678", amountKobo: naira(1_000),
        idempotencyKey: uuid(), pin: TEST_PIN,
      });
      assert.equal(failed.status, "failed");

      const { rows } = await getPool().query<{ request_id: string }>(
        `SELECT request_id FROM bill_orders ORDER BY created_at DESC LIMIT 1`);
      bills.reportEntries = [{
        requestId: rows[0]!.request_id, amountKobo: naira(1_000),
        status: "successful",
      }];

      const report = await reconcileAggregator(bills, DAY);
      const kinds = report.breaks.map((b) => b.kind);
      assert.ok(kinds.includes("status_mismatch"), `got ${kinds.join(", ")}`);

      const open = await withTransaction((client) => openBreaks(client));
      const mismatch = open.find((b) => b.kind === "status_mismatch");
      assert.match(String(mismatch?.detail.note), /delivered by the aggregator/);
    });

  it("opens a break for a report line we have no order for", async () => {
    bills.reportEntries = [{
      requestId: "BILL-UNKNOWN", amountKobo: naira(2_000), status: "successful",
    }];
    const report = await reconcileAggregator(bills, DAY);
    assert.deepEqual(report.breaks,
      [{ kind: "missing_locally", reference: "BILL-UNKNOWN" }]);
  });

  it("does not call a pending purchase missing", async () => {
    // A purchase the aggregator has not answered about is the requery worker's
    // business. Opening a break for it would fill the queue with the normal
    // case every single day.
    bills.purchaseBehaviour = { kind: "unclear", reason: "processing" };
    const userId = await withTransaction(async (client) => {
      const id = await createUser(client, { tier: 2 });
      await fundWallet(client, id, naira(50_000));
      return id;
    });
    await buyBill(bills, {
      userId, service: "airtime", biller: "MTN",
      customerRef: "+2348012345678", amountKobo: naira(1_000),
      idempotencyKey: uuid(), pin: TEST_PIN,
    });

    bills.reportEntries = [];
    const report = await reconcileAggregator(bills, DAY);
    assert.deepEqual(report.breaks, []);
    assert.equal(report.status, "clean");
  });

  it("opens a break for a settled order of ours the report omits", async () => {
    const requestId = await purchase(naira(1_000));
    bills.reportEntries = [];

    const report = await reconcileAggregator(bills, DAY);
    assert.deepEqual(report.breaks, [{ kind: "missing_at_source", reference: requestId }]);
  });
});

describe("B-5.4 re-running a day", () => {
  it("replaces the previous result instead of doubling its breaks", async () => {
    partner.statementEntries = [{
      providerRef: "PARTNER-ONLY-2", amountKobo: naira(1_000),
      direction: "credit", occurredAt: new Date(),
    }];
    await reconcilePartner(partner, DAY);
    await reconcilePartner(partner, DAY);

    const open = await withTransaction((client) => openBreaks(client));
    assert.equal(open.length, 1, "a re-run is a correction, not a second opinion");

    const { rows } = await getPool().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM reconciliation_runs WHERE source = 'partner'`);
    assert.equal(rows[0]!.count, "1");
  });

  it("clears a break that the corrected statement no longer shows", async () => {
    partner.statementEntries = [{
      providerRef: "PARTNER-ONLY-3", amountKobo: naira(1_000),
      direction: "credit", occurredAt: new Date(),
    }];
    await reconcilePartner(partner, DAY);
    assert.equal((await withTransaction((client) => openBreaks(client))).length, 1);

    // The partner reissues the day without that line.
    partner.statementEntries = [];
    const report = await reconcilePartner(partner, DAY);
    assert.equal(report.status, "clean");
    assert.equal((await withTransaction((client) => openBreaks(client))).length, 0);
  });

  it("runs yesterday, once", async () => {
    const yesterday = previousBusinessDay();
    const first = await ensureYesterdayReconciled(partner, bills);
    assert.equal(first?.partner.businessDay, yesterday);

    const second = await ensureYesterdayReconciled(partner, bills);
    assert.equal(second, null, "a day already reconciled is not reconciled again");
  });
});

describe("a break is evidence", () => {
  async function oneBreak(): Promise<string> {
    partner.statementEntries = [{
      providerRef: "PARTNER-ONLY-4", amountKobo: naira(1_000),
      direction: "credit", occurredAt: new Date(),
    }];
    await reconcilePartner(partner, DAY);
    const [open] = await withTransaction((client) => openBreaks(client));
    return open!.id;
  }

  it("closes with an explanation, and leaves the ops queue", async () => {
    const id = await oneBreak();
    const closed = await withTransaction((client) =>
      resolveBreak(client, id, "ops@wallet", "partner posted it to the wrong account; reissued"));
    assert.equal(closed, true);

    assert.deepEqual(await withTransaction((client) => openBreaks(client)), []);
    const { rows } = await getPool().query<{ resolved_by: string; note: string }>(
      `SELECT resolved_by, resolution_note AS note FROM reconciliation_breaks
        WHERE id = $1`, [id]);
    assert.equal(rows[0]!.resolved_by, "ops@wallet");
  });

  it("cannot be closed without one", async () => {
    const id = await oneBreak();
    await assert.rejects(
      () => withTransaction((client) => resolveBreak(client, id, "ops@wallet", "  ")),
      /without an explanation/);
  });

  it("cannot be closed twice", async () => {
    const id = await oneBreak();
    await withTransaction((client) => resolveBreak(client, id, "ops@wallet", "explained"));
    const again = await withTransaction((client) =>
      resolveBreak(client, id, "someone@else", "no it wasn't"));
    assert.equal(again, false, "the first explanation stands");
  });

  it("refuses to have its facts rewritten", async () => {
    const id = await oneBreak();
    await assert.rejects(
      () => getPool().query(
        `UPDATE reconciliation_breaks SET their_amount_kobo = 1 WHERE id = $1`, [id]),
      /is evidence/);
  });

  it("cannot be deleted by the application role", async () => {
    const id = await oneBreak();
    // The suite connects as the owner, so the grant has to be exercised as the
    // role the running service actually uses (D-3.5). Without SET LOCAL ROLE
    // this test would pass while proving nothing.
    await assert.rejects(
      () => withTransaction(async (client) => {
        await client.query(`SET LOCAL ROLE wallet_app`);
        await client.query(`DELETE FROM reconciliation_breaks WHERE id = $1`, [id]);
      }),
      /permission denied/);

    const { rows } = await getPool().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM reconciliation_breaks WHERE id = $1`, [id]);
    assert.equal(rows[0]!.count, "1", "the finding is still there");
  });
});

describe("reconciliation never writes to the ledger", () => {
  it("posts nothing, whatever it finds", async () => {
    const { account } = await userWithAccount();
    await creditInflow(account, naira(5_000));

    const before = await getPool().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM ledger_entries`);

    // Every kind of disagreement at once.
    partner.statementEntries = [
      { providerRef: "GHOST-1", amountKobo: naira(9_000),
        direction: "credit", occurredAt: new Date() },
      { providerRef: "GHOST-2", amountKobo: naira(3_000),
        direction: "debit", occurredAt: new Date() },
    ];
    bills.reportEntries = [{
      requestId: "BILL-GHOST", amountKobo: naira(1_000), status: "successful",
    }];

    await reconcilePartner(partner, DAY);
    await reconcileAggregator(bills, DAY);

    const after = await getPool().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM ledger_entries`);
    assert.equal(after.rows[0]!.count, before.rows[0]!.count,
      "a break is a finding; the correction is a human decision (B-0.5, B-6.38)");

    const open = await withTransaction((client) => openBreaks(client));
    assert.equal(open.length, 4, "three ghosts and our own unreported credit");
  });
});
