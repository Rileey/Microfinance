/**
 * Turn what the server stores into what a person reads.
 *
 * The server's `type` is a machine vocabulary (`bills.airtime`, `funding`,
 * `transfer.out.reversal`). None of it should ever reach the screen: a user
 * looking for the ₦25,000 that arrived this evening is looking for "Money in",
 * not for "funding". The list below is the backend's full set, read out of the
 * code that writes it rather than guessed.
 */

const labels: Record<string, string> = {
  "bills.airtime": "Airtime",
  "bills.data": "Data",
  "bills.electricity": "Electricity",
  "bills.tv": "Cable TV",
  "bills.refund": "Refund",
  // Written against the float and the revenue account, never a user's wallet,
  // so this should not reach a user's history. Named anyway: a label is
  // cheaper than an enum leaking onto a screen if that ever changes.
  "bills.commission": "Commission",
  funding: "Money in",
  "funding.unmatched": "Money in, being checked",
  "transfer.out": "Transfer",
  "transfer.out.confirmed": "Transfer",
  "transfer.out.reversal": "Transfer returned",
};

/**
 * A type the app has never heard of still has to render. Rather than print the
 * raw enum, take its last segment and capitalise it: a server that adds
 * `bills.betting` tomorrow shows "Betting" on an app shipped today.
 */
export function transactionLabel(type: string): string {
  const known = labels[type];
  if (known !== undefined) return known;
  const tail = type.split(".").pop() ?? "";
  if (tail === "") return "Transaction";
  return tail.charAt(0).toUpperCase() + tail.slice(1).replace(/[_-]+/g, " ");
}

const months = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

function two(n: number): string {
  return n < 10 ? `0${String(n)}` : String(n);
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate();
}

/**
 * When it happened, in the words someone would use out loud.
 *
 * Not `toLocaleDateString`: that prints "10/12/2026", which is the tenth of
 * December to half the world and the twelfth of October to the other half —
 * an unreadable thing to put next to an amount of money. Today and yesterday
 * carry the clock instead of a date, because that is what the user is checking
 * for just after they pay.
 *
 * An unparseable timestamp gives "", so a bad field from the server costs a
 * line of text rather than the whole list.
 */
export function transactionMoment(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  const stamp = at.getTime();
  if (Number.isNaN(stamp)) return "";

  const clock = `${two(at.getHours())}:${two(at.getMinutes())}`;
  if (sameDay(at, now)) return `Today, ${clock}`;

  const yesterday = new Date(now.getTime());
  yesterday.setDate(yesterday.getDate() - 1);
  if (sameDay(at, yesterday)) return `Yesterday, ${clock}`;

  const day = `${String(at.getDate())} ${months[at.getMonth()] ?? ""}`;
  return at.getFullYear() === now.getFullYear()
    ? day
    : `${day} ${String(at.getFullYear())}`;
}

/**
 * The same instant on a receipt, which is a record rather than a notification:
 * always the full date, because "Today" means nothing to someone reading the
 * receipt back next week.
 */
export function receiptMoment(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const day = `${String(at.getDate())} ${months[at.getMonth()] ?? ""} ${String(at.getFullYear())}`;
  return `${day}, ${two(at.getHours())}:${two(at.getMinutes())}`;
}

/** Just the clock, for a sentence that already says which day it means. */
export function clockTime(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  return `${two(at.getHours())}:${two(at.getMinutes())}`;
}
