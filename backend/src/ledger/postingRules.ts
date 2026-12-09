/**
 * The posting rules, exactly as handoff 5.3 states them.
 * Spec: BACKEND_DEV_SPEC.md §4.4 / B-4.12 -- one table, one posting function,
 * so the debits-equal-credits invariant has a single place to be tested.
 */

/** `user_wallet` resolves to the wallet of the user the posting names. */
export type AccountRef = "user_wallet" | SystemAccountCode;

type SystemAccountCode =
  | "bank_settlement"
  | "bills_float"
  | "fees_revenue"
  | "transfers_pending"
  | "suspense";

export interface PostingRule {
  readonly debit: AccountRef;
  readonly credit: AccountRef;
  /** Does this rule reduce a user's wallet? Those are the postings that must
   *  check tier limits and balance before they post (B-2.2). */
  readonly debitsUserWallet: boolean;
  /** Does this rule increase a user's wallet? Those check the balance cap (B-2.3). */
  readonly creditsUserWallet: boolean;
  readonly source: string;
}

function rule(debit: AccountRef, credit: AccountRef, source: string): PostingRule {
  return {
    debit,
    credit,
    debitsUserWallet: debit === "user_wallet",
    creditsUserWallet: credit === "user_wallet",
    source,
  };
}

export const POSTING_RULES = {
  /** User funds wallet by bank transfer. */
  fund_wallet: rule("bank_settlement", "user_wallet", "handoff 5.3"),
  /** User buys airtime, data, electricity or TV. */
  bill_purchase: rule("user_wallet", "bills_float", "handoff 5.3"),
  /** Aggregator commission earned. */
  bills_commission: rule("bills_float", "fees_revenue", "handoff 5.3"),
  /** Bill purchase fails, refund. */
  bill_refund: rule("bills_float", "user_wallet", "handoff 5.3"),
  /** Transfer out initiated. */
  transfer_initiated: rule("user_wallet", "transfers_pending", "handoff 5.3"),
  /** Transfer out confirmed. */
  transfer_confirmed: rule("transfers_pending", "bank_settlement", "handoff 5.3"),
  /** Transfer out fails, reversal. */
  transfer_reversal: rule("transfers_pending", "user_wallet", "handoff 5.3"),

  /**
   * Inflow to an unknown account number. Handoff 6.2.5 requires it be "posted
   * to suspense and alert ops" but does not list it in the 5.3 table, so it is
   * derived. Note it never touches a user wallet -- that is the point.
   */
  unmatched_inflow: rule("bank_settlement", "suspense", "derived from handoff 6.2.5"),
  /** Resolving a suspense item onto the right user (ADMIN A-3.9). */
  suspense_release: rule("suspense", "user_wallet", "derived from handoff 6.2.5"),
} as const satisfies Record<string, PostingRule>;

export type PostingRuleName = keyof typeof POSTING_RULES;

export const POSTING_RULE_NAMES = Object.keys(POSTING_RULES) as PostingRuleName[];
