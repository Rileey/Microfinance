/**
 * M-4.4 — tier 1 verification with a BVN or NIN.
 *
 * **The failure path is the point of this screen.** On a name or date-of-birth
 * mismatch the server blocks the account, and the app shows "we could not
 * verify these details" and a route to support — never a name, never a date,
 * never a hint about which field disagreed. Anything echoed back from an
 * identity record turns this screen into a confirmation oracle for someone
 * holding a stolen BVN.
 *
 * The identifier is masked the moment it leaves the field (M-7.2), and the
 * lookup can take several seconds, so the button is busy and cannot be
 * double-submitted.
 */
import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { newIntent } from "../api/auth";
import { ApiError } from "../api/errors";
import { maskIdentifier, submitIdentity, type IdentityKind } from "../api/kyc";
import { Button } from "../components/Button";
import { Card } from "../components/Card";
import { Screen } from "../components/Screen";
import { Text } from "../components/Text";
import { TextField } from "../components/TextField";
import { space } from "../theme/theme";

/** BVN and NIN are both eleven digits. */
const isIdentifier = (value: string): boolean => /^\d{11}$/.test(value);
const isDate = (value: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));

export default function Verify() {
  const [kind, setKind] = useState<IdentityKind>("bvn");
  const [identifier, setIdentifier] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [dateOfBirth, setDateOfBirth] = useState("");
  const [error, setError] = useState<string>();
  const [blocked, setBlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [intent] = useState(newIntent);

  const submit = async (): Promise<void> => {
    if (!isIdentifier(identifier)) {
      setError(`Your ${kind.toUpperCase()} is 11 digits.`);
      return;
    }
    if (!firstName.trim() || !lastName.trim()) {
      setError("Enter your first and last name as they appear on your records.");
      return;
    }
    if (!isDate(dateOfBirth)) {
      setError("Enter your date of birth as YYYY-MM-DD.");
      return;
    }

    setBusy(true);
    setError(undefined);
    try {
      await submitIdentity({
        kind,
        identifier,
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        dateOfBirth,
        idempotencyKey: intent,
      });
      router.replace("/");
    } catch (failure) {
      // A mismatch is terminal: the account is blocked and there is nothing
      // to try again, so the screen stops offering a retry it cannot honour.
      if (failure instanceof ApiError && failure.code === "KYC_MISMATCH") {
        setBlocked(true);
        return;
      }
      setError(failure instanceof ApiError ? failure.message
        : "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  if (blocked) {
    return (
      <Screen>
        <View style={{ gap: space.lg, paddingTop: space.xl }}>
          <Text variant="title">We could not verify these details</Text>
          <Text variant="body" tone="secondary">
            Our support team can sort this out with you.
          </Text>
          <Button label="Contact support" onPress={() => { router.replace("/support"); }} />
        </View>
      </Screen>
    );
  }

  return (
    <Screen>
      <View style={{ gap: space.lg, paddingTop: space.lg }}>
        <View style={{ gap: space.sm }}>
          <Text variant="title">Verify your identity</Text>
          <Text variant="body" tone="secondary">
            The CBN requires this before a wallet can hold money. It also gets
            you your account number.
          </Text>
        </View>

        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button
            label="BVN"
            variant={kind === "bvn" ? "primary" : "secondary"}
            style={{ flex: 1 }}
            onPress={() => { setKind("bvn"); setError(undefined); }}
          />
          <Button
            label="NIN"
            variant={kind === "nin" ? "primary" : "secondary"}
            style={{ flex: 1 }}
            onPress={() => { setKind("nin"); setError(undefined); }}
          />
        </View>

        <TextField
          label={`${kind.toUpperCase()} (11 digits)`}
          value={identifier}
          onChangeText={(text) => {
            setIdentifier(text.replace(/\D/g, "").slice(0, 11));
            setError(undefined);
          }}
          keyboardType="number-pad"
          maxLength={11}
          secret
          hint={identifier.length === 11 ? maskIdentifier(identifier) : undefined}
        />
        <TextField
          label="First name"
          value={firstName}
          onChangeText={(text) => { setFirstName(text); setError(undefined); }}
          autoCapitalize="words"
        />
        <TextField
          label="Last name"
          value={lastName}
          onChangeText={(text) => { setLastName(text); setError(undefined); }}
          autoCapitalize="words"
        />
        <TextField
          label="Date of birth"
          value={dateOfBirth}
          onChangeText={(text) => { setDateOfBirth(text.slice(0, 10)); setError(undefined); }}
          placeholder="1990-04-23"
          keyboardType="numbers-and-punctuation"
          maxLength={10}
          {...(error === undefined ? {} : { error })}
        />

        <Button
          label={busy ? "Checking your details…" : "Verify"}
          busy={busy}
          onPress={() => { void submit(); }}
        />

        <Card>
          <Text variant="caption" tone="secondary">
            Your {kind.toUpperCase()} is used once, to confirm who you are. It
            is never shown in full again and never shared with anyone you pay.
          </Text>
        </Card>
      </View>
    </Screen>
  );
}
