/**
 * The back-off used when a provider has not given a definite answer.
 * Spec: handoff 6.3.8 (bills), 6.4 (transfers); B-5.3.
 *
 * Shared by both flows deliberately. The schedule is a money rule -- how many
 * times we are willing to ask before a human looks at it -- and two copies
 * would drift until bills and transfers gave up at different points.
 */

/** handoff 6.3.8: "requery ... on a back-off schedule". */
const BACKOFF_MINUTES = [1, 5, 15, 60] as const;

export const MAX_REQUERY_ATTEMPTS = BACKOFF_MINUTES.length;

/**
 * `attemptsSoFar` counts requeries already made, so the first provider call
 * does not consume one: a purchase or transfer that comes back unknown is
 * scheduled with `requeryDelayMinutes(0)` and still gets the full four asks.
 */
export function requeryDelayMinutes(attemptsSoFar: number): number {
  const index = Math.min(attemptsSoFar, BACKOFF_MINUTES.length - 1);
  return BACKOFF_MINUTES[index]!;
}

/**
 * What a thrown provider call means: unknown, never failed.
 *
 * Four call sites needed this and each had its own copy. It is the single most
 * important inference in the codebase -- a socket timeout says nothing about
 * whether the provider delivered -- so it gets one definition that cannot be
 * written differently in a fifth place.
 */
export function unknownFromError(error: unknown): { status: "unknown"; reason: string } {
  return {
    status: "unknown",
    reason: error instanceof Error ? error.message : String(error),
  };
}

/** Money a human has to deal with, for the D-7.3 pending-age alert. */
export interface StuckMoney {
  readonly count: number;
  readonly oldestCreatedAt: Date | null;
  readonly totalKobo: number;
}

export function toStuckMoney(
  row: { count: string; oldest: Date | null; total: string },
): StuckMoney {
  return {
    count: Number(row.count),
    oldestCreatedAt: row.oldest,
    totalKobo: Number(row.total),
  };
}
