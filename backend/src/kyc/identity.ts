/**
 * Tier 1 verification. Spec: B-6.3, B-6.4, B-6.7, B-8.3, B-2.6; handoff 6.1.
 *
 * **B-6.4 is the item that shapes this file, and it is a [BLOCKER].** On a
 * mismatch: block, route to support, and *do not reveal the record's data*.
 * No name, no date of birth, no partial-match detail. An endpoint that says
 * "the surname matches but the date of birth does not" is an identity-lookup
 * oracle: anyone holding a stolen BVN could use it to learn the owner's
 * details one field at a time.
 *
 * So the comparison happens here, the registry's values never leave this
 * module, and what the caller sees is a verdict.
 *
 * This function owns its transactions rather than taking the caller's, for the
 * same reason `verifyOtp` does: almost every path ends in a throw, and the
 * consent record (B-2.6) and the mismatch evidence (B-6.4) have to survive it. The per-field booleans are
 * written to `kyc_records.match_summary` for staff, who can already see the
 * evidence legitimately.
 */
import type { PoolClient } from "pg";
import { requestVirtualAccount } from "../accounts/provisioning.ts";
import { withTransaction } from "../db/pool.ts";
import { MoneyError } from "../ledger/errors.ts";
import type { IdentityKind, IdentityProvider } from "../providers/identity.ts";

export interface IdentitySubmission {
  readonly userId: string;
  readonly kind: IdentityKind;
  readonly identifier: string;
  readonly firstName: string;
  readonly lastName: string;
  /** ISO date, as the user typed it. */
  readonly dateOfBirth: string;
  /** The HTTP request this came in on, carried onto the provisioning row so
   *  the worker that creates the account names it too (B-8.17). */
  readonly originRequestId?: string | null | undefined;
}

export interface ConsentContext {
  readonly purpose: string;
  readonly lawfulBasis: string;
  readonly policyVersion: string;
  readonly requestIp?: string | undefined;
}

/**
 * B-8.3: shown masked everywhere, admin included. `22112348901` becomes
 * `221****8901` -- first three and last four, enough for staff to confirm they
 * are looking at the right record and not enough to use.
 */
export function maskIdentifier(identifier: string): string {
  const digits = identifier.replace(/\D/g, "");
  if (digits.length < 8) return "*".repeat(digits.length);
  return `${digits.slice(0, 3)}${"*".repeat(digits.length - 7)}${digits.slice(-4)}`;
}

/**
 * Submit a BVN or NIN. On a match the user becomes tier 1. On a mismatch
 * nothing about the record is returned.
 */
export async function submitIdentity(
  provider: IdentityProvider,
  submission: IdentitySubmission,
  consent: ConsentContext,
): Promise<{ verified: true; tier: number }> {
  assertIdentifierShape(submission.kind, submission.identifier);

  const already = await withTransaction((client) => client.query<{ kyc_tier: number }>(
    `SELECT kyc_tier FROM users WHERE id = $1`, [submission.userId]));
  if (!already.rows[0]) throw new Error(`user ${submission.userId} not found`);
  if (already.rows[0].kyc_tier >= 1) {
    throw new MoneyError("KYC_ALREADY_VERIFIED", "this account is already verified", {});
  }

  // B-2.6 / B-6.7: written before the lookup, because the lookup is the
  // processing it authorises. Recorded afterwards, the one case it would fail
  // to cover is the case where something went wrong.
  await withTransaction((client) => client.query(
    `INSERT INTO consent_records
       (user_id, purpose, lawful_basis, policy_version, request_ip)
     VALUES ($1, $2, $3, $4, $5)`,
    [submission.userId, consent.purpose, consent.lawfulBasis,
     consent.policyVersion, consent.requestIp ?? null]));

  let record;
  try {
    record = await provider.lookup(submission.kind, submission.identifier);
  } catch (error) {
    await writeRecord(submission, "failed", null, null);
    // The provider's own text is not repeated: it is written by someone else
    // and can contain anything, including its endpoint and our credentials
    // (B-8.5). It goes to the log as the cause.
    throw new MoneyError("IDENTITY_PROVIDER_UNAVAILABLE",
      "the identity service did not answer; please try again shortly", {},
      { cause: error });
  }

  if (!record.found) {
    await writeRecord(submission, "mismatch", record.providerRef ?? null,
                      { found: false, name: false, dob: false });
    throw mismatch();
  }

  const comparison = compare(submission, record);
  if (!comparison.matched) {
    // The summary goes to the database for staff. The thrown error carries
    // nothing: that is the B-6.4 rule.
    await writeRecord(submission, "mismatch", record.providerRef ?? null,
                      { found: true, ...comparison.fields });
    throw mismatch();
  }

  // Granting the tier and queueing the account are one unit: a user who is
  // tier 1 with no queued request is the B-6.8 stranding this guards against.
  await withTransaction(async (client) => {
    await writeRecord(submission, "verified", record.providerRef ?? null,
                      { found: true, ...comparison.fields }, client);
    await client.query(
      `UPDATE users SET kyc_tier = 1, first_name = $2, last_name = $3, dob = $4
        WHERE id = $1 AND kyc_tier < 1`,
      [submission.userId, submission.firstName, submission.lastName,
       submission.dateOfBirth]);
    // B-6.5 / B-6.8: queued, not called. The tier is already granted, so a
    // partner outage delays the account number without un-verifying the user.
    await requestVirtualAccount(client, submission.userId,
                                submission.originRequestId ?? null);
  });

  return { verified: true, tier: 1 };
}

/**
 * One error and one message for every way verification can fail to match. The
 * client shows the support route; it learns nothing else.
 */
const mismatch = () => new MoneyError("KYC_MISMATCH",
  "we could not verify these details; please contact support", {});

function assertIdentifierShape(kind: IdentityKind, identifier: string): void {
  // Both are eleven digits in Nigeria. Checked here so an obvious typo costs a
  // round trip rather than a billed provider lookup.
  if (!/^\d{11}$/.test(identifier.replace(/\s/g, ""))) {
    throw new MoneyError("KYC_MISMATCH", `a ${kind.toUpperCase()} is eleven digits`, {});
  }
}

/**
 * Names are compared as sets of normalised tokens, not as strings: registries
 * reorder given and family names, hold middle names the user will not type, and
 * differ on hyphens and accents. Requiring both of the user's names to appear
 * in the record is strict enough to catch a wrong person and forgiving enough
 * not to reject the right one over field order.
 */
function compare(
  submission: IdentitySubmission,
  record: { firstName?: string | undefined; lastName?: string | undefined;
            middleName?: string | undefined; dateOfBirth?: string | undefined },
): { matched: boolean; fields: { name: boolean; dob: boolean } } {
  const recordTokens = new Set(
    [record.firstName, record.middleName, record.lastName]
      .flatMap((part) => tokens(part ?? "")));

  const given = tokens(submission.firstName);
  const family = tokens(submission.lastName);
  const name = given.length > 0 && family.length > 0
    && given.every((t) => recordTokens.has(t))
    && family.every((t) => recordTokens.has(t));

  const dob = Boolean(record.dateOfBirth)
    && isoDate(record.dateOfBirth!) === isoDate(submission.dateOfBirth);

  return { matched: name && dob, fields: { name, dob } };
}

function tokens(value: string): string[] {
  return value
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")   // strip accents
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((part) => part.length > 1);                  // drop initials
}

/** Compares the calendar date only; a registry may send a timestamp. */
function isoDate(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? value.trim()
    : parsed.toISOString().slice(0, 10);
}

/**
 * Writes the attempt. In its own transaction by default, because every caller
 * but the success path throws immediately afterwards -- and a row written in
 * the thrower's transaction is a row that rolls back with the rejection, which
 * is exactly how the mismatch evidence staff need came to vanish.
 */
async function writeRecord(
  submission: IdentitySubmission,
  status: "verified" | "mismatch" | "failed",
  providerRef: string | null,
  summary: Record<string, boolean> | null,
  existing?: PoolClient,
): Promise<void> {
  const run = async (client: PoolClient): Promise<void> => {
    await client.query(
    `INSERT INTO kyc_records
       (user_id, type, status, provider, provider_ref, identifier_masked,
        match_summary, verified_at)
     VALUES ($1, $2::kyc_record_type, $3::kyc_record_status, $4, $5, $6, $7::jsonb,
             CASE WHEN $3::kyc_record_status = 'verified' THEN now() END)`,
      [submission.userId, submission.kind, status, "identity", providerRef,
       maskIdentifier(submission.identifier),
       summary ? JSON.stringify(summary) : null]);
  };

  if (existing) await run(existing);
  else await withTransaction(run);
}
