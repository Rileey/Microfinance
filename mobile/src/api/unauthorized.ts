/**
 * What to do about a 401.
 *
 * Eight of the server's codes carry a 401 — the four token ones plus
 * `PIN_INVALID`, `OTP_INVALID`, `OTP_EXPIRED` and `PIN_REVERIFY` — because a
 * 401 is the only honest status for "who are you". The client used to treat
 * all eight the same: refresh the token, then send the request again.
 *
 * For a wrong PIN that was a real fault. The PIN was wrong, not the token, so
 * the refresh succeeded and the *same wrong PIN* went out a second time —
 * every mistyped digit costing two of the user's five attempts and locking
 * the account in three tries instead of five. Confirmed against the sandbox:
 * `POST /bills/purchase` with a bad PIN answers
 * `401 PIN_INVALID {attempts_remaining: 4}`, and each call decrements it.
 *
 * Kept apart from `client.ts` so it can be tested without a network, a
 * session or Expo's runtime.
 */

/** The only code a refresh repairs. */
const STALE = "TOKEN_EXPIRED";

/** The session is finished; a refresh will fail and should, ending it. */
const FINISHED = new Set(["TOKEN_INVALID", "TOKEN_REVOKED", "TOKEN_REUSED"]);

export interface Unauthorized {
  /** Ask the session manager to rotate — which also ends a dead session. */
  readonly refresh: boolean;
  /** Send the request again afterwards. Only ever true for a stale token. */
  readonly retry: boolean;
}

export function planFor401(code: string): Unauthorized {
  if (code === STALE) return { refresh: true, retry: true };
  if (FINISHED.has(code)) return { refresh: true, retry: false };
  // The user's answer was wrong, not their token. Sending it again would
  // spend another attempt on the same mistake.
  return { refresh: false, retry: false };
}
