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
import { SessionProvider } from "../auth/SessionProvider";
import { color } from "../theme/theme";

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
          <Stack.Screen name="connection" options={{ title: "Connection", presentation: "modal" }} />
        </Stack>
      </SessionProvider>
    </SafeAreaProvider>
  );
}
