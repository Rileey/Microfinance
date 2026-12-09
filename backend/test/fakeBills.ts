/**
 * A stub bills aggregator that can be told to succeed, fail definitively, time
 * out, or return an unclear status -- the four answers handoff 6.3 distinguishes
 * (QA_TEST_SPEC Q-2.5).
 */
import type {
  BillService, BillsProvider, CustomerLookup, PurchaseRequest, PurchaseResult,
} from "../src/providers/bills.ts";

export type Behaviour =
  | { kind: "success"; token?: string }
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

  readonly purchaseCalls: PurchaseRequest[] = [];
  readonly requeryCalls: string[] = [];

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

  private answer(behaviour: Behaviour, requestId: string): PurchaseResult {
    switch (behaviour.kind) {
      case "success":
        return {
          status: "successful",
          providerRef: `PRV-${requestId}`,
          token: behaviour.token,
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
