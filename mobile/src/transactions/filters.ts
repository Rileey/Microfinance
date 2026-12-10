/**
 * The filters History offers, and the query they become.
 *
 * The server matches `type` exactly (`t.type = $2`), not as a prefix, so
 * there is no single request for "all bills": each option names one server
 * type. "Everything" sends no `type` at all rather than a wildcard.
 *
 * Periods are computed from a `now` passed in, so the boundary is testable
 * and so a screen left open overnight is not quietly filtering against
 * yesterday's midnight.
 */

export interface Filter {
  readonly code: string;
  readonly name: string;
}

/** Each is one exact type from the backend, or "" for no filter. */
export const kinds: readonly Filter[] = [
  { code: "", name: "Everything" },
  { code: "funding", name: "Money in" },
  { code: "transfer.out", name: "Transfers" },
  { code: "bills.airtime", name: "Airtime" },
  { code: "bills.data", name: "Data" },
  { code: "bills.electricity", name: "Electricity" },
  { code: "bills.tv", name: "Cable TV" },
];

export const periods: readonly Filter[] = [
  { code: "all", name: "All time" },
  { code: "month", name: "This month" },
  { code: "90", name: "Last 90 days" },
];

export interface Query {
  readonly type?: string | undefined;
  readonly from?: string | undefined;
}

/**
 * An unknown code means no narrowing. A filter that cannot be read should
 * show everything, never nothing: an empty list reads as "you have no
 * transactions", which would be a lie.
 */
export function queryFor(kind: string, period: string, now: Date = new Date()): Query {
  const query: { type?: string; from?: string } = {};
  if (kind !== "") query.type = kind;

  if (period === "month") {
    query.from = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
  } else if (period === "90") {
    const start = new Date(now.getTime());
    start.setDate(start.getDate() - 90);
    query.from = start.toISOString();
  }

  return query;
}

/** What the screen says when a filter matches nothing. */
export function emptyFor(kind: string, period: string): string {
  const named = kinds.find((k) => k.code === kind);
  // "over the last 90 days", not "in the last 90 days": the Money in filter
  // would otherwise produce "No money in in the last 90 days".
  const when = period === "month" ? " this month"
    : period === "90" ? " over the last 90 days"
    : "";

  if (kind === "" || named === undefined) {
    return when === ""
      ? "Nothing here yet."
      : `Nothing${when}.`;
  }
  return `No ${named.name.toLowerCase()}${when}.`;
}
