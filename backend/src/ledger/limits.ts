/**
 * Tier limit mechanics. Spec: B-2.2, B-2.3, B-2.4; handoff 2.2.
 *
 * The figures are never hard-coded here -- they are read from `tier_limits`,
 * which is configuration synced from the partner (B-2.4). This module owns only
 * the arithmetic and the comparison.
 */
import type { PoolClient } from "pg";
import { koboFromDb, type Kobo } from "../money/kobo.ts";
import { MoneyError } from "./errors.ts";

/** A Nigerian calendar day: the daily cap is a local-day cap, not a UTC one. */
const LIMIT_TIMEZONE = "Africa/Lagos";

export interface TierLimits {
  readonly tier: number;
  readonly singleLimitKobo: Kobo;
  readonly dailyLimitKobo: Kobo;
  /** null means unlimited (tier 3). */
  readonly balanceCapKobo: Kobo | null;
  readonly source: string;
}

export async function loadTierLimits(client: PoolClient, tier: number): Promise<TierLimits> {
  const { rows } = await client.query<{
    tier: number;
    single_limit_kobo: string;
    daily_limit_kobo: string;
    balance_cap_kobo: string | null;
    source: string;
  }>(`SELECT tier, single_limit_kobo, daily_limit_kobo, balance_cap_kobo, source
        FROM tier_limits WHERE tier = $1`, [tier]);

  const row = rows[0];
  if (!row) {
    // A user at a tier with no configured limits must not transact at all.
    // Tier 0 is the ordinary case: a registered user who has not completed
    // BVN or NIN verification (B-6.4). The message says so, because
    // "no limits configured" reads like a misconfiguration and sends support
    // looking at the wrong table.
    throw new MoneyError("KYC_REQUIRED",
      tier === 0
        ? "this account has not completed identity verification"
        : `tier ${tier} has no configured limits`,
      { tier });
  }
  return {
    tier: row.tier,
    singleLimitKobo: koboFromDb(row.single_limit_kobo),
    dailyLimitKobo: koboFromDb(row.daily_limit_kobo),
    balanceCapKobo: row.balance_cap_kobo === null ? null : koboFromDb(row.balance_cap_kobo),
    source: row.source,
  };
}

/** Debits already posted against this wallet today, in the Lagos day. */
export async function debitedToday(client: PoolClient, walletAccountId: string): Promise<Kobo> {
  const { rows } = await client.query<{ total: string }>(
    `SELECT COALESCE(SUM(e.amount_kobo), 0)::text AS total
       FROM ledger_entries e
      WHERE e.ledger_account_id = $1
        AND e.direction = 'debit'
        AND (e.created_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date`,
    [walletAccountId, LIMIT_TIMEZONE],
  );
  return koboFromDb(rows[0]?.total ?? "0");
}

/**
 * B-2.2: every debit checks the single and the daily cumulative limit.
 * Boundary: a debit exactly equal to a limit is allowed; one kobo more is not.
 */
export function assertWithinDebitLimits(
  amount: Kobo,
  alreadyToday: Kobo,
  limits: TierLimits,
): void {
  if (amount > limits.singleLimitKobo) {
    throw new MoneyError("TIER_LIMIT_SINGLE", "amount exceeds the single-transaction limit", {
      tier: limits.tier, amount_kobo: amount, limit_kobo: limits.singleLimitKobo,
    });
  }
  if (alreadyToday + amount > limits.dailyLimitKobo) {
    throw new MoneyError("TIER_LIMIT_DAILY", "amount exceeds the daily cumulative limit", {
      tier: limits.tier,
      amount_kobo: amount,
      already_today_kobo: alreadyToday,
      limit_kobo: limits.dailyLimitKobo,
    });
  }
}

/**
 * B-2.3: every credit checks the maximum balance cap before it posts.
 * The caller decides what to do when this throws -- handoff 6.2.5 says a
 * funding credit is HELD and the user prompted to upgrade, not rejected.
 */
export function assertWithinBalanceCap(
  balanceAfter: Kobo,
  limits: TierLimits,
): void {
  if (limits.balanceCapKobo !== null && balanceAfter > limits.balanceCapKobo) {
    throw new MoneyError("BALANCE_CAP_EXCEEDED", "credit would breach the tier balance cap", {
      tier: limits.tier, balance_after_kobo: balanceAfter, cap_kobo: limits.balanceCapKobo,
    });
  }
}
