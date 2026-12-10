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
