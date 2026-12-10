/**
 * Transaction history and receipts — the read side.
 * Spec: BACKEND_DEV_SPEC.md B-6.50, B-6.51, B-6.62; MOBILE M-4.12, M-4.13.
 *
 * Two things here are deliberate.
 *
 * Direction is computed from the ledger, not from the transaction's type
 * string. The entries are the record (B-0.3); a type is a label, and a label
 * that disagrees with the ledger is how a refund comes to be displayed as a
 * purchase.
 *
 * Paging is by keyset, not OFFSET. A wallet's history grows forever and is read
 * newest-first while new rows arrive at that same end, which is exactly the
 * case where OFFSET both slows down and silently skips rows between pages.
 */
import type { PoolClient } from "pg";
import { koboFromDb, type Kobo } from "../money/kobo.ts";

/** Module-local: `HistoryPage` and `Receipt` are what callers name. */
type TransactionDirection = "in" | "out";

interface HistoryEntry {
  readonly id: string;
  readonly reference: string;
  readonly type: string;
  readonly status: "pending" | "successful" | "failed";
  readonly direction: TransactionDirection;
  readonly amountKobo: Kobo;
  readonly feeKobo: Kobo;
  readonly createdAt: Date;
  readonly completedAt: Date | null;
  /** Who or what the money went to or came from, for the list row. */
  readonly counterparty: string | null;
}

export interface HistoryQuery {
  readonly limit?: number | undefined;
  /** From a previous page's `nextCursor`. */
  readonly cursor?: string | undefined;
  readonly type?: string | undefined;
  readonly from?: Date | undefined;
  readonly to?: Date | undefined;
}

export interface HistoryPage {
  readonly entries: HistoryEntry[];
  readonly nextCursor: string | null;
}

const MAX_PAGE = 100;
const DEFAULT_PAGE = 20;

/**
 * `(created_at, id)` as one opaque string. The id breaks ties: two transactions
 * can share a timestamp, and a cursor on the timestamp alone would either
 * repeat them or skip them.
 */
const encodeCursor = (createdAt: Date, id: string): string =>
  Buffer.from(`${createdAt.toISOString()}|${id}`).toString("base64url");

function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  const [iso, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const createdAt = new Date(iso ?? "");
  if (!id || Number.isNaN(createdAt.getTime())) {
    throw new RangeError("malformed history cursor");
  }
  return { createdAt, id };
}

export async function listTransactions(
  client: PoolClient, userId: string, query: HistoryQuery = {},
): Promise<HistoryPage> {
  const limit = Math.min(Math.max(query.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
  const after = query.cursor ? decodeCursor(query.cursor) : null;

  // One row more than asked for: its existence is how we know whether to hand
  // back a cursor, without a second COUNT over the whole history.
  const { rows } = await client.query<Row>(
    `${SELECT_ENTRY}
      WHERE t.user_id = $1
        AND ($2::text IS NULL OR t.type = $2)
        AND ($3::timestamptz IS NULL OR t.created_at >= $3)
        AND ($4::timestamptz IS NULL OR t.created_at <= $4)
        AND ($5::timestamptz IS NULL
             OR (t.created_at, t.id) < ($5::timestamptz, $6::uuid))
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT $7`,
    [userId, query.type ?? null, query.from ?? null, query.to ?? null,
     after?.createdAt ?? null, after?.id ?? null, limit + 1]);

  const page = rows.slice(0, limit).map(toEntry);
  const last = page[page.length - 1];
  return {
    entries: page,
    nextCursor: rows.length > limit && last
      ? encodeCursor(last.createdAt, last.id)
      : null,
  };
}

export interface Receipt extends HistoryEntry {
  /** amount + fee: what left the wallet, which is what a receipt must show. */
  readonly totalKobo: Kobo;
  readonly provider: string | null;
  readonly providerRef: string | null;
  /** Prepaid electricity token. The whole value of the purchase to the user. */
  readonly token: string | null;
  readonly billerName: string | null;
  readonly customerRef: string | null;
  readonly bankCode: string | null;
  readonly accountNumber: string | null;
  readonly accountName: string | null;
  readonly narration: string | null;
  readonly failureReason: string | null;
}

/**
 * B-6.51: one transaction with its receipt data.
 *
 * Scoped to the user in the query rather than checked afterwards, so there is
 * no path that reads another user's transaction into memory first. Returns null
 * for both "no such transaction" and "not yours" -- the difference is not the
 * caller's business, and telling them apart leaks which references exist.
 *
 * B-6.62 (receipt as JSON or as a server-rendered PDF) is still open. This is
 * the data either answer needs.
 */
export async function getReceipt(
  client: PoolClient, userId: string, transactionId: string,
): Promise<Receipt | null> {
  const { rows } = await client.query<Row & ReceiptRow>(
    `${SELECT_ENTRY}
      WHERE t.user_id = $1 AND t.id = $2`, [userId, transactionId]);

  const row = rows[0];
  if (!row) return null;

  const entry = toEntry(row);
  return {
    ...entry,
    totalKobo: (entry.amountKobo + entry.feeKobo) as Kobo,
    provider: row.provider,
    providerRef: row.provider_ref,
    token: row.token,
    billerName: row.biller,
    customerRef: row.customer_ref,
    bankCode: row.bank_code,
    accountNumber: row.account_number,
    accountName: row.account_name,
    narration: row.narration,
    failureReason: row.failure_reason,
  };
}

/** ----------------------------------------------------------------- reading */

interface Row {
  id: string;
  reference: string;
  type: string;
  status: "pending" | "successful" | "failed";
  amount_kobo: string;
  fee_kobo: string;
  created_at: Date;
  completed_at: Date | null;
  debited: boolean;
  counterparty: string | null;
}

interface ReceiptRow {
  provider: string | null;
  provider_ref: string | null;
  token: string | null;
  biller: string | null;
  customer_ref: string | null;
  bank_code: string | null;
  account_number: string | null;
  account_name: string | null;
  narration: string | null;
  failure_reason: string | null;
}

/**
 * `debited` asks the ledger whether any entry in this transaction took money
 * out of this user's wallet. A reversed transfer has one, so it still reads as
 * money going out that came back -- which is what happened.
 */
const SELECT_ENTRY = `
  SELECT t.id, t.reference, t.type, t.status::text AS status,
         t.amount_kobo, t.fee_kobo, t.created_at, t.completed_at,
         t.provider, t.provider_ref,
         o.token, o.biller, o.customer_ref,
         f.bank_code, f.account_number, f.account_name, f.narration,
         t.metadata ->> 'failure_reason' AS failure_reason,
         COALESCE(f.account_name, o.biller) AS counterparty,
         EXISTS (
           SELECT 1 FROM ledger_entries e
             JOIN ledger_accounts a ON a.id = e.ledger_account_id
            WHERE e.transaction_id = t.id
              AND a.owner_type = 'user' AND a.owner_id = t.user_id
              AND e.direction = 'debit'
         ) AS debited
    FROM transactions t
    LEFT JOIN bill_orders o ON o.transaction_id = t.id
    LEFT JOIN transfer_orders f ON f.transaction_id = t.id`;

function toEntry(row: Row): HistoryEntry {
  return {
    id: row.id,
    reference: row.reference,
    type: row.type,
    status: row.status,
    direction: row.debited ? "out" : "in",
    amountKobo: koboFromDb(row.amount_kobo),
    feeKobo: koboFromDb(row.fee_kobo),
    createdAt: row.created_at,
    completedAt: row.completed_at,
    counterparty: row.counterparty,
  };
}
