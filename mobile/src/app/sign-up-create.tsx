/**
 * M-4.3 — password and transaction PIN.
 *
 * Both are sent once, in a POST body over TLS (M-2.22), and **neither is ever
 * stored on the device**: the app keeps the session the server returns, not
 * the credentials that earned it.
 *
 * The copy makes the PIN's job explicit, because a user who thinks the PIN is
 * a second password will choose it like one: *this PIN authorises every
 * payment.*
 */
import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { register } from "../api/auth";
import { messageFor } from "../api/errors";
import { passwordProblem, pinProblem } from "../auth/credentials";
import { useSession } from "../auth/SessionProvider";
import { signupDraft } from "../auth/signupDraft";
import { toSession } from "../auth/session";
import { Button } from "../components/Button";
import { Screen } from "../components/Screen";
import { Text } from "../components/Text";
import { TextField } from "../components/TextField";
import { space } from "../theme/theme";

export default function SignUpCreate() {
  const { signIn } = useSession();
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [pin, setPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const submit = async (): Promise<void> => {
    const token = signupDraft.signupToken;
    const intent = signupDraft.intent;
    if (!token || !intent) {
      setError("This sign-up timed out. Please start again.");
      return;
    }

    const problem = passwordProblem(password)
      ?? (password === confirmPassword ? null : "The two passwords are different.")
      ?? pinProblem(pin)
      ?? (pin === confirmPin ? null : "The two PINs are different.");
    if (problem) {
      setError(problem);
      return;
    }

    setBusy(true);
    setError(undefined);
    try {
      // The same idempotency key on every retry of this attempt, so a reply
      // that was lost on the way back cannot create a second account.
      const registered = await register({
        signupToken: token, password, pin, idempotencyKey: intent,
      });
      signupDraft.clear();
      await signIn(toSession(registered));
      router.replace("/");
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
          <Text variant="title">Set your password and PIN</Text>
          <Text variant="body" tone="secondary">
            The password signs you in. The PIN authorises every payment — choose
            a different one, and don&apos;t share it with anyone.
          </Text>
        </View>

        <TextField
          label="Password"
          value={password}
          onChangeText={(text) => { setPassword(text); setError(undefined); }}
          secret
          hint="At least 8 characters."
        />
        <TextField
          label="Confirm password"
          value={confirmPassword}
          onChangeText={(text) => { setConfirmPassword(text); setError(undefined); }}
          secret
        />
        <TextField
          label="Transaction PIN"
          value={pin}
          onChangeText={(text) => { setPin(text.replace(/\D/g, "").slice(0, 4)); setError(undefined); }}
          secret
          keyboardType="number-pad"
          maxLength={4}
          hint="4 digits. Not 1234, not four of the same."
        />
        <TextField
          label="Confirm PIN"
          value={confirmPin}
          onChangeText={(text) => { setConfirmPin(text.replace(/\D/g, "").slice(0, 4)); setError(undefined); }}
          secret
          keyboardType="number-pad"
          maxLength={4}
          {...(error === undefined ? {} : { error })}
        />

        <Button label="Create my wallet" busy={busy} onPress={() => { void submit(); }} />
      </View>
    </Screen>
  );
}
