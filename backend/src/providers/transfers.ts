/**
 * The transfers port. Spec: B-3.1, B-6.26 to B-6.29; handoff 6.4.
 *
 * Same three-way result as the bills port, and for the same reason: a partner
 * that has not answered has not failed. Reversing a transfer on a timeout can
 * pay the recipient and refund the sender from one instruction.
 */
import type { Kobo } from "../money/kobo.ts";

export interface Bank {
  readonly code: string;
  readonly name: string;
}

export interface NameEnquiry {
  readonly resolved: boolean;
  readonly accountName?: string | undefined;
  readonly reason?: string | undefined;
}

export interface TransferRequest {
  readonly requestId: string;
  readonly bankCode: string;
  readonly accountNumber: string;
  /** The name the partner resolved, echoed back for the partner's own checks. */
  readonly accountName: string;
  readonly amountKobo: Kobo;
  readonly narration?: string | undefined;
}

export type TransferResult =
  /** The partner has the money and the instruction. */
  | { readonly status: "successful"; readonly providerRef: string;
      readonly providerStatus?: string | undefined }
  /**
   * The partner says it will not send. Only this justifies a reversal
   * (B-6.29) -- the money comes back out of `transfers_pending`.
   */
  | { readonly status: "failed"; readonly reason: string;
      readonly providerStatus?: string | undefined }
  /** Timeout, 5xx, unparseable reply, or an explicit "processing". Requery. */
  | { readonly status: "unknown"; readonly reason: string };

export interface TransfersProvider {
  readonly name: string;

  /** B-6.26: the bank list the client picks from. */
  banks(): Promise<Bank[]>;

  /** B-6.26: resolve the destination account to a name before anything moves. */
  nameEnquiry(bankCode: string, accountNumber: string): Promise<NameEnquiry>;

  transfer(request: TransferRequest): Promise<TransferResult>;

  /** Always with the same requestId, or the answer is about another transfer. */
  requery(requestId: string): Promise<TransferResult>;
}
