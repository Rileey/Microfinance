/**
 * Tier 1 verification, virtual-account provisioning, and the profile the client
 * reads. Covers QA_TEST_SPEC Q-3.4 and the B-6.4 non-disclosure rule.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { maskIdentifier, submitIdentity } from "../src/kyc/identity.ts";
import {
  awaitingAccountNumber, provisioningStatus, requestVirtualAccount,
  runProvisioningWorker,
} from "../src/accounts/provisioning.ts";
import { getProfile, getWallet } from "../src/profile/me.ts";
import { closePool } from "../src/db/pool.ts";
import { FakeIdentityProvider } from "./fakeIdentity.ts";
import { FakeAccountsProvider } from "./fakeProvider.ts";
import { createUser, fundWallet, naira, resetDatabase, withTransaction } from "./helpers.ts";

const CONSENT = {
  purpose: "identity verification for a tier 1 wallet",
  lawfulBasis: "legal obligation (CBN KYC)",
  policyVersion: "2026-01-01",
  requestIp: "127.0.0.1",
};

/** Exactly what the fake registry holds, so this submission matches. */
/**
 * `submitIdentity` owns its transactions, so the user has to be committed
 * before it runs -- in production these are separate requests.
 */
const newUser = (opts: { tier?: number } = {}): Promise<string> =>
  withTransaction((client) => createUser(client, opts));

const MATCHING = {
  kind: "bvn" as const,
  identifier: "22112348901",
  firstName: "Adaeze",
  lastName: "Okonkwo",
  dateOfBirth: "1994-03-17",
};

describe("identity verification (B-6.3, B-6.4)", () => {
  let identity: FakeIdentityProvider;

  before(resetDatabase);
  beforeEach(() => { identity = new FakeIdentityProvider(); });
  after(closePool);

  it("masks an identifier to first three and last four", () => {
    assert.equal(maskIdentifier("22112348901"), "221****8901");
    // Short enough to be useless masked, so none of it is shown.
    assert.equal(maskIdentifier("1234"), "****");
  });

  it("raises a matching user to tier 1 and queues an account", async () => {
    const userId = await newUser({ tier: 0 });
    const result = await submitIdentity(identity, { ...MATCHING, userId }, CONSENT);
    assert.deepEqual(result, { verified: true, tier: 1 });

    await withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT kyc_tier FROM users WHERE id = $1`, [userId]);
      assert.equal(rows[0].kyc_tier, 1);

      const queued = await provisioningStatus(client, userId);
      assert.equal(queued?.state, "pending");
      assert.equal(queued?.accountNumber, null);
    });
  });

  it("accepts a name the registry holds in a different order", async () => {
    const userId = await newUser({ tier: 0 });
    // Case and order differ, and the registry holds a middle name the user did
    // not type: the same person, and rejecting them would be the bug.
    const result = await submitIdentity(identity, {
      ...MATCHING, userId, firstName: "ADAEZE", lastName: "okonkwo",
    }, CONSENT);
    assert.equal(result.tier, 1);
  });

  it("records consent before the lookup, so a failed lookup is still covered",
    async () => {
      identity.failing = true;
      const userId = await newUser({ tier: 0 });
      await assert.rejects(
        () => submitIdentity(identity, { ...MATCHING, userId }, CONSENT),
        (error: Error & { code?: string; cause?: unknown }) => {
          assert.equal(error.code, "IDENTITY_PROVIDER_UNAVAILABLE");
          // The provider's own words stay in the cause, for the log (B-8.5).
          assert.match(String((error.cause as Error).message), /timed out/);
          return true;
        });

      // The consent record and the failed attempt both survive the rejection,
      // which is why submitIdentity owns its transactions.
      await withTransaction(async (client) => {
        const consent = await client.query(
          `SELECT policy_version FROM consent_records WHERE user_id = $1`, [userId]);
        assert.equal(consent.rows.length, 1);
        assert.equal(consent.rows[0].policy_version, CONSENT.policyVersion);

        const attempt = await client.query(
          `SELECT status::text AS status FROM kyc_records WHERE user_id = $1`, [userId]);
        assert.deepEqual(attempt.rows.map((r) => r.status), ["failed"]);
      });
    });

  it("leaks nothing about the record on a mismatch (B-6.4 blocker)", async () => {
    identity.record = {
      found: true, firstName: "Chinedu", lastName: "Balogun",
      dateOfBirth: "1981-11-02", providerRef: "idv-9",
    };

    const userId = await newUser({ tier: 0 });
    await assert.rejects(
      () => submitIdentity(identity, { ...MATCHING, userId }, CONSENT),
      (error: Error & { code?: string; details?: unknown }) => {
        assert.equal(error.code, "KYC_MISMATCH");
        // The whole point: the registry's values appear nowhere in what the
        // caller can see.
        const seen = `${error.message} ${JSON.stringify(error.details ?? {})}`;
        for (const secret of ["Chinedu", "Balogun", "1981", "11-02"]) {
          assert.ok(!seen.includes(secret), `mismatch error leaked ${secret}`);
        }
        return true;
      });

    await withTransaction(async (client) => {
      // Staff can still see which field disagreed, in the database -- and it is
      // still there after the rejection rolled the request back.
      const { rows } = await client.query(
        `SELECT status::text AS status, match_summary, identifier_masked
           FROM kyc_records WHERE user_id = $1`, [userId]);
      assert.equal(rows[0].status, "mismatch");
      assert.deepEqual(rows[0].match_summary, { found: true, name: false, dob: false });
      assert.equal(rows[0].identifier_masked, "221****8901");
      // And the user is still tier 0.
      const user = await client.query(
        `SELECT kyc_tier FROM users WHERE id = $1`, [userId]);
      assert.equal(user.rows[0].kyc_tier, 0);
    });
  });

  it("refuses a second verification", async () => {
    const userId = await newUser({ tier: 1 });
    await assert.rejects(
      () => submitIdentity(identity, { ...MATCHING, userId }, CONSENT),
      /already verified/);
  });

  it("refuses an identifier that is not eleven digits before paying for a lookup",
    async () => {
      const userId = await newUser({ tier: 0 });
      await assert.rejects(
        () => submitIdentity(
          identity, { ...MATCHING, userId, identifier: "2211234" }, CONSENT),
        /eleven digits/);
      assert.equal(identity.lookups.length, 0);
    });
});

describe("virtual account provisioning (B-6.8)", () => {
  let provider: FakeAccountsProvider;

  beforeEach(async () => {
    await resetDatabase();
    provider = new FakeAccountsProvider();
  });
  after(closePool);

  it("creates the account and records the number", async () => {
    const userId = await withTransaction((client) =>
      createUser(client, { tier: 1 }).then(async (id) => {
        await requestVirtualAccount(client, id);
        return id;
      }));

    const reports = await runProvisioningWorker(provider);
    assert.deepEqual(reports.map((r) => r.outcome), ["created"]);

    await withTransaction(async (client) => {
      const status = await provisioningStatus(client, userId);
      assert.equal(status?.state, "succeeded");
      assert.match(status!.accountNumber!, /^\d{10}$/);
    });
  });

  it("asks a second time with the same request id", async () => {
    await withTransaction(async (client) => {
      const id = await createUser(client, { tier: 1 });
      await requestVirtualAccount(client, id);
    });

    provider.provisioningFails = true;
    await runProvisioningWorker(provider);
    provider.provisioningFails = false;
    // Make the retry due now rather than waiting out the back-off.
    await withTransaction((client) => client.query(
      `UPDATE virtual_account_requests SET next_attempt_at = now()`));
    await runProvisioningWorker(provider);

    const ids = new Set(provider.provisionCalls);
    assert.equal(provider.provisionCalls.length, 2);
    // A new id each attempt is how one user ends up with two NUBANs.
    assert.equal(ids.size, 1);
  });

  it("gives up and surfaces to ops rather than retrying forever", async () => {
    await withTransaction(async (client) => {
      const id = await createUser(client, { tier: 1 });
      await requestVirtualAccount(client, id);
    });
    provider.provisioningFails = true;

    let outcome = "";
    for (let attempt = 0; attempt < 10 && outcome !== "exhausted"; attempt += 1) {
      await withTransaction((client) => client.query(
        `UPDATE virtual_account_requests SET next_attempt_at = now()
          WHERE status = 'pending'`));
      const reports = await runProvisioningWorker(provider);
      if (reports.length === 0) break;
      outcome = reports[0]!.outcome;
    }

    assert.equal(outcome, "exhausted");
    await withTransaction(async (client) => {
      const counts = await awaitingAccountNumber(client);
      assert.equal(counts.failed, 1);
      assert.equal(counts.pending, 0);
    });
  });

  it("does not ask for a second account when one already exists", async () => {
    const userId = await withTransaction(async (client) => {
      const id = await createUser(client, { tier: 1 });
      await requestVirtualAccount(client, id);
      return id;
    });
    await runProvisioningWorker(provider);

    // Queue the same user again, as a retried request would.
    await withTransaction((client) => client.query(
      `UPDATE virtual_account_requests
          SET status = 'pending', next_attempt_at = now(), completed_at = NULL
        WHERE user_id = $1`, [userId]));

    const reports = await runProvisioningWorker(provider);
    assert.deepEqual(reports.map((r) => r.outcome), ["already"]);
    assert.equal(provider.provisionCalls.length, 1);
  });
});

describe("profile and wallet (B-6.48, B-6.49)", () => {
  before(resetDatabase);
  after(closePool);

  it("returns limits as data, with the headroom left today", async () => {
    await withTransaction(async (client) => {
      const userId = await createUser(client, { tier: 1 });
      await fundWallet(client, userId, naira(10_000));

      const profile = await getProfile(client, userId);
      assert.equal(profile?.kycTier, 1);
      assert.equal(profile?.limits?.singleLimitKobo, 5_000_000);
      assert.equal(profile?.limits?.dailyRemainingKobo, 5_000_000);
      assert.ok(profile?.nextTierAction);
    });
  });

  it("tells a tier 0 user what to do next instead of failing", async () => {
    await withTransaction(async (client) => {
      const userId = await createUser(client, { tier: 0 });
      const profile = await getProfile(client, userId);
      // No tier 0 row in tier_limits: that is a state, not an error (B-6.48).
      assert.equal(profile?.limits, null);
      assert.ok(profile?.nextTierAction);
    });
  });

  it("computes the balance from entries and reports the account state", async () => {
    await withTransaction(async (client) => {
      const userId = await createUser(client, { tier: 1 });
      let wallet = await getWallet(client, userId);
      assert.equal(wallet.balanceKobo, 0);
      assert.equal(wallet.accountState, "not_requested");

      await fundWallet(client, userId, naira(2_500));
      await requestVirtualAccount(client, userId);

      wallet = await getWallet(client, userId);
      assert.equal(wallet.balanceKobo, 250_000);
      assert.equal(wallet.accountState, "pending");
      assert.equal(wallet.accountNumber, null);
    });
  });
});
