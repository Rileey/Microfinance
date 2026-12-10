/**
 * Sending money to a bank account. Spec: M-2.15 to M-2.17, M-4.9.
 *
 * Name enquiry is not a convenience. A transfer cannot be sent without the
 * `enquiryId` it returns, which is the server making sure the user saw the
 * account name before the money left -- the single most effective control
 * against sending ten thousand naira to a transposed digit.
 */
import { api } from "./client";
import type { TransferState } from "../transfers/outcome";

export interface Bank {
  readonly code: string;
  readonly name: string;
}

export const getBanks = (signal?: AbortSignal): Promise<{ banks: readonly Bank[] }> =>
  api.get<{ banks: readonly Bank[] }>("/banks", signal ? { signal } : {});

export interface NameEnquiry {
  readonly enquiryId: string;
  readonly bankCode: string;
  readonly accountNumber: string;
  readonly accountName: string;
  /** Enquiries go stale; the transfer screen must re-run rather than reuse. */
  readonly expiresAt: string;
}

export const nameEnquiry = (bankCode: string, accountNumber: string): Promise<NameEnquiry> =>
  api.post<NameEnquiry>("/transfers/name-enquiry", { body: { bankCode, accountNumber } });

export interface TransferResult {
  /** The transfer order. Needed to cancel it, and to save the payee. */
  readonly orderId: string;
  /** The ledger transaction, for the receipt. Null while cooling off: nothing
   * has been posted yet, so there is no transaction to show. */
  readonly transactionId: string | null;
  readonly reference: string;
  readonly accountName: string;
  /**
   * The server's own vocabulary, not a tidied-up version of it. `cooling_off`
   * is the new-beneficiary hold (B-8.7): accepted, not debited, not sent and
   * cancellable — it is not a failure and must not be shown as one.
   * `transferOutcome` turns these into something a user can read.
   */
  readonly state: TransferState;
  /** When a cooling-off order will go, ISO-8601. Absent unless cooling off. */
  readonly dispatchAfter?: string;
  /** The provider's last error on a reversed transfer. */
  readonly reason?: string;
  readonly replayed: boolean;
}

export const sendTransfer = (args: {
  bankCode: string;
  accountNumber: string;
  amountKobo: number;
  enquiryId: string;
  narration?: string | undefined;
  pin: string;
  idempotencyKey: string;
}): Promise<TransferResult> => api.post<TransferResult>("/transfers", {
  idempotencyKey: args.idempotencyKey,
  body: {
    bankCode: args.bankCode,
    accountNumber: args.accountNumber,
    amountKobo: args.amountKobo,
    enquiryId: args.enquiryId,
    ...(args.narration === undefined ? {} : { narration: args.narration }),
    pin: args.pin,
  },
});

export interface Beneficiary {
  readonly id: string;
  readonly bankCode: string;
  readonly accountNumber: string;
  readonly accountName: string;
}

export const getBeneficiaries = (signal?: AbortSignal): Promise<{
  readonly beneficiaries: readonly Beneficiary[];
}> => api.get("/beneficiaries", signal ? { signal } : {});

export const saveBeneficiary = (transferId: string, idempotencyKey: string): Promise<Beneficiary> =>
  api.post<Beneficiary>("/beneficiaries", { idempotencyKey, body: { transferId } });

/**
 * Stop a transfer during its cooling-off. The server refuses with
 * `NOT_CANCELLABLE` once it has been dispatched, which is the right answer:
 * by then the money is with the bank and only a reversal can bring it back.
 */
export const cancelTransfer = (
  orderId: string, idempotencyKey: string,
): Promise<TransferResult> =>
  api.post<TransferResult>(`/transfers/${orderId}/cancel`, { idempotencyKey, body: {} });
