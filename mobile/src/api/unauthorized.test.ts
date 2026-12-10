import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planFor401 } from "./unauthorized.ts";

describe("planFor401", () => {
  it("refreshes and retries a stale token, which is the whole point", () => {
    assert.deepEqual(planFor401("TOKEN_EXPIRED"), { refresh: true, retry: true });
  });

  it("never sends a wrong PIN twice", () => {
    // The bug this exists to prevent: the server answers a bad PIN with 401
    // and attempts_remaining, so a retry spends a second attempt on the same
    // mistake and locks the account in three tries instead of five.
    assert.deepEqual(planFor401("PIN_INVALID"), { refresh: false, retry: false });
  });

  it("never sends a wrong or expired OTP twice", () => {
    for (const code of ["OTP_INVALID", "OTP_EXPIRED"]) {
      assert.deepEqual(planFor401(code), { refresh: false, retry: false }, code);
    }
  });

  it("does not retry a request that is asking for the PIN again", () => {
    // PIN_REVERIFY wants the user, not another identical request.
    assert.deepEqual(planFor401("PIN_REVERIFY"), { refresh: false, retry: false });
  });

  it("ends a finished session without replaying the request", () => {
    // The refresh is attempted so that it fails and signs the user out
    // cleanly, but the original request must not go out again.
    for (const code of ["TOKEN_INVALID", "TOKEN_REVOKED", "TOKEN_REUSED"]) {
      assert.deepEqual(planFor401(code), { refresh: true, retry: false }, code);
    }
  });

  it("covers every 401 the server can send", () => {
    // From backend/src/http/envelope.ts. A new 401 code added there without
    // a decision here would silently take the safest branch; this test is
    // the reminder to choose on purpose.
    const all = [
      "TOKEN_INVALID", "TOKEN_EXPIRED", "TOKEN_REVOKED", "TOKEN_REUSED",
      "PIN_INVALID", "OTP_INVALID", "OTP_EXPIRED", "PIN_REVERIFY",
    ];
    const retried = all.filter((code) => planFor401(code).retry);
    assert.deepEqual(retried, ["TOKEN_EXPIRED"]);
  });

  it("treats anything unrecognised as the user's answer, not the token", () => {
    assert.deepEqual(planFor401("SOMETHING_NEW"), { refresh: false, retry: false });
  });
});
