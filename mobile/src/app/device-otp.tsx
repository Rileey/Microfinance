/**
 * Confirm a new device. Spec: M-2.4, M-7.1, M-11.9h.
 *
 * Reached when a password was right but the phone is new to the account. Worth
 * saying plainly on screen: confirming does not lift every limit — a freshly
 * confirmed device is **capped, not blocked**, for its first few days
 * (`NEW_DEVICE_CAP`), and a user who is told that here will not read a later
 * refusal as a fault.
 */
import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { confirmDevice } from "../api/auth";
import { messageFor } from "../api/errors";
import { formatPhone } from "../auth/phone";
import { pendingDeviceLogin } from "../auth/signupDraft";
import { useSession } from "../auth/SessionProvider";
import { toSession } from "../auth/session";
import { Button } from "../components/Button";
import { Screen } from "../components/Screen";
import { Text } from "../components/Text";
import { TextField } from "../components/TextField";
import { space } from "../theme/theme";

export default function DeviceOtp() {
  const { signIn } = useSession();
  const phone = pendingDeviceLogin.phone;
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  if (!phone) {
    return (
      <Screen>
        <View style={{ gap: space.md, paddingTop: space.xl }}>
          <Text variant="title">Start again</Text>
          <Text variant="body" tone="secondary">
            This sign-in timed out. Enter your details again.
          </Text>
          <Button label="Back to sign in" onPress={() => { router.replace("/sign-in"); }} />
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
      const confirmed = await confirmDevice(phone, code);
      pendingDeviceLogin.clear();
      await signIn(toSession(confirmed));
      router.replace("/");
    } catch (failure) {
      setError(messageFor(failure));
      setCode("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <View style={{ gap: space.lg, paddingTop: space.xl }}>
        <View style={{ gap: space.sm }}>
          <Text variant="title">Is this you?</Text>
          <Text variant="body" tone="secondary">
            We don&apos;t know this phone yet, so we sent a code to{" "}
            {formatPhone(phone)}.
          </Text>
        </View>

        <TextField
          label="6-digit code"
          value={code}
          onChangeText={(text) => {
            setCode(text.replace(/\D/g, "").slice(0, 6));
            setError(undefined);
          }}
          keyboardType="number-pad"
          autoComplete="sms-otp"
          textContentType="oneTimeCode"
          maxLength={6}
          autoFocus
          {...(error === undefined ? {} : { error })}
        />

        <Button label="Confirm this device" busy={busy} onPress={() => { void submit(); }} />
        <Text variant="caption" tone="secondary">
          A new device has a lower limit for its first few days. Nothing is
          blocked — larger payments wait a little.
        </Text>
      </View>
    </Screen>
  );
}
