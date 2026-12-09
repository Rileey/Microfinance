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
