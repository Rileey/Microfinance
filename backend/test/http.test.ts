/**
 * The HTTP layer, driven over a real socket. Spec: B-6.41 to B-6.59, B-4.16,
 * B-8.5; QA_TEST_SPEC Q-3.6.
 *
 * These go through `fetch` rather than calling the handlers, because the things
 * worth testing here are the things only the transport can get wrong: the
 * status code, the single envelope, the headers, and what a body is allowed to
 * contain.
 */
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { createApiServer } from "../src/http/server.ts";
import { createLogger } from "../src/observability/logger.ts";
import { closePool } from "../src/db/pool.ts";
import { FakeAccountsProvider, SECRET } from "./fakeProvider.ts";
import { FakeBillsProvider } from "./fakeBills.ts";
import { FakeTransfersProvider } from "./fakeTransfers.ts";
import { FakeIdentityProvider } from "./fakeIdentity.ts";
import { FakeOtpSender } from "./fakeOtp.ts";
import { resetDatabase, withTransaction } from "./helpers.ts";

process.env.AUTH_TOKEN_SECRET ??= "test-token-secret-at-least-32-chars-long";

const accounts = new FakeAccountsProvider();
const bills = new FakeBillsProvider();
const transfers = new FakeTransfersProvider();
const identity = new FakeIdentityProvider();
const sms = new FakeOtpSender();

let server: Server;
let base = "";

/**
 * Everything the server logged, so D-7.10 and D-7.11 can be asserted on the
 * real sink rather than on a redaction unit test (which test/logger.test.ts
 * already covers). `LOG_LEVEL` has to be set: the process logger is silent
 * under NODE_ENV=test.
 */
const logged: Record<string, unknown>[] = [];
process.env.LOG_LEVEL = "debug";
const recordingLogger = createLogger((line) => {
  logged.push(JSON.parse(line) as Record<string, unknown>);
});
const linesFor = (requestId: string | null): Record<string, unknown>[] =>
  logged.filter((line) => line.request_id === requestId);

/**
 * One signed-in user, shared by the logging tests below. Signing up once per
 * test would spend the per-IP OTP budget (B-6.1: twenty an hour), and every
 * test here comes from 127.0.0.1 -- so the rate limiter, doing its job, would
 * fail tests that have nothing to do with it.
 */
let logUser: Promise<{ userId: string; token: string }> | undefined;
const sharedUser = (): Promise<{ userId: string; token: string }> => {
  logUser ??= signUp("+2348030000021");
  return logUser;
};

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
}

async function call(
  method: string, path: string,
  opts: { body?: unknown; token?: string; key?: string; raw?: string;
          headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {
    "content-type": "application/json", ...opts.headers,
  };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.key) headers["idempotency-key"] = opts.key;

  const payload = opts.raw ?? (opts.body === undefined ? null : JSON.stringify(opts.body));
  const response = await fetch(`${base}${path}`, {
    method, headers, ...(payload === null ? {} : { body: payload }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    headers: response.headers,
  };
}

/** A registered, signed-in user, through the real endpoints. */
async function signUp(phone: string): Promise<{ userId: string; token: string }> {
  const sent = await call("POST", "/auth/otp/send", { body: { phone } });
  assert.equal(sent.status, 202);

  const verified = await call("POST", "/auth/otp/verify",
    { body: { phone, code: sms.last().code } });
  assert.equal(verified.status, 200);

  const registered = await call("POST", "/auth/register", {
    key: randomUUID(),
    body: {
      signupToken: verified.body.signupToken,
      password: "correct horse battery",
      pin: "1357",
      deviceKey: `device-${phone}`,
      deviceName: "Test Phone",
    },
  });
  assert.equal(registered.status, 201);
  return {
    userId: registered.body.userId as string,
    token: registered.body.accessToken as string,
  };
}

describe("the HTTP layer", () => {
  before(async () => {
    await resetDatabase();
    server = createApiServer({
      accounts, bills, transfers, identity, sms,
      privacyPolicyVersion: "2026-01-01",
    }, recordingLogger);
    // Errors are asserted on through the responses; printing them as well
    // just makes a passing run look broken.
    server.on("request", () => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    await closePool();
  });

  it("answers a health check without a token, and says nothing else", async () => {
    const reply = await call("GET", "/health");
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, { status: "ok" });
    // The whole point of the endpoint for a client (MOBILE M-1.9) is that it
    // is reachable before a session exists, so no 401 path may creep in.
    assert.ok(reply.headers.get("x-request-id"));
  });

  it("answers an unknown path with the one envelope", async () => {
    const reply = await call("GET", "/nope");
    assert.equal(reply.status, 404);
    assert.equal((reply.body.error as { code: string }).code, "NOT_FOUND");
    assert.ok(reply.headers.get("x-request-id"));
    // B-6.59: never cached, whatever the response is.
    assert.equal(reply.headers.get("cache-control"), "no-store");
  });

  it("refuses a write without an Idempotency-Key (B-4.16)", async () => {
    const reply = await call("POST", "/auth/register",
      { body: { signupToken: "x", password: "x", pin: "1357", deviceKey: "d" } });
    assert.equal(reply.status, 400);
    assert.equal((reply.body.error as { code: string }).code, "IDEMPOTENCY_KEY_REQUIRED");
  });

  it("refuses an authenticated route with no token, as 401", async () => {
    const reply = await call("GET", "/me");
    assert.equal(reply.status, 401);
    assert.equal((reply.body.error as { code: string }).code, "UNAUTHENTICATED");
  });

  it("refuses a body that is not a JSON object", async () => {
    const reply = await call("POST", "/auth/otp/send", { raw: "[1,2,3]" });
    assert.equal(reply.status, 400);
    assert.equal((reply.body.error as { code: string }).code, "INVALID_JSON");
  });

  it("caps the body size", async () => {
    const reply = await call("POST", "/auth/otp/send",
      { raw: JSON.stringify({ phone: "x".repeat(70_000) }) });
    assert.equal(reply.status, 400);
    assert.equal((reply.body.error as { code: string }).code, "BODY_TOO_LARGE");
  });

  it("signs a user up and serves their profile and wallet", async () => {
    const { userId, token } = await signUp("+2348030000001");

    const me = await call("GET", "/me", { token });
    assert.equal(me.status, 200);
    assert.equal(me.body.userId, userId);
    assert.equal(me.body.kycTier, 0);
    assert.equal(me.body.limits, null);

    const wallet = await call("GET", "/wallet", { token });
    assert.equal(wallet.status, 200);
    assert.equal(wallet.body.balanceKobo, 0);
    assert.equal(wallet.body.accountState, "not_requested");

    const history = await call("GET", "/transactions?limit=5", { token });
    assert.equal(history.status, 200);
    assert.deepEqual(history.body.entries, []);
  });

  it("refuses an unreadable date instead of failing in the database", async () => {
    const { token } = await signUp("+2348030000099");

    // `new Date("garbage")` is an Invalid Date; handing one to Postgres gave
    // a 500 for what is plainly a malformed request.
    for (const query of ["from=garbage", "to=garbage", "from=2026-13-45"]) {
      const answer = await call("GET", `/transactions?${query}`, { token });
      assert.equal(answer.status, 400, query);
      assert.equal((answer.body.error as { code: string }).code, "INVALID_DATE", query);
    }

    // An empty value is "not asked for", not "asked for nonsense".
    const empty = await call("GET", "/transactions?from=", { token });
    assert.equal(empty.status, 200);

    const good = await call("GET", "/transactions?from=2026-01-01T00:00:00Z", { token });
    assert.equal(good.status, 200);
  });

  it("never returns the OTP code in a response", async () => {
    const sent = await call("POST", "/auth/otp/send",
      { body: { phone: "+2348030000002" } });
    // The sender has it; the HTTP reply must not, whatever the sender's
    // revealsCode flag says.
    assert.ok(sms.last().code);
    assert.ok(!("code" in sent.body), "the OTP code was in the HTTP response");
  });

  it("verifies identity and then refuses a second attempt with 409", async () => {
    const { token } = await signUp("+2348030000003");

    const submitted = await call("POST", "/kyc/bvn", {
      token, key: randomUUID(),
      body: {
        kind: "bvn", identifier: "22112348901",
        firstName: "Adaeze", lastName: "Okonkwo", dateOfBirth: "1994-03-17",
      },
    });
    assert.equal(submitted.status, 200);
    assert.deepEqual(submitted.body, { verified: true, tier: 1 });

    const again = await call("POST", "/kyc/bvn", {
      token, key: randomUUID(),
      body: {
        kind: "bvn", identifier: "22112348901",
        firstName: "Adaeze", lastName: "Okonkwo", dateOfBirth: "1994-03-17",
      },
    });
    assert.equal(again.status, 409);
    assert.equal((again.body.error as { code: string }).code, "KYC_ALREADY_VERIFIED");

    // The account number is queued, not promised.
    const wallet = await call("GET", "/wallet", { token });
    assert.equal(wallet.body.accountState, "pending");
  });

  it("maps a money rule to 422, not 400", async () => {
    const { token } = await signUp("+2348030000004");
    await withTransaction((client) => client.query(
      `UPDATE users SET kyc_tier = 1 WHERE phone = $1`, ["+2348030000004"]));

    const reply = await call("POST", "/bills/purchase", {
      token, key: randomUUID(),
      body: {
        service: "airtime", biller: "mtn", customerRef: "08030000004",
        amountKobo: 50_000, pin: "1357",
      },
    });
    assert.equal(reply.status, 422);
    assert.equal((reply.body.error as { code: string }).code, "INSUFFICIENT_BALANCE");
  });

  it("refuses a wallet debit with the wrong PIN, and says how many are left",
    async () => {
      const { token } = await signUp("+2348030000005");
      const reply = await call("POST", "/bills/purchase", {
        token, key: randomUUID(),
        body: {
          service: "airtime", biller: "mtn", customerRef: "08030000005",
          amountKobo: 50_000, pin: "9999",
        },
      });
      assert.equal(reply.status, 401);
      const error = reply.body.error as {
        code: string; details: { attempts_remaining?: number };
      };
      assert.equal(error.code, "PIN_INVALID");
      // B-6.60: the client's countdown needs the number, so it has to be there.
      assert.equal(typeof error.details.attempts_remaining, "number");
    });

  it("rejects a missing field before touching the database", async () => {
    const { token } = await signUp("+2348030000006");
    const reply = await call("POST", "/transfers/name-enquiry",
      { token, body: { bankCode: "000013" } });
    assert.equal(reply.status, 400);
    assert.equal((reply.body.error as { code: string }).code, "FIELD_REQUIRED");
  });

  it("rejects an amount that is not whole kobo", async () => {
    const { token } = await signUp("+2348030000007");
    const reply = await call("POST", "/bills/purchase", {
      token, key: randomUUID(),
      body: {
        service: "airtime", biller: "mtn", customerRef: "08030000007",
        amountKobo: 100.5, pin: "1357",
      },
    });
    assert.equal(reply.status, 400);
    assert.equal((reply.body.error as { code: string }).code, "INVALID_AMOUNT");
  });

  it("verifies a webhook over the bytes as sent, and says nothing more",
    async () => {
      const raw = JSON.stringify({
        event_id: `evt-${randomUUID()}`, account_number: "9000000001",
        amount_kobo: 250_000, reference: "REF-1",
        occurred_at: new Date().toISOString(),
      });
      const signature = createHmac("sha256", SECRET).update(raw, "utf8").digest("hex");

      const accepted = await call("POST", "/webhooks/baas", {
        raw, headers: { "x-provider-signature": signature },
      });
      assert.equal(accepted.status, 202);

      // Same body, a signature that does not cover it.
      const rejected = await call("POST", "/webhooks/baas", {
        raw, headers: { "x-provider-signature": "deadbeef" },
      });
      assert.equal(rejected.status, 401);
      assert.equal(rejected.body.outcome, "rejected");
    });

  it("keeps a provider's secret out of both the response and the log (B-8.5, D-7.10)",
    async () => {
      // Both sinks in one test: the same throw has to be absent from what the
      // client reads and scrubbed in what the operator reads, and splitting
      // that into two tests meant stubbing the same provider twice.
      const { token } = await signUp("+2348030000008");
      // A provider that throws something with a secret in it.
      identity.failing = false;
      const original = identity.lookup.bind(identity);
      identity.lookup = async () => {
        throw new Error("postgres://user:hunter2@db.internal:5432/wallet");
      };
      try {
        const reply = await call("POST", "/kyc/bvn", {
          token, key: randomUUID(),
          body: {
            kind: "bvn", identifier: "22112348901",
            firstName: "Adaeze", lastName: "Okonkwo", dateOfBirth: "1994-03-17",
          },
        });
        // submitIdentity wraps a provider throw, so this is the 503 path --
        // and the wrapped message is the thing that must not travel.
        const serialised = JSON.stringify(reply.body);
        assert.ok(!serialised.includes("hunter2"), "a secret crossed the boundary");
        assert.ok(!serialised.includes("db.internal"));

        // D-7.10: the cause *is* logged -- that is what the B-8.5 channel is
        // for -- with the credential taken out of it, and the BVN that was in
        // the request body nowhere at all.
        const written = JSON.stringify(linesFor(reply.headers.get("x-request-id")));
        assert.ok(!written.includes("hunter2"), `a secret was logged: ${written}`);
        assert.ok(!written.includes("22112348901"), "a BVN was logged");
      } finally {
        identity.lookup = original;
      }
    });
  // ---- the access log: B-8.17, D-7.9, D-7.10, D-7.11 --------------------

  it("logs one access line per request, with the id the caller was given",
    async () => {
      const reply = await call("GET", "/nope");
      const id = reply.headers.get("x-request-id");

      const access = linesFor(id).filter((line) => line.event === "http.request");
      assert.equal(access.length, 1, "expected exactly one access line");
      assert.equal(access[0]!.method, "GET");
      assert.equal(access[0]!.path, "/nope");
      assert.equal(access[0]!.status, 404);
      assert.equal(access[0]!.error_code, "NOT_FOUND");
      assert.equal(typeof access[0]!.duration_ms, "number");
    });

  it("names the authenticated user on the access line, for a money journey",
    async () => {
      const { token, userId } = await sharedUser();
      const reply = await call("GET", "/wallet", { token });

      const access = linesFor(reply.headers.get("x-request-id"))
        .find((line) => line.event === "http.request");
      assert.equal(access?.user_id, userId);
      assert.equal(access?.status, 200);
    });

  it("D-7.11: the access log captures no body and no query string",
    async () => {
      const { token } = await sharedUser();
      // A PIN and a BVN in the body, and an identity field in the query
      // string, which is the thing ADMIN A-1.8 bans and D-7.11 repeats.
      const reply = await call("POST", "/transfers", {
        token, key: randomUUID(),
        body: {
          bankCode: "058", accountNumber: "0123456789",
          amountKobo: 50_000, enquiryId: "none", pin: "1357",
          narration: "bvn 22112348901",
        },
      });
      // It fails (no name enquiry); what it logged is the point.
      assert.ok(reply.status >= 400);

      const id = reply.headers.get("x-request-id");
      const written = JSON.stringify(linesFor(id));
      assert.ok(!written.includes("1357"), `a PIN was logged: ${written}`);
      assert.ok(!written.includes("22112348901"), `a BVN was logged: ${written}`);
      assert.ok(!written.includes("0123456789"), `an account number was logged: ${written}`);
      assert.ok(!written.includes("narration"));

      const search = await call("GET", "/transactions?phone=%2B2348030000021", { token });
      const lines = linesFor(search.headers.get("x-request-id"));
      const paths = lines.map((line) => line.path);
      assert.deepEqual(paths.filter(Boolean), ["/transactions"]);
      assert.ok(!JSON.stringify(lines).includes("2348030000021"));
    });
});
