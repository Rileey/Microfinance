/**
 * The funding worker. Spec: BACKEND_DEV_SPEC.md B-5.3, B-6.10 to B-6.15;
 * handoff 6.2.3 to 6.2.5.
 *
 * Steps, in order: dedupe on event id, find the user by account number, confirm
 * the inflow with the provider, check the tier's balance cap, post the ledger
 * entries, mark the transaction successful.
 *
 * Queue note: the spec chooses Redis + BullMQ (handoff 4). This claims work
 * straight from `webhook_events` with FOR UPDATE SKIP LOCKED instead, which is
 * safe across any number of workers and needs no extra infrastructure to test.
 * BullMQ can drive `processClaimedEvent` later without the logic changing --
 * tracked as a deviation, not a decision.
 */
import type { PoolClient } from "pg";
import { withTransaction } from "../db/pool.ts";
import { isMoneyError } from "../ledger/errors.ts";
import { postTransaction } from "../ledger/ledgerService.ts";
import type { AccountsProvider, Inflow } from "../providers/types.ts";

/**
 * Bounded retries with backoff (B-5.6). The schedule matches the requery
 * back-off the handoff specifies for pending purchases (6.3.8), so there is one
 * retry rhythm in the product rather than two.
 */
const RETRY_BACKOFF_MINUTES = [1, 5, 15, 60] as const;
export const MAX_ATTEMPTS = RETRY_BACKOFF_MINUTES.length;

/** Minutes to wait before attempt number `attempts` is retried. */
function backoffMinutes(attempts: number): number {
  return RETRY_BACKOFF_MINUTES[Math.min(attempts, MAX_ATTEMPTS - 1)]!;
}

type FundingOutcome =
  | "processed" | "duplicate" | "suspense" | "held" | "unconfirmed" | "failed";

export interface ProcessedEvent {
  readonly eventRowId: string;
  readonly eventId: string;
  readonly outcome: FundingOutcome;
  readonly transactionId?: string | undefined;
  readonly detail?: string | undefined;
}

/**
 * Process up to `limit` queued events. Each event gets its own database
 * transaction, so one poisoned event cannot roll back its neighbours.
 */
export async function runFundingWorker(
  provider: AccountsProvider, limit = 20,
): Promise<ProcessedEvent[]> {
  const done: ProcessedEvent[] = [];
  for (let i = 0; i < limit; i += 1) {
    const result = await withTransaction((client) => claimAndProcess(client, provider));
    if (!result) break;              // queue empty
    done.push(result);
  }
  return done;
}

async function claimAndProcess(
  client: PoolClient, provider: AccountsProvider,
): Promise<ProcessedEvent | null> {
  // SKIP LOCKED: two workers never contend for the same event, and a long
  // provider call does not block the queue behind it.
  const claimed = await client.query<{
    id: string; event_id: string; payload: unknown; attempts: number;
  }>(
    `SELECT id, event_id, payload, attempts
       FROM webhook_events
      WHERE provider = $1
        AND status IN ('received', 'failed')
        AND attempts < $2
        AND next_attempt_at <= now()
      ORDER BY received_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1`, [provider.name, MAX_ATTEMPTS]);

  const event = claimed.rows[0];
  if (!event) return null;

  try {
    const outcome = await handleEvent(client, provider, event.id, event.payload);
    return { eventRowId: event.id, eventId: event.event_id, ...outcome };
  } catch (error) {
    // An unexpected failure is retryable and must not swallow the event.
    const message = error instanceof Error ? error.message : String(error);
    await client.query(
      `UPDATE webhook_events
          SET status = 'failed', attempts = attempts + 1, last_error = $2,
              next_attempt_at = now() + ($3 || ' minutes')::interval
        WHERE id = $1`,
      [event.id, message.slice(0, 500), backoffMinutes(event.attempts + 1)]);
    return {
      eventRowId: event.id, eventId: event.event_id,
      outcome: "failed", detail: message,
    };
  }
}

async function handleEvent(
  client: PoolClient, provider: AccountsProvider, eventRowId: string, payload: unknown,
): Promise<{ outcome: FundingOutcome; transactionId?: string | undefined; detail?: string | undefined }> {
  const inflow = provider.parseInflow(payload);
  if (!inflow) {
    await mark(client, eventRowId, "duplicate", "not an inflow event");
    return { outcome: "duplicate", detail: "not an inflow event" };
  }

  // handoff 6.2.5: unknown account number -> suspense, and alert ops. The money
  // is never dropped and never guessed onto a user.
  const owner = await findAccountOwner(client, inflow.accountNumber);
  if (!owner) {
    const posted = await postTransaction(client, {
      rule: "unmatched_inflow",
      amountKobo: inflow.amountKobo,
      type: "funding.unmatched",
      idempotencyKey: `inflow:${provider.name}:${inflow.providerEventId}`,
      provider: provider.name,
      providerRef: inflow.providerRef,
      metadata: { account_number: inflow.accountNumber, reason: "unknown_account_number" },
    });
    await mark(client, eventRowId, "suspense", "unknown account number", posted.transactionId);
    return { outcome: "suspense", transactionId: posted.transactionId };
  }

  // B-0.7 / B-6.15: webhooks are hints. Confirm with the provider before
  // crediting, and credit the amount the provider confirms, not the one the
  // webhook claimed.
  const confirmation = await provider.confirmInflow(inflow);
  if (!confirmation.confirmed) {
    await mark(client, eventRowId, "unconfirmed",
      confirmation.reason ?? "provider did not confirm the inflow");
    return { outcome: "unconfirmed", detail: confirmation.reason };
  }
  const amount = confirmation.amountKobo ?? inflow.amountKobo;

  try {
    const posted = await postTransaction(client, {
      rule: "fund_wallet",
      userId: owner.userId,
      amountKobo: amount,
      type: "funding",
      idempotencyKey: `inflow:${provider.name}:${inflow.providerEventId}`,
      provider: provider.name,
      providerRef: inflow.providerRef,
      metadata: { account_number: inflow.accountNumber },
    });
    await mark(client, eventRowId, "processed", null, posted.transactionId);
    return { outcome: "processed", transactionId: posted.transactionId };
  } catch (error) {
    if (isMoneyError(error) && error.code === "BALANCE_CAP_EXCEEDED") {
      // handoff 6.2.5: "cap exceeded -> hold the credit and prompt upgrade".
      //
      // The detection and the refusal to credit are built, and the event is
      // kept with status 'held' so nothing is lost. WHERE the held money sits
      // and HOW it is released are still open as B-12.8, so the release path
      // is deliberately absent rather than guessed: a wrong guess here would
      // be a wrong ledger, and handoff 1.3 makes that unrecoverable.
      //
      // Ops sees these via the webhook_events_ops index (ADMIN A-3.9).
      await mark(client, eventRowId, "held", error.message);
      return { outcome: "held", detail: error.message };
    }
    throw error;
  }
}

async function mark(
  client: PoolClient, eventRowId: string, status: string,
  detail: string | null, transactionId?: string,
): Promise<void> {
  await client.query(
    `UPDATE webhook_events
        SET status = $2::webhook_status, last_error = $3, transaction_id = $4,
            attempts = attempts + 1,
            processed_at = CASE WHEN $2::webhook_status = 'processed' THEN now() ELSE processed_at END
      WHERE id = $1`,
    [eventRowId, status, detail, transactionId ?? null]);
}

async function findAccountOwner(
  client: PoolClient, accountNumber: string,
): Promise<{ userId: string } | null> {
  const { rows } = await client.query<{ user_id: string }>(
    `SELECT user_id FROM virtual_accounts
      WHERE account_number = $1 AND status = 'active'`, [accountNumber]);
  const row = rows[0];
  return row ? { userId: row.user_id } : null;
}

/**
 * handoff 6.2.5: "webhook never arrives -> a job calls the partner's requery
 * endpoint every 10 minutes for recent unmatched inflows".
 *
 * Inflows the partner reports but we have never seen are inserted as events and
 * then processed by the same path, so a recovered inflow and a delivered one
 * cannot behave differently. If the webhook later turns up, the unique index on
 * (provider, event_id) makes it a no-op.
 */
export async function runInflowRequerySweep(
  provider: AccountsProvider, since: Date,
): Promise<{ discovered: number; processed: ProcessedEvent[] }> {
  const inflows = await provider.requeryRecentInflows(since);
  let discovered = 0;

  for (const inflow of inflows) {
    const inserted = await withTransaction((client) =>
      client.query<{ id: string }>(
        `INSERT INTO webhook_events
           (provider, event_id, payload, signature_valid, status, occurred_at)
         VALUES ($1, $2, $3, true, 'received', $4)
         ON CONFLICT (provider, event_id) DO NOTHING
         RETURNING id`,
        [provider.name, inflow.providerEventId, JSON.stringify(toPayload(inflow)),
         inflow.occurredAt]));
    if (inserted.rows[0]) discovered += 1;
  }

  return { discovered, processed: await runFundingWorker(provider) };
}

/** A requeried inflow is stored in the same shape a webhook would have had. */
function toPayload(inflow: Inflow): Record<string, unknown> {
  return {
    event_id: inflow.providerEventId,
    account_number: inflow.accountNumber,
    amount_kobo: inflow.amountKobo,
    reference: inflow.providerRef,
    occurred_at: inflow.occurredAt.toISOString(),
    source: "requery_sweep",
  };
}

/** Ops queues: what a human still has to deal with (ADMIN A-3.9, A-3.11). */
export async function opsQueue(client: PoolClient): Promise<{
  suspense: number; held: number; unconfirmed: number; failed: number;
  /** Retries exhausted: this is the dead-letter depth to alert on (B-5.6). */
  deadLettered: number;
  oldestReceivedAt: Date | null;
}> {
  const { rows } = await client.query<{
    status: string; count: string; oldest: Date;
  }>(`SELECT status::text, COUNT(*)::text AS count, MIN(received_at) AS oldest
        FROM webhook_events
       WHERE status IN ('suspense', 'held', 'unconfirmed', 'failed')
       GROUP BY status`);

  const by = (s: string) => Number(rows.find((r) => r.status === s)?.count ?? 0);
  const oldest = rows.map((r) => r.oldest).filter(Boolean).sort()[0] ?? null;

  const dead = await client.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM webhook_events
      WHERE status = 'failed' AND attempts >= $1`, [MAX_ATTEMPTS]);

  return {
    suspense: by("suspense"), held: by("held"),
    unconfirmed: by("unconfirmed"), failed: by("failed"),
    deadLettered: Number(dead.rows[0]?.count ?? 0),
    oldestReceivedAt: oldest,
  };
}
