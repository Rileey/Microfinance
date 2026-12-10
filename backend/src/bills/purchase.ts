/**
 * Buying airtime, data, electricity or TV.
 * Spec: BACKEND_DEV_SPEC.md B-6.16 to B-6.25; handoff 6.3.
 *
 * This is the action layer: it owns the order of events and the decision about
 * what a provider answer means. The ledger service owns the postings. See
 * skills-main/code-structure.
 *
 * The order below is not stylistic. Debiting inside the same database
 * transaction that creates the pending row, *before* the aggregator is called,
 * is what makes every later outcome recoverable: there is always a row to
 * requery and always a debit to reverse.
 */
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { verifyPin } from "../auth/credentials.ts";
import { withTransaction } from "../db/pool.ts";
import type { Kobo } from "../money/kobo.ts";
import { postTransaction } from "../ledger/ledgerService.ts";
import type {
  BillService, BillsProvider, PurchaseResult,
} from "../providers/bills.ts";
import { requeryDelayMinutes, unknownFromError } from "../providers/requery.ts";

export interface PurchaseCommand {
  readonly userId: string;
  readonly service: BillService;
  readonly biller: string;
  readonly customerRef: string;
  readonly amountKobo: Kobo;
  readonly planCode?: string | undefined;
  readonly idempotencyKey: string;
  /** B-6.18 / B-7.3: the PIN authorises the debit. No session bit stands in. */
  readonly pin: string;
  /** The device making the request, from the session (B-7.5). */
  readonly deviceId?: string | null | undefined;
  /** The HTTP request this purchase came in on, for the requery worker's
   * logs: one grep then covers both halves of the journey (B-8.17, D-7.9). */
  readonly originRequestId?: string | null | undefined;
}

export interface PurchaseOutcome {
  readonly transactionId: string;
  readonly reference: string;
  readonly status: "successful" | "failed" | "pending";
  readonly token?: string | undefined;
  readonly reason?: string | undefined;
  readonly replayed: boolean;
}

/**
 * Step 2 of handoff 6.3: for electricity and TV, verify first and show the
 * returned customer name. The caller must not let the user reach a PIN screen
 * without this having succeeded (MOBILE M-4.7).
 */
export function requiresVerification(service: BillService): boolean {
  return service === "electricity" || service === "tv";
}

export async function buyBill(
  provider: BillsProvider, command: PurchaseCommand,
): Promise<PurchaseOutcome> {
  // ---- 1. Debit and record, in one database transaction ------------------
  // The wallet is debited here, not after the provider replies. Limits, the
  // balance check and the freeze check all happen inside postTransaction.
  const requestId = `BILL-${randomUUID()}`;

  // B-6.18: check the PIN before anything else. Its own transaction, so a wrong
  // PIN still counts against the lockout -- see auth/credentials.ts.
  // The device goes *into* the PIN proof, so the new-device cap (B-7.5) cannot
  // be skipped by a caller that forgets to mention it.
  const pinVerification = await verifyPin(
    command.userId, command.pin, command.deviceId ?? null);

  const opened = await withTransaction(async (client) => {
    const posted = await postTransaction(client, {
      rule: "bill_purchase",
      userId: command.userId,
      amountKobo: command.amountKobo,
      type: `bills.${command.service}`,
      status: "pending",
      idempotencyKey: command.idempotencyKey,
      provider: provider.name,
      pinVerification,
      metadata: { biller: command.biller, customer_ref: command.customerRef },
    });

    if (!posted.replayed) {
      await client.query(
        // next_requery_at is set here, not only when an answer comes back
        // unknown: a crash between this commit and the aggregator's reply would
        // otherwise leave a debited purchase that no worker ever looks at.
        `INSERT INTO bill_orders
           (transaction_id, service, biller, customer_ref, request_id,
            origin_request_id, next_requery_at)
         VALUES ($1, $2::bill_service, $3, $4, $5, $7,
                 now() + ($6 || ' minutes')::interval)`,
        [posted.transactionId, command.service, command.biller,
         command.customerRef, requestId, requeryDelayMinutes(0),
         command.originRequestId ?? null]);
    }
    return posted;
  });

  // A replay returns the first outcome and calls no provider (B-4.16).
  if (opened.replayed) return await describe(opened.transactionId, true);

  // ---- 2. Call the aggregator with our own request id --------------------
  let result: PurchaseResult;
  try {
    result = await provider.purchase({
      requestId,
      service: command.service,
      biller: command.biller,
      customerRef: command.customerRef,
      amountKobo: command.amountKobo,
      planCode: command.planCode,
    });
  } catch (error) {
    // A thrown error tells us nothing about whether the aggregator delivered.
    // Unknown, therefore pending. This is the case that loses money if it is
    // mistaken for a failure.
    result = unknownFromError(error);
  }

  // ---- 3. Apply the answer ----------------------------------------------
  return withTransaction((client) =>
    applyResult(client, opened.transactionId, requestId, command, result));
}

/**
 * Turn an aggregator answer into ledger state. Shared by the purchase path and
 * the requery worker, so a purchase cannot resolve one way live and another way
 * on retry.
 */
export async function applyResult(
  client: PoolClient,
  transactionId: string,
  requestId: string,
  command: Pick<PurchaseCommand, "userId" | "amountKobo">,
  result: PurchaseResult,
): Promise<PurchaseOutcome> {
  if (result.status === "successful") {
    await client.query(
      `UPDATE transactions
          SET status = 'successful', completed_at = now(),
              provider_ref = $2, metadata = metadata || $3::jsonb
        WHERE id = $1`,
      [transactionId, result.providerRef,
       JSON.stringify({ provider_status: result.providerStatus ?? null })]);
    await client.query(
      `UPDATE bill_orders
          SET token = $2, provider_status = $3, next_requery_at = NULL,
              resolved_at = now()
        WHERE transaction_id = $1`,
      [transactionId, result.token ?? null, result.providerStatus ?? null]);

    // B-6.24: commission is income, posted when earned as bills_float ->
    // fees_revenue. Its own transaction, not a leg of the user's: netting it
    // off the purchase would make their receipt disagree with what they paid.
    if (result.commissionKobo !== undefined && result.commissionKobo > 0) {
      await postTransaction(client, {
        rule: "bills_commission",
        amountKobo: result.commissionKobo,
        type: "bills.commission",
        idempotencyKey: `commission:${requestId}`,
        providerRef: result.providerRef,
        metadata: { commission_for: transactionId },
      });
    }

    return {
      transactionId, reference: await referenceOf(client, transactionId),
      status: "successful", token: result.token, replayed: false,
    };
  }

  if (result.status === "failed") {
    // handoff 6.3.7: a CLEAR failure, and only a clear failure, refunds.
    await postTransaction(client, {
      rule: "bill_refund",
      userId: command.userId,
      amountKobo: command.amountKobo,
      type: "bills.refund",
      idempotencyKey: `refund:${requestId}`,
      metadata: { refund_for: transactionId, reason: result.reason },
    });
    await client.query(
      `UPDATE transactions
          SET status = 'failed', completed_at = now(),
              metadata = metadata || $2::jsonb
        WHERE id = $1`,
      [transactionId, JSON.stringify({ failure_reason: result.reason })]);
    await client.query(
      `UPDATE bill_orders
          SET provider_status = $2, last_error = $3,
              next_requery_at = NULL, resolved_at = now()
        WHERE transaction_id = $1`,
      [transactionId, result.providerStatus ?? null, result.reason]);

    return {
      transactionId, reference: await referenceOf(client, transactionId),
      status: "failed", reason: result.reason, replayed: false,
    };
  }

  // result.status === "unknown"
  //
  // handoff 6.3.8: "leave it pending and requery the aggregator with the same
  // request_id on a back-off schedule. Never refund a pending purchase until
  // the aggregator confirms failure, or the user gets both the airtime and the
  // money back."
  //
  // So: no refund, no status change, a scheduled requery.
  // `attempts` counts requeries, so the purchase call itself does not consume
  // one. Handoff 6.3.8 gives a four-step schedule (1, 5, 15, 60 minutes); if
  // this incremented, the aggregator would only ever be asked three times.
  await client.query(
    `UPDATE bill_orders
        SET last_error = $2,
            next_requery_at = now() + ($3 || ' minutes')::interval
      WHERE transaction_id = $1`,
    [transactionId, result.reason, requeryDelayMinutes(0)]);

  return {
    transactionId, reference: await referenceOf(client, transactionId),
    status: "pending", reason: result.reason, replayed: false,
  };
}

async function referenceOf(client: PoolClient, transactionId: string): Promise<string> {
  const { rows } = await client.query<{ reference: string }>(
    `SELECT reference FROM transactions WHERE id = $1`, [transactionId]);
  return rows[0]!.reference;
}

/** Read back an existing purchase, for an idempotent replay. */
async function describe(transactionId: string, replayed: boolean): Promise<PurchaseOutcome> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<{
      reference: string; status: "successful" | "failed" | "pending"; token: string | null;
    }>(`SELECT t.reference, t.status::text AS status, o.token
          FROM transactions t
          LEFT JOIN bill_orders o ON o.transaction_id = t.id
         WHERE t.id = $1`, [transactionId]);
    const row = rows[0]!;
    return {
      transactionId, reference: row.reference, status: row.status,
      token: row.token ?? undefined, replayed,
    };
  });
}
