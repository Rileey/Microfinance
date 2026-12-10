/**
 * Put the figure in the sentence.
 *
 * The server does not merely refuse a payment that breaks a limit — it says
 * by how much, in exact kobo: the cap, what has already gone today, the
 * balance it was weighed against. The app was dropping all of it and showing
 * "This would pass your daily limit", which leaves the user with no way to
 * work out what *would* go through except by guessing amounts until one
 * sticks. Every sentence below ends with something the user can act on.
 *
 * `details` arrives as whatever JSON the server sent, so every figure is
 * checked before it is formatted; a missing or non-integer field falls back to
 * the plain sentence rather than printing "₦NaN" next to a refusal.
 */
import { formatNaira } from "../money/naira";
import type { ApiError } from "./errors";

function kobo(details: Record<string, number | string | null>, key: string): number | null {
  const raw = details[key];
  // Large kobo figures can arrive as strings: the server's own money columns
  // are bigint, and bigint does not survive JSON as a number.
  const value = typeof raw === "string" ? Number(raw) : raw;
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return value;
}

function hours(details: Record<string, number | string | null>, key: string): number | null {
  const raw = details[key];
  const value = typeof raw === "string" ? Number(raw) : raw;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

/**
 * The sentence to show for a refusal, with the server's figures in it where
 * they are all present, and the plain message where they are not.
 */
export function limitMessage(error: ApiError): string {
  const d = error.details;

  switch (error.code) {
    case "INSUFFICIENT_BALANCE": {
      const balance = kobo(d, "balance_kobo");
      if (balance === null) return error.message;
      return `You have ${formatNaira(balance)}, which is not enough for this payment.`;
    }

    case "TIER_LIMIT_SINGLE": {
      const limit = kobo(d, "limit_kobo");
      if (limit === null) return error.message;
      return `The most you can send at once is ${formatNaira(limit)}. `
        + "Upgrading your account raises it.";
    }

    case "TIER_LIMIT_DAILY": {
      const limit = kobo(d, "limit_kobo");
      const already = kobo(d, "already_today_kobo");
      if (limit === null || already === null) return error.message;
      const left = limit - already;
      // A limit already reached and a limit with room left are different
      // situations, and "you have ₦0.00 left" reads as a glitch.
      return left <= 0
        ? `You have reached today's ${formatNaira(limit)} limit. It resets tomorrow.`
        : `You have ${formatNaira(left)} left of today's ${formatNaira(limit)} limit.`;
    }

    case "BALANCE_CAP_EXCEEDED": {
      const cap = kobo(d, "cap_kobo");
      if (cap === null) return error.message;
      return `Your account level holds up to ${formatNaira(cap)}. `
        + "Upgrading raises it.";
    }

    case "NEW_DEVICE_CAP": {
      const cap = kobo(d, "cap_kobo");
      const spent = kobo(d, "spent_kobo");
      const window = hours(d, "window_hours");
      if (cap === null || spent === null) return error.message;
      const left = cap - spent;
      const period = window === null ? "" : ` in ${String(window)} hours`;
      return left <= 0
        ? `This phone can send ${formatNaira(cap)}${period} while it is new, `
          + "and that is used up for now."
        : `This phone is new, so it can send ${formatNaira(cap)}${period} for now. `
          + `You have ${formatNaira(left)} left.`;
    }

    default:
      return error.message;
  }
}
