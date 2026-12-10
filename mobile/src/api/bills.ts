/**
 * Airtime, data, electricity and TV. Spec: M-2.12 to M-2.14, M-4.6 to M-4.8,
 * M-11.9f, M-11.9g.
 *
 * Shapes taken from the running server. Two of them decide how the screens are
 * built:
 *
 *   - **`status` has three values, not two.** `pending` is a normal outcome,
 *     not an error: the backend requeries on a 1/5/15/60-minute back-off and
 *     refunds only when the aggregator confirms failure. A client that treats
 *     pending as failure tells users their money is gone when it is not.
 *   - **The PIN travels with the purchase.** There is no "verify PIN" call to
 *     make first; it is checked inside the transaction that moves the money
 *     (M-11.9f).
 */
import { api } from "./client";

export type BillService = "airtime" | "data" | "electricity" | "tv";

export interface CatalogEntry {
  readonly code: string;
  readonly name: string;
  /** Data plans and TV bouquets are fixed-price; airtime is not. */
  readonly amountKobo?: number;
}

export interface Catalog {
  readonly service: BillService;
  readonly biller?: string;
  readonly entries: readonly CatalogEntry[];
  /**
   * The server is serving a cached list because the aggregator did not answer.
   * Worth saying on screen: a plan that has since changed price is better than
   * a dead screen, but the user should know which they are looking at.
   */
  readonly stale: boolean;
  readonly fetchedAt: string;
}

export const getCatalog = (
  service: BillService, biller?: string, signal?: AbortSignal,
): Promise<Catalog> => api.get<Catalog>(
  `/bills/catalog?service=${service}${biller ? `&biller=${biller}` : ""}`,
  signal ? { signal } : {});

export interface VerifiedCustomer {
  readonly service: BillService;
  readonly biller: string;
  readonly customerRef: string;
  /** Shown back for confirmation before the amount field unlocks (M-4.7). */
  readonly customerName: string;
}

/** Electricity and TV only; airtime and data have no verify step (§6.3.2). */
export const verifyCustomer = (args: {
  service: BillService; biller: string; customerRef: string;
}): Promise<VerifiedCustomer> =>
  api.post<VerifiedCustomer>("/bills/verify", { body: { ...args } });

export interface PurchaseResult {
  readonly transactionId: string;
  readonly reference: string;
  readonly status: "successful" | "pending" | "failed";
  /** Present on pending and failed. For staff; never shown raw (M-2.23). */
  readonly reason?: string;
  /** True when this idempotency key had already been used -- not a new charge. */
  readonly replayed: boolean;
}

export const purchase = (args: {
  service: BillService;
  biller: string;
  customerRef: string;
  amountKobo: number;
  planCode?: string | undefined;
  pin: string;
  idempotencyKey: string;
}): Promise<PurchaseResult> => api.post<PurchaseResult>("/bills/purchase", {
  idempotencyKey: args.idempotencyKey,
  body: {
    service: args.service,
    biller: args.biller,
    customerRef: args.customerRef,
    amountKobo: args.amountKobo,
    ...(args.planCode === undefined ? {} : { planCode: args.planCode }),
    pin: args.pin,
  },
});
