/**
 * A stub BaaS partner. QA_TEST_SPEC Q-2.5 / Q-11.1 calls a provider mock that
 * can force success, failure, timeout, unclear status, duplicate, out-of-order
 * and absent webhooks "the single most valuable thing QA can ask engineering
 * for". This is that mock for the accounts side.
 */
import { createHmac } from "node:crypto";
import { kobo, type Kobo } from "../src/money/kobo.ts";
import type {
  AccountsProvider, CustomerDetails, Inflow, InflowConfirmation, ProvisionedAccount,
} from "../src/providers/types.ts";

export const SECRET = "test-webhook-secret";

export interface InflowSpec {
  readonly eventId: string;
  readonly accountNumber: string;
  readonly amountKobo: Kobo;
  readonly occurredAt?: Date | undefined;
}

export class FakeAccountsProvider implements AccountsProvider {
  readonly name = "fake-baas";

  /** What confirmInflow should answer. Set per test. */
  confirmation: InflowConfirmation = { confirmed: true };
  /** What the requery endpoint reports. */
  requeryResult: Inflow[] = [];
  /** Inflows confirmInflow was asked about, in order. */
  readonly confirmCalls: string[] = [];

  webhookSecret(): string { return SECRET; }

  parseInflow(payload: unknown): Inflow | null {
    if (typeof payload !== "object" || payload === null) return null;
    const p = payload as Record<string, unknown>;
    if (typeof p.account_number !== "string" || typeof p.amount_kobo !== "number") return null;
    return {
      providerEventId: String(p.event_id),
      accountNumber: p.account_number,
      amountKobo: kobo(p.amount_kobo),
      providerRef: String(p.reference ?? p.event_id),
      occurredAt: new Date(String(p.occurred_at ?? new Date().toISOString())),
      senderNarration: typeof p.narration === "string" ? p.narration : undefined,
    };
  }

  /** Set to make account creation throw, like a partner outage. */
  provisioningFails = false;
  readonly provisionCalls: string[] = [];

  async createVirtualAccount(
    requestId: string, customer: CustomerDetails,
  ): Promise<ProvisionedAccount> {
    this.provisionCalls.push(requestId);
    if (this.provisioningFails) throw new Error("partner unavailable");
    return {
      accountNumber: `90${String(this.provisionCalls.length).padStart(8, "0")}`,
      bankName: "Test Microfinance Bank",
      accountName: `${customer.firstName} ${customer.lastName}`.trim() || "Wallet User",
      providerAccountId: `acct-${requestId}`,
    };
  }

  async confirmInflow(inflow: Inflow): Promise<InflowConfirmation> {
    this.confirmCalls.push(inflow.providerEventId);
    return this.confirmation;
  }

  async requeryRecentInflows(): Promise<Inflow[]> { return this.requeryResult; }
}

/** The body a partner would POST, plus its signature. */
export function signedWebhook(spec: InflowSpec): { rawBody: string; signature: string } {
  const rawBody = JSON.stringify({
    event_id: spec.eventId,
    account_number: spec.accountNumber,
    amount_kobo: spec.amountKobo,
    reference: `REF-${spec.eventId}`,
    occurred_at: (spec.occurredAt ?? new Date()).toISOString(),
  });
  return {
    rawBody,
    signature: createHmac("sha256", SECRET).update(rawBody, "utf8").digest("hex"),
  };
}

export function inflow(spec: InflowSpec): Inflow {
  return {
    providerEventId: spec.eventId,
    accountNumber: spec.accountNumber,
    amountKobo: spec.amountKobo,
    providerRef: `REF-${spec.eventId}`,
    occurredAt: spec.occurredAt ?? new Date(),
  };
}
