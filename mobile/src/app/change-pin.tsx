/**
 * Change the transaction PIN.
 *
 * Three steps rather than three fields: a PIN is entered on a keypad, and
 * putting three masked boxes on one screen invites the user to type the new
 * one into the current one's box.
 *
 * **This signs you out everywhere, including here.** Verified against the
 * sandbox: the change answers 204, after which the access token gives
 * `TOKEN_REVOKED` and the refresh token gives `TOKEN_REUSED`. That is
 * deliberate on the server's part and right — the usual reason to change a
 * PIN is that someone else knows it — so the screen says so before the change
 * rather than letting the next background fetch drop the user on a sign-in
 * screen with no explanation.
 */
import { router } from "expo-router";
import { useRef, useState } from "react";
import { View } from "react-native";
import { newIntent } from "../api/auth";
import { changePin } from "../api/account";
import { messageFor } from "../api/errors";
import { pinProblem } from "../auth/credentials";
import { useSession } from "../auth/SessionProvider";
import { Button } from "../components/Button";
import { Card } from "../components/Card";
import { PinPad } from "../components/PinPad";
import { Screen } from "../components/Screen";
import { Text } from "../components/Text";
import { space } from "../theme/theme";

type Step = "current" | "new" | "again" | "done";

const prompt: Record<Exclude<Step, "done">, { title: string; hint: string }> = {
  current: {
    title: "Enter your current PIN",
    hint: "This is the PIN you use to approve payments.",
  },
  new: {
    title: "Choose a new PIN",
    hint: "Four digits. Not four of the same, and not a run like 1234.",
  },
  again: {
    title: "Enter your new PIN again",
    hint: "Just to be sure it is what you meant.",
  },
};

export default function ChangePin() {
  const { signOut } = useSession();
  const [step, setStep] = useState<Step>("current");
  const [entry, setEntry] = useState("");
  const [current, setCurrent] = useState("");
  const [chosen, setChosen] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  // One key for this one change, reused by a retry: a change that timed out
  // and in fact worked must not be applied twice.
  const key = useRef(newIntent());

  if (step === "done") {
    return (
      <Screen>
        <View style={{ gap: space.lg, paddingTop: space.xl }}>
          <Text variant="title">Your PIN is changed</Text>
          <Text variant="body" tone="secondary">
            For safety, every device signed in to this account has been signed
            out — including this one. Sign in with your password and your new
            PIN is ready to use.
          </Text>
          <Button label="Sign in again" onPress={() => { void signOut(); }} />
        </View>
      </Screen>
    );
  }

  const submit = async (confirmation: string): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await changePin({ currentPin: current, newPin: confirmation }, key.current);
      setStep("done");
    } catch (failure) {
      // Back to the start: the current PIN may be the part that was wrong,
      // and the message says which.
      setError(messageFor(failure));
      setStep("current");
      setCurrent("");
      setChosen("");
    } finally {
      setEntry("");
      setBusy(false);
    }
  };

  const advance = (pin: string): void => {
    if (pin.length !== 4) return;

    if (step === "current") {
      setCurrent(pin);
      setEntry("");
      setError(undefined);
      setStep("new");
      return;
    }

    if (step === "new") {
      const problem = pinProblem(pin);
      if (problem) { setError(problem); setEntry(""); return; }
      if (pin === current) {
        setError("That is your current PIN. Choose a different one.");
        setEntry("");
        return;
      }
      setChosen(pin);
      setEntry("");
      setError(undefined);
      setStep("again");
      return;
    }

    if (pin !== chosen) {
      setError("Those two did not match. Choose your new PIN again.");
      setEntry("");
      setChosen("");
      setStep("new");
      return;
    }
    void submit(pin);
  };

  const { title, hint } = prompt[step];

  return (
    <Screen>
      <View style={{ gap: space.lg, paddingTop: space.lg }}>
        <View style={{ gap: space.xs }}>
          <Text variant="title">{title}</Text>
          <Text variant="body" tone="secondary">{hint}</Text>
        </View>

        <PinPad
          value={entry}
          disabled={busy}
          onChange={(next) => {
            setEntry(next);
            if (next.length === 4) advance(next);
          }}
        />

        {error ? <Text variant="caption">{error}</Text> : null}

        {step === "current" ? (
          <Card>
            <Text variant="caption" tone="secondary">
              Changing your PIN signs out every device, including this one.
              You will sign in again with your password.
            </Text>
          </Card>
        ) : null}

        <Button
          label="Cancel"
          variant="secondary"
          onPress={() => { router.back(); }}
        />
      </View>
    </Screen>
  );
}
