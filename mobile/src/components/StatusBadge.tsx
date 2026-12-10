/**
 * Status, in words. Spec: M-3.6 (blocker), M-9.9.
 *
 * Never colour. Three reasons, in order: the app is black and white today, so
 * a colour-coded status would simply be invisible; roughly one man in twelve
 * cannot tell the usual red from the usual green; and a screen reader reads
 * words, not fills. A word and a glyph say it in every one of those cases.
 *
 * "Pending" is not an error and must never be dressed as one -- the backend
 * requeries on a back-off and settles it (BACKEND B-6.3x), and telling a user
 * their money failed when it has not is the worst thing this app could say.
 */
import Feather from "@expo/vector-icons/Feather";
import { View } from "react-native";
import { color, radius, space } from "../theme/theme";
import { Text } from "./Text";

export type Status = "successful" | "pending" | "failed";

const face: Record<Status, { label: string; icon: "check" | "clock" | "x" }> = {
  successful: { label: "Successful", icon: "check" },
  pending: { label: "Pending", icon: "clock" },
  failed: { label: "Failed", icon: "x" },
};

export function StatusBadge({ status }: { readonly status: Status }) {
  const { label, icon } = face[status];
  return (
    <View
      accessibilityRole="text"
      accessibilityLabel={label}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.xs,
        paddingHorizontal: space.sm,
        paddingVertical: space.xs,
        borderRadius: radius.sm,
        borderWidth: 1,
        borderColor: color.border,
        alignSelf: "flex-start",
      }}
    >
      <Feather name={icon} size={12} color={color.textSecondary} />
      <Text variant="caption" tone="secondary">{label}</Text>
    </View>
  );
}
