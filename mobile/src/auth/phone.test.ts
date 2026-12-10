/** Spec: M-4.1. The number is the account, so one form or none. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatPhone, normalisePhone } from "./phone.ts";

describe("normalisePhone", () => {
  it("reads every form the same number arrives in", () => {
    for (const input of [
      "08031234567",
      "0803 123 4567",
      "0803-123-4567",
      "+2348031234567",
      "+234 803 123 4567",
      "2348031234567",
      "8031234567",
      "(0803) 1234567",
    ]) {
      assert.equal(normalisePhone(input), "+2348031234567", `from ${input}`);
    }
  });

  it("refuses what cannot receive an SMS", () => {
    for (const bad of [
      "", "0803123456", "080312345678", "+1 555 0100", "abc",
      "00031234567", "0103123456", "+234", "0803123456a",
    ]) {
      assert.equal(normalisePhone(bad), null, `expected ${JSON.stringify(bad)} refused`);
    }
  });

  it("is idempotent: its own output normalises to itself", () => {
    const once = normalisePhone("08031234567");
    assert.equal(normalisePhone(once!), once);
  });
});

describe("formatPhone", () => {
  it("reads back in the form a Nigerian user recognises", () => {
    assert.equal(formatPhone("+2348031234567"), "0803 123 4567");
  });

  it("leaves anything unexpected alone rather than mangling it", () => {
    assert.equal(formatPhone("+15550100"), "+15550100");
  });
});
