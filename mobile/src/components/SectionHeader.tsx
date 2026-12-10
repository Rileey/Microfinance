/** A section title with an optional action on the right. Spec: M-3.1. */
import { Pressable, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import { color, space } from "../theme/theme";
import { Text } from "./Text";

export function SectionHeader({
  title, actionLabel, onAction,
}: {
  readonly title: string;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}) {
  return (
    <View style={{
      flexDirection: "row", alignItems: "center", justifyContent: "space-between",
      marginTop: space.lg, marginBottom: space.sm,
    }}>
      <Text variant="heading">{title}</Text>
      {actionLabel && onAction ? (
        <Pressable
          onPress={onAction}
          accessibilityRole="button"
          accessibilityLabel={actionLabel}
          style={({ pressed }) => ({
            flexDirection: "row", alignItems: "center", gap: space.xs,
            opacity: pressed ? 0.6 : 1,
          })}
        >
          <Text variant="label" tone="secondary">{actionLabel}</Text>
          <Feather name="chevron-right" size={16} color={color.textSecondary} />
        </Pressable>
      ) : null}
    </View>
  );
}
