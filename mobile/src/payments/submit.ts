/**
 * What happens when the PIN is submitted. Spec: M-2.21, M-5, M-9.3, M-9.4,
 * M-11.9f.
 *
 * This is deliberately not inside the confirm screen. The rules it holds are
 * the ones that cost real money when they are wrong — a timeout read as a
 * failure, a double tap read as two payments — and a rule that can only be
 * checked by tapping a phone is a rule that will be broken by the next
 * refactor. Here they are functions, and `submit.test.ts` checks them.
 */
import { ApiError, UnknownOutcomeError, messageFor } from "../api/errors";
import type { PaymentIntent, PaymentOutcome } from "./intent";

export type SubmitResult =
  /** Done, one way or another. The result screen takes it from here. */
  | { readonly kind: "settled"; readonly outcome: PaymentOutcome }
  /** Wrong PIN. Stay on the screen; the payment did not happen. */
  | { readonly kind: "pinInvalid"; readonly message: string }
  /** Too many wrong PINs. `lockedUntil` is epoch ms, or null if unsaid. */
  | { readonly kind: "pinLocked"; readonly message: string; readonly lockedUntil: number | null }
  /** A money rule refused: limits, balance, cooling-off. Nothing moved. */
  | { readonly kind: "refused"; readonly message: string };

export async function submitPayment(
  intent: PaymentIntent, pin: string,
): Promise<SubmitResult> {
  try {
    return { kind: "settled", outcome: await intent.submit(pin) };
  } catch (failure) {
    /**
     * The request went out and no answer came back. It may have been applied.
     * **Pending is the only honest answer** — not "failed", which would tell
     * a user their money is gone when it is not, and not an automatic retry,
     * which would risk paying twice (M-2.21, M-5).
     */
    if (failure instanceof UnknownOutcomeError) {
      return {
        kind: "settled",
        outcome: {
          status: "pending",
          transactionId: null,
          note: "We did not get an answer in time. We'll confirm it shortly "
            + "and update your history. Please don't pay again.",
        },
      };
    }

    if (failure instanceof ApiError && failure.code === "PIN_LOCKED") {
      const until = failure.details.locked_until;
      return {
        kind: "pinLocked",
        message: failure.message,
        lockedUntil: typeof until === "string" ? Date.parse(until) : null,
      };
    }

    if (failure instanceof ApiError && failure.code === "PIN_INVALID") {
      const left = failure.details.attempts_remaining;
      return {
        kind: "pinInvalid",
        message: typeof left === "number"
          ? `That PIN is not right. ${left} ${left === 1 ? "try" : "tries"} left before your PIN locks.`
          : failure.message,
      };
    }

    return { kind: "refused", message: messageFor(failure) };
  }
}

/**
 * M-9.4: a double tap on Pay produces **exactly one** request.
 *
 * A boolean closed over rather than React state, because the second tap
 * arrives in the same tick as the first — before any state update has been
 * rendered, so a state flag would still read `false`.
 */
export function createSubmitGuard(): {
  run<T>(work: () => Promise<T>): Promise<T | undefined>;
  readonly busy: boolean;
} {
  let inFlight = false;
  return {
    get busy(): boolean { return inFlight; },
    async run<T>(work: () => Promise<T>): Promise<T | undefined> {
      if (inFlight) return undefined;
      inFlight = true;
      try {
        return await work();
      } finally {
        inFlight = false;
      }
    },
  };
}
