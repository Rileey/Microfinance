/**
 * The page frame. Spec: M-3.1, M-3.12.
 *
 * Owns the safe area, the background and the horizontal gutter, so no screen
 * repeats them and none of them drift apart.
 */
import type { ReactNode } from "react";
import { RefreshControl, ScrollView, View, type ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { color, space } from "../theme/theme";

export interface ScreenProps {
  readonly children: ReactNode;
  /** Pull-to-refresh, where the screen has something to re-fetch (M-4.5). */
  readonly onRefresh?: () => void;
  readonly refreshing?: boolean;
  /** Off for a screen that scrolls its own list. */
  readonly scroll?: boolean;
  readonly style?: ViewStyle;
}

export function Screen({
  children, onRefresh, refreshing = false, scroll = true, style,
}: ScreenProps) {
  const insets = useSafeAreaInsets();
  const padding: ViewStyle = {
    paddingHorizontal: space.md,
    paddingBottom: insets.bottom + space.xl,
  };

  if (!scroll) {
    return (
      <View style={[{ flex: 1, backgroundColor: color.surface }, padding, style]}>
        {children}
      </View>
    );
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: color.surface }}
      contentContainerStyle={[padding, style]}
      keyboardShouldPersistTaps="handled"
      refreshControl={onRefresh
        ? <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={color.text} />
        : undefined}
    >
      {children}
    </ScrollView>
  );
}
