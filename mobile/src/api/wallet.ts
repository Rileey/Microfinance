/**
 * The account, as the server describes it. Spec: M-2.8, M-2.9, M-4.5, M-4.14.
 *
 * Money arrives as integer kobo and is kept that way until it reaches
 * `formatNaira`. Limits arrive as data and are rendered as data: M-4.14 is a
 * blocker on never hard-coding the tier table, because the partner bank may
 * apply stricter figures than the published ones.
 */
import { api } from "./client";

export interface Limits {
  readonly singleLimitKobo: number;
  readonly dailyLimitKobo: number;
  /** `null` means no cap at this tier -- render "Unlimited", not "₦0.00". */
  readonly balanceCapKobo: number | null;
  /** What is left of today, so the app never subtracts for itself. */
  readonly dailyRemainingKobo: number;
}

export interface Profile {
  readonly userId: string;
  readonly phone: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly kycTier: number;
  readonly status: string;
  /** Already masked by the server, here and in the admin console. */
  readonly bvnMasked: string | null;
  /** `null` at tier 0: no tier means no limits, which is itself the answer. */
  readonly limits: Limits | null;
  readonly nextTierAction: string | null;
}

export interface Wallet {
  readonly balanceKobo: number;
  readonly accountNumber: string | null;
  readonly bankName: string | null;
  /**
   * `pending` is why the account number can be absent without anything being
   * wrong: the app says "on its way" rather than showing an empty field
   * (B-6.8).
   */
  readonly accountState: "ready" | "pending" | "failed" | "not_requested";
}

export const getProfile = (signal?: AbortSignal): Promise<Profile> =>
  api.get<Profile>("/me", signal ? { signal } : {});

export const getWallet = (signal?: AbortSignal): Promise<Wallet> =>
  api.get<Wallet>("/wallet", signal ? { signal } : {});

/** B-6.8: ask again when provisioning failed. Nothing about the tier changes. */
export const requestAccount = (idempotencyKey: string): Promise<unknown> =>
  api.post("/wallet/account", { idempotencyKey });
