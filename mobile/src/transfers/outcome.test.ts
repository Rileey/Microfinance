import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { transferOutcome } from "./outcome.ts";

describe("transferOutcome", () => {
  it("reads the state the sandbox actually returned", () => {
    // Captured from POST /transfers against the running sandbox.
    assert.deepEqual(transferOutcome({ state: "confirmed" }), { status: "successful" });
  });

  it("calls a dispatched transfer pending, because the bank has not confirmed", () => {
    assert.deepEqual(transferOutcome({ state: "dispatched" }), { status: "pending" });
  });

  it("explains a cooling-off hold and says when it will go", () => {
    const at = new Date(2026, 11, 10, 22, 45).toISOString();
    const outcome = transferOutcome({ state: "cooling_off", dispatchAfter: at });
    assert.equal(outcome.status, "pending");
    assert.match(outcome.note ?? "", /go out at 22:45/);
    assert.match(outcome.note ?? "", /you can cancel it/);
    // The money is still the user's while it cools off: the server holds the
    // order, not the balance.
    assert.match(outcome.note ?? "", /balance has not been touched/);
  });

  it("still explains the hold when the server sends no time", () => {
    const outcome = transferOutcome({ state: "cooling_off" });
    assert.equal(outcome.status, "pending");
    assert.match(outcome.note ?? "", /go out shortly/);
  });

  it("never calls a cooling-off transfer successful or failed", () => {
    for (const dispatchAfter of [undefined, "not a date"]) {
      assert.equal(transferOutcome({ state: "cooling_off", dispatchAfter }).status, "pending");
    }
  });

  it("says a reversed transfer failed and that the money came back", () => {
    const outcome = transferOutcome({ state: "reversed" });
    assert.equal(outcome.status, "failed");
    assert.match(outcome.note ?? "", /back in your wallet/);
  });

  it("passes on what the bank said about a reversal", () => {
    const outcome = transferOutcome({ state: "reversed", reason: "account dormant" });
    assert.match(outcome.note ?? "", /The bank said: account dormant/);
  });

  it("does not quote an empty reason", () => {
    assert.ok(!(transferOutcome({ state: "reversed", reason: "" }).note ?? "")
      .includes("The bank said"));
  });

  it("says a cancelled transfer took nothing", () => {
    const outcome = transferOutcome({ state: "cancelled" });
    assert.equal(outcome.status, "failed");
    assert.match(outcome.note ?? "", /Nothing left your wallet/);
  });

  it("treats a state it has never heard of as pending, never as failed", () => {
    // M-4.11: not knowing is not evidence that the money did not go.
    for (const state of ["queued", "", "FAILED", "settled_late"]) {
      assert.equal(transferOutcome({ state }).status, "pending", state);
    }
  });
});
