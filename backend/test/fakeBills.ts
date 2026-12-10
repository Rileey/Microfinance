/**
 * A stub bills aggregator that can be told to succeed, fail definitively, time
 * out, or return an unclear status -- the four answers handoff 6.3 distinguishes
 * (QA_TEST_SPEC Q-2.5).
 */
import type {
  AggregatorReport, AggregatorReportEntry, BillService, BillsProvider, CatalogEntry,
  CustomerLookup, PurchaseRequest, PurchaseResult,
} from "../src/providers/bills.ts";
import type { Kobo } from "../src/money/kobo.ts";

export type Behaviour =
  | { kind: "success"; token?: string; commissionKobo?: number }
  | { kind: "failure"; reason: string }
  | { kind: "timeout" }                      // throws, like a real socket timeout
  | { kind: "unclear"; reason: string };     // replies, but says "processing"

export class FakeBillsProvider implements BillsProvider {
  readonly name = "fake-bills";

  /** How `purchase` behaves. */
  purchaseBehaviour: Behaviour = { kind: "success" };
  /** How `requery` behaves. Defaults to whatever purchase does. */
  requeryBehaviour: Behaviour | null = null;
  /** Customer lookup answer for electricity and TV. */
  lookup: CustomerLookup = { found: true, customerName: "ADAEZE OKONKWO" };

  /** Catalogue answer. `null` makes `catalog` throw, like an aggregator down. */
  catalogEntries: CatalogEntry[] | null = [
    { code: "MTN", name: "MTN Nigeria" },
    { code: "AIRTEL", name: "Airtel Nigeria" },
  ];

  readonly purchaseCalls: PurchaseRequest[] = [];
  readonly requeryCalls: string[] = [];
  readonly catalogCalls: Array<{ service: BillService; biller?: string | undefined }> = [];

  async catalog(service: BillService, biller?: string): Promise<CatalogEntry[]> {
    this.catalogCalls.push({ service, biller });
    if (this.catalogEntries === null) throw new Error("aggregator unreachable");
    return this.catalogEntries;
  }

  async verifyCustomer(
    _service: BillService, _biller: string, _customerRef: string,
  ): Promise<CustomerLookup> {
    return this.lookup;
  }

  async purchase(request: PurchaseRequest): Promise<PurchaseResult> {
    this.purchaseCalls.push(request);
    return this.answer(this.purchaseBehaviour, request.requestId);
  }

  async requery(requestId: string): Promise<PurchaseResult> {
    this.requeryCalls.push(requestId);
    return this.answer(this.requeryBehaviour ?? this.purchaseBehaviour, requestId);
  }

  /**
   * What the aggregator's settlement report will say, keyed by our request id.
   * Set directly: the disagreements are the point, and the most expensive one
   * -- they delivered, we refunded -- cannot be produced from our own records.
   */
  reportEntries: AggregatorReportEntry[] = [];
  /** Set to make the report call throw, like an aggregator portal being down. */
  reportFails = false;
  readonly reportCalls: string[] = [];

  async settlementReport(businessDay: string): Promise<AggregatorReport> {
    this.reportCalls.push(businessDay);
    if (this.reportFails) throw new Error("settlement report unavailable");
    return { businessDay, entries: this.reportEntries };
  }

  private answer(behaviour: Behaviour, requestId: string): PurchaseResult {
    switch (behaviour.kind) {
      case "success":
        return {
          status: "successful",
          providerRef: `PRV-${requestId}`,
          token: behaviour.token,
          commissionKobo: behaviour.commissionKobo as Kobo | undefined,
          providerStatus: "delivered",
        };
      case "failure":
        return { status: "failed", reason: behaviour.reason, providerStatus: "reversed" };
      case "unclear":
        return { status: "unknown", reason: behaviour.reason };
      case "timeout":
        throw new Error("aggregator timed out");
    }
  }
}
