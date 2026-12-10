/**
 * M-4.2 — the 6-digit code.
 *
 * Three things the handoff insists on and this screen does: a **visible
 * countdown** to the five-minute expiry; a resend that is disabled during a
 * cooldown and **permanently after three**, with a route to support rather
 * than a dead end; and wrong/expired/limit told apart, because "try again" is
 * useless advice for a code that has expired.
 */
import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { sendOtp, verifyOtp, newIntent } from "../api/auth";
import { messageFor } from "../api/errors";
import { formatPhone } from "../auth/phone";
import { signupDraft } from "../auth/signupDraft";
import { Button } from "../components/Button";
import { Screen } from "../components/Screen";
import { Text } from "../components/Text";
import { TextField } from "../components/TextField";
import { asClock, useCountdown } from "../hooks/useCountdown";
import { space } from "../theme/theme";

export default function SignUpOtp() {
  const phone = signupDraft.phone;
  const [code, setCode] = useState("");
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [resendsLeft, setResendsLeft] = useState<number | null>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const secondsLeft = useCountdown(expiresAt);

  // A reload lost the draft. The code is minutes old and the server will not
  // remember it either, so start again rather than pretend to resume.
  if (!phone) {
    return (
      <Screen>
        <View style={{ gap: space.md, paddingTop: space.xl }}>
          <Text variant="title">Start again</Text>
          <Text variant="body" tone="secondary">
            This sign-up timed out. Enter your number again and we&apos;ll send a new code.
          </Text>
          <Button label="Back to sign up" onPress={() => { router.replace("/sign-up"); }} />
        </View>
      </Screen>
    );
  }

  const submit = async (): Promise<void> => {
    if (code.length !== 6) {
      setError("The code is 6 digits.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const { signupToken } = await verifyOtp(phone, code);
      // The key is made here, at the moment the user commits to registering,
      // and reused for every retry of this one attempt (M-2.18).
      signupDraft.holdToken(signupToken, newIntent());
      router.replace("/sign-up-create");
    } catch (failure) {
      setError(messageFor(failure));
      setCode("");
    } finally {
      setBusy(false);
    }
  };

  const resend = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const issued = await sendOtp(phone);
      setExpiresAt(issued.expiresAt);
      setResendsLeft(issued.resendsLeft);
      setCode("");
    } catch (failure) {
      setError(messageFor(failure));
    } finally {
      setBusy(false);
    }
  };

  const exhausted = resendsLeft === 0;

  return (
    <Screen>
      <View style={{ gap: space.lg, paddingTop: space.xl }}>
        <View style={{ gap: space.sm }}>
          <Text variant="title">Enter the code</Text>
          <Text variant="body" tone="secondary">
            Sent to {formatPhone(phone)}.
            {secondsLeft > 0 ? ` Expires in ${asClock(secondsLeft)}.` : ""}
          </Text>
        </View>

        <TextField
          label="6-digit code"
          value={code}
          onChangeText={(text) => {
            setCode(text.replace(/\D/g, "").slice(0, 6));
            setError(undefined);
          }}
          placeholder="123456"
          keyboardType="number-pad"
          // Android fills this from the SMS itself; it is never read without
          // the user choosing it.
          autoComplete="sms-otp"
          textContentType="oneTimeCode"
          maxLength={6}
          autoFocus
          {...(error === undefined ? {} : { error })}
        />

        <Button label="Continue" busy={busy} onPress={() => { void submit(); }} />

        {exhausted ? (
          <Text variant="caption" tone="secondary">
            You&apos;ve used all your resends. Contact support and we&apos;ll help you in.
          </Text>
        ) : (
          <Button
            label={resendsLeft === null ? "Resend code" : `Resend code (${resendsLeft} left)`}
            variant="secondary"
            disabled={busy}
            onPress={() => { void resend(); }}
          />
        )}
      </View>
    </Screen>
  );
}
