/**
 * Money is an integer count of kobo. Never a float, never a formatted string.
 * Spec: BACKEND_DEV_SPEC.md B-0.4 / B-4.13, handoff 5.4.1.
 */

/** Branded so a plain number cannot be passed where kobo is required. */
export type Kobo = number & { readonly __kobo: unique symbol };

const KOBO_PER_NAIRA = 100;

/** Largest value we accept: keeps every intermediate inside a safe integer. */
const MAX_KOBO = 9_007_199_254_740_991; // Number.MAX_SAFE_INTEGER

export function kobo(value: number): Kobo {
  if (!Number.isInteger(value)) {
    throw new RangeError(`money must be an integer number of kobo, got ${value}`);
  }
  if (Math.abs(value) > MAX_KOBO) {
    throw new RangeError(`money out of safe integer range: ${value}`);
  }
  return value as Kobo;
}

/** Naira -> kobo. Accepts at most two decimal places. */
export function nairaToKobo(naira: number): Kobo {
  const scaled = Math.round(naira * KOBO_PER_NAIRA);
  if (Math.abs(scaled - naira * KOBO_PER_NAIRA) > 1e-6) {
    throw new RangeError(`naira value has sub-kobo precision: ${naira}`);
  }
  return kobo(scaled);
}

/**
 * Display form, shared with the mobile app's formatNaira (MOBILE_DEV_SPEC M-3.7).
 * Always the naira sign, thousands separators and two decimals.
 */
export function formatNaira(amount: number): string {
  const negative = amount < 0;
  const abs = Math.abs(amount);
  const whole = Math.trunc(abs / KOBO_PER_NAIRA);
  const fraction = abs % KOBO_PER_NAIRA;
  const grouped = whole.toLocaleString("en-NG");
  return `${negative ? "-" : ""}₦${grouped}.${String(fraction).padStart(2, "0")}`;
}

/** Postgres BIGINT arrives as a string; never parseFloat it. */
export function koboFromDb(value: string | number | null): Kobo {
  if (value === null) return kobo(0);
  if (typeof value === "number") return kobo(value);
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) throw new RangeError(`unparseable kobo from db: ${value}`);
  return kobo(parsed);
}
