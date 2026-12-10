/**
 * Money in and money out. Spec: M-0.4, M-3.7 (blocker), M-3.8, M-3.9.
 *
 * Money is an integer number of kobo everywhere in this app, exactly as it is
 * on the backend's ledger. These two functions are the only places a kobo
 * integer becomes text and the only place text becomes kobo. Nothing else in
 * the app may do arithmetic on a formatted string or push a money value
 * through a float: `0.1 + 0.2` is how a wallet loses a kobo, and a wallet that
 * shows a wrong balance once has lost the user (M-0.1).
 *
 * **Deviation from M-3.8, stated deliberately.** The spec writes
 * `parseNairaInput(text: string): number`. This returns `number | null`. There
 * is no number that can safely stand for "that was not an amount": `NaN`
 * survives arithmetic silently and `0` is a legitimate input. `null` cannot be
 * added to anything, so a caller that forgets to check fails loudly at the
 * keypad rather than quietly at the ledger.
 */

const KOBO_IN_NAIRA = 100;

/** The naira sign, held here so no screen types a currency symbol. */
const SIGN = "₦";

/**
 * `125000` -> `"NGN 1,250.00"` with the naira sign. Always two decimals, even
 * on a whole naira: a column of amounts that sometimes shows kobo and
 * sometimes does not is read wrong at a glance.
 */
export function formatNaira(amountKobo: number): string {
  if (!Number.isInteger(amountKobo)) {
    // A non-integer here means kobo was divided somewhere upstream. Rendering
    // it would hide the bug behind a plausible-looking number.
    throw new TypeError(`amountKobo must be a whole number of kobo: ${amountKobo}`);
  }

  const negative = amountKobo < 0;
  const absolute = Math.abs(amountKobo);
  const naira = Math.trunc(absolute / KOBO_IN_NAIRA);
  const kobo = absolute % KOBO_IN_NAIRA;

  const grouped = String(naira).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${SIGN}${grouped}.${String(kobo).padStart(2, "0")}`;
}

/**
 * What the user typed -> kobo, or `null` if it was not a clean amount.
 *
 * Accepts the shapes a keypad and a paste actually produce: `1250`,
 * `1,250.00`, a leading naira sign, and surrounding spaces. Refuses everything else,
 * including a negative (an amount field never means "take money back"), an
 * exponent, more than two decimal places, and a bare separator.
 */
export function parseNairaInput(text: string): number | null {
  // Outer whitespace is a paste artefact; inner whitespace is not grouping we
  // recognise, so `1 250` is refused rather than read as twelve hundred and fifty.
  const cleaned = text.trim().replace(SIGN, "").replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;

  const [whole = "0", fraction = ""] = cleaned.split(".");
  // Built by digits rather than by multiplying a parsed float: `1.1 * 100` is
  // `110.00000000000001`, and that is the whole reason this file exists.
  const kobo = Number(whole) * KOBO_IN_NAIRA + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(kobo) ? kobo : null;
}
