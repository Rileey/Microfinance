/**
 * The webhook and funding suite. This is handoff 10.1's fifth test --
 * "duplicate, out-of-order, unsigned and late events are all handled
 * correctly" -- plus the three failure paths in handoff 6.2.5.
 *
 * With this passing, six of the seven 10.1 tests are covered. The seventh
 * (pending purchases resolving on requery) needs the Phase 3 bills module.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { closePool, getPool, withTransaction } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { computeBalance, ensureWalletAccount } from "../src/ledger/ledgerService.ts";
import { receiveWebhook } from "../src/webhooks/receiver.ts";
import { computeSignature, verifySignature } from "../src/webhooks/signature.ts";
import {
  MAX_ATTEMPTS, opsQueue, runFundingWorker, runInflowRequerySweep,
} from "../src/workers/fundingWorker.ts";
import { createUser, naira, resetDatabase, uuid } from "./helpers.ts";
import { FakeAccountsProvider, SECRET, inflow, signedWebhook } from "./fakeProvider.ts";

let provider: FakeAccountsProvider;

before(async () => { await migrate(); });
beforeEach(async () => {
  await getPool().query(`TRUNCATE webhook_events, virtual_accounts CASCADE`);
  await resetDatabase();
  provider = new FakeAccountsProvider();
});
after(async () => { await closePool(); });

/** A user with a virtual account, which is what an inflow needs to land. */
async function userWithAccount(
  accountNumber: string, opts: { tier?: number } = {},
): Promise<string> {
  return withTransaction(async (client) => {
    const userId = await createUser(client, { tier: opts.tier ?? 1 });
    await client.query(
      `INSERT INTO virtual_accounts
         (user_id, provider, account_number, bank_name, account_name)
       VALUES ($1, 'fake-baas', $2, 'Test Bank', 'Test User')`,
      [userId, accountNumber]);
    return userId;
  });
}

const receive = (raw: { rawBody: string; signature: string | undefined }) =>
  withTransaction((client) => receiveWebhook(client, provider, raw));

const balanceOf = (userId: string) =>
  withTransaction(async (client) =>
    computeBalance(client, await ensureWalletAccount(client, userId)));

// ------------------------------------------------------------- signatures
describe("signature verification", () => {
  it("accepts a correct signature and rejects everything else", () => {
    const body = JSON.stringify({ event_id: "e1" });
    assert.equal(verifySignature(body, SECRET, computeSignature(body, SECRET)), true);
    assert.equal(verifySignature(body, SECRET, "deadbeef"), false);
    assert.equal(verifySignature(body, SECRET, undefined), false, "unsigned is rejected");
    assert.equal(verifySignature(body, SECRET, ""), false);
    assert.equal(verifySignature(body, "wrong-secret", computeSignature(body, SECRET)), false);
  });

  it("is sensitive to the raw bytes, not the parsed object", () => {
    // Two bodies that parse equal but differ byte for byte must not share a
    // signature -- which is why the receiver signs the raw body.
    const a = '{"event_id":"e1","amount_kobo":100}';
    const b = '{"amount_kobo":100,"event_id":"e1"}';
    assert.deepEqual(JSON.parse(a), JSON.parse(b));
    assert.notEqual(computeSignature(a, SECRET), computeSignature(b, SECRET));
  });
});

// ------------------------------------------------- the receiver's contract
describe("B-5.2 the receiver does no processing", () => {
  it("stores the event and acknowledges without touching the ledger", async () => {
    const userId = await userWithAccount("0123456789");
    const hook = signedWebhook({ eventId: "evt-1", accountNumber: "0123456789",
      amountKobo: naira(5_000) });

    const result = await receive(hook);
    assert.equal(result.outcome, "accepted");

    // Stored, unprocessed, and the wallet is untouched until the worker runs.
    const { rows } = await getPool().query<{ status: string; signature_valid: boolean }>(
      `SELECT status::text, signature_valid FROM webhook_events WHERE event_id = 'evt-1'`);
    assert.equal(rows[0]!.status, "received");
    assert.equal(rows[0]!.signature_valid, true);
    assert.equal(await balanceOf(userId), 0, "the request path must not credit");
  });

  it("rejects an unsigned event, records it, and never processes it", async () => {
    const userId = await userWithAccount("0123456789");
    const hook = signedWebhook({ eventId: "evt-unsigned",
      accountNumber: "0123456789", amountKobo: naira(5_000) });

    const result = await receive({ rawBody: hook.rawBody, signature: undefined });
    assert.equal(result.outcome, "rejected");
    assert.equal(result.outcome === "rejected" ? result.reason : null, "bad_signature");

    const { rows } = await getPool().query<{ status: string }>(
      `SELECT status::text FROM webhook_events WHERE event_id = 'evt-unsigned'`);
    assert.equal(rows[0]!.status, "rejected", "kept for ops, as a rejected event");

    // The worker must not pick it up.
    assert.deepEqual(await runFundingWorker(provider), []);
    assert.equal(await balanceOf(userId), 0);
  });

  it("rejects a tampered body", async () => {
    const hook = signedWebhook({ eventId: "evt-tamper",
      accountNumber: "0123456789", amountKobo: naira(1_000) });
    const tampered = hook.rawBody.replace("100000", "9900000");

    const result = await receive({ rawBody: tampered, signature: hook.signature });
    assert.equal(result.outcome, "rejected");
  });

  it("rejects an unparseable body without storing a row", async () => {
    const result = await receive({ rawBody: "not json", signature: "whatever" });
    assert.equal(result.outcome, "rejected");
    assert.equal(result.outcome === "rejected" ? result.reason : null, "unparseable");
    const { rows } = await getPool().query(`SELECT 1 FROM webhook_events`);
    assert.equal(rows.length, 0);
  });
});

// --------------------------------- Q-3.5 / B-9.5: the handoff 10.1 test
describe("Q-3.5 duplicate, out-of-order, unsigned and late events", () => {
  it("credits a duplicate event exactly once", async () => {
    const userId = await userWithAccount("0123456789");
    const hook = signedWebhook({ eventId: "evt-dup", accountNumber: "0123456789",
      amountKobo: naira(5_000) });

    // The provider retries the same event three times.
    const first = await receive(hook);
    const second = await receive(hook);
    const third = await receive(hook);

    assert.equal(first.outcome, "accepted");
    assert.equal(second.outcome, "duplicate");
    assert.equal(third.outcome, "duplicate");
    // A duplicate acknowledges 200: a non-200 only makes the provider retry.
    assert.equal(second.outcome === "duplicate" ? second.eventRowId : null,
      first.outcome === "accepted" ? first.eventRowId : "x");

    const processed = await runFundingWorker(provider);
    assert.equal(processed.length, 1);
    assert.equal(processed[0]!.outcome, "processed");
    assert.equal(await balanceOf(userId), naira(5_000), "credited once, not three times");

    // And running the worker again changes nothing.
    assert.deepEqual(await runFundingWorker(provider), []);
    assert.equal(await balanceOf(userId), naira(5_000));
  });

  it("is unharmed by a duplicate that arrives after processing", async () => {
    const userId = await userWithAccount("0123456789");
    const hook = signedWebhook({ eventId: "evt-late-dup",
      accountNumber: "0123456789", amountKobo: naira(2_000) });

    await receive(hook);
    await runFundingWorker(provider);
    assert.equal(await balanceOf(userId), naira(2_000));

    // Days later, the same event turns up again.
    const again = await receive(hook);
    assert.equal(again.outcome, "duplicate");
    assert.deepEqual(await runFundingWorker(provider), [],
      "an already-processed event must not re-enter the queue");
    assert.equal(await balanceOf(userId), naira(2_000));
  });

  it("credits out-of-order events correctly whichever order they arrive in", async () => {
    const userId = await userWithAccount("0123456789");
    const earlier = new Date("2026-12-01T09:00:00Z");
    const later = new Date("2026-12-01T17:00:00Z");

    // The partner delivers the evening inflow before the morning one.
    await receive(signedWebhook({ eventId: "evt-pm", accountNumber: "0123456789",
      amountKobo: naira(3_000), occurredAt: later }));
    await receive(signedWebhook({ eventId: "evt-am", accountNumber: "0123456789",
      amountKobo: naira(1_000), occurredAt: earlier }));

    const processed = await runFundingWorker(provider);
    assert.equal(processed.length, 2);
    assert.ok(processed.every((p) => p.outcome === "processed"));
    assert.equal(await balanceOf(userId), naira(4_000),
      "both credits land; delivery order does not change the balance");

    // occurred_at is preserved, so ops can see the real sequence.
    const { rows } = await getPool().query<{ event_id: string }>(
      `SELECT event_id FROM webhook_events ORDER BY occurred_at`);
    assert.deepEqual(rows.map((r) => r.event_id), ["evt-am", "evt-pm"]);
  });

  it("accepts a late event long after it occurred", async () => {
    const userId = await userWithAccount("0123456789");
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);

    await receive(signedWebhook({ eventId: "evt-stale", accountNumber: "0123456789",
      amountKobo: naira(7_500), occurredAt: threeDaysAgo }));
    const processed = await runFundingWorker(provider);

    assert.equal(processed[0]!.outcome, "processed");
    assert.equal(await balanceOf(userId), naira(7_500),
      "a late inflow is still the user's money");
  });
});

// ------------------------------------- handoff 6.2.5: the failure paths
describe("handoff 6.2.5 funding failure paths", () => {
  it("posts an inflow to an unknown account number into suspense", async () => {
    await receive(signedWebhook({ eventId: "evt-orphan",
      accountNumber: "9999999999", amountKobo: naira(4_000) }));

    const processed = await runFundingWorker(provider);
    assert.equal(processed[0]!.outcome, "suspense");

    // The money is in suspense, not lost and not guessed onto a user.
    const { rows } = await getPool().query<{ balance: string }>(
      `SELECT cached_balance_kobo::text AS balance FROM ledger_accounts
        WHERE owner_type = 'system' AND code = 'suspense'`);
    assert.equal(rows[0]!.balance, String(naira(4_000)));

    const queue = await withTransaction(opsQueue);
    assert.equal(queue.suspense, 1, "ops has something to work");
  });

  it("holds a credit that would breach the tier balance cap", async () => {
    // Tier 1 cap is 300,000 naira. Fill it, then send one kobo more.
    const userId = await userWithAccount("0123456789", { tier: 1 });
    await receive(signedWebhook({ eventId: "evt-fill", accountNumber: "0123456789",
      amountKobo: naira(300_000) }));
    await runFundingWorker(provider);
    assert.equal(await balanceOf(userId), naira(300_000));

    await receive(signedWebhook({ eventId: "evt-over", accountNumber: "0123456789",
      amountKobo: naira(1) }));
    const processed = await runFundingWorker(provider);

    assert.equal(processed[0]!.outcome, "held");
    assert.equal(await balanceOf(userId), naira(300_000),
      "a held credit must not post");

    const { rows } = await getPool().query<{ status: string }>(
      `SELECT status::text FROM webhook_events WHERE event_id = 'evt-over'`);
    assert.equal(rows[0]!.status, "held", "the event is kept, so nothing is lost");

    const queue = await withTransaction(opsQueue);
    assert.equal(queue.held, 1);
    // Release is deliberately not implemented: B-12.8 is still open on where a
    // held credit sits. Detection and non-loss are what this test pins down.
  });

  it("does not credit an inflow the provider will not confirm", async () => {
    // B-0.7: webhooks are hints. A forged-looking or reversed inflow that the
    // partner does not stand behind must never reach the wallet.
    const userId = await userWithAccount("0123456789");
    provider.confirmation = { confirmed: false, reason: "not found at partner" };

    await receive(signedWebhook({ eventId: "evt-unconfirmed",
      accountNumber: "0123456789", amountKobo: naira(9_000) }));
    const processed = await runFundingWorker(provider);

    assert.equal(processed[0]!.outcome, "unconfirmed");
    assert.equal(await balanceOf(userId), 0);
    assert.deepEqual(provider.confirmCalls, ["evt-unconfirmed"],
      "the provider is actually asked, every time");
  });

  it("credits the amount the provider confirms, not the one the webhook claimed", async () => {
    const userId = await userWithAccount("0123456789");
    provider.confirmation = { confirmed: true, amountKobo: naira(1_000) };

    await receive(signedWebhook({ eventId: "evt-mismatch",
      accountNumber: "0123456789", amountKobo: naira(500_000) }));
    await runFundingWorker(provider);

    assert.equal(await balanceOf(userId), naira(1_000),
      "the partner's figure wins over the webhook's");
  });
});

// ------------------------------- handoff 6.2.5: the requery safety net
describe("handoff 6.2.5 the requery sweep", () => {
  it("recovers an inflow whose webhook never arrived", async () => {
    const userId = await userWithAccount("0123456789");
    // No webhook is ever delivered. The partner knows about the money.
    provider.requeryResult = [inflow({ eventId: "evt-missed",
      accountNumber: "0123456789", amountKobo: naira(6_000) })];

    const swept = await runInflowRequerySweep(provider, new Date(Date.now() - 3_600_000));

    assert.equal(swept.discovered, 1);
    assert.equal(swept.processed[0]!.outcome, "processed");
    assert.equal(await balanceOf(userId), naira(6_000));
  });

  it("does not double-credit when the webhook turns up afterwards", async () => {
    const userId = await userWithAccount("0123456789");
    const spec = { eventId: "evt-both", accountNumber: "0123456789",
                   amountKobo: naira(6_000) };
    provider.requeryResult = [inflow(spec)];

    await runInflowRequerySweep(provider, new Date(Date.now() - 3_600_000));
    assert.equal(await balanceOf(userId), naira(6_000));

    // The delayed webhook finally lands.
    const late = await receive(signedWebhook(spec));
    assert.equal(late.outcome, "duplicate");
    assert.deepEqual(await runFundingWorker(provider), []);
    assert.equal(await balanceOf(userId), naira(6_000), "credited once in total");
  });

  it("is a no-op when the partner reports nothing new", async () => {
    await userWithAccount("0123456789");
    const swept = await runInflowRequerySweep(provider, new Date());
    assert.equal(swept.discovered, 0);
    assert.deepEqual(swept.processed, []);
  });
});

// ------------------------------------------------- worker robustness
describe("the worker survives a bad event", () => {
  it("backs a failing event off instead of retrying it in a tight loop", async () => {
    const userId = await userWithAccount("0123456789");

    // An inflow whose confirmation call throws: a provider outage mid-sweep.
    provider.confirmInflow = async () => { throw new Error("partner timeout"); };
    await receive(signedWebhook({ eventId: "evt-boom",
      accountNumber: "0123456789", amountKobo: naira(1_000) }));

    const first = await runFundingWorker(provider);
    assert.equal(first.length, 1, "one attempt per pass, not one per loop iteration");
    assert.equal(first[0]!.outcome, "failed");
    assert.equal(await balanceOf(userId), 0, "a failed event credits nothing");

    const row = async () => (await getPool().query<{
      status: string; attempts: number; last_error: string; due_in_future: boolean;
    }>(`SELECT status::text, attempts, last_error, next_attempt_at > now() AS due_in_future
          FROM webhook_events WHERE event_id = 'evt-boom'`)).rows[0]!;

    const afterFirst = await row();
    assert.equal(afterFirst.status, "failed");
    assert.equal(afterFirst.attempts, 1);
    assert.match(afterFirst.last_error, /partner timeout/);
    assert.equal(afterFirst.due_in_future, true, "the retry is scheduled, not immediate");

    // A second pass right away must not touch it -- that was the bug: the
    // worker re-claimed the same failed event until it hit its own limit,
    // burning a provider call every time.
    assert.deepEqual(await runFundingWorker(provider), []);
    assert.equal((await row()).attempts, 1);

    // Once the backoff has elapsed and the partner has recovered, it succeeds.
    await getPool().query(
      `UPDATE webhook_events SET next_attempt_at = now() - interval '1 second'
        WHERE event_id = 'evt-boom'`);
    provider.confirmInflow = async () => ({ confirmed: true });

    const second = await runFundingWorker(provider);
    assert.equal(second[0]!.outcome, "processed");
    assert.equal(await balanceOf(userId), naira(1_000));
  });

  it("stops claiming an event once its retries are exhausted", async () => {
    const userId = await userWithAccount("0123456789");
    provider.confirmInflow = async () => { throw new Error("permanently broken"); };
    await receive(signedWebhook({ eventId: "evt-dead",
      accountNumber: "0123456789", amountKobo: naira(1_000) }));

    // Drive it through every allowed attempt, clearing the backoff each time.
    for (let i = 0; i < MAX_ATTEMPTS; i += 1) {
      await getPool().query(
        `UPDATE webhook_events SET next_attempt_at = now() - interval '1 second'
          WHERE event_id = 'evt-dead'`);
      await runFundingWorker(provider);
    }

    const { rows } = await getPool().query<{ attempts: number }>(
      `SELECT attempts FROM webhook_events WHERE event_id = 'evt-dead'`);
    assert.equal(rows[0]!.attempts, MAX_ATTEMPTS);

    // Even with the backoff cleared, it is no longer claimed: it is now
    // dead-letter depth for ops to alert on, not an infinite retry.
    await getPool().query(
      `UPDATE webhook_events SET next_attempt_at = now() - interval '1 second'
        WHERE event_id = 'evt-dead'`);
    assert.deepEqual(await runFundingWorker(provider), []);

    const queue = await withTransaction(opsQueue);
    assert.equal(queue.deadLettered, 1);
    assert.equal(await balanceOf(userId), 0);
  });

  it("processes a queue of mixed outcomes in one pass", async () => {
    const userId = await userWithAccount("0123456789");
    await receive(signedWebhook({ eventId: "m1", accountNumber: "0123456789",
      amountKobo: naira(1_000) }));
    await receive(signedWebhook({ eventId: "m2", accountNumber: "0000000000",
      amountKobo: naira(2_000) }));
    await receive(signedWebhook({ eventId: "m3", accountNumber: "0123456789",
      amountKobo: naira(3_000) }));

    const processed = await runFundingWorker(provider);
    assert.deepEqual(processed.map((p) => p.outcome), ["processed", "suspense", "processed"]);
    assert.equal(await balanceOf(userId), naira(4_000));
  });
});
