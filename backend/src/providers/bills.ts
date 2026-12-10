/**
 * The bills aggregator port. Spec: B-3.2, B-12.2 (VTpass primary, Flutterwave
 * or Interswitch as fallback, still an open decision).
 *
 * The three-way result is the whole point of this interface. An aggregator can
 * say yes, say no, or fail to say anything -- and handoff 6.3.8 treats the
 * third case completely differently from the second. A boolean here would make
 * the expensive bug unavoidable.
 */
import type { Kobo } from "../money/kobo.ts";

export type BillService = "airtime" | "data" | "electricity" | "tv";

export interface PurchaseRequest {
  readonly requestId: string;
  readonly service: BillService;
  readonly biller: string;
  readonly customerRef: string;
  readonly amountKobo: Kobo;
  readonly planCode?: string | undefined;
}

export type PurchaseResult =
  /** The aggregator delivered. */
  | { readonly status: "successful"; readonly providerRef: string;
      readonly token?: string | undefined; readonly providerStatus?: string | undefined;
      /**
       * Commission the aggregator says it earned us on this purchase. B-6.24
       * posts it separately rather than netting it off the purchase, so the
       * user's transaction still reads as the amount they agreed to pay.
       */
      readonly commissionKobo?: Kobo | undefined }
  /**
   * The aggregator says it definitively did not deliver. Only this justifies a
   * refund (handoff 6.3.7).
   */
  | { readonly status: "failed"; readonly reason: string;
      readonly providerStatus?: string | undefined }
  /**
   * A timeout, a 5xx, an unparseable reply, or an explicit "processing". The
   * purchase stays pending and is requeried. Never refunded on this (6.3.8).
   */
  | { readonly status: "unknown"; readonly reason: string };

/**
 * One entry in a catalogue list: a network, a DisCo, a data plan, a TV bouquet.
 * One shape for all four because the client renders them the same way -- a list
 * of things with a name, sometimes a fixed price.
 */
export interface CatalogEntry {
  readonly code: string;
  readonly name: string;
  /** Set for fixed-price items (a data plan, a bouquet); absent for billers. */
  readonly amountKobo?: Kobo | undefined;
  readonly description?: string | undefined;
}

export interface CustomerLookup {
  readonly found: boolean;
  readonly customerName?: string | undefined;
  readonly reason?: string | undefined;
}

/**
 * One line of the aggregator's settlement report. Spec: B-8.11; handoff §7.5.
 *
 * Keyed by *our* `request_id`, because that is the only identifier both sides
 * agree on before the aggregator has answered -- the same reason every requery
 * uses it.
 */
export interface AggregatorReportEntry {
  readonly requestId: string;
  readonly amountKobo: Kobo;
  /** What the aggregator says it did, reduced to the three answers we act on. */
  readonly status: "successful" | "failed";
  readonly providerRef?: string | undefined;
  readonly commissionKobo?: Kobo | undefined;
}

export interface AggregatorReport {
  readonly businessDay: string;
  readonly entries: AggregatorReportEntry[];
  /** The float balance the aggregator says we hold, when it reports one. */
  readonly floatBalanceKobo?: Kobo | undefined;
}

export interface BillsProvider {
  readonly name: string;

  /**
   * B-6.16: the lists the client picks from. `biller` is set when asking for
   * that biller's plans or bouquets, and absent when asking for the billers.
   */
  catalog(service: BillService, biller?: string): Promise<CatalogEntry[]>;

  /** handoff 6.3.2: electricity and TV are verified before purchase. */
  verifyCustomer(
    service: BillService, biller: string, customerRef: string,
  ): Promise<CustomerLookup>;

  purchase(request: PurchaseRequest): Promise<PurchaseResult>;

  /**
   * handoff 6.3.8: requery with the SAME request_id. A requery that invented a
   * new id would ask about a different purchase and could double-deliver.
   */
  requery(requestId: string): Promise<PurchaseResult>;

  /** B-8.11: the day's settlement report, for reconciliation. */
  settlementReport(businessDay: string): Promise<AggregatorReport>;
}
