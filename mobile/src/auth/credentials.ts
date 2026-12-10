/**
 * Client-side credential rules. Spec: M-4.3, M-0.7.
 *
 * These exist to save a round trip and give fast feedback. **They are not the
 * enforcement point** -- the server checks the same rules and its answer is
 * the one that counts (M-0.7). They are kept deliberately identical to the
 * server's (`backend/src/auth/credentials.ts`) so a user is never told "fine"
 * here and "weak" there.
 */

/** A sequence, run forwards or backwards: 1234, 4321, 0123. */
const isSequence = (pin: string): boolean => {
  const digits = [...pin].map(Number);
  const step = (digits[1] ?? 0) - (digits[0] ?? 0);
  if (step !== 1 && step !== -1) return false;
  return digits.every((digit, index) =>
    index === 0 || digit - (digits[index - 1] ?? 0) === step);
};

/** `null` when the PIN is fine; otherwise the sentence to show. */
export function pinProblem(pin: string): string | null {
  if (!/^\d{4}$/.test(pin)) return "Your PIN is exactly 4 digits.";
  if (/^(\d)\1{3}$/.test(pin)) return "Four of the same digit is too easy to guess.";
  if (isSequence(pin)) return "A run of digits like 1234 is too easy to guess.";
  return null;
}

/** `null` when the password is fine; otherwise the sentence to show. */
export function passwordProblem(password: string): string | null {
  // A length floor is worth more than every character-class rule together,
  // and it is the only rule the server enforces (B-6.65 is still open).
  if (password.length < 8) return "Use at least 8 characters.";
  return null;
}
