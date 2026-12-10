/**
 * Sign in. Spec: M-2.4, M-7.1.
 *
 * Two outcomes, both 200 and neither an error: a session, or an OTP challenge
 * because this device is not one the account knows (B-7.1). The second is a
 * normal part of signing in on a new phone and is shown as a step, not as a
 * failure.
 */
import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { login } from "../api/auth";
import { messageFor } from "../api/errors";
import { normalisePhone } from "../auth/phone";
import { pendingDeviceLogin } from "../auth/signupDraft";
import { useSession } from "../auth/SessionProvider";
import { toSession } from "../auth/session";
import { Button } from "../components/Button";
import { Screen } from "../components/Screen";
import { Text } from "../components/Text";
import { TextField } from "../components/TextField";
import { space } from "../theme/theme";

export default function SignIn() {
  const { signIn } = useSession();
  const [input, setInput] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const submit = async (): Promise<void> => {
    const phone = normalisePhone(input);
    if (!phone) {
      setError("Enter a Nigerian mobile number, like 0803 123 4567.");
      return;
    }
    if (!password) {
      setError("Enter your password.");
      return;
    }

    setBusy(true);
    setError(undefined);
    try {
      const result = await login(phone, password);
      if (result.outcome === "device_otp_required") {
        pendingDeviceLogin.start(phone);
        router.push("/device-otp");
        return;
      }
      await signIn(toSession(result));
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
          <Text variant="title">Welcome back</Text>
          <Text variant="body" tone="secondary">
            Sign in with the number your wallet is registered to.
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
        />
        <TextField
          label="Password"
          value={password}
          onChangeText={(text) => { setPassword(text); setError(undefined); }}
          secret
          returnKeyType="go"
          onSubmitEditing={() => { void submit(); }}
          {...(error === undefined ? {} : { error })}
        />

        <Button label="Sign in" busy={busy} onPress={() => { void submit(); }} />
        <Button
          label="Create an account"
          variant="secondary"
          onPress={() => { router.replace("/sign-up"); }}
        />
      </View>
    </Screen>
  );
}
