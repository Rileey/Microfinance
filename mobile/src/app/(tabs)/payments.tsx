/**
 * Payments. Spec: M-4.6 to M-4.9.
 *
 * Deliberately empty of function. The four purchase flows all end at the one
 * confirm-and-PIN screen (M-4.10) and all of them need a session, so they
 * arrive together in the next unit rather than one at a time behind a stub
 * that cannot take a payment.
 */
import { Card } from "../../components/Card";
import { EmptyState } from "../../components/states";
import { Screen } from "../../components/Screen";
import { Text } from "../../components/Text";
import { space } from "../../theme/theme";

export default function Payments() {
  return (
    <Screen>
      <Text variant="title" style={{ paddingTop: space.lg, paddingBottom: space.md }}>
        Payments
      </Text>
      <Card>
        <EmptyState
          title="Nothing to pay yet"
          action="Sign in and verify your identity to buy airtime, data, electricity and TV."
        />
      </Card>
    </Screen>
  );
}
