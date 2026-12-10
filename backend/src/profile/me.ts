/**
 * The profile and wallet reads. Spec: B-6.48, B-6.49, B-6.61, B-6.66; handoff
 * 6.6; MOBILE M-4.14.
 *
 * B-6.61 is the one with a rule in it: `GET /me` returns the user's **actual
 * limits as data**, so the client never hard-codes the tier table. The mobile
 * app showing a limit the server does not enforce is a support ticket; showing
 * one the server enforces differently is a user who cannot explain why their
 * transfer failed.
 */
import type { PoolClient } from "pg";
import { provisioningStatus } from "../accounts/provisioning.ts";
import { maskIdentifier } from "../kyc/identity.ts";
import { computeBalance, ensureWalletAccount } from "../ledger/ledgerService.ts";
import { debitedToday, loadTierLimits } from "../ledger/limits.ts";
import { isMoneyError } from "../ledger/errors.ts";
import type { Kobo } from "../money/kobo.ts";

interface Limits {
  readonly singleLimitKobo: Kobo;
  readonly dailyLimitKobo: Kobo;
  readonly balanceCapKobo: Kobo | null;
  /** What is left of today's allowance, so the client need not subtract. */
  readonly dailyRemainingKobo: Kobo;
}

export interface Profile {
  readonly userId: string;
  readonly phone: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly kycTier: number;
  readonly status: string;
  /** B-8.3: masked here as everywhere, admin included. */
  readonly bvnMasked: string | null;
  /** Null at tier 0: no tier means no limits, which is itself the answer. */
  readonly limits: Limits | null;
  readonly nextTierAction: string | null;
}

export async function getProfile(
  client: PoolClient, userId: string,
): Promise<Profile | null> {
  const { rows } = await client.query<{
    phone: string; first_name: string | null; last_name: string | null;
    kyc_tier: number; status: string; bvn_masked: string | null;
  }>(`SELECT u.phone, u.first_name, u.last_name, u.kyc_tier, u.status::text AS status,
             (SELECT k.identifier_masked FROM kyc_records k
               WHERE k.user_id = u.id AND k.status = 'verified'
               ORDER BY k.verified_at DESC LIMIT 1) AS bvn_masked
        FROM users u WHERE u.id = $1`, [userId]);

  const row = rows[0];
  if (!row) return null;

  return {
    userId,
    phone: row.phone,
    firstName: row.first_name,
    lastName: row.last_name,
    kycTier: row.kyc_tier,
    status: row.status,
    bvnMasked: row.bvn_masked ? maskIdentifier(row.bvn_masked) : null,
    limits: await limitsFor(client, userId, row.kyc_tier),
    nextTierAction: row.kyc_tier === 0
      ? "verify your BVN or NIN to start using the wallet"
      : row.kyc_tier < 3
        ? "submit an ID document and a selfie to raise your limits"
        : null,
  };
}

async function limitsFor(
  client: PoolClient, userId: string, tier: number,
): Promise<Limits | null> {
  try {
    const limits = await loadTierLimits(client, tier);
    const walletAccountId = await ensureWalletAccount(client, userId);
    const spent = await debitedToday(client, walletAccountId);
    return {
      singleLimitKobo: limits.singleLimitKobo,
      dailyLimitKobo: limits.dailyLimitKobo,
      balanceCapKobo: limits.balanceCapKobo,
      dailyRemainingKobo: Math.max(limits.dailyLimitKobo - spent, 0) as Kobo,
    };
  } catch (error) {
    // Tier 0 has no configured limits, which is not an error here: it is the
    // honest answer to "what may this account do". Anything else rethrows.
    if (isMoneyError(error) && error.code === "KYC_REQUIRED") return null;
    throw error;
  }
}

export interface WalletView {
  readonly balanceKobo: Kobo;
  readonly accountNumber: string | null;
  readonly bankName: string | null;
  /**
   * B-6.8: the app must be able to say "your account number is on its way"
   * rather than show an empty field with no explanation.
   */
  readonly accountState: "ready" | "pending" | "failed" | "not_requested";
}

export async function getWallet(
  client: PoolClient, userId: string,
): Promise<WalletView> {
  const walletAccountId = await ensureWalletAccount(client, userId);
  // The entries, not the cached column. This is the number a user acts on.
  const balanceKobo = await computeBalance(client, walletAccountId);
  const provisioning = await provisioningStatus(client, userId);

  return {
    balanceKobo,
    accountNumber: provisioning?.accountNumber ?? null,
    bankName: provisioning?.bankName ?? null,
    accountState: !provisioning
      ? "not_requested"
      : provisioning.accountNumber
        ? "ready"
        : provisioning.state === "failed" ? "failed" : "pending",
  };
}
