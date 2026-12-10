/**
 * Resolves purchases left pending.
 * Spec: BACKEND_DEV_SPEC.md B-5.3, B-6.23, B-6.25; handoff 6.3.8.
 *
 * The rule this worker exists to honour: a pending purchase is never refunded
 * until the aggregator confirms failure. Getting this wrong hands the user both
 * the airtime and their money back, which is the most expensive bug the product
 * can have.
 */
import type { PoolClient } from "pg";
import { withTransaction } from "../db/pool.ts";
import { koboFromDb } from "../money/kobo.ts";
import type { BillsProvider, PurchaseResult } from "../providers/bills.ts";
import { applyResult } from "../bills/purchase.ts";
import {
  MAX_REQUERY_ATTEMPTS, requeryDelayMinutes, toStuckMoney, unknownFromError,
  type StuckMoney,
} from "../providers/requery.ts";

export interface RequeryReport {
  readonly transactionId: string;
  readonly requestId: string;
  readonly attempts: number;
  readonly outcome: "successful" | "failed" | "pending" | "exhausted";
  readonly reason?: string | undefined;
  /**
   * The HTTP request that started this journey, from the order row (B-8.17).
   * The worker logs it so one grep covers the request that accepted the money
   * and the job, minutes later, that finished it. Null when nothing external
   * started it.
   */
  readonly originRequestId?: string | null | undefined;
}

/**
 * Process pending purchases whose next requery is due.
 *
 * `exhausted` means the aggregator never gave a definite answer across the
 * whole back-off. The money stays debited and the purchase stays pending, which
 * is deliberate: handoff 6.3.8 forbids refunding without confirmed failure, and
 * B-6.25 (what to do at the end of the schedule) is still an open decision.
 * Resolving it needs a compliance call, because the choice is between stranding
 * a user's money and refunding something that may have been delivered. Until
 * then these surface to ops rather than being guessed at.
 */
export async function runBillsRequeryWorker(
  provider: BillsProvider, limit = 20,
): Promise<RequeryReport[]> {
  const reports: RequeryReport[] = [];

  for (let i = 0; i < limit; i += 1) {
    const claimed = await withTransaction((client) => claimDueOrder(client, provider));
    if (!claimed) break;

    if (claimed.attempts >= MAX_REQUERY_ATTEMPTS) {
      await withTransaction((client) => markExhausted(client, claimed.transactionId));
      reports.push({
        transactionId: claimed.transactionId, requestId: claimed.requestId,
        attempts: claimed.attempts, outcome: "exhausted",
        reason: "aggregator never confirmed; escalated to ops (B-6.25)",
        originRequestId: claimed.originRequestId,
      });
      continue;
    }

    let result: PurchaseResult;
    try {
      // The SAME request_id. A new one would ask about a different purchase.
      result = await provider.requery(claimed.requestId);
    } catch (error) {
      result = unknownFromError(error);
    }

    const outcome = await withTransaction(async (client) => {
      if (result.status === "unknown") {
        // Still nothing definite: push the next attempt out, refund nothing.
        await client.query(
          `UPDATE bill_orders
              SET attempts = attempts + 1, last_error = $2,
                  next_requery_at = now() + ($3 || ' minutes')::interval
            WHERE transaction_id = $1`,
          [claimed.transactionId, result.reason,
           requeryDelayMinutes(claimed.attempts + 1)]);
        return "pending" as const;
      }

      const applied = await applyResult(
        client, claimed.transactionId, claimed.requestId,
        { userId: claimed.userId, amountKobo: koboFromDb(claimed.amountKobo) },
        result);
      return applied.status;
    });

    reports.push({
      transactionId: claimed.transactionId, requestId: claimed.requestId,
      attempts: claimed.attempts + 1,
      outcome: outcome === "pending" ? "pending" : outcome,
      reason: result.status === "successful" ? undefined : result.reason,
      originRequestId: claimed.originRequestId,
    });
  }

  return reports;
}

interface ClaimedOrder {
  transactionId: string;
  requestId: string;
  userId: string;
  amountKobo: string;
  attempts: number;
  originRequestId: string | null;
}

async function claimDueOrder(
  client: PoolClient, provider: BillsProvider,
): Promise<ClaimedOrder | null> {
  const { rows } = await client.query<{
    transaction_id: string; request_id: string; user_id: string;
    amount_kobo: string; attempts: number; origin_request_id: string | null;
  }>(
    `SELECT o.transaction_id, o.request_id, t.user_id, t.amount_kobo, o.attempts,
            o.origin_request_id
       FROM bill_orders o
       JOIN transactions t ON t.id = o.transaction_id
      WHERE o.resolved_at IS NULL
        AND o.next_requery_at IS NOT NULL
        AND o.next_requery_at <= now()
        AND t.status = 'pending'
        AND t.provider = $1
      ORDER BY o.next_requery_at
      FOR UPDATE OF o SKIP LOCKED
      LIMIT 1`, [provider.name]);

  const row = rows[0];
  if (!row) return null;
  return {
    transactionId: row.transaction_id, requestId: row.request_id,
    userId: row.user_id, amountKobo: row.amount_kobo, attempts: row.attempts,
    originRequestId: row.origin_request_id,
  };
}

/**
 * Stop requerying and hand it to a human. The transaction stays `pending` and
 * the debit stands -- no refund without confirmed failure.
 */
async function markExhausted(client: PoolClient, transactionId: string): Promise<void> {
  await client.query(
    `UPDATE bill_orders
        SET next_requery_at = NULL,
            last_error = 'requery exhausted; awaiting ops decision (B-6.25)'
      WHERE transaction_id = $1`, [transactionId]);
}

/**
 * Purchases a human has to deal with: requery exhausted, still pending, money
 * debited. DEVOPS D-7.3 alerts on pending-transaction age from this.
 */
export async function stuckPendingPurchases(client: PoolClient): Promise<StuckMoney> {
  const { rows } = await client.query<{
    count: string; oldest: Date | null; total: string;
  }>(`SELECT COUNT(*)::text AS count, MIN(t.created_at) AS oldest,
             COALESCE(SUM(t.amount_kobo), 0)::text AS total
        FROM bill_orders o
        JOIN transactions t ON t.id = o.transaction_id
       WHERE o.resolved_at IS NULL AND t.status = 'pending'
         AND o.next_requery_at IS NULL`);
  return toStuckMoney(rows[0]!);
}
