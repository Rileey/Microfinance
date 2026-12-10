/**
 * The navigation shell. Spec: M-1.8, M-1.11, M-1.12.
 *
 * M-1.11 is the instruction this whole commit obeys: build the theme file, the
 * API client, the navigation shell and the shared components, and do not build
 * money screens before the ledger they would show exists. The ledger does now,
 * so the shell is the thing standing between this app and its first screen.
 *
 * **Deviation from M-1.12, decided rather than drifted into.** That item
 * proposes React Navigation directly. This uses Expo Router, which is a file
 * convention over React Navigation's native stack and tabs -- the same
 * navigators, the same options, declared by file. It is what Expo's own
 * project guidance for this SDK recommends, it gives deep links (needed for a
 * bank's callback and for a push that opens a receipt) without hand-written
 * linking config, and nothing below `src/app/` knows it exists.
 */
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { color } from "../theme/theme";

export default function RootLayout() {
  return (
    <SafeAreaProvider>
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
        <Stack.Screen name="connection" options={{ title: "Connection", presentation: "modal" }} />
      </Stack>
    </SafeAreaProvider>
  );
}
