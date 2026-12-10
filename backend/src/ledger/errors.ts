/**
 * Typed money errors. Each carries the `code` the API envelope returns and the
 * mobile app maps to copy -- BACKEND_DEV_SPEC B-6.59 / B-6.67, MOBILE M-2.24.
 * Messages here are for logs and staff; user-facing copy is chosen by code.
 */
export type MoneyErrorCode =
  | "INSUFFICIENT_BALANCE"
  | "TIER_LIMIT_SINGLE"
  | "TIER_LIMIT_DAILY"
  | "BALANCE_CAP_EXCEEDED"
  | "ACCOUNT_FROZEN"
  | "KYC_REQUIRED"
  | "IDEMPOTENCY_KEY_REUSED"
  // Bills (B-6.17). Both are in the B-6.67 list the client maps to copy.
  | "INVALID_METER"
  | "BILLER_UNAVAILABLE"
  // Transfers out (B-6.26): the destination must be resolved by the partner
  // before any money moves, and the resolution must still be current.
  //
  // `NAME_ENQUIRY_FAILED` is B-6.67's name for a lookup the partner could not
  // answer. `NAME_ENQUIRY_REQUIRED` is not in that list and needs adding to it:
  // a transfer sent without a current resolution is a different thing from one
  // whose lookup failed, and collapsing them would hide a client bug behind
  // copy about the recipient's bank.
  | "NAME_ENQUIRY_FAILED"
  | "NAME_ENQUIRY_REQUIRED"
  | "LEDGER_UNBALANCED";

export class MoneyError extends Error {
  readonly code: MoneyErrorCode;
  /** Safe to return to the client; never put provider payloads here. */
  readonly details: Record<string, number | string | null>;

  // Written out longhand rather than as constructor parameter properties:
  // Node runs these files by stripping types, which does not support that
  // shorthand. Keeping the backend transpiler-free is worth the four lines.
  constructor(
    code: MoneyErrorCode,
    message: string,
    details: Record<string, number | string | null> = {},
  ) {
    super(message);
    this.name = "MoneyError";
    this.code = code;
    this.details = details;
  }
}

export const isMoneyError = (e: unknown): e is MoneyError => e instanceof MoneyError;
