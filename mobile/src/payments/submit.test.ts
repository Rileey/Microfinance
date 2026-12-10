/**
 * Spec: M-9.2, M-9.3, M-9.4. The three money-safety rules that are cheap to
 * get right and expensive to get wrong.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApiError, OfflineError, UnknownOutcomeError } from "../api/errors.ts";
import { installKeyGenerator, payment, type PaymentIntent } from "./intent.ts";
import { createSubmitGuard, submitPayment } from "./submit.ts";

let keys = 0;
installKeyGenerator(() => `key-${++keys}`);

const intentWith = (submit: PaymentIntent["submit"]): PaymentIntent => ({
  title: "MTN airtime",
  target: "0803 123 4567",
  amountKobo: 50_000,
  feeKobo: null,
  idempotencyKey: "key-1",
  submit,
});

describe("submitPayment", () => {
  it("M-9.3: a timeout lands on Pending, never on Failed", async () => {
    const result = await submitPayment(
      intentWith(async () => { throw new UnknownOutcomeError(); }), "1357");

    assert.equal(result.kind, "settled");
    assert.equal(result.kind === "settled" && result.outcome.status, "pending");
    const note = result.kind === "settled" ? result.outcome.note ?? "" : "";
    // The copy must not claim failure and must not promise a refund.
    assert.doesNotMatch(note, /fail|refund|revers/i);
    assert.match(note, /don't pay again/i);
  });

  it("passes a pending purchase through as pending", async () => {
    const result = await submitPayment(
      intentWith(async () => ({ status: "pending", transactionId: "tx-1" })), "1357");
    assert.deepEqual(result, {
      kind: "settled", outcome: { status: "pending", transactionId: "tx-1" },
    });
  });

  it("reports a wrong PIN with the attempts the server counted", async () => {
    const result = await submitPayment(intentWith(async () => {
      throw new ApiError({
        code: "PIN_INVALID", status: 401, details: { attempts_remaining: 4 },
      });
    }), "9999");

    assert.equal(result.kind, "pinInvalid");
    assert.match(result.kind === "pinInvalid" ? result.message : "", /4 tries left/);
  });

  it("says 'try', not 'tries', on the last one", async () => {
    const result = await submitPayment(intentWith(async () => {
      throw new ApiError({
        code: "PIN_INVALID", status: 401, details: { attempts_remaining: 1 },
      });
    }), "9999");
    assert.match(result.kind === "pinInvalid" ? result.message : "", /1 try left/);
  });

  it("carries the unlock time through a lock", async () => {
    const until = "2026-12-10T19:00:00.000Z";
    const result = await submitPayment(intentWith(async () => {
      throw new ApiError({
        code: "PIN_LOCKED", status: 403, details: { locked_until: until },
      });
    }), "9999");

    assert.equal(result.kind, "pinLocked");
    assert.equal(result.kind === "pinLocked" ? result.lockedUntil : 0, Date.parse(until));
  });

  it("turns a money rule into a sentence, not a code", async () => {
    const result = await submitPayment(intentWith(async () => {
      throw new ApiError({ code: "INSUFFICIENT_BALANCE", status: 422 });
    }), "1357");

    assert.equal(result.kind, "refused");
    const message = result.kind === "refused" ? result.message : "";
    assert.match(message, /balance is not enough/i);
    assert.doesNotMatch(message, /INSUFFICIENT_BALANCE|422/);
  });

  it("treats being offline as a refusal, not as an unknown outcome", async () => {
    // Nothing was sent, so nothing can have happened: it is safe to say so.
    const result = await submitPayment(
      intentWith(async () => { throw new OfflineError(); }), "1357");
    assert.equal(result.kind, "refused");
  });
});

describe("createSubmitGuard", () => {
  it("M-9.4: a double tap produces exactly one request", async () => {
    const guard = createSubmitGuard();
    let calls = 0;
    let release!: () => void;
    const work = async (): Promise<string> => {
      calls += 1;
      await new Promise<void>((resolve) => { release = resolve; });
      return "done";
    };

    const first = guard.run(work);
    const second = guard.run(work);   // the second tap, same tick
    const third = guard.run(work);

    release();
    assert.deepEqual(await Promise.all([first, second, third]),
      ["done", undefined, undefined]);
    assert.equal(calls, 1);
  });

  it("lets a later, deliberate attempt through", async () => {
    const guard = createSubmitGuard();
    let calls = 0;
    const work = async (): Promise<number> => { calls += 1; return calls; };

    assert.equal(await guard.run(work), 1);
    assert.equal(await guard.run(work), 2);
    assert.equal(guard.busy, false);
  });

  it("frees itself after a failure, so a retry is possible", async () => {
    const guard = createSubmitGuard();
    await assert.rejects(guard.run(async () => { throw new Error("no"); }));
    assert.equal(guard.busy, false);
    assert.equal(await guard.run(async () => "second"), "second");
  });
});

describe("the payment intent (M-9.2)", () => {
  it("keeps one idempotency key for the life of one intent", () => {
    const begun = payment.begin(intentWith(async () => ({
      status: "successful", transactionId: "tx",
    })));
    assert.equal(payment.current?.idempotencyKey, begun.idempotencyKey);
    // Reading it again -- a retry of the same payment -- must not change it.
    assert.equal(payment.current?.idempotencyKey, begun.idempotencyKey);
  });

  it("gives a genuinely new payment a new key", () => {
    const first = payment.begin(intentWith(async () => ({
      status: "successful", transactionId: "a",
    })));
    const second = payment.begin(intentWith(async () => ({
      status: "successful", transactionId: "b",
    })));
    assert.notEqual(first.idempotencyKey, second.idempotencyKey);
  });

  it("clears the pending payment once it settles, so nothing resubmits it", () => {
    payment.begin(intentWith(async () => ({ status: "failed", transactionId: null })));
    payment.settle({ status: "failed", transactionId: null });
    assert.equal(payment.current, null);
    assert.equal(payment.result?.status, "failed");
  });
});
