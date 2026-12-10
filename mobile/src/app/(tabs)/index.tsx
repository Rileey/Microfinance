/**
 * Home. Spec: M-4.5, M-4.17, M-3.10, M-3.11, M-0.5.
 *
 * The layout the handoff asks for, built against the API that exists. There is
 * no session yet (sign-up and sign-in are the next unit), so the parts that
 * need one say so rather than show a number.
 *
 * **No placeholder money.** M-0.5 says the app is not the source of truth for
 * a balance and M-0.1 says a wallet that shows a wrong figure once is finished.
 * A mocked-up balance is a wrong figure. The card renders a dash until
 * `GET /wallet` can be called, and the dash is the honest answer.
 */
import { router } from "expo-router";
import Feather from "@expo/vector-icons/Feather";
import { View } from "react-native";
import { Button, IconButton } from "../../components/Button";
import { Card } from "../../components/Card";
import { ConnectionCard } from "../../components/ConnectionCard";
import { EmptyState } from "../../components/states";
import { QuickAction } from "../../components/QuickAction";
import { Screen } from "../../components/Screen";
import { SectionHeader } from "../../components/SectionHeader";
import { Text } from "../../components/Text";
import { color, radius, space } from "../../theme/theme";

/** Until sign-in lands, every money figure on this screen is unknown. */
const UNKNOWN = "—";

export default function Home() {
  return (
    <Screen>
      <View style={{
        flexDirection: "row", alignItems: "center", justifyContent: "space-between",
        paddingTop: space.lg, paddingBottom: space.md,
      }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <View style={{
            width: 44, height: 44, borderRadius: radius.pill,
            backgroundColor: color.border,
            alignItems: "center", justifyContent: "center",
          }}>
            <Feather name="user" size={20} color={color.text} />
          </View>
          <View>
            <Text variant="caption" tone="secondary">Welcome</Text>
            <Text variant="bodyStrong">Not signed in</Text>
          </View>
        </View>

        <View style={{ flexDirection: "row", gap: space.sm }}>
          <IconButton accessibilityLabel="Notifications" onPress={() => undefined}>
            <Feather name="bell" size={18} color={color.text} />
          </IconButton>
          <IconButton
            accessibilityLabel="Server connection"
            onPress={() => { router.push("/connection"); }}
          >
            <Feather name="activity" size={18} color={color.text} />
          </IconButton>
        </View>
      </View>

      {/* The balance card. Filled, because it is the one thing on the screen
          the user came to see -- and the only way to say that with no colour
          is to invert it. */}
      <Card filled style={{ gap: space.md, padding: space.lg }}>
        <Text variant="label" tone="inverted" style={{ opacity: 0.7 }}>
          Total balance
        </Text>
        <Text variant="display" tone="inverted">{UNKNOWN}</Text>
        <View style={{
          flexDirection: "row", alignItems: "center", justifyContent: "space-between",
          gap: space.md,
        }}>
          <Text variant="caption" tone="inverted" style={{ flex: 1, opacity: 0.7 }}>
            Sign in to see your balance and account number.
          </Text>
          <Button
            label="Transfer"
            variant="secondary"
            disabled
            onPress={() => undefined}
            accessibilityLabel="Transfer. Available after you sign in."
          />
        </View>
      </Card>

      {/* M-4.17: funding is a behaviour, not a screen. The account number and
          the one line explaining it belong here, prominent, from day one. */}
      <Card style={{ marginTop: space.md, gap: space.xs }}>
        <Text variant="label" tone="secondary">Your account number</Text>
        <Text variant="title">{UNKNOWN}</Text>
        <Text variant="caption" tone="secondary">
          A transfer to this number from any bank app tops up your wallet.
        </Text>
      </Card>

      <SectionHeader title="Pay" />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <QuickAction icon="smartphone" label="Airtime & data" hint="Sign in first" disabled />
        <QuickAction icon="zap" label="Electricity" hint="Sign in first" disabled />
        <QuickAction icon="tv" label="Cable TV" hint="Sign in first" disabled />
        <QuickAction icon="send" label="Send money" hint="Sign in first" disabled />
      </View>

      <SectionHeader title="Recent" />
      <Card>
        <EmptyState
          title="No transactions yet"
          action="Fund your wallet using the account number above."
        />
      </Card>

      {__DEV__ ? (
        <>
          <SectionHeader title="Development" />
          <ConnectionCard />
        </>
      ) : null}
    </Screen>
  );
}
