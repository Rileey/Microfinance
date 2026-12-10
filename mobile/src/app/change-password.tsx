/**
 * Change the sign-in password. The PIN authorises it, which is the server's
 * rule (`POST /me/password` verifies the PIN before it touches the password):
 * holding a signed-in phone is not enough to take the account over.
 *
 * Like a PIN change, this ends every session including this one.
 */
import { router } from "expo-router";
import { useRef, useState } from "react";
import { View } from "react-native";
import { changePassword } from "../api/account";
import { newIntent } from "../api/auth";
import { messageFor } from "../api/errors";
import { passwordProblem } from "../auth/credentials";
import { useSession } from "../auth/SessionProvider";
import { Button } from "../components/Button";
import { Card } from "../components/Card";
import { PinPad } from "../components/PinPad";
import { Screen } from "../components/Screen";
import { Text } from "../components/Text";
import { TextField } from "../components/TextField";
import { space } from "../theme/theme";

export default function ChangePassword() {
  const { signOut } = useSession();
  const [step, setStep] = useState<"password" | "pin" | "done">("password");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const key = useRef(newIntent());

  if (step === "done") {
    return (
      <Screen>
        <View style={{ gap: space.lg, paddingTop: space.xl }}>
          <Text variant="title">Your password is changed</Text>
          <Text variant="body" tone="secondary">
            Every device signed in to this account has been signed out,
            including this one. Sign in with your new password.
          </Text>
          <Button label="Sign in again" onPress={() => { void signOut(); }} />
        </View>
      </Screen>
    );
  }

  const choose = (): void => {
    const problem = passwordProblem(password);
    if (problem) { setError(problem); return; }
    if (password !== again) {
      setError("Those two did not match.");
      return;
    }
    setError(undefined);
    setStep("pin");
  };

  const submit = async (entered: string): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await changePassword({ pin: entered, newPassword: password }, key.current);
      setStep("done");
    } catch (failure) {
      setError(messageFor(failure));
      setPin("");
    } finally {
      setBusy(false);
    }
  };

  if (step === "pin") {
    return (
      <Screen>
        <View style={{ gap: space.lg, paddingTop: space.lg }}>
          <View style={{ gap: space.xs }}>
            <Text variant="title">Enter your PIN</Text>
            <Text variant="body" tone="secondary">
              Your PIN confirms this is you.
            </Text>
          </View>
          <PinPad
            value={pin}
            disabled={busy}
            onChange={(next) => {
              setPin(next);
              if (next.length === 4) void submit(next);
            }}
          />
          {error ? <Text variant="caption">{error}</Text> : null}
          <Button
            label="Back"
            variant="secondary"
            onPress={() => { setStep("password"); setPin(""); setError(undefined); }}
          />
        </View>
      </Screen>
    );
  }

  return (
    <Screen>
      <View style={{ gap: space.lg, paddingTop: space.lg }}>
        <Text variant="title">Choose a new password</Text>

        <TextField
          label="New password"
          value={password}
          onChangeText={(text) => { setPassword(text); setError(undefined); }}
          secureTextEntry
          autoCapitalize="none"
        />
        <TextField
          label="New password again"
          value={again}
          onChangeText={(text) => { setAgain(text); setError(undefined); }}
          secureTextEntry
          autoCapitalize="none"
        />

        {error ? <Text variant="caption">{error}</Text> : null}

        <Card>
          <Text variant="caption" tone="secondary">
            Changing your password signs out every device, including this one.
          </Text>
        </Card>

        <Button label="Continue" onPress={choose} />
        <Button label="Cancel" variant="secondary" onPress={() => { router.back(); }} />
      </View>
    </Screen>
  );
}
