/**
 * M-4.1 — phone entry. The first screen of a sign-up.
 *
 * The number is normalised before it is sent (`+234…`), because the server
 * matches on the exact string it was given: `08031234567` at sign-up and
 * `+2348031234567` at login would be two different accounts.
 *
 * The reply says nothing about whether the number already has an account --
 * deliberately, on the server's side, so this screen cannot become a way to
 * find out who banks here. The next screen is the same either way.
 */
import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { sendOtp } from "../api/auth";
import { messageFor } from "../api/errors";
import { normalisePhone } from "../auth/phone";
import { signupDraft } from "../auth/signupDraft";
import { Button } from "../components/Button";
import { Screen } from "../components/Screen";
import { Text } from "../components/Text";
import { TextField } from "../components/TextField";
import { space } from "../theme/theme";

export default function SignUp() {
  const [input, setInput] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const submit = async (): Promise<void> => {
    const phone = normalisePhone(input);
    if (!phone) {
      setError("Enter a Nigerian mobile number, like 0803 123 4567.");
      return;
    }

    setBusy(true);
    setError(undefined);
    try {
      await sendOtp(phone);
      signupDraft.startWithPhone(phone);
      router.push("/sign-up-otp");
    } catch (failure) {
      setError(messageFor(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <View style={{ gap: space.lg, paddingTop: space.xl }}>
        <View style={{ gap: space.sm }}>
          <Text variant="title">What&apos;s your number?</Text>
          <Text variant="body" tone="secondary">
            We&apos;ll text you a 6-digit code to confirm it.
          </Text>
        </View>

        <TextField
          label="Phone number"
          value={input}
          onChangeText={(text) => { setInput(text); setError(undefined); }}
          placeholder="0803 123 4567"
          keyboardType="phone-pad"
          autoComplete="tel"
          textContentType="telephoneNumber"
          autoFocus
          returnKeyType="go"
          onSubmitEditing={() => { void submit(); }}
          {...(error === undefined ? {} : { error })}
        />

        <Button label="Send code" busy={busy} onPress={() => { void submit(); }} />

        <Button
          label="I already have an account"
          variant="secondary"
          onPress={() => { router.replace("/sign-in"); }}
        />
      </View>
    </Screen>
  );
}
