/**
 * Sending money to a bank account. Spec: M-2.15 to M-2.17, M-4.9.
 *
 * Name enquiry is not a convenience. A transfer cannot be sent without the
 * `enquiryId` it returns, which is the server making sure the user saw the
 * account name before the money left -- the single most effective control
 * against sending ten thousand naira to a transposed digit.
 */
import { api } from "./client";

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
  readonly orderId: string;
  readonly transactionId: string;
  readonly reference: string;
  readonly accountName: string;
  /**
   * `held` is the beneficiary cooling-off (§7.4): accepted, not yet sent, and
   * cancellable. It is not a failure and must not be shown as one.
   */
  readonly state: "confirmed" | "pending" | "held" | "failed";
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
