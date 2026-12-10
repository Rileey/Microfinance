/**
 * History and receipts. Spec: M-2.10, M-2.11, M-4.12, M-4.13.
 *
 * Paginated by an opaque cursor, which the app passes back and never parses.
 */
import { api } from "./client";

export type TransactionStatus = "successful" | "pending" | "failed";

export interface TransactionSummary {
  readonly id: string;
  readonly reference: string;
  /** `bills.airtime`, `transfer.out`, `wallet.credit`, … */
  readonly type: string;
  readonly status: TransactionStatus;
  readonly direction: "in" | "out";
  readonly amountKobo: number;
  readonly feeKobo: number;
  readonly createdAt: string;
  readonly completedAt: string | null;
  /** The phone number, meter, biller or account name, as the server named it. */
  readonly counterparty: string | null;
}

export interface TransactionPage {
  readonly entries: readonly TransactionSummary[];
  /** `null` at the end. Opaque: passed back, never read. */
  readonly nextCursor: string | null;
}

export const getTransactions = (
  options: {
    cursor?: string | undefined;
    limit?: number;
    /**
     * One exact server type, such as `bills.airtime`. The server matches it
     * with `=`, not a prefix, so there is no way to ask for "all bills" in a
     * single request — the filter options name one type each.
     */
    type?: string | undefined;
    /** ISO-8601. The server refuses anything it cannot read, with 400. */
    from?: string | undefined;
    to?: string | undefined;
  } = {},
  signal?: AbortSignal,
): Promise<TransactionPage> => {
  const query = new URLSearchParams();
  query.set("limit", String(options.limit ?? 20));
  if (options.cursor) query.set("cursor", options.cursor);
  if (options.type) query.set("type", options.type);
  if (options.from) query.set("from", options.from);
  if (options.to) query.set("to", options.to);
  return api.get<TransactionPage>(`/transactions?${query.toString()}`,
    signal ? { signal } : {});
};

export interface Receipt extends TransactionSummary {
  readonly totalKobo: number;
  readonly provider: string | null;
  readonly providerRef: string | null;
  /** The electricity token. Prominent, copyable, and retrievable later (§6.3.6). */
  readonly token: string | null;
  readonly billerName: string | null;
  readonly customerRef: string | null;
  readonly bankCode: string | null;
  readonly accountNumber: string | null;
  readonly accountName: string | null;
  readonly narration: string | null;
  readonly failureReason: string | null;
}

export const getReceipt = (id: string, signal?: AbortSignal): Promise<Receipt> =>
  api.get<Receipt>(`/transactions/${id}`, signal ? { signal } : {});
