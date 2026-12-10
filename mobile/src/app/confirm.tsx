/**
 * M-4.10 **[BLOCKER]** — confirm, then PIN. Built once, used by every money
 * flow. Also M-2.18, M-2.21, M-5, M-11.9f.
 *
 * Two steps on one screen. The first shows what is about to happen: amount,
 * fee, who is being paid, total. The second takes the PIN, which is what
 * authorises the debit -- every debit, every time. Biometrics do not authorise
 * money (M-4.10); they will unlock the app, and that is all.
 *
 * The rules that cost money if they are got wrong, and how each is kept:
 *
 *   - **Exactly one request per tap**, through `createSubmitGuard`: a second
 *     tap arrives before React has re-rendered, so a state flag set in the
 *     same tick would not have been seen yet.
 *   - **The same idempotency key for every retry** of this intent, made when
 *     the intent was created (M-2.18).
 *   - **A timeout is not a failure.** It lands on Pending, which is the
 *     truthful answer: the purchase may well have gone through (M-2.21, M-5).
 *
 * The last two live in `payments/submit.ts` rather than in this file, because
 * they are the rules that cost money when they are wrong and a rule that can
 * only be checked by tapping a phone is a rule the next refactor breaks.
 * `submit.test.ts` checks them; this screen is the part that cannot be.
 *   - **No way back into a resubmit.** The header's back button is gone during
 *     submission, and the result screen replaces this one in the stack.
 */
import { router } from "expo-router";
import { useRef, useState } from "react";
import { View } from "react-native";
import { Button } from "../components/Button";
import { Card } from "../components/Card";
import { PinPad } from "../components/PinPad";
import { Screen } from "../components/Screen";
import { Text } from "../components/Text";
import { asClock, useCountdown } from "../hooks/useCountdown";
import { formatNaira } from "../money/naira";
import { payment } from "../payments/intent";
import { createSubmitGuard, submitPayment } from "../payments/submit";
import { color, space } from "../theme/theme";

export default function Confirm() {
  const intent = payment.current;
  const [step, setStep] = useState<"review" | "pin">("review");
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string>();
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const guard = useRef(createSubmitGuard());
  const lockSeconds = useCountdown(lockedUntil);

  if (!intent) {
    return (
      <Screen>
        <View style={{ gap: space.md, paddingTop: space.xl }}>
          <Text variant="title">Nothing to confirm</Text>
          <Text variant="body" tone="secondary">
            This payment is no longer in progress. Start it again from Home.
          </Text>
          <Button label="Back to Home" onPress={() => { router.replace("/"); }} />
        </View>
      </Screen>
    );
  }

  const submit = async (): Promise<void> => {
    if (pin.length !== 4) {
      setError("Enter your 4-digit PIN.");
      return;
    }

    setBusy(true);
    setError(undefined);

    // The guard is what makes a double tap one request: `run` ignores a call
    // that arrives while another is in flight, before any re-render (M-9.4).
    const result = await guard.current.run(() => submitPayment(intent, pin));
    if (!result) return;          // a second tap; the first one is doing it

    setBusy(false);

    switch (result.kind) {
      case "settled":
        payment.settle(result.outcome);
        router.replace("/result");
        return;
      case "pinLocked":
        setLockedUntil(result.lockedUntil);
        setError(result.message);
        setPin("");
        return;
      case "pinInvalid":
      case "refused":
        // Nothing moved. The form is still behind this screen, so the user can
        // go back and change it.
        setError(result.message);
        setPin("");
    }
  };

  const locked = lockSeconds > 0;

  return (
    <Screen>
      <View style={{ gap: space.lg, paddingTop: space.lg }}>
        <Card style={{ gap: space.md }}>
          <Text variant="label" tone="secondary">{intent.title}</Text>
          <Text variant="display">{formatNaira(intent.amountKobo)}</Text>

          <View style={{ gap: space.sm }}>
            <Line label="To" value={intent.target} />
            {intent.targetDetail ? <Line label="" value={intent.targetDetail} /> : null}
            <Line
              label="Fee"
              value={intent.feeKobo === null
                ? "Confirmed on your receipt"
                : formatNaira(intent.feeKobo)}
            />
            <View style={{ height: 1, backgroundColor: color.border }} />
            <Line
              label="Total"
              value={intent.feeKobo === null
                ? formatNaira(intent.amountKobo)
                : formatNaira(intent.amountKobo + intent.feeKobo)}
              strong
            />
          </View>
        </Card>

        {step === "review" ? (
          <>
            <Button label="Confirm" onPress={() => { setStep("pin"); }} />
            <Button
              label="Go back"
              variant="secondary"
              onPress={() => { payment.clear(); router.back(); }}
            />
          </>
        ) : (
          <View style={{ gap: space.md }}>
            <Text variant="bodyStrong" style={{ textAlign: "center" }}>
              Enter your PIN to pay
            </Text>
            <PinPad value={pin} onChange={(next) => { setPin(next); setError(undefined); }}
              disabled={busy || locked} />

            {error ? (
              <Text variant="caption" style={{ textAlign: "center" }}>{error}</Text>
            ) : null}
            {locked ? (
              <Text variant="caption" tone="secondary" style={{ textAlign: "center" }}>
                Try again in {asClock(lockSeconds)}.
              </Text>
            ) : null}

            <Button
              label={busy ? "Paying…" : "Pay"}
              busy={busy}
              disabled={locked || pin.length !== 4}
              onPress={() => { void submit(); }}
            />
            <Text variant="caption" tone="secondary" style={{ textAlign: "center" }}>
              Your PIN authorises this payment. We never ask for it by phone or
              message.
            </Text>
          </View>
        )}
      </View>
    </Screen>
  );
}

function Line({ label, value, strong = false }: {
  readonly label: string; readonly value: string; readonly strong?: boolean;
}) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space.md }}>
      <Text variant="body" tone="secondary">{label}</Text>
      <Text variant={strong ? "bodyStrong" : "body"} style={{ flexShrink: 1, textAlign: "right" }}>
        {value}
      </Text>
    </View>
  );
}
