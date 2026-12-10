/**
 * A stub partner for transfers. Same four answers as the bills stub -- success,
 * definite failure, timeout, and a reply that says nothing (QA Q-2.5).
 */
import type {
  Bank, NameEnquiry, TransferRequest, TransferResult, TransfersProvider,
} from "../src/providers/transfers.ts";

export type TransferBehaviour =
  | { kind: "success" }
  | { kind: "failure"; reason: string }
  | { kind: "timeout" }                      // throws, like a socket timeout
  | { kind: "unclear"; reason: string };     // replies "processing"

export class FakeTransfersProvider implements TransfersProvider {
  readonly name = "fake-transfers";

  transferBehaviour: TransferBehaviour = { kind: "success" };
  /** Defaults to whatever `transfer` does. */
  requeryBehaviour: TransferBehaviour | null = null;
  enquiry: NameEnquiry = { resolved: true, accountName: "CHIDI NWOSU" };

  readonly transferCalls: TransferRequest[] = [];
  readonly requeryCalls: string[] = [];
  readonly enquiryCalls: Array<{ bankCode: string; accountNumber: string }> = [];

  async banks(): Promise<Bank[]> {
    return [
      { code: "058", name: "Guaranty Trust Bank" },
      { code: "044", name: "Access Bank" },
    ];
  }

  async nameEnquiry(bankCode: string, accountNumber: string): Promise<NameEnquiry> {
    this.enquiryCalls.push({ bankCode, accountNumber });
    return this.enquiry;
  }

  async transfer(request: TransferRequest): Promise<TransferResult> {
    this.transferCalls.push(request);
    return this.answer(this.transferBehaviour, request.requestId);
  }

  async requery(requestId: string): Promise<TransferResult> {
    this.requeryCalls.push(requestId);
    return this.answer(this.requeryBehaviour ?? this.transferBehaviour, requestId);
  }

  private answer(behaviour: TransferBehaviour, requestId: string): TransferResult {
    switch (behaviour.kind) {
      case "success":
        return { status: "successful", providerRef: `PRV-${requestId}`, providerStatus: "paid" };
      case "failure":
        return { status: "failed", reason: behaviour.reason, providerStatus: "reversed" };
      case "unclear":
        return { status: "unknown", reason: behaviour.reason };
      case "timeout":
        throw new Error("partner timed out");
    }
  }
}
