/**
 * The navigation shell. Spec: M-1.8, M-1.11, M-1.12, M-2.25.
 *
 * **Deviation from M-1.12, decided rather than drifted into.** That item
 * proposes React Navigation directly. This uses Expo Router, which is a file
 * convention over React Navigation's native stack and tabs -- the same
 * navigators, the same options, declared by file. It is what Expo's own
 * project guidance for this SDK recommends, it gives deep links (needed for a
 * bank's callback and for a push that opens a receipt) without hand-written
 * linking config, and nothing below `src/app/` knows it exists.
 *
 * `SessionProvider` is the outermost thing in the app because a 401 anywhere
 * can end the session, and every screen has to hear about it at once.
 */
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { newIntent } from "../api/auth";
import { SessionProvider } from "../auth/SessionProvider";
import { installKeyGenerator } from "../payments/intent";
import { color } from "../theme/theme";

// One idempotency key per payment, from the platform's random source. Wired
// here because the payments module must not import a native module -- that is
// what keeps its money rules testable on Node (M-9.2, M-9.3, M-9.4).
installKeyGenerator(newIntent);

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <SessionProvider>
        <StatusBar style="dark" />
        <Stack
          screenOptions={{
            headerStyle: { backgroundColor: color.surface },
            headerTintColor: color.text,
            headerShadowVisible: false,
            headerTitleStyle: { fontSize: 18, fontWeight: "600" },
            // iOS labels the back button with the previous screen's route
            // name unless told otherwise, which put the literal "(tabs)" —
            // the name of a folder in this repo — on the screen. "Back" is
            // the one word that is true from wherever the user came.
            headerBackTitle: "Back",
            contentStyle: { backgroundColor: color.surface },
          }}
        >
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen name="sign-in" options={{ title: "Sign in" }} />
          <Stack.Screen name="sign-up" options={{ title: "Create account" }} />
          <Stack.Screen name="sign-up-otp" options={{ title: "Confirm your number" }} />
          {/* No back arrow: the account is made on this screen, and going
              back would offer a sign-up token the server has already spent. */}
          <Stack.Screen
            name="sign-up-create"
            options={{ title: "Set up security", headerBackVisible: false }}
          />
          <Stack.Screen name="device-otp" options={{ title: "New device" }} />
          <Stack.Screen name="verify" options={{ title: "Verify your identity" }} />
          <Stack.Screen name="support" options={{ title: "Support" }} />
          <Stack.Screen name="devices" options={{ title: "Your devices" }} />
          <Stack.Screen name="change-pin" options={{ title: "Change PIN" }} />
          <Stack.Screen name="change-password" options={{ title: "Change password" }} />
          <Stack.Screen name="pay/airtime" options={{ title: "Airtime & data" }} />
          <Stack.Screen name="pay/electricity" options={{ title: "Electricity" }} />
          <Stack.Screen name="pay/tv" options={{ title: "Cable TV" }} />
          <Stack.Screen name="pay/transfer" options={{ title: "Send money" }} />
          <Stack.Screen name="confirm" options={{ title: "Confirm payment" }} />
          {/* No way back into a resubmit: the result replaces the confirm
              screen in the stack and offers its own way out (M-4.10). */}
          <Stack.Screen
            name="result"
            options={{ title: "Payment", headerBackVisible: false, gestureEnabled: false }}
          />
          <Stack.Screen name="transaction/[id]" options={{ title: "Receipt" }} />
          <Stack.Screen name="connection" options={{ title: "Connection", presentation: "modal" }} />
        </Stack>
      </SessionProvider>
    </SafeAreaProvider>
  );
}
