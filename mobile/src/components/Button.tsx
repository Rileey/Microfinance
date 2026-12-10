/**
 * The button. Spec: M-3.4 (48px floor), M-3.13, M-3.15, M-4.10.
 *
 * `busy` disables the button as well as showing the spinner. M-4.10 requires
 * that a double tap on Confirm produces exactly one request, and the cheapest
 * place to guarantee that is the only button component in the app.
 */
import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, type ViewStyle } from "react-native";
import { color, control, onInverted, radius, space } from "../theme/theme";
import { Text } from "./Text";

export interface ButtonProps {
  readonly label: string;
  readonly onPress: () => void;
  readonly variant?: "primary" | "secondary";
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly style?: ViewStyle;
  /** Spoken instead of the label where the label alone is not enough (M-3.13). */
  readonly accessibilityLabel?: string;
}

export function Button({
  label, onPress, variant = "primary", busy = false, disabled = false,
  style, accessibilityLabel,
}: ButtonProps) {
  const inactive = disabled || busy;
  const primary = variant === "primary";

  return (
    <Pressable
      onPress={onPress}
      disabled={inactive}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: inactive, busy }}
      style={({ pressed }) => [{
        minHeight: control.minHeight,
        paddingHorizontal: space.lg,
        borderRadius: radius.pill,
        alignItems: "center",
        justifyContent: "center",
        flexDirection: "row",
        gap: space.sm,
        backgroundColor: primary ? color.text : color.surface,
        borderWidth: primary ? 0 : 1,
        borderColor: color.border,
        // No colour change on press or disable -- there is no colour to change.
        // Opacity carries both, which also survives the later restyle.
        opacity: inactive ? 0.4 : pressed ? 0.7 : 1,
      }, style]}
    >
      {busy ? <ActivityIndicator color={primary ? onInverted : color.text} /> : null}
      <Text variant="bodyStrong" tone={primary ? "inverted" : "primary"}>{label}</Text>
    </Pressable>
  );
}

/** A square icon button, as in the header. */
export function IconButton({
  children, onPress, accessibilityLabel,
}: {
  children: ReactNode; onPress: () => void; accessibilityLabel: string;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      style={({ pressed }) => ({
        width: control.minTouch,
        height: control.minTouch,
        borderRadius: radius.pill,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: color.border,
        opacity: pressed ? 0.7 : 1,
      })}
    >
      {children}
    </Pressable>
  );
}
