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
import { View } from "react-native";
import { Button } from "../components/Button";
import { Card } from "../components/Card";
import { Screen } from "../components/Screen";
import { Text } from "../components/Text";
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

function Row({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space.md }}>
      <Text variant="body" tone="secondary">{label}</Text>
      <Text variant="body" style={{ flexShrink: 1, textAlign: "right" }}>{value}</Text>
    </View>
  );
}
