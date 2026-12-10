/**
 * One payment, from the moment the user commits to it. Spec: M-2.18
 * (blocker), M-4.10 (blocker), M-5.
 *
 * Every money flow -- airtime, data, electricity, TV, transfer -- builds one
 * of these and hands it to the confirm-and-PIN screen. That screen is built
 * once and reused, which is what M-4.10 asks for, and this is the shape that
 * lets it be: it knows what to show and how to submit, and nothing else about
 * the flow that made it.
 *
 * **The idempotency key is made here, once, when the intent is created**, and
 * it is the same key for every retry of this payment. That is the difference
 * between a retried purchase and a second one. A new key is made only when the
 * user starts something genuinely new -- which is why "Try again" on a failed
 * payment goes back to the form rather than resubmitting this intent.
 */
export interface PaymentOutcome {
  readonly status: "successful" | "pending" | "failed";
  readonly transactionId: string | null;
  /** Shown on the result screen; already a sentence, never a server string. */
  readonly note?: string | undefined;
  /**
   * Set only by a transfer the server will let the user save as a payee.
   * Offering it is the result screen's job, because "save this person" makes
   * sense the moment the money has gone and nowhere else.
   */
  readonly saveable?: {
    readonly orderId: string;
    readonly accountName: string;
  } | undefined;
  /**
   * Set only by a transfer still cooling off, which is the one state where
   * the money can still be called back. The copy tells the user they can
   * cancel, so the button has to be there.
   */
  readonly cancellable?: { readonly orderId: string } | undefined;
}

export interface PaymentIntent {
  /** "MTN airtime", "Ikeja Electric", "Transfer to GTBank". */
  readonly title: string;
  /** Who or what is being paid: a phone number, a meter, an account name. */
  readonly target: string;
  /** A second line of detail, where there is one. */
  readonly targetDetail?: string | undefined;
  readonly amountKobo: number;
  /**
   * From the server when the server offers one. There is no quote endpoint
   * yet, so for now this is `null` and the confirm screen says the fee is
   * confirmed on the receipt rather than claiming a number. M-4.10 is explicit
   * that the fee comes from the server and is never computed in the app; the
   * app honours that by refusing to invent it.
   */
  readonly feeKobo: number | null;
  readonly idempotencyKey: string;
  /** Does the payment. Called once, from the confirm screen, with the PIN. */
  submit(pin: string): Promise<PaymentOutcome>;
}

/**
 * Where the idempotency key comes from. Injected rather than imported, for the
 * same reason the API client's token provider is: `expo-crypto` is a native
 * module, and a module that reaches for one cannot be tested on Node. Installed
 * once, at the app root. Not installed is a loud failure, not a silent
 * fallback -- a weak key here would be a duplicate payment.
 */
let makeKey: () => string = () => {
  throw new Error("no idempotency key generator installed; call installKeyGenerator");
};

export function installKeyGenerator(generator: () => string): void {
  makeKey = generator;
}

let pending: PaymentIntent | null = null;
let outcome: (PaymentOutcome & { intent: PaymentIntent }) | null = null;

export const payment = {
  /** Called by a flow screen when the user taps Continue. Makes the key. */
  begin(intent: Omit<PaymentIntent, "idempotencyKey">): PaymentIntent {
    const made: PaymentIntent = { ...intent, idempotencyKey: makeKey() };
    pending = made;
    outcome = null;
    return made;
  },

  get current(): PaymentIntent | null { return pending; },

  /** The confirm screen records what happened; the result screen reads it. */
  settle(result: PaymentOutcome): void {
    if (pending) outcome = { ...result, intent: pending };
    pending = null;
  },

  get result(): (PaymentOutcome & { intent: PaymentIntent }) | null { return outcome; },

  clear(): void { pending = null; outcome = null; },
};
