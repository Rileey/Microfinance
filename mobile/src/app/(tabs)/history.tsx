/**
 * Transaction history. Spec: M-4.12, M-3.11.
 *
 * The list itself needs `GET /transactions` and a session; what is built here
 * is the frame and the empty state, so the screen that replaces this one
 * changes its middle and nothing else.
 */
import { Card } from "../../components/Card";
import { EmptyState } from "../../components/states";
import { Screen } from "../../components/Screen";
import { Text } from "../../components/Text";
import { space } from "../../theme/theme";

export default function History() {
  return (
    <Screen>
      <Text variant="title" style={{ paddingTop: space.lg, paddingBottom: space.md }}>
        History
      </Text>
      <Card>
        <EmptyState
          title="No transactions yet"
          action="Fund your wallet, and everything that happens to your money appears here."
        />
      </Card>
    </Screen>
  );
}
