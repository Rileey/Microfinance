/**
 * The two background jobs transfers need.
 * Spec: BACKEND_DEV_SPEC.md B-5.3, B-6.29, B-6.30, B-8.7; handoff 6.4, 7.4.
 *
 *  1. The cooling-off dispatcher sends held transfers once their delay elapses.
 *  2. The requery worker resolves transfers the partner has not answered.
 *
 * The rule both exist to protect is B-6.29's shape: money leaves
 * `transfers_pending` only on an answer. No answer means ask again, never
 * reverse.
 */
import type { PoolClient } from "pg";
import { withTransaction } from "../db/pool.ts";
import { isMoneyError } from "../ledger/errors.ts";
import {
  MAX_REQUERY_ATTEMPTS, requeryDelayMinutes, toStuckMoney, unknownFromError,
  type StuckMoney,
} from "../providers/requery.ts";
import type { TransferResult, TransfersProvider } from "../providers/transfers.ts";
import {
  applyTransferResult, dispatchHeldOrder, type OrderRow,
} from "../transfers/send.ts";

/** ------------------------------------------------- cooling-off dispatcher */

export interface DispatchReport {
  readonly orderId: string;
  readonly outcome: "confirmed" | "reversed" | "pending" | "blocked" | "skipped";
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
 * Send every transfer whose cooling-off has elapsed.
 *
 * `blocked` is a real outcome, not an error: between acceptance and dispatch the
 * user may have spent the money or been frozen. The debit is attempted at
 * dispatch, so it fails here rather than having silently succeeded half an hour
 * earlier -- which is the behaviour the hold is supposed to have.
 */
export async function runCoolingOffDispatcher(
  provider: TransfersProvider, limit = 20,
): Promise<DispatchReport[]> {
  const reports: DispatchReport[] = [];

  const due = await withTransaction(async (client) => {
    const { rows } = await client.query<{ id: string; origin_request_id: string | null }>(
      `SELECT id, origin_request_id FROM transfer_orders
        WHERE state = 'cooling_off' AND dispatch_after <= now()
        ORDER BY dispatch_after
        LIMIT $1`, [limit]);
    return rows;
  });

  for (const { id: orderId, origin_request_id: originRequestId } of due) {
    try {
      const outcome = await dispatchHeldOrder(provider, orderId);
      if (!outcome) {
        // Cancelled, or claimed by another worker between the two queries.
        reports.push({ orderId, outcome: "skipped", originRequestId });
        continue;
      }
      reports.push({
        orderId,
        outcome: outcome.state === "confirmed" ? "confirmed"
               : outcome.state === "reversed" ? "reversed" : "pending",
        reason: outcome.reason,
        originRequestId,
      });
    } catch (error) {
      // A frozen account, an emptied wallet or a tier limit. The order is left
      // cooling off, with the reason recorded, for ops and the user to see.
      if (!isMoneyError(error)) throw error;
      await withTransaction((client) => client.query(
        `UPDATE transfer_orders SET last_error = $2 WHERE id = $1`,
        [orderId, `${error.code}: ${error.message}`]));
      reports.push({ orderId, outcome: "blocked", reason: error.code, originRequestId });
    }
  }

  return reports;
}

/** ------------------------------------------------------- requery worker */

export interface TransferRequeryReport {
  readonly orderId: string;
  readonly requestId: string;
  readonly attempts: number;
  readonly outcome: "confirmed" | "reversed" | "pending" | "exhausted";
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
 * Resolve dispatched transfers the partner has not answered.
 *
 * `exhausted` leaves the transfer pending with the money in
 * `transfers_pending` -- not in the wallet and not at the partner. That is
 * uncomfortable and correct: reversing without a confirmed failure can pay the
 * recipient and refund the sender. It is the same open decision as B-6.25 for
 * bills, and it needs the partner's reversal process (handoff §8 question 5)
 * before it can be automated.
 */
export async function runTransfersRequeryWorker(
  provider: TransfersProvider, limit = 20,
): Promise<TransferRequeryReport[]> {
  const reports: TransferRequeryReport[] = [];

  for (let i = 0; i < limit; i += 1) {
    const order = await withTransaction((client) => claimDueOrder(client, provider));
    if (!order) break;

    if (order.attempts >= MAX_REQUERY_ATTEMPTS) {
      await withTransaction((client) => client.query(
        `UPDATE transfer_orders
            SET next_requery_at = NULL,
                last_error = 'requery exhausted; awaiting ops decision (B-6.29)'
          WHERE id = $1`, [order.id]));
      reports.push({
        orderId: order.id, requestId: order.request_id!, attempts: order.attempts,
        outcome: "exhausted",
        reason: "partner never confirmed; escalated to ops",
        originRequestId: order.origin_request_id,
      });
      continue;
    }

    let result: TransferResult;
    try {
      // The same request_id every time, or the answer is about another transfer.
      result = await provider.requery(order.request_id!);
    } catch (error) {
      result = unknownFromError(error);
    }

    const outcome = await withTransaction(async (client) => {
      if (result.status === "unknown") {
        await client.query(
          `UPDATE transfer_orders
              SET attempts = attempts + 1, last_error = $2,
                  next_requery_at = now() + ($3 || ' minutes')::interval
            WHERE id = $1`,
          [order.id, result.reason, requeryDelayMinutes(order.attempts + 1)]);
        return "pending" as const;
      }
      const applied = await applyTransferResult(client, order, result);
      return applied.state === "confirmed" ? "confirmed" as const : "reversed" as const;
    });

    reports.push({
      orderId: order.id, requestId: order.request_id!, attempts: order.attempts + 1,
      outcome,
      reason: result.status === "successful" ? undefined : result.reason,
      originRequestId: order.origin_request_id,
    });
  }

  return reports;
}

async function claimDueOrder(
  client: PoolClient, provider: TransfersProvider,
): Promise<OrderRow | null> {
  const { rows } = await client.query<OrderRow>(
    `SELECT id, user_id, transaction_id, state::text AS state, amount_kobo,
            bank_code, account_number, account_name, narration, request_id,
            idempotency_key, attempts, dispatch_after, last_error,
            origin_request_id
       FROM transfer_orders
      WHERE state = 'dispatched'
        AND resolved_at IS NULL
        AND next_requery_at IS NOT NULL
        AND next_requery_at <= now()
        AND provider = $1
      ORDER BY next_requery_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1`, [provider.name]);
  return rows[0] ?? null;
}

/**
 * Transfers a human has to deal with: requery over, still dispatched, money
 * sitting in `transfers_pending`. DEVOPS D-7.3 alerts on this.
 */
export async function stuckPendingTransfers(client: PoolClient): Promise<StuckMoney> {
  const { rows } = await client.query<{
    count: string; oldest: Date | null; total: string;
  }>(`SELECT COUNT(*)::text AS count, MIN(created_at) AS oldest,
             COALESCE(SUM(amount_kobo), 0)::text AS total
        FROM transfer_orders
       WHERE state = 'dispatched' AND resolved_at IS NULL
         AND next_requery_at IS NULL`);
  return toStuckMoney(rows[0]!);
}
