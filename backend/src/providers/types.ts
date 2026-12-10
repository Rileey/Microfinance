/**
 * Provider-agnostic ports. Spec: BACKEND_DEV_SPEC.md B-3.1, B-3.2.
 *
 * The BaaS partner is still an open decision (B-12.1: Anchor, Paystack or
 * Monnify, after the sandbox spikes). Nothing above this file names a provider,
 * so the choice stays a configuration change rather than a rewrite.
 */
import type { Kobo } from "../money/kobo.ts";

/** An inflow the partner reports against one of our virtual accounts. */
export interface Inflow {
  readonly providerEventId: string;
  readonly accountNumber: string;
  readonly amountKobo: Kobo;
  readonly providerRef: string;
  readonly occurredAt: Date;
  /** Whatever the partner sends about the sender. Shown to ops, never trusted. */
  readonly senderNarration?: string | undefined;
}

export interface InflowConfirmation {
  readonly confirmed: boolean;
  readonly amountKobo?: Kobo | undefined;
  readonly reason?: string | undefined;
}

/** What the partner gives back when it creates a deposit account (B-6.5). */
export interface ProvisionedAccount {
  readonly accountNumber: string;
  readonly bankName: string;
  readonly accountName: string;
  readonly providerAccountId?: string | undefined;
}

export interface CustomerDetails {
  readonly userId: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly phone: string;
  readonly dateOfBirth: string | null;
}

/**
 * One movement on the partner's own statement. Spec: B-8.11; handoff §7.5.
 *
 * `direction` is from the partner's point of view of our pooled account: an
 * inflow a customer sends us is a `credit`, a transfer we send out is a
 * `debit`. Getting that backwards would make every day reconcile to double the
 * difference, which is why it is named rather than inferred from a sign.
 */
export interface PartnerStatementEntry {
  readonly providerRef: string;
  readonly amountKobo: Kobo;
  readonly direction: "credit" | "debit";
  readonly occurredAt: Date;
  readonly accountNumber?: string | undefined;
  readonly narration?: string | undefined;
}

export interface PartnerStatement {
  readonly businessDay: string;            // ISO date, as the partner labels it
  readonly entries: PartnerStatementEntry[];
  /** The partner's closing balance for the day, when it reports one. */
  readonly closingBalanceKobo?: Kobo | undefined;
}

export interface AccountsProvider {
  readonly name: string;

  /**
   * B-6.5: create the customer and the virtual account. `requestId` is ours,
   * and a retry must reuse it -- a partner that treats each call as new would
   * otherwise give one user two NUBANs, and an inflow to the forgotten one
   * looks like an unmatched payment (B-6.12).
   */
  createVirtualAccount(
    requestId: string, customer: CustomerDetails,
  ): Promise<ProvisionedAccount>;

  /** The shared secret the webhook signature is computed with. */
  webhookSecret(): string;

  /** Parse a verified webhook body into an inflow, or null if it is not one. */
  parseInflow(payload: unknown): Inflow | null;

  /**
   * B-0.7 / B-6.15: webhooks are hints. Before crediting, confirm the inflow
   * with the provider's own verify or requery API.
   */
  confirmInflow(inflow: Inflow): Promise<InflowConfirmation>;

  /**
   * handoff 6.2.5: "webhook never arrives -> a job calls the partner's requery
   * endpoint every 10 minutes for recent unmatched inflows".
   */
  requeryRecentInflows(since: Date): Promise<Inflow[]>;

  /**
   * B-8.11: the day's statement, for reconciliation. A-9.8 is still open --
   * nobody knows whether the real partner serves this as an API, a CSV or a
   * PDF -- so the adapter's job is to turn whatever arrives into this shape.
   * The reconciliation code never learns which it was.
   */
  statement(businessDay: string): Promise<PartnerStatement>;
}
