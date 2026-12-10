/**
 * Payments. Spec: M-4.6 to M-4.9.
 *
 * Four doors, nothing else. Each leads to a flow that ends at the one shared
 * confirm-and-PIN screen (M-4.10).
 */
import { router } from "expo-router";
import { View } from "react-native";
import { QuickAction } from "../../components/QuickAction";
import { Screen } from "../../components/Screen";
import { Text } from "../../components/Text";
import { space } from "../../theme/theme";

export default function Payments() {
  return (
    <Screen safeTop>
      <Text variant="title" style={{ paddingTop: space.lg, paddingBottom: space.md }}>
        Payments
      </Text>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <QuickAction
          icon="smartphone" label="Airtime & data" hint="Top up any number"
          onPress={() => { router.push("/pay/airtime"); }}
        />
        <QuickAction
          icon="zap" label="Electricity" hint="Prepaid or postpaid"
          onPress={() => { router.push("/pay/electricity"); }}
        />
        <QuickAction
          icon="tv" label="Cable TV" hint="DStv, GOtv, StarTimes"
          onPress={() => { router.push("/pay/tv"); }}
        />
        <QuickAction
          icon="send" label="Send money" hint="To any Nigerian bank"
          onPress={() => { router.push("/pay/transfer"); }}
        />
      </View>
    </Screen>
  );
}
