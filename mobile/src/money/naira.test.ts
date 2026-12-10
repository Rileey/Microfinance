/**
 * Spec: M-9.1. Runs on Node's own test runner against the TypeScript source --
 * these are pure functions with no React and no native module, so they need no
 * simulator, no Jest and no transform. The values are the list M-3.8 names.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatNaira, parseNairaInput } from "./naira.ts";

describe("formatNaira", () => {
  it("formats the boundary values M-3.8 lists", () => {
    assert.equal(formatNaira(0), "₦0.00");
    assert.equal(formatNaira(1), "₦0.01");
    assert.equal(formatNaira(99), "₦0.99");
    assert.equal(formatNaira(100), "₦1.00");
    assert.equal(formatNaira(100000), "₦1,000.00");
    assert.equal(formatNaira(123456789), "₦1,234,567.89");
  });

  it("groups thousands at every scale a wallet reaches", () => {
    assert.equal(formatNaira(99900), "₦999.00");
    assert.equal(formatNaira(500000000), "₦5,000,000.00");
  });

  it("marks a debit with a sign, not with a colour (M-3.6)", () => {
    assert.equal(formatNaira(-125050), "-₦1,250.50");
  });

  it("refuses a fractional kobo instead of rounding it away", () => {
    assert.throws(() => formatNaira(10.5), TypeError);
  });
});

describe("parseNairaInput", () => {
  it("reads the shapes a keypad and a paste produce", () => {
    assert.equal(parseNairaInput("0"), 0);
    assert.equal(parseNairaInput("1"), 100);
    assert.equal(parseNairaInput("1250"), 125000);
    assert.equal(parseNairaInput("1,250.00"), 125000);
    assert.equal(parseNairaInput(" ₦1,250.5 "), 125050);
    assert.equal(parseNairaInput("0.01"), 1);
  });

  it("rejects malformed input rather than guessing at it", () => {
    for (const bad of [
      "", "   ", "abc", "1.2.3", "1.234", "-5", "1e3", ".5", "5.", "₦", "1 250", "+100",
    ]) {
      assert.equal(parseNairaInput(bad), null, `expected ${JSON.stringify(bad)} to be rejected`);
    }
  });

  it("round-trips through formatNaira", () => {
    for (const kobo of [0, 1, 99, 100, 100000, 123456789]) {
      assert.equal(parseNairaInput(formatNaira(kobo)), kobo);
    }
  });
});
