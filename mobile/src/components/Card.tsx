/**
 * A bordered or filled block. Spec: M-3.1.
 *
 * With four colours and no shadow vocabulary, the border is the only thing
 * separating one group of content from the next, so it lives in one place.
 */
import type { ReactNode } from "react";
import { View, type ViewStyle } from "react-native";
import { color, radius, space } from "../theme/theme";

export function Card({
  children, filled = false, style,
}: {
  readonly children: ReactNode;
  /** Inverted: text-coloured fill, surface-coloured content. */
  readonly filled?: boolean;
  readonly style?: ViewStyle;
}) {
  return (
    <View style={[{
      backgroundColor: filled ? color.text : color.surface,
      borderRadius: radius.lg,
      borderWidth: filled ? 0 : 1,
      borderColor: color.border,
      padding: space.md,
    }, style]}>
      {children}
    </View>
  );
}
