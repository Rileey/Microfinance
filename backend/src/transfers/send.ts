/**
 * Sending money to a bank account.
 * Spec: BACKEND_DEV_SPEC.md B-6.26 to B-6.31, B-8.7; handoff 6.4, 7.4.
 *
 * The order of events is the whole design, and it is B-6.28: the wallet is
 * debited into `transfers_pending` BEFORE the partner is called. The money is
 * then always somewhere nameable -- in the wallet, in transit, at the partner,
 * or back in the wallet -- and never in two places at once.
 */
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { verifyPin, type PinVerification } from "../auth/credentials.ts";
import { assertWithinDeviceCap } from "../auth/devices.ts";
import { withTransaction } from "../db/pool.ts";
import { loadFraudSettings } from "../fraud/settings.ts";
import { MoneyError } from "../ledger/errors.ts";
import {
  ensureWalletAccount, postTransaction, readCachedBalance, readUserStatus,
} from "../ledger/ledgerService.ts";
import {
  assertWithinDebitLimits, debitedToday, loadTierLimits,
} from "../ledger/limits.ts";
import { koboFromDb, type Kobo } from "../money/kobo.ts";
import { requeryDelayMinutes, unknownFromError } from "../providers/requery.ts";
import type { TransferResult, TransfersProvider } from "../providers/transfers.ts";
import { requireEnquiry } from "./nameEnquiry.ts";

/** Module-local: `TransferOutcome.state` is what callers read. */
type TransferState =
  | "cooling_off" | "dispatched" | "confirmed" | "reversed" | "cancelled";

export interface TransferCommand {
  readonly userId: string;
  readonly bankCode: string;
  readonly accountNumber: string;
  readonly amountKobo: Kobo;
  /** From POST /transfers/name-enquiry. Required: B-6.26. */
  readonly enquiryId: string;
  readonly idempotencyKey: string;
  readonly narration?: string | undefined;
  /**
   * The device making the request, from the session. Goes into the PIN proof,
   * which is what makes the new-device cap (B-7.5) impossible to skip -- and is
   * stored on a held order so the cap still applies when a worker dispatches it
   * half an hour later.
   */
  readonly deviceId?: string | null | undefined;
  /** B-6.27 / B-7.3. */
  readonly pin: string;
  /**
   * The id of the HTTP request accepting this transfer, stored on the order so
   * the worker that dispatches or requeries it later can name the request that
   * started the journey (B-8.17, D-7.9). Absent when nothing started it from
   * outside -- a test, or a job enqueuing work for another job.
   */
  readonly originRequestId?: string | null | undefined;
}

export interface TransferOutcome {
  readonly orderId: string;
  readonly transactionId: string | null;
  readonly reference: string | null;
  readonly accountName: string;
  readonly state: TransferState;
  /** Set while cooling off, so the app can tell the user when it will go. */
  readonly dispatchAfter?: Date | undefined;
  readonly reason?: string | undefined;
  readonly replayed: boolean;
}

/**
 * Accept a transfer. Either dispatches it immediately or holds it for the
 * new-beneficiary cooling-off (B-6.30).
 */
export async function sendTransfer(
  provider: TransfersProvider, command: TransferCommand,
): Promise<TransferOutcome> {
  // B-6.27 puts the PIN check with the limit and balance checks, before the
  // transfer is accepted at all -- not merely before the debit.
  const pinVerification = await verifyPin(
    command.userId, command.pin, command.deviceId ?? null);

  const accepted = await withTransaction(async (client) => {
    const existing = await findByKey(client, command.userId, command.idempotencyKey);
    // B-4.16: a repeated key returns the first answer and calls no partner.
    if (existing) {
      return { settled: await describe(client, existing, true) };
    }

    // B-6.26, enforced server-side: no resolution, no transfer. This also
    // supplies the payee name the receipt and the partner call both use.
    const accountName = await requireEnquiry(
      client, command.userId, command.enquiryId,
      command.bankCode, command.accountNumber);

    // B-6.27, in the order the spec gives it: the checks come before anything
    // is accepted, not only before the debit. A cooling-off order that was
    // never going to pass would otherwise tell the user their money is on its
    // way and fail silently half an hour later.
    await assertAcceptable(client, command);

    // B-7.5 at acceptance, not only at the debit. A held transfer is not
    // debited for half an hour, so without this a new device's transfer would
    // be accepted and the cap applied -- or not -- long after the user left.
    if (pinVerification.deviceId) {
      await assertWithinDeviceCap(
        client, pinVerification.deviceId, command.amountKobo);
    }

    const settings = await loadFraudSettings(client);
    const hold = command.amountKobo >= settings.newBeneficiaryThresholdKobo
      && (await isNewDestination(client, command));

    if (hold) {
      // Nothing is posted. The wallet is NOT debited while an order cools off:
      // the point of the delay is that the transfer can still be stopped, and
      // holding a user's money for half an hour against a transfer that may be
      // cancelled means a reversal for every cancellation and a balance that
      // is wrong in the meantime. The debit happens at dispatch instead.
      const held = await insertOrder(client, command, accountName, {
        state: "cooling_off",
        transactionId: null,
        dispatchAfterMinutes: settings.newBeneficiaryDelayMinutes,
        deviceId: pinVerification.deviceId,
      });
      return { settled: await describe(client, held, false) };
    }

    return {
      order: await debitAndRecord(
        client, provider, command, accountName, { pinVerification }),
    };
  });

  if ("settled" in accepted) return accepted.settled;
  return dispatch(provider, accepted.order);
}

/**
 * Debit the wallet into `transfers_pending` and record the order (B-6.28).
 * Shared by the immediate path and the cooling-off dispatcher so a held
 * transfer goes out through exactly the same checks as a prompt one -- the
 * freeze, the balance and the tier limits are all re-run at dispatch.
 */
/**
 * `auth` is how the debit is authorised. A live transfer carries the user's
 * verified PIN. A held transfer being dispatched carries a named waiver
 * instead: the PIN was verified when the transfer was accepted, and there is
 * nobody present half an hour later to ask again. The waiver is written to the
 * transaction's metadata, so the authorisation of every debit is on the record.
 */
type DebitAuthorisation =
  | { readonly pinVerification: PinVerification }
  | { readonly pinPolicy: { readonly waive: string } };

async function debitAndRecord(
  client: PoolClient,
  provider: TransfersProvider,
  command: Omit<TransferCommand, "pin">,
  accountName: string,
  auth: DebitAuthorisation,
  existingOrderId?: string,
): Promise<OrderRow> {
  const requestId = `TRF-${randomUUID()}`;

  const posted = await postTransaction(client, {
    rule: "transfer_initiated",
    userId: command.userId,
    amountKobo: command.amountKobo,
    type: "transfer.out",
    status: "pending",
    idempotencyKey: command.idempotencyKey,
    provider: provider.name,
    // The device, when the debit has no PIN proof to carry it: a cooling-off
    // dispatch. A live transfer's device travels inside the verification, which
    // takes precedence in postTransaction.
    deviceId: command.deviceId ?? null,
    ...auth,
    metadata: {
      bank_code: command.bankCode,
      account_number: command.accountNumber,
      account_name: accountName,
      narration: command.narration ?? null,
    },
  });

  if (existingOrderId) {
    const { rows } = await client.query<OrderRow>(
      `UPDATE transfer_orders
          SET state = 'dispatched', transaction_id = $2, request_id = $3,
              provider = $4, dispatch_after = NULL,
              next_requery_at = now() + ($5 || ' minutes')::interval
        WHERE id = $1
        RETURNING ${ORDER_COLUMNS}`,
      [existingOrderId, posted.transactionId, requestId, provider.name,
       requeryDelayMinutes(0)]);
    return rows[0]!;
  }

  return insertOrder(client, command, accountName, {
    state: "dispatched",
    transactionId: posted.transactionId,
    requestId,
    provider: provider.name,
    deviceId: command.deviceId ?? null,
  });
}

/**
 * Call the partner, then apply the answer. Separate from `debitAndRecord`
 * because the provider call must not happen inside the database transaction
 * holding the wallet's row lock (B-4.15).
 */
async function dispatch(
  provider: TransfersProvider, order: OrderRow,
): Promise<TransferOutcome> {
  let result: TransferResult;
  try {
    result = await provider.transfer({
      requestId: order.request_id!,
      bankCode: order.bank_code,
      accountNumber: order.account_number,
      accountName: order.account_name,
      amountKobo: koboFromDb(order.amount_kobo),
      narration: order.narration ?? undefined,
    });
  } catch (error) {
    // A thrown error says nothing about whether the partner took the
    // instruction. Unknown, so pending -- never a reversal (B-6.29).
    result = unknownFromError(error);
  }

  return withTransaction((client) => applyTransferResult(client, order, result));
}

/**
 * Turn a partner answer into ledger state. Shared by the dispatch path and the
 * requery worker, so a transfer cannot resolve one way live and another on
 * retry.
 */
export async function applyTransferResult(
  client: PoolClient, order: OrderRow, result: TransferResult,
): Promise<TransferOutcome> {
  const transactionId = order.transaction_id!;
  const amountKobo = koboFromDb(order.amount_kobo);

  if (result.status === "successful") {
    // handoff 5.3: transfers_pending -> bank_settlement. Posted onto the same
    // transaction, so one row carries both legs of the journey and
    // transfers_pending nets back to flat.
    await postTransaction(client, {
      rule: "transfer_confirmed",
      userId: order.user_id,
      amountKobo,
      type: "transfer.out.confirmed",
      idempotencyKey: `confirm:${order.request_id}`,
      existingTransactionId: transactionId,
    });
    await client.query(
      `UPDATE transactions
          SET status = 'successful', completed_at = now(), provider_ref = $2,
              metadata = metadata || $3::jsonb
        WHERE id = $1`,
      [transactionId, result.providerRef,
       JSON.stringify({ provider_status: result.providerStatus ?? null })]);
    const updated = await settleOrder(
      client, order.id, "confirmed", result.providerRef, result.providerStatus ?? null, null);
    return describe(client, updated, false);
  }

  if (result.status === "failed") {
    // B-6.29: a confirmed failure, and only that, reverses. The waiver is
    // named because returning a user's own money must not be blocked by their
    // balance cap -- refusing it would strand the money in transfers_pending.
    await postTransaction(client, {
      rule: "transfer_reversal",
      userId: order.user_id,
      amountKobo,
      type: "transfer.out.reversal",
      idempotencyKey: `reverse:${order.request_id}`,
      existingTransactionId: transactionId,
      limitPolicy: { waive: "transfer reversal returns the user's own money (B-6.29)" },
    });
    await client.query(
      `UPDATE transactions
          SET status = 'failed', completed_at = now(),
              metadata = metadata || $2::jsonb
        WHERE id = $1`,
      [transactionId, JSON.stringify({ failure_reason: result.reason })]);
    const updated = await settleOrder(
      client, order.id, "reversed", null, result.providerStatus ?? null, result.reason);
    return describe(client, updated, false);
  }

  // result.status === "unknown"
  //
  // The partner has not said. The transfer stays pending and dispatched, the
  // debit stands, and we ask again on the back-off. Reversing here is the
  // mirror of the bills bug: the recipient could be paid and the sender
  // refunded from one instruction.
  const { rows } = await client.query<OrderRow>(
    `UPDATE transfer_orders
        SET last_error = $2,
            next_requery_at = now() + ($3 || ' minutes')::interval
      WHERE id = $1
      RETURNING ${ORDER_COLUMNS}`,
    [order.id, result.reason, requeryDelayMinutes(order.attempts)]);
  return describe(client, rows[0]!, false);
}

/**
 * Send a transfer whose cooling-off has elapsed. Used by the dispatcher worker.
 * Returns null if the order is no longer dispatchable -- cancelled, or already
 * picked up by another worker.
 */
export async function dispatchHeldOrder(
  provider: TransfersProvider, orderId: string,
): Promise<TransferOutcome | null> {
  const claimed = await withTransaction(async (client) => {
    const { rows } = await client.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS} FROM transfer_orders
        WHERE id = $1 AND state = 'cooling_off' AND dispatch_after <= now()
        FOR UPDATE SKIP LOCKED`, [orderId]);
    const order = rows[0];
    if (!order) return null;

    // The checks run again here, against the balance and the freeze flag as
    // they are now, not as they were when the transfer was accepted.
    return debitAndRecord(client, provider, {
      userId: order.user_id,
      bankCode: order.bank_code,
      accountNumber: order.account_number,
      amountKobo: koboFromDb(order.amount_kobo),
      enquiryId: "",            // already proved at acceptance
      idempotencyKey: order.idempotency_key,
      narration: order.narration ?? undefined,
      // The device that accepted the transfer, so the new-device cap applies to
      // this debit too. The user is not here to prove a PIN, but their device
      // is still as new as it was.
      deviceId: order.device_id,
    }, order.account_name, {
      pinPolicy: {
        waive: `PIN verified when transfer ${order.id} was accepted; `
             + `cooling-off dispatch has no user present (B-8.7)`,
      },
    }, order.id);
  });

  if (!claimed) return null;
  return dispatch(provider, claimed);
}

/**
 * Stop a transfer during its cooling-off. Nothing was posted, so nothing is
 * reversed -- which is the reason the hold does not debit.
 *
 * Not named in the handoff. A cooling-off delay whose transfer cannot be
 * stopped only slows the fraud down, so cancellation is treated as part of the
 * control rather than a separate feature. Flagged for sign-off with B-8.7.
 */
export async function cancelHeldTransfer(
  client: PoolClient, userId: string, orderId: string,
): Promise<TransferOutcome | null> {
  const { rows } = await client.query<OrderRow>(
    `UPDATE transfer_orders
        SET state = 'cancelled', dispatch_after = NULL, resolved_at = now()
      WHERE id = $1 AND user_id = $2 AND state = 'cooling_off'
      RETURNING ${ORDER_COLUMNS}`, [orderId, userId]);
  const order = rows[0];
  return order ? describe(client, order, false) : null;
}

/**
 * The B-6.27 gate. `postTransaction` runs these again at the debit, which is
 * where they are authoritative -- a balance or a freeze can change during a
 * cooling-off. Running them here as well is what stops a doomed transfer from
 * being accepted in the first place.
 */
async function assertAcceptable(
  client: PoolClient, command: Omit<TransferCommand, "pin">,
): Promise<void> {
  const status = await readUserStatus(client, command.userId);
  if (status.status === "frozen") {
    throw new MoneyError("ACCOUNT_FROZEN", "account is frozen; debits are blocked", {});
  }

  const walletAccountId = await ensureWalletAccount(client, command.userId);
  const balance = await readCachedBalance(client, walletAccountId);
  if (balance < command.amountKobo) {
    throw new MoneyError("INSUFFICIENT_BALANCE", "wallet balance is too low", {
      balance_kobo: balance, amount_kobo: command.amountKobo,
    });
  }

  const limits = await loadTierLimits(client, status.kycTier);
  assertWithinDebitLimits(
    command.amountKobo, await debitedToday(client, walletAccountId), limits);
}

/** ------------------------------------------------------------ cooling-off */

/**
 * B-8.7: "a first transfer to a new beneficiary". New means this user has never
 * had a transfer to this account confirmed.
 *
 * A saved beneficiary row is not evidence on its own -- it can be added
 * seconds before the transfer, which is exactly what happens when someone else
 * is driving the phone.
 */
async function isNewDestination(
  client: PoolClient, command: Omit<TransferCommand, "pin">,
): Promise<boolean> {
  const { rows } = await client.query<{ sent: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM transfer_orders
        WHERE user_id = $1 AND bank_code = $2 AND account_number = $3
          AND state = 'confirmed') AS sent`,
    [command.userId, command.bankCode, command.accountNumber]);
  return !rows[0]!.sent;
}

/** ----------------------------------------------------------------- storage */

export interface OrderRow {
  id: string;
  user_id: string;
  transaction_id: string | null;
  /** The device whose session accepted this transfer (B-7.5). */
  device_id: string | null;
  state: TransferState;
  amount_kobo: string;
  bank_code: string;
  account_number: string;
  account_name: string;
  narration: string | null;
  request_id: string | null;
  idempotency_key: string;
  attempts: number;
  dispatch_after: Date | null;
  last_error: string | null;
  origin_request_id: string | null;
}

const ORDER_COLUMNS = `id, user_id, transaction_id, device_id, state::text AS state,
  amount_kobo, bank_code, account_number, account_name, narration, request_id,
  idempotency_key, attempts, dispatch_after, last_error, origin_request_id`;

async function insertOrder(
  client: PoolClient,
  command: Omit<TransferCommand, "pin">,
  accountName: string,
  opts: {
    state: TransferState;
    transactionId: string | null;
    requestId?: string;
    provider?: string;
    dispatchAfterMinutes?: number;
    deviceId?: string | null;
  },
): Promise<OrderRow> {
  const { rows } = await client.query<OrderRow>(
    `INSERT INTO transfer_orders
       (user_id, transaction_id, state, amount_kobo, bank_code, account_number,
        account_name, narration, request_id, idempotency_key, provider,
        device_id, origin_request_id, dispatch_after, next_requery_at)
     VALUES ($1, $2, $3::transfer_state, $4, $5, $6, $7, $8, $9, $10, $11, $12, $15,
             CASE WHEN $13::int IS NULL THEN NULL
                  ELSE now() + ($13 || ' minutes')::interval END,
             -- A dispatched order is made requeryable straight away, so a crash
             -- between the debit and the partner's answer leaves a transfer the
             -- worker will pick up rather than one stuck pending forever.
             CASE WHEN $3::transfer_state = 'dispatched'
                  THEN now() + ($14 || ' minutes')::interval END)
     RETURNING ${ORDER_COLUMNS}`,
    [command.userId, opts.transactionId, opts.state, command.amountKobo,
     command.bankCode, command.accountNumber, accountName,
     command.narration ?? null,
     // A cooling-off order has no request_id yet: it is minted at dispatch, so
     // the partner is never called twice with the same reference by accident.
     opts.requestId ?? `HELD-${randomUUID()}`,
     command.idempotencyKey, opts.provider ?? null, opts.deviceId ?? null,
     opts.dispatchAfterMinutes ?? null, requeryDelayMinutes(0),
     command.originRequestId ?? null]);
  return rows[0]!;
}

async function settleOrder(
  client: PoolClient,
  orderId: string,
  state: TransferState,
  providerRef: string | null,
  providerStatus: string | null,
  lastError: string | null,
): Promise<OrderRow> {
  const { rows } = await client.query<OrderRow>(
    `UPDATE transfer_orders
        SET state = $2::transfer_state, provider_ref = COALESCE($3, provider_ref),
            provider_status = $4, last_error = $5,
            next_requery_at = NULL, resolved_at = now()
      WHERE id = $1
      RETURNING ${ORDER_COLUMNS}`,
    [orderId, state, providerRef, providerStatus, lastError]);
  return rows[0]!;
}

async function findByKey(
  client: PoolClient, userId: string, idempotencyKey: string,
): Promise<OrderRow | null> {
  const { rows } = await client.query<OrderRow>(
    `SELECT ${ORDER_COLUMNS} FROM transfer_orders
      WHERE user_id = $1 AND idempotency_key = $2`, [userId, idempotencyKey]);
  return rows[0] ?? null;
}

/**
 * Takes the open client rather than opening its own transaction: it is called
 * from inside the transaction that just wrote the row, and a second connection
 * would read the pre-commit value.
 */
async function describe(
  client: PoolClient, order: OrderRow, replayed: boolean,
): Promise<TransferOutcome> {
  let reference: string | null = null;
  if (order.transaction_id) {
    const { rows } = await client.query<{ reference: string }>(
      `SELECT reference FROM transactions WHERE id = $1`, [order.transaction_id]);
    reference = rows[0]?.reference ?? null;
  }

  return {
    orderId: order.id,
    transactionId: order.transaction_id,
    reference,
    accountName: order.account_name,
    state: order.state,
    dispatchAfter: order.dispatch_after ?? undefined,
    reason: order.last_error ?? undefined,
    replayed,
  };
}
