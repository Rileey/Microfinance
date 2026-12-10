/**
 * A value with a copy button. Spec: M-4.5, M-4.7 (the electricity token).
 *
 * The account number is the one thing on Home a user must get into another
 * app, usually in a hurry; the electricity token is the one thing they must
 * get into a meter. Both are long digit strings typed under pressure, so both
 * get a button and a confirmation that it worked.
 */
import Feather from "@expo/vector-icons/Feather";
import * as Clipboard from "expo-clipboard";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { color, control, space } from "../theme/theme";
import { Text } from "./Text";

export function CopyRow({ value, label }: {
  readonly value: string;
  /** What it is, for the screen reader and the confirmation. */
  readonly label: string;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async (): Promise<void> => {
    await Clipboard.setStringAsync(value);
    setCopied(true);
    setTimeout(() => { setCopied(false); }, 2000);
  };

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <Text variant="title" selectable style={{ flex: 1 }}>{value}</Text>
      <Pressable
        onPress={() => { void copy(); }}
        accessibilityRole="button"
        accessibilityLabel={copied ? `${label} copied` : `Copy ${label}`}
        style={({ pressed }) => ({
          flexDirection: "row", alignItems: "center", gap: space.xs,
          minHeight: control.minTouch, paddingHorizontal: space.sm,
          opacity: pressed ? 0.6 : 1,
        })}
      >
        <Feather name={copied ? "check" : "copy"} size={16} color={color.text} />
        <Text variant="label">{copied ? "Copied" : "Copy"}</Text>
      </Pressable>
    </View>
  );
}
