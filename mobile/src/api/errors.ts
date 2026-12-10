/**
 * What the user is told when something goes wrong. Spec: M-2.23, M-2.24,
 * M-3.10, M-0.1.
 *
 * The backend's envelope is `{ error: { code, message, details } }` and the
 * **code is the contract** -- the message is written for staff and logs. So
 * the app maps codes to its own copy here and never shows a server message,
 * an HTTP status, or a provider string to a user (M-2.23).
 *
 * Copy rules this file follows, from the handoff:
 *   - say what happened and what to do next; never "an error occurred";
 *   - never promise a refund the backend has not posted;
 *   - route to support, not to a dead end, on anything the user cannot fix.
 */

/** M-2.24: the codes the app must handle distinctly. */
import { limitMessage } from "./limits";

export const messages: Record<string, string> = {
  // Getting in
  OTP_INVALID: "That code is not right. Check the SMS and try again.",
  OTP_EXPIRED: "That code has expired. Ask for a new one.",
  OTP_RESEND_LIMIT: "Too many codes requested. Wait a while, or contact support.",
  TOKEN_INVALID: "Please sign in again.",
  TOKEN_EXPIRED: "Please sign in again.",
  TOKEN_REVOKED: "You were signed out. Please sign in again.",
  TOKEN_REUSED: "You were signed out for security. Please sign in again.",
  UNAUTHENTICATED: "Please sign in again.",
  PHONE_IN_USE: "That number already has an account. Sign in instead.",

  // Authorising money
  PIN_INVALID: "That PIN is not right.",
  PIN_LOCKED: "Your PIN is locked. Try again later or contact support.",
  PIN_REQUIRED: "Enter your PIN to authorise this payment.",
  PIN_REVERIFY: "Enter your PIN again to continue.",
  PIN_WEAK: "Choose a less predictable PIN.",
  PASSWORD_WEAK: "Choose a stronger password.",

  // The money rules
  INSUFFICIENT_BALANCE: "Your balance is not enough for this payment.",
  TIER_LIMIT_SINGLE: "This is above the single-transaction limit for your account level.",
  TIER_LIMIT_DAILY: "This would pass your daily limit. Try again tomorrow or upgrade your account.",
  BALANCE_CAP_EXCEEDED: "This would put your balance above the limit for your account level.",
  VELOCITY_LIMIT: "Too many payments in a short time. Wait a few minutes and try again.",
  BENEFICIARY_COOLING_OFF: "New recipients have a short waiting period before a large transfer.",

  // Who you are
  KYC_REQUIRED: "Verify your identity to use this.",
  KYC_MISMATCH: "We could not verify these details. Please contact support.",
  KYC_ALREADY_VERIFIED: "Your identity is already verified.",
  ACCOUNT_FROZEN: "This account is on hold. Please contact support.",
  DEVICE_NOT_TRUSTED: "This device is not recognised yet. Confirm it to continue.",
  NEW_DEVICE_CAP: "New devices have a lower limit for the first few days.",

  // Someone else's fault
  INVALID_METER: "We could not find that meter or card number. Check it and try again.",
  NAME_ENQUIRY_FAILED: "We could not check that account number. Check it and try again.",
  NAME_ENQUIRY_REQUIRED: "Check the account name before sending.",
  BILLER_UNAVAILABLE: "That service is not responding right now. Try again shortly.",
  IDENTITY_PROVIDER_UNAVAILABLE: "Verification is unavailable right now. Try again shortly.",

  // The request itself
  IDEMPOTENCY_KEY_REUSED: "That payment was already submitted.",
  NOT_FOUND: "We could not find that.",
};

/**
 * Everything else, including a code shipped after this build. Generic on
 * purpose: better a plain sentence and a retry than a raw code the user
 * cannot act on (M-2.23).
 */
const FALLBACK = "Something went wrong. Please try again.";

/** No reply at all: the phone's network, not ours. */
const OFFLINE = "No connection. Check your network and try again.";

/**
 * A reply we could not hear. M-2.21 and M-5: a timeout is **unknown**, never
 * failure -- the payment may well have gone through, so the copy must not say
 * it did not and must not offer an automatic retry.
 */
const UNKNOWN = "We did not get an answer in time. Check your history before trying again.";

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: Record<string, number | string | null>;
  /** The server's reference for a 500, for support to quote. */
  readonly reference: string | undefined;
  /**
   * The access token this call used, on a 401. It lets the session manager
   * tell "my token expired" from "someone else already refreshed while I was
   * in flight", which is the difference between one rotation and six (M-9.5).
   */
  readonly spentToken: string | undefined;

  constructor(args: {
    code: string; status: number;
    details?: Record<string, number | string | null>;
    reference?: string | undefined;
    spentToken?: string | undefined;
  }) {
    super(messages[args.code] ?? FALLBACK);
    this.name = "ApiError";
    this.code = args.code;
    this.status = args.status;
    this.details = args.details ?? {};
    this.reference = args.reference;
    this.spentToken = args.spentToken;
  }
}

/** The request never reached the server. Safe to retry: nothing was submitted. */
export class OfflineError extends Error {
  readonly code = "OFFLINE";
  constructor(cause?: unknown) {
    super(OFFLINE);
    this.name = "OfflineError";
    this.cause = cause;
  }
}

/**
 * The request was sent and no answer arrived. **Not** a failure: a write that
 * times out may have been applied. The caller's job is to land on Pending
 * (M-4.11), never to resubmit on its own.
 */
export class UnknownOutcomeError extends Error {
  readonly code = "UNKNOWN_OUTCOME";
  constructor(cause?: unknown) {
    super(UNKNOWN);
    this.name = "UnknownOutcomeError";
    this.cause = cause;
  }
}

/**
 * This build has no server to call -- no `EXPO_PUBLIC_API_URL` and no
 * deployment compiled in. A developer's mistake rather than a user's, but it
 * still has to read as a sentence on a screen rather than as a crash.
 */
export class ConfigurationError extends Error {
  readonly code = "NOT_CONFIGURED";
  constructor() {
    super("This build has no server configured.");
    this.name = "ConfigurationError";
  }
}

/** The one place a screen turns any thrown thing into a sentence. */
export function messageFor(error: unknown): string {
  // A refusal over money says how much, where the server gave the figures.
  // Done here rather than in each screen so that every caller of every
  // endpoint gets the number, including ones written later.
  if (error instanceof ApiError) return limitMessage(error);
  if (error instanceof OfflineError
    || error instanceof UnknownOutcomeError
    || error instanceof ConfigurationError) {
    return error.message;
  }
  return FALLBACK;
}

/** Whether a failed call may be retried with the same intent, untouched. */
export function isSafeToRetry(error: unknown): boolean {
  // An unknown outcome is the one case where a retry needs the same
  // idempotency key and a deliberate user action, so it is not "safe" here.
  return error instanceof OfflineError
    || (error instanceof ApiError && error.status >= 500);
}
