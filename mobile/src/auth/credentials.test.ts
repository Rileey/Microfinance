/** Spec: M-4.3, M-0.7. The same rules the server applies, so no surprises. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { passwordProblem, pinProblem } from "./credentials.ts";

describe("pinProblem", () => {
  it("accepts an ordinary four-digit PIN", () => {
    for (const pin of ["1357", "9042", "2580", "1324"]) {
      assert.equal(pinProblem(pin), null, `expected ${pin} accepted`);
    }
  });

  it("refuses what is not four digits", () => {
    for (const pin of ["", "123", "12345", "12a4", "１２３４"]) {
      assert.ok(pinProblem(pin), `expected ${JSON.stringify(pin)} refused`);
    }
  });

  it("refuses the PINs that get guessed first", () => {
    for (const pin of ["0000", "1111", "9999", "1234", "4321", "0123", "6789"]) {
      assert.ok(pinProblem(pin), `expected ${pin} refused`);
    }
  });
});

describe("passwordProblem", () => {
  it("enforces the server's length floor and nothing it does not", () => {
    assert.ok(passwordProblem("short"));
    assert.equal(passwordProblem("correct horse battery"), null);
    assert.equal(passwordProblem("12345678"), null);
  });
});
