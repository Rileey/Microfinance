/**
 * One tile in the home grid. Spec: M-4.5, M-3.15.
 *
 * `disabled` is used honestly: a tile whose screen does not exist yet says so
 * and does not navigate. An app that opens a dead screen teaches the user that
 * taps do nothing, which is the last thing a payment app can afford.
 */
import Feather from "@expo/vector-icons/Feather";
import type { ComponentProps } from "react";
import { Pressable, View } from "react-native";
import { color, radius, space } from "../theme/theme";
import { Text } from "./Text";

export interface QuickActionProps {
  readonly label: string;
  readonly hint: string;
  readonly icon: ComponentProps<typeof Feather>["name"];
  readonly onPress?: () => void;
  readonly disabled?: boolean;
}

export function QuickAction({
  label, hint, icon, onPress, disabled = false,
}: QuickActionProps) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || !onPress}
      accessibilityRole="button"
      accessibilityLabel={`${label}. ${hint}`}
      accessibilityState={{ disabled }}
      style={({ pressed }) => ({
        flex: 1,
        minWidth: "45%",
        gap: space.sm,
        padding: space.md,
        borderRadius: radius.lg,
        borderWidth: 1,
        borderColor: color.border,
        opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
      })}
    >
      <View style={{
        width: 40, height: 40, borderRadius: radius.md,
        backgroundColor: color.border,
        alignItems: "center", justifyContent: "center",
      }}>
        <Feather name={icon} size={18} color={color.text} />
      </View>
      <Text variant="bodyStrong">{label}</Text>
      <Text variant="caption" tone="secondary">{hint}</Text>
    </Pressable>
  );
}
