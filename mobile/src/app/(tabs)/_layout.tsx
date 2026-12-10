/**
 * The bottom tabs. Spec: M-1.12, M-3.2, M-3.15.
 *
 * Four, matching the four places the handoff's screens actually live: the
 * wallet, the things you can pay, what has happened, and who you are. Nothing
 * is added here speculatively -- a tab with no screen behind it is a promise
 * the app has not kept.
 */
import { Tabs } from "expo-router";
import Feather from "@expo/vector-icons/Feather";
import type { ComponentProps } from "react";
import { color, control } from "../../theme/theme";

/**
 * The tab glyph. The selected tab is told apart by the text colour the theme
 * already defines for primary against secondary content -- not by an accent,
 * which this palette does not have and M-3.6 would not want carrying meaning
 * on its own anyway.
 */
function TabIcon({ name, focused }: {
  readonly name: ComponentProps<typeof Feather>["name"];
  readonly focused: boolean;
}) {
  return <Feather name={name} size={20} color={focused ? color.text : color.textSecondary} />;
}

export default function TabLayout() {
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        // Active and inactive are told apart by weight and fill, not by hue:
        // there is no accent colour to use, and after the restyle there still
        // must not be one carrying meaning on its own (M-3.6).
        tabBarActiveTintColor: color.text,
        tabBarInactiveTintColor: color.textSecondary,
        tabBarStyle: {
          backgroundColor: color.surface,
          borderTopColor: color.border,
          height: control.minHeight + 32,
          paddingTop: 6,
        },
        tabBarLabelStyle: { fontSize: 11, fontWeight: "500" },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: "Home",
          tabBarIcon: ({ focused }) => <TabIcon name="home" focused={focused} />,
        }}
      />
      <Tabs.Screen
        name="payments"
        options={{
          title: "Payments",
          tabBarIcon: ({ focused }) => <TabIcon name="grid" focused={focused} />,
        }}
      />
      <Tabs.Screen
        name="history"
        options={{
          title: "History",
          tabBarIcon: ({ focused }) => <TabIcon name="list" focused={focused} />,
        }}
      />
      <Tabs.Screen
        name="profile"
        options={{
          title: "Profile",
          tabBarIcon: ({ focused }) => <TabIcon name="user" focused={focused} />,
        }}
      />
    </Tabs>
  );
}
