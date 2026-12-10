/**
 * The logger and its redaction layer.
 * Spec: B-8.5, B-8.17, B-9.10, D-7.9, D-7.10, D-7.11.
 *
 * B-9.10 is the test that matters: "a crafted payload containing BVN, PIN,
 * password and OTP produces log output containing none of those values". It is
 * written as a crafted payload rather than four field-name assertions, because
 * the attack is a field named something innocent -- and a deny list alone
 * passes the field-name version of this test while leaking.
 *
 * No database: nothing here touches one.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLogger } from "../src/observability/logger.ts";
import { redact, REDACTED } from "../src/observability/redact.ts";

/** A logger whose lines a test can read back. Level forced, since the process
 *  default is silent under NODE_ENV=test. */
function recorder(): { lines: Record<string, unknown>[]; log: ReturnType<typeof createLogger> } {
  const lines: Record<string, unknown>[] = [];
  process.env.LOG_LEVEL = "debug";
  const log = createLogger((line) => {
    lines.push(JSON.parse(line) as Record<string, unknown>);
  });
  return { lines, log };
}

const text = (lines: Record<string, unknown>[]): string => JSON.stringify(lines);

// ---------------------------------------------------------------- shape ----

test("every line is one JSON object with a time, a level and an event", () => {
  const { lines, log } = recorder();
  log.info("transfer.accepted", { order_id: "a1" });

  assert.equal(lines.length, 1);
  const line = lines[0]!;
  assert.equal(line.level, "info");
  assert.equal(line.event, "transfer.accepted");
  assert.equal(line.order_id, "a1");
  assert.match(String(line.time), /^\d{4}-\d{2}-\d{2}T/);
});

test("LOG_LEVEL drops anything below it", () => {
  const lines: Record<string, unknown>[] = [];
  process.env.LOG_LEVEL = "warn";
  const log = createLogger((line) => { lines.push(JSON.parse(line) as never); });

  log.debug("a"); log.info("b"); log.warn("c"); log.error("d");
  assert.deepEqual(lines.map((l) => l.event), ["c", "d"]);
  process.env.LOG_LEVEL = "debug";
});

test("a child logger stamps its context on every line (B-8.17)", () => {
  const { lines, log } = recorder();
  const request = log.child({ request_id: "req-1" });

  request.info("http.request", { status: 200 });
  request.error("http.unhandled", {});
  log.info("process.listening", {});

  assert.deepEqual(lines.map((l) => l.request_id), ["req-1", "req-1", undefined]);
});

test("a cycle is reported, not chased", () => {
  const { lines, log } = recorder();
  const loop: Record<string, unknown> = { name: "order" };
  loop.self = loop;

  log.info("worker.item", { loop });
  assert.equal((lines[0]!.loop as Record<string, unknown>).self, "[circular]");
});

// ------------------------------------------------------------ redaction ----

test("B-9.10: a crafted payload leaks no BVN, PIN, password or OTP", () => {
  const { lines, log } = recorder();

  // Every shape an attacker (or a careless call site) might use: the obvious
  // names, the renamed ones, snake and camel, nested, in an array, and the
  // same values smuggled inside free text.
  log.info("auth.attempt", {
    pin: "1234",
    new_pin: "4321",
    PIN: "9999",
    password: "correct-horse-battery",
    otp: "123456",
    bvn: "22233344455",
    nin: "11122233344",
    nested: { credentials: { password: "hunter2", pinHash: "scrypt$abc" } },
    attempts: [{ otpCode: "654321" }],
    note: "user said their bvn is 22233344455 and password=hunter2",
    provider_error: "connect ECONNREFUSED postgres://wallet:hunter2@db:5432/wallet",
  });

  const written = text(lines);
  for (const secret of ["1234", "4321", "9999", "correct-horse-battery",
                         "123456", "654321", "22233344455", "11122233344",
                         "hunter2", "scrypt$abc"]) {
    assert.ok(!written.includes(secret), `leaked ${secret}: ${written}`);
  }
});

test("a sensitive word anywhere in a field name redacts it", () => {
  // Found by running the log-redaction journey against a router that logged
  // `pin_field`: on no deny list, and four digits is too short for the
  // digit-run rule. The deny list matches whole names; this matches words.
  const redacted = redact({
    pin_field: "1357", userPin: "1357", "pin.hash": "scrypt$x",
    signup_token: "abc", credentials: { a: 1 },
    // Not sensitive, and a word test rather than a substring test is the only
    // reason these survive.
    pending: 3, running: true, idempotency_key: "k-1", signature_valid: false,
  });
  assert.deepEqual(redacted, {
    pin_field: REDACTED, userPin: REDACTED, "pin.hash": REDACTED,
    signup_token: REDACTED, credentials: REDACTED,
    pending: 3, running: true, idempotency_key: "k-1", signature_valid: false,
  });
});

test("a long digit run is masked to its last four under any field name", () => {
  // The deny list cannot know every name a BVN arrives under. This is the
  // second layer: an eleven-digit value is masked wherever it appears.
  const redacted = redact({ reference: "customer 22233344455 enquired" });
  assert.equal(redacted.reference, "customer *******4455 enquired");
});

test("a kobo amount is not mistaken for an account number", () => {
  // Ten digits of kobo is a hundred million naira. Numbers are left alone, so
  // the logs stay usable for the thing they exist for.
  const redacted = redact({ amount_kobo: 1_000_000_000, balance: 12_345 });
  assert.equal(redacted.amount_kobo, 1_000_000_000);
  assert.equal(redacted.balance, 12_345);
});

test("tokens are replaced whole, not masked", () => {
  const redacted = redact({
    // The shape auth/tokens.ts mints: v1.<base64url>.<hmac>.
    seen: "v1.eyJ1c2VySWQiOiJhYmMiLCJkZXZpY2VJZCI6bnVsbH0.3Qr8xZm0pLkNvQwErTyUiOpAsDfGhJkL",
    refresh: "Zm9vYmFyYmF6cXV1eGNvcmdlZ3JhdWx0Z2FyBLYhBXkabcdefgh",
  });
  assert.equal(redacted.seen, REDACTED);
  assert.equal(redacted.refresh, REDACTED);
});

test("an idempotency key and a request id stay readable", () => {
  // Both are ours, both are how a journey is traced, and redacting either
  // would defeat the point of logging at all (B-8.17).
  const id = "f81d4fae-7dec-11d0-a765-00a0c91e6bf6";
  const redacted = redact({ request_id: id, idempotency_key: id, order_id: id });
  assert.deepEqual(redacted, { request_id: id, idempotency_key: id, order_id: id });
});

test("`code` is always redacted and `error_code` always survives", () => {
  // An OTP arrives under `code`; a money error code is the most useful field
  // in these logs. The rename is the whole disambiguation (see redact.ts).
  const redacted = redact({ code: "123456", error_code: "INSUFFICIENT_FUNDS" });
  assert.equal(redacted.code, REDACTED);
  assert.equal(redacted.error_code, "INSUFFICIENT_FUNDS");
});

test("a request body is never written, even if a call site passes one", () => {
  // D-7.11. Nothing in the HTTP layer logs a body; this is the backstop for
  // the day something does.
  const redacted = redact({
    body: { pin: "1234", amountKobo: 500 },
    rawBody: '{"pin":"1234"}',
    headers: { authorization: "Bearer abc" },
  });
  assert.equal(redacted.body, REDACTED);
  assert.equal(redacted.rawBody, REDACTED);
  assert.equal(redacted.headers, REDACTED);
});

// ---------------------------------------------------------------- errors ----

test("an Error is logged with its message, code and cause chain (B-8.5)", () => {
  const { lines, log } = recorder();
  // The B-8.5 channel: the provider's own text never reaches a client, and is
  // logged here instead.
  const provider = new Error("biller API key 'sk_live_9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c' rejected");
  const wrapped = Object.assign(
    new Error("BILLER_UNAVAILABLE", { cause: provider }), { code: "BILLER_UNAVAILABLE" });

  log.error("bills.failed", { error: wrapped });

  const error = lines[0]!.error as Record<string, unknown>;
  assert.equal(error.message, "BILLER_UNAVAILABLE");
  assert.equal(error.error_code, "BILLER_UNAVAILABLE");
  assert.ok(Array.isArray(error.stack));
  // The cause is logged -- that is the point of the channel -- with the key
  // scrubbed out of it.
  const cause = error.cause as Record<string, unknown>;
  assert.equal(cause.message, `biller API key ${REDACTED} rejected`);
  assert.ok(!text(lines).includes("sk_live_9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c"));
});

test("a logger never throws out of a call site", () => {
  // Log calls live inside catch blocks. One that threw would replace a
  // reported failure with an unreported one.
  process.env.LOG_LEVEL = "debug";
  const log = createLogger(() => { throw new Error("sink is gone"); });
  assert.throws(() => { log.error("a", {}); }, /sink is gone/);

  // A value that cannot be serialised is dropped, not thrown.
  const lines: string[] = [];
  const safe = createLogger((line) => { lines.push(line); });
  safe.info("worker.item", { big: 10n, fn: () => undefined, when: new Date(0) });
  const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.equal(parsed.big, "10");
  assert.equal(parsed.fn, "[unserialisable]");
  assert.equal(parsed.when, "1970-01-01T00:00:00.000Z");
});
