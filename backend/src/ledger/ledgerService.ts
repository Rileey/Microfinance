/**
 * The posting engine. Every movement of money in this product goes through
 * `postTransaction`.
 *
 * Spec: BACKEND_DEV_SPEC.md §4.4-§4.5 (B-4.12 .. B-4.18), handoff 5.
 * Architecture: this is the service layer -- it owns the reusable "how"
 * (locking, limit checks, entry pairs, cached balance). Actions own the
 * "why/when" and call in. See skills-main/code-structure.
 */
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { koboFromDb, type Kobo } from "../money/kobo.ts";
import { MoneyError } from "./errors.ts";
import { assertFreshVerification, type PinVerification } from "../auth/credentials.ts";
import { assertWithinDeviceCap } from "../auth/devices.ts";
import {
  assertWithinBalanceCap, assertWithinDebitLimits, debitedToday, loadTierLimits,
} from "./limits.ts";
import { POSTING_RULES, type AccountRef, type PostingRuleName } from "./postingRules.ts";

export interface PostingParams {
  readonly rule: PostingRuleName;
  /**
   * Required whenever the rule touches a user wallet. Optional fields here
   * accept an explicit `undefined` so a caller can pass a conditional without
   * building the object twice (tsconfig sets exactOptionalPropertyTypes).
   */
  readonly userId?: string | undefined;
  readonly amountKobo: Kobo;
  readonly feeKobo?: Kobo | undefined;
  readonly type: string;
  readonly reference?: string | undefined;
  readonly idempotencyKey: string;
  readonly provider?: string | undefined;
  readonly providerRef?: string | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
  readonly status?: "pending" | "successful" | "failed" | undefined;
  /**
   * Limits are enforced by default, structurally, so a new caller cannot
   * forget (B-2.2 is a blocker). A waiver is deliberate, named and recorded on
   * the transaction's metadata -- used by an approved admin reversal, which has
   * already passed two-person control (handoff 6.5).
   */
  readonly limitPolicy?: { readonly waive: string } | undefined;
  /**
   * B-7.3: the PIN authorises every debit, verified server-side, with no
   * "entered recently" grace window. Required whenever the rule debits a user
   * wallet, and only obtainable from `verifyPin` -- so a new money path cannot
   * post a debit without one.
   */
  readonly pinVerification?: PinVerification | undefined;
  /**
   * For a debit no user is present for: an approved admin reversal (B-6.38), or
   * a worker correcting its own earlier posting. Named and recorded, like
   * `limitPolicy`, because an unnamed exemption is how the PIN requirement
   * quietly stops applying.
   */
  readonly pinPolicy?: { readonly waive: string } | undefined;
  /**
   * The device this debit is being made from, when it does not come with a
   * PIN verification -- a cooling-off dispatch, half an hour after the user
   * left. Supplying it can only add a check (the new-device cap), never remove
   * one, so it is safe beside a `pinPolicy` waiver. A debit that carries a
   * `pinVerification` takes the device from inside it instead, where it cannot
   * be swapped for a friendlier one.
   */
  readonly deviceId?: string | null | undefined;
  /** Attach the posting to an existing transaction row instead of creating one. */
  readonly existingTransactionId?: string | undefined;
}

export interface PostingResult {
  readonly transactionId: string;
  readonly reference: string;
  readonly status: "pending" | "successful" | "failed";
  readonly walletBalanceKobo: Kobo | null;
  readonly replayed: boolean;
}

/** ---------------------------------------------------------------- accounts */

/** Resolve a rule side to a concrete ledger account id. */
async function resolveAccount(
  client: PoolClient, ref: AccountRef, userId: string | undefined,
): Promise<string> {
  if (ref === "user_wallet") {
    if (!userId) throw new Error(`posting rule needs a userId for its user_wallet side`);
    return ensureWalletAccount(client, userId);
  }
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM ledger_accounts
      WHERE owner_type = 'system' AND code = $1 AND currency = 'NGN'`, [ref]);
  const id = rows[0]?.id;
  if (!id) throw new Error(`system ledger account '${ref}' is missing; run migration 002`);
  return id;
}

/** Each user wallet is a ledger account too (handoff 5.2). */
export async function ensureWalletAccount(client: PoolClient, userId: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO ledger_accounts (owner_type, owner_id, code, currency, normal_side)
     VALUES ('user', $1, 'wallet', 'NGN', 'credit')
     ON CONFLICT (owner_type, COALESCE(owner_id, '00000000-0000-0000-0000-000000000000'::uuid), code, currency)
     DO UPDATE SET owner_id = EXCLUDED.owner_id
     RETURNING id`, [userId]);
  const id = rows[0]?.id;
  if (!id) throw new Error(`could not resolve wallet account for user ${userId}`);
  return id;
}

/** ---------------------------------------------------------------- balances */

/**
 * Balance computed from the entries -- the truth (B-4.18). Signed in the
 * account's normal direction, so a wallet reads positive when we owe the user.
 */
export async function computeBalance(client: PoolClient, accountId: string): Promise<Kobo> {
  const { rows } = await client.query<{ balance: string }>(
    `SELECT COALESCE(SUM(
              CASE WHEN e.direction::text = a.normal_side::text
                   THEN e.amount_kobo ELSE -e.amount_kobo END), 0)::text AS balance
       FROM ledger_accounts a
       LEFT JOIN ledger_entries e ON e.ledger_account_id = a.id
      WHERE a.id = $1
      GROUP BY a.id`, [accountId]);
  return koboFromDb(rows[0]?.balance ?? "0");
}

/** The fast read (B-4.18). Kept in step inside the posting transaction. */
export async function readCachedBalance(client: PoolClient, accountId: string): Promise<Kobo> {
  const { rows } = await client.query<{ cached_balance_kobo: string }>(
    `SELECT cached_balance_kobo FROM ledger_accounts WHERE id = $1`, [accountId]);
  return koboFromDb(rows[0]?.cached_balance_kobo ?? "0");
}

/**
 * B-4.15: lock the wallet row before reading its balance, so two concurrent
 * debits cannot both see the same funds. This is the row lock the concurrency
 * test in handoff 10.1 exists to prove.
 */
async function lockAccount(client: PoolClient, accountId: string): Promise<Kobo> {
  const { rows } = await client.query<{ cached_balance_kobo: string }>(
    `SELECT cached_balance_kobo FROM ledger_accounts WHERE id = $1 FOR UPDATE`, [accountId]);
  if (!rows[0]) throw new Error(`ledger account ${accountId} not found`);
  return koboFromDb(rows[0].cached_balance_kobo);
}

/** ------------------------------------------------------------ idempotency */

const hashRequest = (params: PostingParams): string =>
  createHash("sha256").update(JSON.stringify({
    rule: params.rule, userId: params.userId ?? null, amountKobo: params.amountKobo,
    type: params.type,
  })).digest("hex");

/**
 * B-4.16: a repeated key returns the first result and posts nothing new. A
 * repeated key with a *different* body is a client bug and is rejected rather
 * than silently served the old response.
 */
async function replay(
  client: PoolClient, scope: string, params: PostingParams,
): Promise<PostingResult | undefined> {
  const { rows } = await client.query<{ request_hash: string; response: PostingResult }>(
    `SELECT request_hash, response FROM idempotency_records
      WHERE scope = $1 AND idempotency_key = $2`, [scope, params.idempotencyKey]);
  const record = rows[0];
  if (!record) return undefined;
  if (record.request_hash !== hashRequest(params)) {
    throw new MoneyError("IDEMPOTENCY_KEY_REUSED",
      "this Idempotency-Key was already used for a different request",
      { idempotency_key: params.idempotencyKey });
  }
  return { ...record.response, replayed: true };
}

/** --------------------------------------------------------------- the engine */

export async function postTransaction(
  client: PoolClient, params: PostingParams,
): Promise<PostingResult> {
  const rule = POSTING_RULES[params.rule];
  if (!rule) throw new Error(`unknown posting rule '${params.rule}'`);

  const scope = params.userId ?? "system";
  const existing = await replay(client, scope, params);
  if (existing) return existing;

  if (params.amountKobo <= 0) {
    throw new RangeError(`posting amount must be positive, got ${params.amountKobo}`);
  }
  if ((rule.debitsUserWallet || rule.creditsUserWallet) && !params.userId) {
    throw new Error(`rule '${params.rule}' touches a user wallet but no userId was given`);
  }

  // B-7.3, enforced here rather than in each action, for the same reason the
  // tier limits are: this is the one place every debit passes through.
  if (rule.debitsUserWallet && !params.pinPolicy) {
    if (!params.pinVerification) {
      throw new MoneyError("PIN_REQUIRED",
        `rule '${params.rule}' debits a wallet and needs a verified PIN (B-7.3)`, {});
    }
    assertFreshVerification(params.pinVerification, params.userId!);
  }

  // Resolve both sides first; creating the wallet account is idempotent.
  const debitAccountId  = await resolveAccount(client, rule.debit,  params.userId);
  const creditAccountId = await resolveAccount(client, rule.credit, params.userId);

  // B-4.15: lock in a stable order so two postings can never deadlock.
  const [firstLock, secondLock] = [debitAccountId, creditAccountId].sort();
  await lockAccount(client, firstLock!);
  if (secondLock !== firstLock) await lockAccount(client, secondLock!);

  const walletAccountId = rule.debitsUserWallet ? debitAccountId
                        : rule.creditsUserWallet ? creditAccountId : null;

  // ---- policy checks, before anything is written ------------------------
  if (walletAccountId && params.userId) {
    const status = await readUserStatus(client, params.userId);
    // handoff 7.4: the freeze button stops all debits instantly. Checked inside
    // the locking transaction so a concurrent freeze cannot be raced (B-6.35).
    if (rule.debitsUserWallet && status.status === "frozen") {
      throw new MoneyError("ACCOUNT_FROZEN", "account is frozen; debits are blocked", {});
    }

    const balanceBefore = await readCachedBalance(client, walletAccountId);

    if (rule.debitsUserWallet) {
      // B-7.5, checked here with the other debit rules so a new money path
      // cannot skip it. The device comes from the PIN proof, not from a
      // separate argument that could be left out.
      const deviceId = params.pinVerification?.deviceId ?? params.deviceId ?? null;
      if (deviceId) await assertWithinDeviceCap(client, deviceId, params.amountKobo);

      if (balanceBefore < params.amountKobo) {
        throw new MoneyError("INSUFFICIENT_BALANCE", "wallet balance is too low", {
          balance_kobo: balanceBefore, amount_kobo: params.amountKobo,
        });
      }
      if (!params.limitPolicy) {
        const limits = await loadTierLimits(client, status.kycTier);
        assertWithinDebitLimits(params.amountKobo, await debitedToday(client, walletAccountId), limits);
      }
    }

    if (rule.creditsUserWallet && !params.limitPolicy) {
      const limits = await loadTierLimits(client, status.kycTier);
      assertWithinBalanceCap((balanceBefore + params.amountKobo) as Kobo, limits);
    }
  }

  // ---- write ------------------------------------------------------------
  const reference = params.reference ?? `TX-${randomUUID()}`;
  const status = params.status ?? "successful";

  const transactionId = params.existingTransactionId ?? (await client.query<{ id: string }>(
    `INSERT INTO transactions
       (user_id, type, status, amount_kobo, fee_kobo, reference, idempotency_key,
        provider, provider_ref, metadata, device_id, completed_at)
     VALUES ($1,$2,$3::transaction_status,$4,$5,$6,$7,$8,$9,$10,$11,
             CASE WHEN $3::transaction_status = 'pending' THEN NULL ELSE now() END)
     RETURNING id`,
    [params.userId ?? null, params.type, status, params.amountKobo, params.feeKobo ?? 0,
     reference, params.idempotencyKey, params.provider ?? null, params.providerRef ?? null,
     JSON.stringify({
       ...(params.metadata ?? {}),
       posting_rule: params.rule,
       ...(params.limitPolicy ? { limit_waiver: params.limitPolicy.waive } : {}),
       ...(params.pinPolicy ? { pin_waiver: params.pinPolicy.waive } : {}),
       ...(params.pinVerification ? { pin_verification_id: params.pinVerification.id } : {}),
     }), params.pinVerification?.deviceId ?? params.deviceId ?? null],
  )).rows[0]!.id;

  // The pair, in one statement. The deferred constraint trigger from migration
  // 001 re-checks at COMMIT that these sum to zero (B-4.11).
  await client.query(
    `INSERT INTO ledger_entries (transaction_id, ledger_account_id, direction, amount_kobo)
     VALUES ($1, $2, 'debit', $4), ($1, $3, 'credit', $4)`,
    [transactionId, debitAccountId, creditAccountId, params.amountKobo],
  );

  // Cached balance moves inside the same transaction (B-4.18).
  await client.query(
    `UPDATE ledger_accounts SET cached_balance_kobo = cached_balance_kobo
       + CASE WHEN normal_side = 'debit' THEN $2::bigint ELSE -($2::bigint) END
      WHERE id = $1`, [debitAccountId, params.amountKobo]);
  await client.query(
    `UPDATE ledger_accounts SET cached_balance_kobo = cached_balance_kobo
       + CASE WHEN normal_side = 'credit' THEN $2::bigint ELSE -($2::bigint) END
      WHERE id = $1`, [creditAccountId, params.amountKobo]);

  const result: PostingResult = {
    transactionId,
    reference,
    status,
    walletBalanceKobo: walletAccountId ? await readCachedBalance(client, walletAccountId) : null,
    replayed: false,
  };

  await client.query(
    `INSERT INTO idempotency_records (scope, idempotency_key, request_hash, transaction_id, response)
     VALUES ($1,$2,$3,$4,$5)`,
    [scope, params.idempotencyKey, hashRequest(params), transactionId, JSON.stringify(result)]);

  return result;
}

/** Exported so the transfer path can run the same freeze and tier checks at
 *  acceptance that `postTransaction` runs at the debit (B-6.27). */
export async function readUserStatus(
  client: PoolClient, userId: string,
): Promise<{ status: string; kycTier: number }> {
  const { rows } = await client.query<{ status: string; kyc_tier: number }>(
    `SELECT status, kyc_tier FROM users WHERE id = $1`, [userId]);
  const row = rows[0];
  if (!row) throw new Error(`user ${userId} not found`);
  return { status: row.status, kycTier: row.kyc_tier };
}

/** -------------------------------------------------------------- integrity */

export interface BalanceMismatch {
  readonly accountId: string;
  readonly code: string;
  readonly cachedKobo: Kobo;
  readonly computedKobo: Kobo;
}

/**
 * B-4.18 / handoff 5.4.6: recompute every balance from entries and report any
 * mismatch. DEVOPS D-7.6 makes alerting on a non-empty result a blocker -- it
 * is the detector for the one failure handoff 1.3 says the product cannot
 * survive.
 */
export async function findBalanceMismatches(client: PoolClient): Promise<BalanceMismatch[]> {
  const { rows } = await client.query<{
    id: string; code: string; cached: string; computed: string;
  }>(`SELECT a.id, a.code, a.cached_balance_kobo::text AS cached,
             COALESCE(SUM(CASE WHEN e.direction::text = a.normal_side::text
                               THEN e.amount_kobo ELSE -e.amount_kobo END), 0)::text AS computed
          FROM ledger_accounts a
          LEFT JOIN ledger_entries e ON e.ledger_account_id = a.id
         GROUP BY a.id, a.code, a.cached_balance_kobo
        HAVING a.cached_balance_kobo <> COALESCE(SUM(CASE WHEN e.direction::text = a.normal_side::text
                               THEN e.amount_kobo ELSE -e.amount_kobo END), 0)`);
  return rows.map((r) => ({
    accountId: r.id, code: r.code,
    cachedKobo: koboFromDb(r.cached), computedKobo: koboFromDb(r.computed),
  }));
}

/** Every transaction's entries must sum to zero (B-4.11). */
export async function findUnbalancedTransactions(client: PoolClient): Promise<string[]> {
  const { rows } = await client.query<{ transaction_id: string }>(
    `SELECT transaction_id
       FROM ledger_entries
      GROUP BY transaction_id
     HAVING SUM(CASE WHEN direction = 'debit' THEN amount_kobo ELSE -amount_kobo END) <> 0`);
  return rows.map((r) => r.transaction_id);
}
