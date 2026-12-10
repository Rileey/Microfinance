import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { transactionLabel, transactionMoment } from "./describe.ts";

describe("transactionLabel", () => {
  it("never shows the server's own vocabulary", () => {
    for (const type of [
      "bills.airtime", "bills.data", "bills.electricity", "bills.tv",
      "bills.refund", "bills.commission", "funding", "funding.unmatched",
      "transfer.out", "transfer.out.confirmed", "transfer.out.reversal",
    ]) {
      const label = transactionLabel(type);
      assert.ok(!label.includes("."), `${type} rendered as ${label}`);
      assert.ok(!/^[a-z]/.test(label), `${type} rendered as ${label}`);
    }
  });

  it("calls an inbound credit what the user calls it", () => {
    assert.equal(transactionLabel("funding"), "Money in");
  });

  it("reads a type it has never seen rather than printing the enum", () => {
    assert.equal(transactionLabel("bills.betting"), "Betting");
    assert.equal(transactionLabel("bills.bank_transfer"), "Bank transfer");
    assert.equal(transactionLabel(""), "Transaction");
  });
});

describe("transactionMoment", () => {
  const now = new Date(2026, 11, 10, 22, 12, 0);

  it("gives the clock for something that happened today", () => {
    assert.equal(transactionMoment(new Date(2026, 11, 10, 22, 8).toISOString(), now),
      "Today, 22:08");
  });

  it("names yesterday rather than dating it", () => {
    assert.equal(transactionMoment(new Date(2026, 11, 9, 9, 4).toISOString(), now),
      "Yesterday, 09:04");
  });

  it("crosses a month boundary into yesterday", () => {
    const first = new Date(2026, 11, 1, 7, 30, 0);
    assert.equal(transactionMoment(new Date(2026, 10, 30, 23, 50).toISOString(), first),
      "Yesterday, 23:50");
  });

  it("drops the year within this year and keeps it beyond", () => {
    assert.equal(transactionMoment(new Date(2026, 2, 4, 12, 0).toISOString(), now), "4 Mar");
    assert.equal(transactionMoment(new Date(2025, 2, 4, 12, 0).toISOString(), now), "4 Mar 2025");
  });

  it("never writes a date no one can read", () => {
    const moment = transactionMoment(new Date(2026, 11, 2, 12, 0).toISOString(), now);
    assert.ok(!moment.includes("/"), moment);
  });

  it("costs a line of text, not the list, when the server sends nonsense", () => {
    assert.equal(transactionMoment("not a date", now), "");
  });
});
