/**
 * One canonical form for a Nigerian phone number. Spec: M-4.1.
 *
 * The number **is** the account: the backend stores the string it is given and
 * matches on it exactly, with no normalisation of its own. So `08031234567` at
 * sign-up and `+2348031234567` at login would be two different people. This
 * file makes that impossible by converting everything the keypad, the clipboard
 * and the contacts list produce into one form, `+234XXXXXXXXXX`, before any
 * request is built.
 *
 * Nigerian mobile numbers are eleven digits beginning `0`, or ten digits after
 * the country code. Anything else is refused here rather than sent, because a
 * typo that reaches the server costs an SMS and a minute of the user's day.
 */

const COUNTRY = "234";

/** `null` when it is not a number we can send an SMS to. */
export function normalisePhone(input: string): string | null {
  const digits = input.replace(/[\s()\-.]/g, "").replace(/^\+/, "");

  // 0803... (local), 234803... (country code), or 803... (neither)
  const national = digits.startsWith(COUNTRY) ? digits.slice(COUNTRY.length)
    : digits.startsWith("0") ? digits.slice(1)
      : digits;

  // Ten digits, and a Nigerian mobile prefix never starts with 0 or 1.
  if (!/^[2-9]\d{9}$/.test(national)) return null;
  return `+${COUNTRY}${national}`;
}

/** `+2348031234567` -> `0803 123 4567`, for reading back on a screen. */
export function formatPhone(canonical: string): string {
  const national = canonical.replace(`+${COUNTRY}`, "");
  if (national.length !== 10) return canonical;
  return `0${national.slice(0, 3)} ${national.slice(3, 6)} ${national.slice(6)}`;
}
