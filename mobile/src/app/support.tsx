/**
 * M-4.16 — support.
 *
 * Reachable from every blocking failure: a KYC mismatch, a frozen account, a
 * locked PIN, an exhausted OTP. Each of those is a dead end for the user and
 * an ordinary morning for an agent, so no failure screen may end without a
 * way through to a person.
 *
 * The channels are **[ASSUMPTION]** until the real ones exist; `M-11.6` makes
 * them a launch blocker, and ticket status (§7.5) arrives with the admin
 * console's ticket surface.
 */
import * as Linking from "expo-linking";
import { View } from "react-native";
import { Card } from "../components/Card";
import { ListRow } from "../components/ListRow";
import { Screen } from "../components/Screen";
import { Text } from "../components/Text";
import { space } from "../theme/theme";

export default function Support() {
  return (
    <Screen>
      <View style={{ gap: space.md, paddingTop: space.lg }}>
        <Text variant="title">We can help</Text>
        <Text variant="body" tone="secondary">
          Tell us what happened and we&apos;ll look at your account.
        </Text>

        <Card>
          <ListRow
            title="Call us"
            subtitle="Not connected yet"
            icon="phone"
            onPress={() => { void Linking.openURL("tel:"); }}
          />
          <ListRow
            title="Email us"
            subtitle="Not connected yet"
            icon="mail"
            onPress={() => { void Linking.openURL("mailto:"); }}
          />
        </Card>

        <Text variant="caption" tone="secondary">
          Support channels are not live yet. They are a launch blocker
          (M-11.6), not an oversight.
        </Text>
      </View>
    </Screen>
  );
}
