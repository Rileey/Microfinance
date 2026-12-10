/**
 * Reconcile one day from the command line. Spec: B-8.11, ADMIN A-3.8, D-11.1.
 *
 *   npm run reconcile                 # yesterday
 *   npm run reconcile -- 2026-12-09   # a named day, re-runnable
 *
 * This exists because the admin console does not (A-3.8 is unbuilt), and gate
 * two needs a human able to run and read a day *now*. It prints the breaks
 * rather than just a count: a reconciliation whose output is a number nobody
 * can act on has not reconciled anything.
 */
import { closePool, withTransaction } from "../db/pool.ts";
import { formatNaira } from "../money/kobo.ts";
import { sandboxProviders } from "../providers/sandbox.ts";
import { openBreaks, previousBusinessDay, reconcileDay } from "../reconciliation/daily.ts";

const day = process.argv[2] ?? previousBusinessDay();
if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
  console.error(`usage: npm run reconcile -- YYYY-MM-DD (got ${day})`);
  process.exit(2);
}

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(2);
}

// Same gap as `main.ts`: no partner adapter exists yet (B-12.1), so the only
// providers available are the sandbox's. A real deployment wires the chosen
// partner here, and nothing else in this file changes.
if (process.env.PROVIDER_MODE !== "sandbox") {
  console.error(
    "no live provider adapters exist yet (B-12.1 is open). "
    + "Set PROVIDER_MODE=sandbox to reconcile against the sandbox's own books.");
  process.exit(2);
}

const providers = sandboxProviders(process.env.WEBHOOK_SECRET ?? "unused-for-reconciliation");
const result = await reconcileDay(providers.accounts, providers.bills, day);

for (const report of [result.partner, result.aggregator]) {
  console.log(
    `${report.source.padEnd(10)} ${report.businessDay}  ${report.status.toUpperCase()}`
    + `  entries=${report.entriesSeen}`
    + `  ours=${formatNaira(report.ourTotalKobo)}`
    + `  theirs=${formatNaira(report.theirTotalKobo)}`);
}

const open = await withTransaction((client) => openBreaks(client));
if (open.length > 0) {
  console.log(`\n${open.length} open break(s):`);
  for (const item of open) {
    console.log(
      `  ${item.businessDay} ${item.source.padEnd(10)} ${item.kind.padEnd(19)}`
      + ` ${item.reference ?? "-"}`
      + `  theirs=${item.theirAmountKobo === null ? "-" : formatNaira(item.theirAmountKobo)}`
      + `  ours=${item.ourAmountKobo === null ? "-" : formatNaira(item.ourAmountKobo)}`);
  }
}

await closePool();
// Non-zero on breaks, so a scheduled run or a CI check fails loudly. Gate two
// counts days with zero unexplained differences, and this is that signal.
process.exit(open.length > 0 ? 1 : 0);
