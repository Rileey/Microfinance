/**
 * Daily reconciliation. Spec: B-8.11 **[BLOCKER]**, B-0.6, B-5.4, D-11.1,
 * ADMIN A-3.8; handoff §7.5 and §9.1 gate two.
 *
 * Gate two is *"two weeks of beta reconciling with zero unexplained
 * differences"*, so this file produces the evidence that gate is made of: for
 * one business day, what the partner says moved, what the aggregator says it
 * delivered, and every place our ledger disagrees.
 *
 * **It writes no ledger entries, ever.** A break is a finding. B-0.5 makes
 * corrections new reversing entries, and B-6.38 puts a second pair of eyes on
 * a manual reversal -- so the correction is a decision a human takes with this
 * report in front of them. A job that posted its own conclusions would be
 * writing to the ledger on evidence nobody had read, and handoff §1.3 says a
 * wrong ledger is the one thing this product cannot recover from.
 *
 * Matching keys, and why these:
 *
 *   * the partner is matched on `provider_ref` -- the reference *it* minted,
 *     the only identifier it will put on a statement;
 *   * the aggregator is matched on `request_id` -- the reference *we* minted,
 *     the only identifier both sides share before the aggregator has answered.
 *     It is the same id every requery uses, for the same reason.
 */
import type { PoolClient } from "pg";
import { withTransaction } from "../db/pool.ts";
import { kobo, koboFromDb, type Kobo } from "../money/kobo.ts";
import type { BillsProvider } from "../providers/bills.ts";
import type { AccountsProvider, PartnerStatementEntry } from "../providers/types.ts";

type ReconciliationSource = "partner" | "aggregator";

type BreakKind =
  | "missing_locally"
  | "missing_at_source"
  | "amount_mismatch"
  | "duplicate_at_source"
  | "status_mismatch"
  | "total_mismatch";

export interface ReconciliationReport {
  readonly source: ReconciliationSource;
  readonly businessDay: string;
  readonly status: "clean" | "breaks" | "failed";
  readonly entriesSeen: number;
  readonly breaks: ReadonlyArray<{ kind: BreakKind; reference: string | null }>;
  readonly ourTotalKobo: Kobo;
  readonly theirTotalKobo: Kobo;
}

/** A row of ours that a source's entry should correspond to. */
interface OurMovement {
  readonly reference: string;
  readonly transactionId: string;
  readonly amountKobo: Kobo;
  /** From the partner's point of view: an inflow is a credit to us. */
  readonly direction: "credit" | "debit";
  readonly status: string;
}

interface PendingBreak {
  readonly kind: BreakKind;
  readonly reference: string | null;
  readonly theirAmountKobo?: Kobo | undefined;
  readonly ourAmountKobo?: Kobo | undefined;
  readonly transactionId?: string | null | undefined;
  readonly detail: Record<string, string | number | boolean | null>;
}

/**
 * The UTC calendar day. Business days are UTC everywhere in this file, so a run
 * means the same thing wherever the process happens to be deployed -- and the
 * partner's statement is labelled with a day, not a timestamp.
 */
export const today = (now = new Date()): string => now.toISOString().slice(0, 10);

/** The day a reconciliation run should cover: yesterday, in UTC. */
export function previousBusinessDay(now = new Date()): string {
  const when = new Date(now.getTime() - 24 * 3600 * 1000);
  return today(when);
}

/** ----------------------------------------------------- the partner's books */

export async function reconcilePartner(
  provider: AccountsProvider, businessDay: string,
): Promise<ReconciliationReport> {
  return runFor("partner", businessDay, async () => {
    const statement = await provider.statement(businessDay);
    const ours = await withTransaction((client) =>
      partnerMovements(client, provider.name, businessDay));

    const breaks: PendingBreak[] = [];
    const seen = new Set<string>();
    let theirTotal = 0;

    for (const entry of statement.entries) {
      theirTotal += signed(entry);

      if (seen.has(entry.providerRef)) {
        // The partner has sent the same reference twice in one statement. Our
        // side deduplicates webhooks, so this is their bookkeeping, not ours --
        // but if it is real, money moved twice.
        breaks.push({
          kind: "duplicate_at_source", reference: entry.providerRef,
          theirAmountKobo: entry.amountKobo,
          detail: { direction: entry.direction, note: "reference appears twice on the statement" },
        });
        continue;
      }
      seen.add(entry.providerRef);

      const mine = ours.get(entry.providerRef);
      if (!mine) {
        // The dangerous one: money moved at the partner and our ledger has no
        // record of it. A customer's balance is wrong until someone acts.
        breaks.push({
          kind: "missing_locally", reference: entry.providerRef,
          theirAmountKobo: entry.amountKobo,
          detail: {
            direction: entry.direction,
            account_number: entry.accountNumber ?? null,
            occurred_at: entry.occurredAt.toISOString(),
            narration: entry.narration ?? null,
          },
        });
        continue;
      }

      if (mine.amountKobo !== entry.amountKobo) {
        breaks.push({
          kind: "amount_mismatch", reference: entry.providerRef,
          theirAmountKobo: entry.amountKobo, ourAmountKobo: mine.amountKobo,
          transactionId: mine.transactionId,
          detail: { direction: entry.direction },
        });
      } else if (mine.direction !== entry.direction) {
        // Same reference, same amount, opposite direction. Rare and serious:
        // it means a credit was booked as a debit somewhere.
        breaks.push({
          kind: "status_mismatch", reference: entry.providerRef,
          theirAmountKobo: entry.amountKobo, ourAmountKobo: mine.amountKobo,
          transactionId: mine.transactionId,
          detail: { their_direction: entry.direction, our_direction: mine.direction },
        });
      }
    }

    // Anything of ours the statement does not mention. Checked in this
    // direction too, because a transfer we debited a customer for and the
    // partner never made is just as wrong as the reverse.
    for (const [reference, mine] of ours) {
      if (seen.has(reference)) continue;
      breaks.push({
        kind: "missing_at_source", reference,
        ourAmountKobo: mine.amountKobo, transactionId: mine.transactionId,
        detail: { direction: mine.direction, our_status: mine.status },
      });
    }

    const ourTotal = [...ours.values()].reduce(
      (total, mine) => total + (mine.direction === "credit"
        ? Number(mine.amountKobo) : -Number(mine.amountKobo)), 0);

    return conclude({
      breaks, entriesSeen: statement.entries.length, ourTotal, theirTotal,
      theirClosingKobo: statement.closingBalanceKobo ?? null,
    });
  });
}

/**
 * Funding inflows and outbound transfers the partner should also have, keyed by
 * the partner's own reference.
 *
 * Only `successful` rows: a pending transfer is one the partner has not
 * answered about, and a reconciliation that called it missing would open a
 * break every single day for the normal case.
 */
async function partnerMovements(
  client: PoolClient, providerName: string, businessDay: string,
): Promise<Map<string, OurMovement>> {
  const { rows } = await client.query<{
    provider_ref: string; id: string; amount_kobo: string;
    type: string; status: string;
  }>(`SELECT provider_ref, id, amount_kobo, type::text AS type, status::text AS status
        FROM transactions
       WHERE provider = $1
         AND provider_ref IS NOT NULL
         AND status = 'successful'
         AND type IN ('funding', 'transfer.out')
         AND created_at >= $2::date AND created_at < $2::date + 1`,
     [providerName, businessDay]);

  const movements = new Map<string, OurMovement>();
  for (const row of rows) {
    movements.set(row.provider_ref, {
      reference: row.provider_ref,
      transactionId: row.id,
      amountKobo: koboFromDb(row.amount_kobo),
      direction: row.type === "funding" ? "credit" : "debit",
      status: row.status,
    });
  }
  return movements;
}

const signed = (entry: PartnerStatementEntry): number =>
  entry.direction === "credit" ? Number(entry.amountKobo) : -Number(entry.amountKobo);

/** ------------------------------------------------ the aggregator's report */

export async function reconcileAggregator(
  provider: BillsProvider, businessDay: string,
): Promise<ReconciliationReport> {
  return runFor("aggregator", businessDay, async () => {
    const report = await provider.settlementReport(businessDay);
    const ours = await withTransaction((client) =>
      billOrders(client, businessDay));

    const breaks: PendingBreak[] = [];
    const seen = new Set<string>();
    let theirTotal = 0;

    for (const entry of report.entries) {
      if (entry.status === "successful") theirTotal += Number(entry.amountKobo);

      if (seen.has(entry.requestId)) {
        breaks.push({
          kind: "duplicate_at_source", reference: entry.requestId,
          theirAmountKobo: entry.amountKobo,
          detail: { note: "request id appears twice on the report" },
        });
        continue;
      }
      seen.add(entry.requestId);

      const mine = ours.get(entry.requestId);
      if (!mine) {
        // The aggregator delivered something we have no order for. Either we
        // lost the order, or someone else is spending our float.
        breaks.push({
          kind: "missing_locally", reference: entry.requestId,
          theirAmountKobo: entry.amountKobo,
          detail: { their_status: entry.status, provider_ref: entry.providerRef ?? null },
        });
        continue;
      }

      if (mine.amountKobo !== entry.amountKobo) {
        breaks.push({
          kind: "amount_mismatch", reference: entry.requestId,
          theirAmountKobo: entry.amountKobo, ourAmountKobo: mine.amountKobo,
          transactionId: mine.transactionId,
          detail: { their_status: entry.status, our_status: mine.status },
        });
      }

      // The expensive disagreement: they delivered and we refunded the user,
      // or we charged the user for something they say never happened.
      const weThinkItWorked = mine.status === "successful";
      if (weThinkItWorked !== (entry.status === "successful")) {
        breaks.push({
          kind: "status_mismatch", reference: entry.requestId,
          theirAmountKobo: entry.amountKobo, ourAmountKobo: mine.amountKobo,
          transactionId: mine.transactionId,
          detail: {
            their_status: entry.status, our_status: mine.status,
            note: entry.status === "successful"
              ? "delivered by the aggregator; not successful in our ledger"
              : "successful in our ledger; the aggregator did not deliver",
          },
        });
      }
    }

    for (const [requestId, mine] of ours) {
      if (seen.has(requestId)) continue;
      // A purchase still pending is not missing: it is waiting, and the requery
      // worker owns it. Only a settled order of ours absent from their report
      // is a break.
      if (mine.status === "pending") continue;
      breaks.push({
        kind: "missing_at_source", reference: requestId,
        ourAmountKobo: mine.amountKobo, transactionId: mine.transactionId,
        detail: { our_status: mine.status },
      });
    }

    const ourTotal = [...ours.values()]
      .filter((mine) => mine.status === "successful")
      .reduce((total, mine) => total + Number(mine.amountKobo), 0);

    return conclude({
      breaks, entriesSeen: report.entries.length, ourTotal, theirTotal,
      theirClosingKobo: report.floatBalanceKobo ?? null,
    });
  });
}

async function billOrders(
  client: PoolClient, businessDay: string,
): Promise<Map<string, OurMovement>> {
  const { rows } = await client.query<{
    request_id: string; transaction_id: string; amount_kobo: string; status: string;
  }>(`SELECT o.request_id, o.transaction_id, t.amount_kobo, t.status::text AS status
        FROM bill_orders o
        JOIN transactions t ON t.id = o.transaction_id
       WHERE o.created_at >= $1::date AND o.created_at < $1::date + 1`,
     [businessDay]);

  const orders = new Map<string, OurMovement>();
  for (const row of rows) {
    orders.set(row.request_id, {
      reference: row.request_id,
      transactionId: row.transaction_id,
      amountKobo: koboFromDb(row.amount_kobo),
      direction: "debit",
      status: row.status,
    });
  }
  return orders;
}

/**
 * The last step of both reconcilers.
 *
 * A totals difference with no entry to blame means something is wrong with the
 * day as a whole -- a statement that is not final, or a window that does not
 * line up with ours. It gets its own break rather than silence: a day whose
 * entries all match and whose totals do not is still a day that has not
 * reconciled.
 */
function conclude(opts: {
  breaks: PendingBreak[];
  entriesSeen: number;
  ourTotal: number;
  theirTotal: number;
  theirClosingKobo: Kobo | null;
}): Found {
  const breaks = opts.breaks;
  if (opts.ourTotal !== opts.theirTotal && breaks.length === 0) {
    breaks.push({
      kind: "total_mismatch", reference: null,
      theirAmountKobo: kobo(opts.theirTotal), ourAmountKobo: kobo(opts.ourTotal),
      detail: { note: "day totals differ with no entry-level difference" },
    });
  }
  return {
    breaks,
    entriesSeen: opts.entriesSeen,
    ourTotalKobo: kobo(opts.ourTotal),
    theirTotalKobo: kobo(opts.theirTotal),
    ourClosingKobo: null,
    theirClosingKobo: opts.theirClosingKobo,
  };
}

/** ------------------------------------------------------------ persistence */

interface Found {
  readonly breaks: PendingBreak[];
  readonly entriesSeen: number;
  readonly ourTotalKobo: Kobo;
  readonly theirTotalKobo: Kobo;
  readonly ourClosingKobo: Kobo | null;
  readonly theirClosingKobo: Kobo | null;
}

/**
 * Run one source for one day and store the result, replacing any earlier run
 * for that source and day (B-5.4: ops will re-run a day when the partner
 * reissues a statement).
 *
 * A source that throws is recorded as a `failed` run rather than swallowed. A
 * day with no run at all looks like a day nobody checked, which is exactly what
 * gate two cannot have.
 */
async function runFor(
  source: ReconciliationSource,
  businessDay: string,
  compare: () => Promise<Found>,
): Promise<ReconciliationReport> {
  let found: Found;
  try {
    found = await compare();
  } catch (error) {
    await withTransaction((client) => client.query(
      `INSERT INTO reconciliation_runs
         (source, business_day, status, last_error, completed_at)
       VALUES ($1::reconciliation_source, $2, 'failed', $3, now())
       ON CONFLICT (source, business_day) DO UPDATE
         SET status = 'failed', last_error = EXCLUDED.last_error,
             started_at = now(), completed_at = now()`,
      [source, businessDay, error instanceof Error ? error.message : String(error)]));

    return {
      source, businessDay, status: "failed", entriesSeen: 0, breaks: [],
      ourTotalKobo: kobo(0), theirTotalKobo: kobo(0),
    };
  }

  const status = found.breaks.length === 0 ? "clean" : "breaks";

  await withTransaction(async (client) => {
    // Delete rather than keep history: a re-run is a correction of the run, not
    // a second opinion, and two runs for one day would double every break in
    // the ops queue. The cascade takes the superseded breaks with it.
    await client.query(
      `DELETE FROM reconciliation_runs WHERE source = $1::reconciliation_source
        AND business_day = $2`, [source, businessDay]);

    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO reconciliation_runs
         (source, business_day, status, our_total_kobo, their_total_kobo,
          our_closing_kobo, their_closing_kobo, entries_seen, breaks_opened,
          completed_at)
       VALUES ($1::reconciliation_source, $2, $3::reconciliation_status, $4, $5,
               $6, $7, $8, $9, now())
       RETURNING id`,
      [source, businessDay, status, found.ourTotalKobo, found.theirTotalKobo,
       found.ourClosingKobo, found.theirClosingKobo,
       found.entriesSeen, found.breaks.length]);
    const runId = rows[0]!.id;

    for (const item of found.breaks) {
      await client.query(
        `INSERT INTO reconciliation_breaks
           (run_id, source, business_day, kind, reference, their_amount_kobo,
            our_amount_kobo, transaction_id, detail)
         VALUES ($1, $2::reconciliation_source, $3, $4::reconciliation_break_kind,
                 $5, $6, $7, $8, $9::jsonb)`,
        [runId, source, businessDay, item.kind, item.reference,
         item.theirAmountKobo ?? null, item.ourAmountKobo ?? null,
         item.transactionId ?? null, JSON.stringify(item.detail)]);
    }
  });

  return {
    source, businessDay, status, entriesSeen: found.entriesSeen,
    breaks: found.breaks.map((item) => ({ kind: item.kind, reference: item.reference })),
    ourTotalKobo: found.ourTotalKobo,
    theirTotalKobo: found.theirTotalKobo,
  };
}

/** ------------------------------------------------------------- ops surface */

export interface OpenBreak {
  readonly id: string;
  readonly source: ReconciliationSource;
  readonly businessDay: string;
  readonly kind: BreakKind;
  readonly reference: string | null;
  readonly theirAmountKobo: Kobo | null;
  readonly ourAmountKobo: Kobo | null;
  readonly detail: Record<string, unknown>;
  readonly createdAt: Date;
}

/**
 * Every unresolved difference, oldest first. This is the D-7.6 alert's query
 * and the A-3.8 console's list: handoff §7.5 says a difference opens a ticket,
 * and until there is a ticketing integration this table *is* the ticket.
 */
export async function openBreaks(
  client: PoolClient, limit = 200,
): Promise<OpenBreak[]> {
  const { rows } = await client.query<{
    // Rendered in SQL, not in JavaScript: a DATE comes back as a Date at local
    // midnight, and `toISOString()` on that reports the previous day for any
    // timezone east of UTC -- Lagos included, which is where this runs.
    id: string; source: ReconciliationSource; business_day: string; kind: BreakKind;
    reference: string | null; their_amount_kobo: string | null;
    our_amount_kobo: string | null; detail: Record<string, unknown>;
    created_at: Date;
  }>(`SELECT id, source, to_char(business_day, 'YYYY-MM-DD') AS business_day,
             kind, reference, their_amount_kobo,
             our_amount_kobo, detail, created_at
        FROM reconciliation_breaks
       WHERE status = 'open'
       ORDER BY business_day ASC, created_at ASC
       LIMIT $1`, [limit]);

  return rows.map((row) => ({
    id: row.id,
    source: row.source,
    businessDay: row.business_day,
    kind: row.kind,
    reference: row.reference,
    theirAmountKobo: row.their_amount_kobo === null
      ? null : koboFromDb(row.their_amount_kobo),
    ourAmountKobo: row.our_amount_kobo === null
      ? null : koboFromDb(row.our_amount_kobo),
    detail: row.detail,
    createdAt: row.created_at,
  }));
}

/**
 * Close a break with an explanation. Nothing about the finding itself can be
 * changed -- the table's trigger enforces that, not this function.
 *
 * `actor` is recorded here because there is no `audit_log` table yet (B-6.40).
 * When there is, this is one of the actions that must write to it.
 */
export async function resolveBreak(
  client: PoolClient, breakId: string, actor: string, note: string,
): Promise<boolean> {
  if (!note.trim()) {
    throw new Error("a reconciliation break cannot be closed without an explanation");
  }
  const { rowCount } = await client.query(
    `UPDATE reconciliation_breaks
        SET status = 'resolved', resolution_note = $2, resolved_by = $3,
            resolved_at = now()
      WHERE id = $1 AND status = 'open'`, [breakId, note.trim(), actor]);
  return (rowCount ?? 0) > 0;
}

/** -------------------------------------------------------------- the job */

export interface DailyReconciliation {
  readonly partner: ReconciliationReport;
  readonly aggregator: ReconciliationReport;
}

/** Both sources for one day. The scheduled job and the CLI both call this. */
export async function reconcileDay(
  accounts: AccountsProvider, bills: BillsProvider, businessDay: string,
): Promise<DailyReconciliation> {
  return {
    partner: await reconcilePartner(accounts, businessDay),
    aggregator: await reconcileAggregator(bills, businessDay),
  };
}

/**
 * Run yesterday if it has not been run. Called hourly rather than at a fixed
 * time: a process that restarts at midnight would otherwise skip a day, and a
 * skipped day is a day gate two cannot count.
 */
export async function ensureYesterdayReconciled(
  accounts: AccountsProvider, bills: BillsProvider, now = new Date(),
): Promise<DailyReconciliation | null> {
  const day = previousBusinessDay(now);
  const { rows } = await withTransaction((client) => client.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM reconciliation_runs
      WHERE business_day = $1 AND status <> 'failed'`, [day]));
  if (Number(rows[0]!.count) >= 2) return null;
  return reconcileDay(accounts, bills, day);
}
