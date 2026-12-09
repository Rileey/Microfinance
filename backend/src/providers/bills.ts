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
      readonly token?: string | undefined; readonly providerStatus?: string | undefined }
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

export interface CustomerLookup {
  readonly found: boolean;
  readonly customerName?: string | undefined;
  readonly reason?: string | undefined;
}

export interface BillsProvider {
  readonly name: string;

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
}
