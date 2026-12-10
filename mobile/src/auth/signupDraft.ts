/**
 * What a sign-up has collected so far. Spec: M-2.22, M-4.2, M-4.3.
 *
 * In memory, for the two minutes a sign-up takes, and never written anywhere.
 * It exists so the sign-up token does not travel as a navigation parameter:
 * route params end up in navigation state, in deep links and in any debugging
 * tool attached to the router, and a token that creates an account does not
 * belong in any of them.
 *
 * It is cleared when the account is made, and lost on reload -- which is the
 * right outcome, because the OTP is five minutes old and the user should
 * start again rather than resume a sign-up the server has forgotten.
 */
interface Draft {
  phone: string | null;
  signupToken: string | null;
  /** M-2.18: one key for this registration, reused if the attempt is retried. */
  intent: string | null;
}

const draft: Draft = { phone: null, signupToken: null, intent: null };

export const signupDraft = {
  get phone(): string | null { return draft.phone; },
  get signupToken(): string | null { return draft.signupToken; },
  get intent(): string | null { return draft.intent; },

  startWithPhone(phone: string): void {
    draft.phone = phone;
    draft.signupToken = null;
    draft.intent = null;
  },
  holdToken(token: string, intent: string): void {
    draft.signupToken = token;
    draft.intent = intent;
  },
  clear(): void {
    draft.phone = null;
    draft.signupToken = null;
    draft.intent = null;
  },
};

/**
 * The same idea for a sign-in that needs a device OTP: the phone number is
 * held for the length of one screen transition and nowhere else.
 */
let pendingPhone: string | null = null;

export const pendingDeviceLogin = {
  get phone(): string | null { return pendingPhone; },
  start(phone: string): void { pendingPhone = phone; },
  clear(): void { pendingPhone = null; },
};
