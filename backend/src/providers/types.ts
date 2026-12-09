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

export interface AccountsProvider {
  readonly name: string;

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
}
