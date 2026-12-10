import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emptyFor, kinds, queryFor } from "./filters.ts";

describe("queryFor", () => {
  const now = new Date(2026, 11, 10, 22, 0, 0);

  it("asks for everything when nothing is chosen", () => {
    assert.deepEqual(queryFor("", "all", now), {});
  });

  it("sends one exact server type, because the server matches with =", () => {
    assert.deepEqual(queryFor("bills.airtime", "all", now), { type: "bills.airtime" });
  });

  it("starts this month at its first midnight", () => {
    const query = queryFor("", "month", now);
    assert.equal(new Date(query.from ?? "").getTime(),
      new Date(2026, 11, 1).getTime());
  });

  it("counts ninety days back from now, not from midnight", () => {
    const query = queryFor("", "90", now);
    const expected = new Date(now.getTime());
    expected.setDate(expected.getDate() - 90);
    assert.equal(query.from, expected.toISOString());
  });

  it("combines a kind and a period", () => {
    const query = queryFor("transfer.out", "month", now);
    assert.equal(query.type, "transfer.out");
    assert.ok(query.from);
  });

  it("shows everything rather than nothing for a code it cannot read", () => {
    // An empty list reads as "you have no transactions", which would be a lie.
    assert.deepEqual(queryFor("", "last tuesday", now), {});
  });

  it("every offered kind is a type the backend writes, or no filter at all", () => {
    // From the backend: `bills.${service}`, funding, transfer.out and friends.
    const known = new Set([
      "", "funding", "transfer.out",
      "bills.airtime", "bills.data", "bills.electricity", "bills.tv",
    ]);
    for (const kind of kinds) assert.ok(known.has(kind.code), kind.code);
  });
});

describe("emptyFor", () => {
  it("names what was looked for", () => {
    assert.equal(emptyFor("bills.airtime", "all"), "No airtime.");
    assert.equal(emptyFor("transfer.out", "month"), "No transfers this month.");
    assert.equal(emptyFor("funding", "90"), "No money in over the last 90 days.");
  });

  it("does not claim a filter when there is none", () => {
    assert.equal(emptyFor("", "all"), "Nothing here yet.");
    assert.equal(emptyFor("", "month"), "Nothing this month.");
  });
});
