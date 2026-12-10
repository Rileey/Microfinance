/**
 * M-4.11 — success, pending, failed. All three are reachable and all three are
 * built. Also M-5, M-4.13.
 *
 * The copy here is the most carefully chosen in the app, because this is the
 * screen a worried user reads:
 *
 * - **Successful** — the receipt, and an electricity token where there is one.
 *   "Done" goes Home and refetches the balance.
 * - **Pending** — *a normal, expected outcome, not an error.* The backend
 *   requeries on a 1/5/15/60-minute back-off and refunds nothing until the
 *   aggregator confirms failure. So this screen does not say it failed, does
 *   not promise a refund, and does not offer a retry that would pay twice. Its
 *   whole job is to make pending feel safe.
 * - **Failed** — says plainly that the money was returned, because the backend
 *   posts the refund entries before answering. "Try again" starts a **new**
 *   intent with a **new** key; it never resubmits this one.
 */
import { router } from "expo-router";
import Feather from "@expo/vector-icons/Feather";
import { useRef, useState } from "react";
import { View } from "react-native";
import { Button } from "../components/Button";
import { Card } from "../components/Card";
import { Screen } from "../components/Screen";
import { Text } from "../components/Text";
import { newIntent } from "../api/auth";
import { ApiError } from "../api/errors";
import { cancelTransfer, saveBeneficiary } from "../api/transfers";
import { formatNaira } from "../money/naira";
import { payment } from "../payments/intent";
import { color, space } from "../theme/theme";

const face = {
  successful: {
    icon: "check-circle" as const,
    heading: "Payment sent",
    body: "It's done. Your receipt is below.",
  },
  pending: {
    icon: "clock" as const,
    heading: "We're confirming this payment",
    // Not an apology, not an error, and no promise of a refund.
    body: "This is normal. We're checking with the provider and we'll update "
      + "your history as soon as we hear back — usually within a few minutes. "
      + "You don't need to do anything, and please don't pay again.",
  },
  failed: {
    icon: "x-circle" as const,
    heading: "Payment didn't go through",
    body: "Your money has been returned to your wallet.",
  },
};

export default function Result() {
  const result = payment.result;

  if (!result) {
    return (
      <Screen>
        <View style={{ gap: space.md, paddingTop: space.xl }}>
          <Text variant="title">Nothing to show</Text>
          <Button label="Back to Home" onPress={() => { router.replace("/"); }} />
        </View>
      </Screen>
    );
  }

  const { heading, body, icon } = face[result.status];
  const { intent } = result;

  const done = (): void => {
    payment.clear();
    // Home refetches on focus, so the balance is right when they land.
    router.replace("/");
  };

  return (
    <Screen>
      <View style={{ gap: space.lg, paddingTop: space.xl, alignItems: "center" }}>
        <Feather name={icon} size={48} color={color.text} />
        <Text variant="title" style={{ textAlign: "center" }}>{heading}</Text>
        <Text variant="body" tone="secondary" style={{ textAlign: "center" }}>
          {result.note ?? body}
        </Text>

        <Card style={{ alignSelf: "stretch", gap: space.sm }}>
          <Row label="Amount" value={formatNaira(intent.amountKobo)} />
          <Row label="To" value={intent.target} />
          <Row label="What" value={intent.title} />
        </Card>

        {result.transactionId ? (
          <Button
            label="View receipt"
            variant="secondary"
            style={{ alignSelf: "stretch" }}
            onPress={() => {
              payment.clear();
              router.replace(`/transaction/${result.transactionId}`);
            }}
          />
        ) : null}

        {result.saveable ? <SavePayee saveable={result.saveable} /> : null}
        {result.cancellable ? <CancelTransfer orderId={result.cancellable.orderId} /> : null}

        {result.status === "failed" ? (
          <Button
            label="Try again"
            style={{ alignSelf: "stretch" }}
            // Back to the form, not back to this payment: a new attempt is a
            // new intent with a new idempotency key (M-4.11).
            onPress={() => { payment.clear(); router.back(); }}
          />
        ) : null}

        <Button label="Done" style={{ alignSelf: "stretch" }} onPress={done} />
      </View>
    </Screen>
  );
}

/**
 * "Cancel this transfer", for the one window where that is possible.
 *
 * A cooling-off transfer has not been debited — the server holds the order,
 * not the money — so cancelling takes nothing back; it stops something that
 * has not happened. The button exists because the sentence above it says it
 * does, and copy that promises an action the app does not offer is worse than
 * copy that says nothing.
 *
 * A refusal here is usually `NOT_CANCELLABLE`, which means the window closed
 * while the user was reading: the transfer is on its way and the honest thing
 * is to say so rather than to retry.
 */
function CancelTransfer({ orderId }: { readonly orderId: string }) {
  const [state, setState] = useState<
    "offer" | "cancelling" | "cancelled" | "too late" | "failed">("offer");
  const key = useRef(newIntent());

  if (state === "cancelled") {
    return (
      <Card style={{ alignSelf: "stretch" }}>
        <Text variant="body">
          Cancelled. Nothing left your wallet.
        </Text>
      </Card>
    );
  }

  if (state === "too late") {
    return (
      <Card style={{ alignSelf: "stretch" }}>
        <Text variant="body">
          This one has already gone out, so it can no longer be stopped.
          You&apos;ll see it in your history.
        </Text>
      </Card>
    );
  }

  const cancel = async (): Promise<void> => {
    setState("cancelling");
    try {
      await cancelTransfer(orderId, key.current);
      setState("cancelled");
    } catch (failure) {
      // Anything else leaves the transfer exactly as it was — still cooling
      // off, still cancellable — so the button comes back and says why.
      setState(failure instanceof ApiError && failure.code === "NOT_CANCELLABLE"
        ? "too late"
        : "failed");
    }
  };

  return (
    <View style={{ alignSelf: "stretch", gap: space.xs }}>
      <Button
        label={state === "cancelling" ? "Cancelling…" : "Cancel this transfer"}
        variant="secondary"
        busy={state === "cancelling"}
        style={{ alignSelf: "stretch" }}
        onPress={() => { void cancel(); }}
      />
      {state === "failed" ? (
        <Text variant="caption" tone="secondary" style={{ textAlign: "center" }}>
          We could not reach the server just now, so nothing has changed — the
          transfer is still waiting, and you can try again.
        </Text>
      ) : null}
    </View>
  );
}

/**
 * "Save this person", offered only where the server will accept it.
 *
 * Saving is a convenience and must behave like one: it never blocks leaving
 * the screen, a failure says so without alarming anyone about money that has
 * already gone, and a second tap cannot save twice — the server is idempotent
 * on the key, but the button stops asking as soon as it has worked.
 */
function SavePayee({ saveable }: {
  readonly saveable: { readonly orderId: string; readonly accountName: string };
}) {
  const [state, setState] = useState<"offer" | "saving" | "saved" | "failed">("offer");
  // One key for this one intent to save, reused by a retry after a failure,
  // so a save that timed out and in fact worked does not make a second row.
  const key = useRef(newIntent());

  if (state === "saved") {
    return (
      <Text variant="caption" tone="secondary" style={{ textAlign: "center" }}>
        Saved. {saveable.accountName} will be there next time.
      </Text>
    );
  }

  const save = async (): Promise<void> => {
    setState("saving");
    try {
      await saveBeneficiary(saveable.orderId, key.current);
      setState("saved");
    } catch {
      // Deliberately not `messageFor`: the money has gone and the receipt is
      // on screen. A red-looking error about the address book at this moment
      // reads as a problem with the payment.
      setState("failed");
    }
  };

  return (
    <View style={{ alignSelf: "stretch", gap: space.xs }}>
      <Button
        label={state === "saving" ? "Saving…" : `Save ${saveable.accountName}`}
        variant="secondary"
        busy={state === "saving"}
        style={{ alignSelf: "stretch" }}
        onPress={() => { void save(); }}
      />
      {state === "failed" ? (
        <Text variant="caption" tone="secondary" style={{ textAlign: "center" }}>
          We could not save them just now. Your payment was not affected.
        </Text>
      ) : null}
    </View>
  );
}

function Row({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space.md }}>
      <Text variant="body" tone="secondary">{label}</Text>
      <Text variant="body" style={{ flexShrink: 1, textAlign: "right" }}>{value}</Text>
    </View>
  );
}
