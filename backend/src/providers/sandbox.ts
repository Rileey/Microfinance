/**
 * Sandbox providers: enough of each port to run the whole app locally.
 * Spec: B-12.1 is open, so no partner adapter exists; D-2.4.
 *
 * These are not stubs pretending to be an integration. They answer
 * deterministically from the input, they never reach the network, and
 * `sandboxProviders` throws in production -- so this file cannot quietly become
 * the thing that moves real money.
 */
import { createHash, randomUUID } from "node:crypto";
import { kobo, type Kobo } from "../money/kobo.ts";
import type { OtpSender } from "../auth/otp.ts";
import type { BillService, BillsProvider, CatalogEntry, PurchaseRequest, PurchaseResult } from "./bills.ts";
import type { IdentityKind, IdentityProvider, IdentityRecord } from "./identity.ts";
import type { Bank, NameEnquiry, TransferRequest, TransferResult, TransfersProvider } from "./transfers.ts";
import type { AccountsProvider, CustomerDetails, Inflow, InflowConfirmation, ProvisionedAccount } from "./types.ts";

/**
 * Deterministic from the input, so the same account number always behaves the
 * same way and a manual test is repeatable.
 */
function digits(seed: string, count: number): string {
  const hash = createHash("sha256").update(seed).digest("hex");
  return (BigInt(`0x${hash.slice(0, 16)}`) % 10n ** BigInt(count))
    .toString().padStart(count, "0");
}

const BANKS: Bank[] = [
  { code: "000013", name: "GTBank" },
  { code: "000014", name: "Access Bank" },
  { code: "000015", name: "Zenith Bank" },
  { code: "000004", name: "United Bank for Africa" },
];

const AIRTIME: CatalogEntry[] = [
  { code: "mtn", name: "MTN" }, { code: "glo", name: "Glo" },
  { code: "airtel", name: "Airtel" }, { code: "9mobile", name: "9mobile" },
];

/**
 * The sandbox's one convention, and the reason it is useful: the last digit of
 * the reference decides the outcome. 7 fails, 8 never answers. A tester can
 * reach the unknown branch -- the branch that must never refund -- on purpose.
 */
function outcomeOf(reference: string): "successful" | "failed" | "unknown" {
  const last = reference.trim().slice(-1);
  if (last === "7") return "failed";
  if (last === "8") return "unknown";
  return "successful";
}

export interface SandboxProviders {
  readonly accounts: AccountsProvider;
  readonly bills: BillsProvider;
  readonly transfers: TransfersProvider;
  readonly identity: IdentityProvider;
  readonly sms: OtpSender;
}

export function sandboxProviders(webhookSecret: string): SandboxProviders {
  if (process.env.NODE_ENV === "production") {
    throw new Error("sandbox providers must never be used in production");
  }

  const accounts: AccountsProvider = {
    name: "sandbox",
    async createVirtualAccount(
      _requestId: string, customer: CustomerDetails,
    ): Promise<ProvisionedAccount> {
      return {
        accountNumber: `9${digits(customer.userId, 9)}`,
        bankName: "Sandbox MFB",
        accountName: `${customer.firstName} ${customer.lastName}`.toUpperCase(),
        providerAccountId: digits(`acct:${customer.userId}`, 12),
      };
    },
    webhookSecret: () => webhookSecret,
    parseInflow(payload: unknown): Inflow | null {
      if (typeof payload !== "object" || payload === null) return null;
      const event = payload as Record<string, unknown>;
      if (event.type !== "inflow") return null;
      const amount = event.amountKobo;
      if (typeof event.id !== "string" || typeof event.accountNumber !== "string"
        || typeof amount !== "number" || !Number.isInteger(amount) || amount <= 0) {
        return null;
      }
      return {
        providerEventId: event.id,
        accountNumber: event.accountNumber,
        amountKobo: kobo(amount),
        providerRef: typeof event.reference === "string" ? event.reference : event.id,
        occurredAt: typeof event.occurredAt === "string"
          ? new Date(event.occurredAt) : new Date(),
        senderNarration: typeof event.narration === "string" ? event.narration : undefined,
      };
    },
    async confirmInflow(inflow: Inflow): Promise<InflowConfirmation> {
      // B-0.7: the webhook is a hint, and this is the second opinion. An
      // inflow whose reference ends in 7 is one the "partner" does not know
      // about, which is how a forged webhook is exercised.
      if (outcomeOf(inflow.providerRef) === "failed") {
        return { confirmed: false, reason: "not found at provider" };
      }
      return { confirmed: true, amountKobo: inflow.amountKobo };
    },
    async requeryRecentInflows(): Promise<Inflow[]> {
      return [];           // nothing is missed when nothing is real
    },
  };

  const bills: BillsProvider = {
    name: "sandbox",
    async catalog(service: BillService, biller?: string): Promise<CatalogEntry[]> {
      if (service === "airtime") return AIRTIME;
      if (service === "data") {
        return biller
          ? [
              { code: `${biller}-1gb`, name: "1GB / 30 days", amountKobo: kobo(50_000) },
              { code: `${biller}-5gb`, name: "5GB / 30 days", amountKobo: kobo(200_000) },
            ]
          : AIRTIME;
      }
      if (service === "electricity") {
        return [{ code: "ikeja", name: "Ikeja Electric" },
          { code: "eko", name: "Eko Electric" }];
      }
      return biller
        ? [{ code: `${biller}-basic`, name: "Basic", amountKobo: kobo(650_000) }]
        : [{ code: "dstv", name: "DStv" }, { code: "gotv", name: "GOtv" }];
    },
    async verifyCustomer(_service, _biller, customerRef) {
      if (outcomeOf(customerRef) === "failed") {
        return { found: false, reason: "no such meter or smartcard" };
      }
      return { found: true, customerName: `SANDBOX ${digits(customerRef, 4)}` };
    },
    async purchase(request: PurchaseRequest): Promise<PurchaseResult> {
      return resultFor(outcomeOf(request.customerRef), request.amountKobo);
    },
    async requery(requestId: string): Promise<PurchaseResult> {
      // Settles, so a requeried purchase does not stay pending forever: the
      // real worry (B-6.25) is a provider that never settles, and that is a
      // stated gap, not something a sandbox should imitate by default.
      return { status: "successful", providerRef: `sbx-${digits(requestId, 10)}` };
    },
  };

  function resultFor(outcome: ReturnType<typeof outcomeOf>, amount: Kobo): PurchaseResult {
    if (outcome === "failed") return { status: "failed", reason: "sandbox: declined" };
    if (outcome === "unknown") return { status: "unknown", reason: "sandbox: timeout" };
    return {
      status: "successful",
      providerRef: `sbx-${randomUUID().slice(0, 12)}`,
      commissionKobo: kobo(Math.floor(Number(amount) * 0.02)),
    };
  }

  const transfers: TransfersProvider = {
    name: "sandbox",
    async banks(): Promise<Bank[]> { return BANKS; },
    async nameEnquiry(_bankCode: string, accountNumber: string): Promise<NameEnquiry> {
      if (outcomeOf(accountNumber) === "failed") {
        return { resolved: false, reason: "account not found" };
      }
      return { resolved: true, accountName: `SANDBOX ${digits(accountNumber, 4)} TESTER` };
    },
    async transfer(request: TransferRequest): Promise<TransferResult> {
      const outcome = outcomeOf(request.accountNumber);
      if (outcome === "failed") return { status: "failed", reason: "sandbox: declined" };
      if (outcome === "unknown") return { status: "unknown", reason: "sandbox: timeout" };
      return { status: "successful", providerRef: `sbx-${randomUUID().slice(0, 12)}` };
    },
    async requery(requestId: string): Promise<TransferResult> {
      return { status: "successful", providerRef: `sbx-${digits(requestId, 10)}` };
    },
  };

  const identity: IdentityProvider = {
    name: "sandbox",
    async lookup(_kind: IdentityKind, identifier: string): Promise<IdentityRecord> {
      if (outcomeOf(identifier) === "failed") {
        return { found: false, reason: "not found" };
      }
      // Always SANDBOX TESTER, born 1990-01-01 -- so a successful tier 1 needs
      // those exact details. An identifier ending in 9 answers with a
      // different name instead, so the mismatch path can be walked on purpose.
      return {
        found: true,
        firstName: identifier.endsWith("9") ? "SOMEONE" : "SANDBOX",
        lastName: identifier.endsWith("9") ? "ELSE" : "TESTER",
        dateOfBirth: "1990-01-01",
        providerRef: digits(`id:${identifier}`, 10),
      };
    },
  };

  const sms: OtpSender = {
    name: "sandbox",
    revealsCode: true,
    async send(phone: string, code: string): Promise<void> {
      // The only place a code is ever printed. revealsCode marks it so nothing
      // mistakes this for a delivery channel.
      console.log(`[sandbox sms] ${phone}: ${code}`);
    },
  };

  return { accounts, bills, transfers, identity, sms };
}
