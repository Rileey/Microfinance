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
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { kobo, type Kobo } from "../money/kobo.ts";
import type { OtpSender } from "../auth/otp.ts";
import type {
  AggregatorReport, AggregatorReportEntry, BillService, BillsProvider, CatalogEntry,
  PurchaseRequest, PurchaseResult,
} from "./bills.ts";
import type { IdentityKind, IdentityProvider, IdentityRecord } from "./identity.ts";
import type { Bank, NameEnquiry, TransferRequest, TransferResult, TransfersProvider } from "./transfers.ts";
import type {
  AccountsProvider, CustomerDetails, Inflow, InflowConfirmation, PartnerStatement,
  ProvisionedAccount,
} from "./types.ts";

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
  // Both are "unknown" now and differ on requery: see requeryOutcome.
  if (last === "8" || last === "9") return "unknown";
  return "successful";
}

/**
 * Lookups -- name enquiry, meter verification -- fail on a *different* digit,
 * `0`, and deliberately so. If an account that cannot be resolved were also the
 * account whose transfer gets declined, the declined-transfer path would be
 * unreachable: nothing can be sent to a destination that does not resolve. The
 * two rules have to be independent for both branches to be drivable.
 */
const unresolvable = (reference: string): boolean => reference.trim().endsWith("0");

/**
 * A requery is told our `request_id`, not the account or the meter, so the
 * sandbox has to remember which reference a request was for. Without this,
 * every requery would settle whatever it was asked about -- and the one case
 * the product must get right, a partner that never answers at all, would be
 * undrivable.
 *
 * `8` never answers, however many times it is asked. `9` answers "unknown"
 * once and settles on the first requery, which is the ordinary pending
 * purchase that resolves a minute later.
 */
interface Asked {
  readonly reference: string;
  readonly amountKobo: Kobo;
  requeries: number;
}

const isoDay = (when: Date): string => when.toISOString().slice(0, 10);

/**
 * The sandbox's books, on disk.
 *
 * A real partner keeps its own ledger and will answer any process that asks.
 * The sandbox has to do the same, because reconciliation is run from the
 * command line (`npm run reconcile`) while the movements were recorded by the
 * server -- two processes. Books in a module-level array would make every
 * statement empty and every reconciliation a false alarm, which is worse than
 * no sandbox at all.
 *
 * A JSON file rather than a table: this is development scaffolding, and a
 * migration that created sandbox tables would put it in every environment.
 * `SANDBOX_BOOKS_DIR` moves it; it defaults under the system temp directory and
 * is safe to delete at any time.
 */
interface Books {
  movements: Array<{
    providerRef: string; amountKobo: number;
    direction: "credit" | "debit"; occurredAt: string; accountNumber?: string;
  }>;
  settled: Record<string, {
    amountKobo: number; status: "successful" | "failed";
    providerRef?: string; commissionKobo?: number; day: string;
  }>;
}

const EMPTY_BOOKS: Books = { movements: [], settled: {} };

function booksPath(): string {
  const dir = process.env.SANDBOX_BOOKS_DIR ?? join(tmpdir(), "wallet-sandbox");
  mkdirSync(dir, { recursive: true });
  return join(dir, "books.json");
}

function readBooks(): Books {
  try {
    return { ...EMPTY_BOOKS, ...JSON.parse(readFileSync(booksPath(), "utf8")) as Books };
  } catch {
    return { movements: [], settled: {} };
  }
}

/**
 * Read, change, write. Synchronous and last-write-wins, which is fine for one
 * developer's machine and would be indefensible anywhere else -- hence the
 * production guard in `sandboxProviders`.
 */
function updateBooks(change: (books: Books) => void): void {
  const books = readBooks();
  change(books);
  writeFileSync(booksPath(), JSON.stringify(books, null, 2));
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

  const asked = new Map<string, Asked>();

  const remember = (requestId: string, reference: string, amountKobo: Kobo): void => {
    if (!asked.has(requestId)) {
      asked.set(requestId, { reference, amountKobo, requeries: 0 });
    }
  };

  /**
   * One requery answer, shaped to satisfy both the bills and the transfers
   * result types -- they agree on everything a requery needs to say.
   */
  const requeryAnswer = (requestId: string):
    | { status: "unknown"; reason: string }
    | { status: "failed"; reason: string }
    | { status: "successful"; providerRef: string } => {
    const outcome = requeryOutcome(requestId);
    if (outcome === "unknown") {
      return { status: "unknown", reason: "sandbox: still no answer" };
    }
    if (outcome === "failed") return { status: "failed", reason: "sandbox: declined" };
    return { status: "successful", providerRef: `sbx-${digits(requestId, 10)}` };
  };

  /** What a requery should answer, given what the original call was for. */
  const requeryOutcome = (requestId: string): "successful" | "failed" | "unknown" => {
    const record = asked.get(requestId);
    if (!record) return "successful";        // nothing known about it; settle
    record.requeries += 1;
    const last = record.reference.trim().slice(-1);
    if (last === "8") return "unknown";      // never answers, ever
    if (last === "7") return "failed";
    return "successful";
  };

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
        // Not on the partner's books, which is why it cannot be confirmed --
        // and why it will not appear on the statement either.
        return { confirmed: false, reason: "not found at provider" };
      }
      updateBooks((books) => {
        books.movements.push({
          providerRef: inflow.providerRef, amountKobo: Number(inflow.amountKobo),
          direction: "credit", occurredAt: inflow.occurredAt.toISOString(),
          ...(inflow.accountNumber ? { accountNumber: inflow.accountNumber } : {}),
        });
      });
      return { confirmed: true, amountKobo: inflow.amountKobo };
    },
    async requeryRecentInflows(): Promise<Inflow[]> {
      return [];           // nothing is missed when nothing is real
    },
    async statement(businessDay: string): Promise<PartnerStatement> {
      const entries = readBooks().movements
        .filter((m) => m.occurredAt.slice(0, 10) === businessDay);
      const closing = entries.reduce(
        (total, m) => total + (m.direction === "credit" ? m.amountKobo : -m.amountKobo), 0);
      return {
        businessDay,
        entries: entries.map((m) => ({
          providerRef: m.providerRef, amountKobo: kobo(m.amountKobo),
          direction: m.direction, occurredAt: new Date(m.occurredAt),
          accountNumber: m.accountNumber,
        })),
        closingBalanceKobo: kobo(closing),
      };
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
      if (unresolvable(customerRef)) {
        return { found: false, reason: "no such meter or smartcard" };
      }
      return { found: true, customerName: `SANDBOX ${digits(customerRef, 4)}` };
    },
    async purchase(request: PurchaseRequest): Promise<PurchaseResult> {
      remember(request.requestId, request.customerRef, request.amountKobo);
      const result = resultFor(outcomeOf(request.customerRef), request.amountKobo);
      // An unknown purchase appears on no report until it settles: that is the
      // whole point of the unknown branch, and a sandbox that reported it
      // anyway would make reconciliation look worse than it is.
      if (result.status !== "unknown") {
        updateBooks((books) => {
          books.settled[request.requestId] = {
            amountKobo: Number(request.amountKobo), status: result.status,
            ...(result.status === "successful" && result.providerRef
              ? { providerRef: result.providerRef } : {}),
            ...(result.status === "successful" && result.commissionKobo
              ? { commissionKobo: Number(result.commissionKobo) } : {}),
            day: isoDay(new Date()),
          };
        });
      }
      return result;
    },
    async requery(requestId: string): Promise<PurchaseResult> {
      const answer = requeryAnswer(requestId);
      if (answer.status !== "unknown") {
        updateBooks((books) => {
          if (books.settled[requestId]) return;
          books.settled[requestId] = {
            amountKobo: Number(asked.get(requestId)?.amountKobo ?? 0),
            status: answer.status,
            ...(answer.status === "successful" ? { providerRef: answer.providerRef } : {}),
            day: isoDay(new Date()),
          };
        });
      }
      return answer;
    },
    async settlementReport(businessDay: string): Promise<AggregatorReport> {
      const entries: AggregatorReportEntry[] = [];
      for (const [requestId, line] of Object.entries(readBooks().settled)) {
        if (line.day !== businessDay) continue;
        entries.push({
          requestId, amountKobo: kobo(line.amountKobo), status: line.status,
          providerRef: line.providerRef,
          commissionKobo: line.commissionKobo === undefined
            ? undefined : kobo(line.commissionKobo),
        });
      }
      return { businessDay, entries };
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
      if (unresolvable(accountNumber)) {
        return { resolved: false, reason: "account not found" };
      }
      return { resolved: true, accountName: `SANDBOX ${digits(accountNumber, 4)} TESTER` };
    },
    async transfer(request: TransferRequest): Promise<TransferResult> {
      remember(request.requestId, request.accountNumber, request.amountKobo);
      const outcome = outcomeOf(request.accountNumber);
      if (outcome === "failed") return { status: "failed", reason: "sandbox: declined" };
      if (outcome === "unknown") return { status: "unknown", reason: "sandbox: timeout" };

      const providerRef = `sbx-${randomUUID().slice(0, 12)}`;
      // On the partner's books as a debit: money left the pooled account. A
      // transfer missing from the statement is what reconciliation is for.
      updateBooks((books) => {
        books.movements.push({
          providerRef, amountKobo: Number(request.amountKobo), direction: "debit",
          occurredAt: new Date().toISOString(), accountNumber: request.accountNumber,
        });
      });
      return { status: "successful", providerRef };
    },
    async requery(requestId: string): Promise<TransferResult> {
      return requeryAnswer(requestId);
    },
  };

  const identity: IdentityProvider = {
    name: "sandbox",
    async lookup(_kind: IdentityKind, identifier: string): Promise<IdentityRecord> {
      if (unresolvable(identifier)) {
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
      // The only place a code is ever printed, and the one sink in this system
      // that holds a secret on purpose: the verification journeys read the OTP
      // from here because there is no SMS to receive.
      //
      // It is deliberately `console.log` and not the structured logger. B-8.5
      // and D-7.10 are checked by grepping the structured lines -- the JSON
      // ones -- and the logger redacts every one of them, so the rule holds
      // where it is enforced. This line is plain text, outside that sink, and
      // it cannot exist in production: sandboxProviders refuses to be
      // constructed when NODE_ENV is production.
      console.log(`[sandbox sms] ${phone}: ${code}`);
    },
  };

  return { accounts, bills, transfers, identity, sms };
}
