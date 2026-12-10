/**
 * What a transfer's server state means to the person who sent it.
 *
 * The server's states are `cooling_off`, `dispatched`, `confirmed`,
 * `reversed` and `cancelled` — read from `TransferState` in
 * `backend/src/transfers/send.ts`. The app had been matching on "held",
 * "pending" and "failed", which the server has never sent, so two branches
 * were dead: a cooling-off transfer showed as a bare "pending" with no word
 * about the hold or the cancel window, and a reversed one — money already
 * back in the wallet — showed as still in flight.
 *
 * An unrecognised state is pending, never failed. The three-way rule (M-4.11)
 * applies to a state the app does not know as much as to a timeout: not
 * knowing is not evidence that the money did not go.
 */
import { clockTime } from "../transactions/describe";

export type TransferState =
  | "cooling_off" | "dispatched" | "confirmed" | "reversed" | "cancelled";

export interface TransferOutcome {
  readonly status: "successful" | "pending" | "failed";
  /** A sentence for the result screen, where the state needs explaining. */
  readonly note?: string;
}

export function transferOutcome(args: {
  readonly state: string;
  readonly dispatchAfter?: string | undefined;
  readonly reason?: string | undefined;
}): TransferOutcome {
  switch (args.state) {
    case "confirmed":
      return { status: "successful" };

    case "dispatched":
      // Sent to the bank, not yet confirmed back. Pending is the honest word.
      return { status: "pending" };

    case "cooling_off": {
      // Nothing has been debited yet: the server holds the order instead of
      // the money, so the balance the user sees is still theirs to spend.
      const at = args.dispatchAfter === undefined ? "" : clockTime(args.dispatchAfter);
      const when = at === "" ? "shortly" : `at ${at}`;
      return {
        status: "pending",
        note: "This is your first transfer this size to this account, so we're "
          + `holding it briefly as a safety check. It will go out ${when}, and `
          + "until then you can cancel it. Your balance has not been touched.",
      };
    }

    case "cancelled":
      return {
        status: "failed",
        note: "This transfer was cancelled before it went out. "
          + "Nothing left your wallet.",
      };

    case "reversed":
      return {
        status: "failed",
        note: args.reason === undefined || args.reason === ""
          ? "This transfer did not go through, and the money is back in your wallet."
          : "This transfer did not go through, and the money is back in your "
            + `wallet. The bank said: ${args.reason}`,
      };

    default:
      return { status: "pending" };
  }
}
