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
  /**
   * Add the top inset. A screen inside the tabs has no navigation header, so
   * nothing else is holding its content out from under the notch and the
   * clock; a stack screen has a header doing exactly that, and adding it there
   * would leave a band of empty white under the title.
   */
  readonly safeTop?: boolean;
  /** Pull-to-refresh, where the screen has something to re-fetch (M-4.5). */
  readonly onRefresh?: () => void;
  readonly refreshing?: boolean;
  /** Off for a screen that scrolls its own list. */
  readonly scroll?: boolean;
  readonly style?: ViewStyle;
}

export function Screen({
  children, onRefresh, refreshing = false, scroll = true, safeTop = false, style,
}: ScreenProps) {
  const insets = useSafeAreaInsets();
  const padding: ViewStyle = {
    paddingHorizontal: space.md,
    paddingBottom: insets.bottom + space.xl,
    ...(safeTop ? { paddingTop: insets.top } : {}),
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
