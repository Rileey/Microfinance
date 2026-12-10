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
  // The transaction PIN (B-7.3, B-7.4). `PIN_INVALID` and `PIN_LOCKED` are in
  // the B-6.67 list. `PIN_WEAK`, `PASSWORD_WEAK` and `PIN_REVERIFY` are not and
  // need adding: the first two are sign-up rejections the client must explain,
  // and the third tells it to ask for the PIN again rather than show a failure.
  | "PIN_INVALID"
  | "PIN_LOCKED"
  | "PIN_REQUIRED"
  | "PIN_REVERIFY"
  | "PIN_WEAK"
  | "PASSWORD_WEAK"
  // The OTP (B-6.1). All three are in the B-6.67 list.
  | "OTP_INVALID"
  | "OTP_EXPIRED"
  | "OTP_RESEND_LIMIT"
  // Device binding (B-7.5). In the B-6.67 list.
  | "DEVICE_NOT_TRUSTED"
  | "NEW_DEVICE_CAP"
  // Sessions (B-7.1, B-7.2). None are in the B-6.67 list and all four need
  // adding: the client's response to each differs -- refresh, re-login, or
  // tell the user their sessions were ended because a credential changed.
  | "TOKEN_INVALID"
  | "TOKEN_EXPIRED"
  | "TOKEN_REVOKED"
  | "TOKEN_REUSED"
  | "PHONE_IN_USE"
  // KYC (B-6.3, B-6.4). `KYC_MISMATCH` and `KYC_REQUIRED` are in the B-6.67
  // list; the other two need adding.
  | "KYC_MISMATCH"
  | "KYC_ALREADY_VERIFIED"
  | "IDENTITY_PROVIDER_UNAVAILABLE"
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
    /**
     * The real reason, when the message cannot carry it. A provider's
     * exception text can hold a URL, a payload or a connection string, so it
     * goes here: `cause` is logged and never serialised to the client (B-8.5).
     */
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "MoneyError";
    this.code = code;
    this.details = details;
  }
}

export const isMoneyError = (e: unknown): e is MoneyError => e instanceof MoneyError;
