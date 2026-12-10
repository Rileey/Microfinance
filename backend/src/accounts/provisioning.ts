/**
 * Creating each user's virtual account. Spec: B-6.5, B-6.8, B-4.6; handoff 6.1,
 * 6.2.
 *
 * B-6.8 is the whole reason this is a job and not a call inside the KYC
 * request: account creation at the partner can fail *after* identity
 * verification has succeeded, and a user must never be left as "tier 1 with no
 * account number" -- verified, shown a wallet, with no way for anyone to pay
 * into it.
 *
 * So verification queues a request with a visible state and this retries it.
 * The tier does not depend on it, and the app can say "your account number is
 * on its way" instead of reaching a dead end.
 */
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { withTransaction } from "../db/pool.ts";
import type { AccountsProvider } from "../providers/types.ts";

/** Longer than the money back-offs: nothing is in flight and nobody is out of
 *  pocket, so patience costs less than hammering a struggling partner. */
const BACKOFF_MINUTES = [1, 5, 15, 60, 240] as const;
const MAX_ATTEMPTS = BACKOFF_MINUTES.length;

type ProvisioningState = "pending" | "succeeded" | "failed";

export interface ProvisioningStatus {
  readonly state: ProvisioningState;
  readonly accountNumber: string | null;
  readonly bankName: string | null;
  readonly attempts: number;
  readonly lastError: string | null;
}

/** Queue the request. Idempotent: a second call adds no second row. */
export async function requestVirtualAccount(
  client: PoolClient, userId: string, originRequestId?: string | null,
): Promise<void> {
  await client.query(
    `INSERT INTO virtual_account_requests (user_id, request_id, origin_request_id)
     VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING`,
    [userId, `VA-${randomUUID()}`, originRequestId ?? null]);
}

export async function provisioningStatus(
  client: PoolClient, userId: string,
): Promise<ProvisioningStatus | null> {
  const { rows } = await client.query<{
    status: ProvisioningState; attempts: number; last_error: string | null;
    account_number: string | null; bank_name: string | null;
  }>(`SELECT r.status::text AS status, r.attempts, r.last_error,
             v.account_number, v.bank_name
        FROM virtual_account_requests r
        LEFT JOIN virtual_accounts v
          ON v.user_id = r.user_id AND v.status = 'active'
       WHERE r.user_id = $1`, [userId]);

  const row = rows[0];
  if (!row) return null;
  return {
    state: row.status,
    accountNumber: row.account_number,
    bankName: row.bank_name,
    attempts: row.attempts,
    lastError: row.last_error,
  };
}

export interface ProvisioningReport {
  readonly userId: string;
  readonly outcome: "created" | "retry" | "exhausted" | "already";
  readonly reason?: string | undefined;
}

/**
 * Work the queue once; a scheduler calls it repeatedly.
 *
 * `exhausted` means the partner would not create an account across the whole
 * back-off. The request is marked failed and surfaces to ops rather than
 * retrying forever: a user waiting on an account number needs a human, and a
 * row retried every minute for a week tells nobody anything.
 */
export async function runProvisioningWorker(
  provider: AccountsProvider, limit = 20,
): Promise<ProvisioningReport[]> {
  const reports: ProvisioningReport[] = [];

  for (let i = 0; i < limit; i += 1) {
    const claimed = await withTransaction((client) => claimDue(client));
    if (!claimed) break;

    if (claimed.attempts >= MAX_ATTEMPTS) {
      await withTransaction((client) => client.query(
        `UPDATE virtual_account_requests
            SET status = 'failed', completed_at = now(),
                last_error = COALESCE(last_error, '')
                  || ' | gave up after ' || attempts || ' attempts (B-6.8)'
          WHERE user_id = $1`, [claimed.userId]));
      reports.push({
        userId: claimed.userId, outcome: "exhausted",
        reason: "partner would not create an account; ops decision needed",
      });
      continue;
    }

    // An account already exists: a previous attempt succeeded and its reply was
    // lost. Recording success beats asking the partner for a second NUBAN.
    const existing = await withTransaction((client) => client.query(
      `SELECT 1 FROM virtual_accounts WHERE user_id = $1 AND status = 'active'`,
      [claimed.userId]));
    if (existing.rows.length > 0) {
      await withTransaction((client) => markSucceeded(client, claimed.userId));
      reports.push({ userId: claimed.userId, outcome: "already" });
      continue;
    }

    try {
      // The same request_id every attempt, so a partner that deduplicates
      // returns the account it already made rather than making another.
      const account = await provider.createVirtualAccount(
        claimed.requestId, claimed.customer);

      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO virtual_accounts
             (user_id, provider, account_number, bank_name, account_name,
              provider_account_id)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (account_number) DO NOTHING`,
          [claimed.userId, provider.name, account.accountNumber,
           account.bankName, account.accountName,
           account.providerAccountId ?? null]);
        await markSucceeded(client, claimed.userId);
      });

      reports.push({ userId: claimed.userId, outcome: "created" });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await withTransaction((client) => client.query(
        `UPDATE virtual_account_requests
            SET attempts = attempts + 1, last_error = $2,
                next_attempt_at = now() + ($3 || ' minutes')::interval
          WHERE user_id = $1`,
        [claimed.userId, reason,
         BACKOFF_MINUTES[Math.min(claimed.attempts, BACKOFF_MINUTES.length - 1)]]));
      reports.push({ userId: claimed.userId, outcome: "retry", reason });
    }
  }

  return reports;
}

interface Claimed {
  userId: string;
  requestId: string;
  attempts: number;
  customer: {
    userId: string; firstName: string; lastName: string;
    phone: string; dateOfBirth: string | null;
  };
}

async function claimDue(client: PoolClient): Promise<Claimed | null> {
  const { rows } = await client.query<{
    user_id: string; request_id: string; attempts: number;
    first_name: string | null; last_name: string | null; phone: string;
    dob: string | null;
  }>(`SELECT r.user_id, r.request_id, r.attempts,
             u.first_name, u.last_name, u.phone, u.dob::text AS dob
        FROM virtual_account_requests r
        JOIN users u ON u.id = r.user_id
       WHERE r.status = 'pending' AND r.next_attempt_at <= now()
       ORDER BY r.next_attempt_at
       FOR UPDATE OF r SKIP LOCKED
       LIMIT 1`);

  const row = rows[0];
  if (!row) return null;
  return {
    userId: row.user_id,
    requestId: row.request_id,
    attempts: row.attempts,
    customer: {
      userId: row.user_id,
      firstName: row.first_name ?? "",
      lastName: row.last_name ?? "",
      phone: row.phone,
      dateOfBirth: row.dob,
    },
  };
}

async function markSucceeded(client: PoolClient, userId: string): Promise<void> {
  await client.query(
    `UPDATE virtual_account_requests
        SET status = 'succeeded', completed_at = now(), last_error = NULL
      WHERE user_id = $1`, [userId]);
}

/** Verified users still without an account number. For the D-7.8 alert. */
export async function awaitingAccountNumber(client: PoolClient): Promise<{
  pending: number; failed: number; oldestPendingAt: Date | null;
}> {
  const { rows } = await client.query<{
    pending: string; failed: string; oldest: Date | null;
  }>(`SELECT COUNT(*) FILTER (WHERE status = 'pending')::text AS pending,
             COUNT(*) FILTER (WHERE status = 'failed')::text AS failed,
             MIN(created_at) FILTER (WHERE status <> 'succeeded') AS oldest
        FROM virtual_account_requests`);
  const row = rows[0]!;
  return {
    pending: Number(row.pending), failed: Number(row.failed),
    oldestPendingAt: row.oldest,
  };
}
