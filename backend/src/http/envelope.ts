/**
 * The single error envelope. Spec: B-6.59, B-6.67, B-8.5; MOBILE M-2.23.
 *
 * B-6.59: one shape, `{ "error": { code, message, details } }`, with a
 * documented code list. The app maps codes to copy and cannot parse prose, so
 * the code is the contract and the message is for logs and staff.
 *
 * The second job of this file is B-8.5: nothing from a provider payload or an
 * unexpected throw reaches the client. A `MoneyError` carries details chosen
 * deliberately; anything else becomes a bare 500 with a reference, and the
 * actual error goes to the server's own output.
 */
import { isMoneyError, type MoneyErrorCode } from "../ledger/errors.ts";

interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: Record<string, number | string | null> | undefined;
    readonly reference?: string | undefined;
  };
}

/**
 * Which HTTP status each code gets. Written out rather than inferred: a code
 * added without a status here should be a visible decision, not a silent 400.
 */
const STATUS: Partial<Record<MoneyErrorCode, number>> = {
  // 400 — the request is wrong.
  PIN_WEAK: 400,
  PASSWORD_WEAK: 400,
  LEDGER_UNBALANCED: 500,
  // 401 — who are you.
  TOKEN_INVALID: 401,
  TOKEN_EXPIRED: 401,
  TOKEN_REVOKED: 401,
  TOKEN_REUSED: 401,
  PIN_INVALID: 401,
  OTP_INVALID: 401,
  OTP_EXPIRED: 401,
  PIN_REVERIFY: 401,
  // 403 — known, but not allowed to do this.
  ACCOUNT_FROZEN: 403,
  KYC_REQUIRED: 403,
  KYC_MISMATCH: 403,
  PIN_LOCKED: 403,
  PIN_REQUIRED: 403,
  DEVICE_NOT_TRUSTED: 403,
  NEW_DEVICE_CAP: 403,
  // 409 — the state says no.
  PHONE_IN_USE: 409,
  KYC_ALREADY_VERIFIED: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  NAME_ENQUIRY_REQUIRED: 409,
  // 422 — allowed, but the money rules refuse.
  INSUFFICIENT_BALANCE: 422,
  TIER_LIMIT_SINGLE: 422,
  TIER_LIMIT_DAILY: 422,
  BALANCE_CAP_EXCEEDED: 422,
  INVALID_METER: 422,
  NAME_ENQUIRY_FAILED: 422,
  // 429 — slow down. `VELOCITY_LIMIT` from B-8.6 belongs here too and is
  // deliberately absent: the code does not exist yet, and listing a status for
  // a code nothing can throw would make this table look more complete than the
  // system is.
  OTP_RESEND_LIMIT: 429,
  // 503 — someone else's fault.
  BILLER_UNAVAILABLE: 503,
  IDENTITY_PROVIDER_UNAVAILABLE: 503,
};

export interface Rendered {
  readonly status: number;
  readonly body: ErrorBody;
  /** What to log. Never sent. */
  readonly internal?: unknown;
}

export function renderError(error: unknown, reference: string): Rendered {
  if (isMoneyError(error)) {
    return {
      status: STATUS[error.code] ?? 400,
      body: {
        error: {
          code: error.code,
          message: error.message,
          details: Object.keys(error.details).length > 0 ? error.details : undefined,
        },
      },
      // A MoneyError's message and details are chosen to be safe; whatever
      // caused it may not be, so it is logged rather than sent.
      ...(error.cause === undefined ? {} : { internal: error.cause }),
    };
  }

  if (error instanceof BadRequest) {
    return {
      status: error.status,
      body: { error: { code: error.code, message: error.message } },
    };
  }

  // Anything unexpected. The message could contain a provider payload, a SQL
  // fragment or a connection string, so none of it crosses the boundary.
  return {
    status: 500,
    body: {
      error: {
        code: "INTERNAL",
        message: "something went wrong on our side",
        reference,
      },
    },
    internal: error,
  };
}

/**
 * For request-shape problems, which are the API's own vocabulary rather than a
 * money rule. 400 unless given otherwise: a missing bearer token is the same
 * kind of problem and has to answer 401, or a client cannot tell "fix the
 * request" from "sign in again".
 */
export class BadRequest extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "BadRequest";
    this.code = code;
    this.status = status;
  }
}
