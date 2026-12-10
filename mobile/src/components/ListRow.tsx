/**
 * One row of a list: a transaction, a bank, a beneficiary. Spec: M-3.12,
 * M-3.15, M-4.12.
 */
import type { ComponentProps, ReactNode } from "react";
import { Pressable, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import { color, control, radius, space } from "../theme/theme";
import { Text } from "./Text";

export interface ListRowProps {
  readonly title: string;
  readonly subtitle?: string;
  /** Pre-formatted by `formatNaira` -- this component never touches money maths. */
  readonly amount?: string;
  readonly icon?: ComponentProps<typeof Feather>["name"];
  readonly right?: ReactNode;
  readonly onPress?: () => void;
  readonly accessibilityLabel?: string;
}

export function ListRow({
  title, subtitle, amount, icon, right, onPress, accessibilityLabel,
}: ListRowProps) {
  const content = (
    <View style={{
      flexDirection: "row",
      alignItems: "center",
      gap: space.md,
      minHeight: control.minTouch,
      paddingVertical: space.sm,
    }}>
      {icon ? (
        <View style={{
          width: 40, height: 40, borderRadius: radius.md,
          backgroundColor: color.border,
          alignItems: "center", justifyContent: "center",
        }}>
          <Feather name={icon} size={18} color={color.text} />
        </View>
      ) : null}

      <View style={{ flex: 1, gap: 2 }}>
        <Text variant="bodyStrong" numberOfLines={1}>{title}</Text>
        {subtitle ? (
          <Text variant="caption" tone="secondary" numberOfLines={1}>{subtitle}</Text>
        ) : null}
      </View>

      {amount ? <Text variant="bodyStrong">{amount}</Text> : null}
      {right}
    </View>
  );

  if (!onPress) return content;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      {content}
    </Pressable>
  );
}
