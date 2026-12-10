import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApiError, messageFor } from "./errors.ts";
import { limitMessage } from "./limits.ts";

function refusal(
  code: string,
  details: Record<string, number | string | null>,
): ApiError {
  // ApiError derives its sentence from the code; the server's own wording
  // never reaches a screen.
  return new ApiError({ status: 422, code, details });
}

describe("limitMessage", () => {
  it("says what the balance actually is", () => {
    const message = limitMessage(refusal("INSUFFICIENT_BALANCE", {
      balance_kobo: 125050, amount_kobo: 500000,
    }));
    assert.equal(message, "You have ₦1,250.50, which is not enough for this payment.");
  });

  it("says how much of today's limit is left, not just that there is one", () => {
    const message = limitMessage(refusal("TIER_LIMIT_DAILY", {
      limit_kobo: 5000000, already_today_kobo: 1500000, amount_kobo: 4000000,
    }));
    assert.equal(message, "You have ₦35,000.00 left of today's ₦50,000.00 limit.");
  });

  it("does not offer a remainder of nothing", () => {
    const message = limitMessage(refusal("TIER_LIMIT_DAILY", {
      limit_kobo: 5000000, already_today_kobo: 5000000, amount_kobo: 100,
    }));
    assert.equal(message, "You have reached today's ₦50,000.00 limit. It resets tomorrow.");
  });

  it("gives the single-transaction ceiling as a figure", () => {
    assert.match(
      limitMessage(refusal("TIER_LIMIT_SINGLE", { limit_kobo: 2000000 })),
      /^The most you can send at once is ₦20,000\.00\./);
  });

  it("gives the balance cap as a figure", () => {
    assert.match(
      limitMessage(refusal("BALANCE_CAP_EXCEEDED", { cap_kobo: 30000000 })),
      /holds up to ₦300,000\.00\./);
  });

  it("reports the new-device cap with the window and what is left", () => {
    // The exact shape the sandbox returned for a 50,000 naira transfer.
    const message = limitMessage(refusal("NEW_DEVICE_CAP", {
      cap_kobo: 2000000, spent_kobo: 0, amount_kobo: 5000000, window_hours: 24,
    }));
    assert.equal(message,
      "This phone is new, so it can send ₦20,000.00 in 24 hours for now. "
      + "You have ₦20,000.00 left.");
  });

  it("does not claim a remainder when the device cap is spent", () => {
    assert.match(
      limitMessage(refusal("NEW_DEVICE_CAP", {
        cap_kobo: 2000000, spent_kobo: 2000000, amount_kobo: 100, window_hours: 24,
      })),
      /that is used up for now\.$/);
  });

  it("keeps the plain sentence rather than printing nonsense", () => {
    // bigint money can reach the client as a string, and a field can be
    // missing entirely. Neither may produce a figure.
    assert.equal(
      limitMessage(refusal("TIER_LIMIT_DAILY", { limit_kobo: 5000000 })),
      "This would pass your daily limit. Try again tomorrow or upgrade your account.");
    assert.equal(
      limitMessage(refusal("INSUFFICIENT_BALANCE", { balance_kobo: "not a number" })),
      "Your balance is not enough for this payment.");
    // Fractional kobo is not money: formatNaira throws on it, so it must
    // never reach the formatter.
    assert.equal(
      limitMessage(refusal("INSUFFICIENT_BALANCE", { balance_kobo: 1250.5 })),
      "Your balance is not enough for this payment.");
  });

  it("reads kobo sent as a string, because bigint does not survive JSON", () => {
    assert.equal(
      limitMessage(refusal("INSUFFICIENT_BALANCE", { balance_kobo: "125050" })),
      "You have ₦1,250.50, which is not enough for this payment.");
  });

  it("leaves a refusal that is not about money alone", () => {
    assert.equal(limitMessage(refusal("PIN_INVALID", {})), "That PIN is not right.");
  });
});

describe("messageFor", () => {
  it("gives every screen the figure without the screen asking", () => {
    assert.equal(
      messageFor(refusal("INSUFFICIENT_BALANCE", { balance_kobo: 125050 })),
      "You have ₦1,250.50, which is not enough for this payment.");
  });
});
