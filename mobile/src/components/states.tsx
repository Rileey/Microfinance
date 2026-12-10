/**
 * The three states every screen must have. Spec: M-3.10 (blocker), M-3.11.
 *
 * Loading, error with a plain-words message and a retry, and an empty state
 * that says what to do next. They live together because they are one rule,
 * and a screen that imports one should see the other two.
 */
import { ActivityIndicator, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import { messageFor } from "../api/errors";
import { color, space } from "../theme/theme";
import { Button } from "./Button";
import { Text } from "./Text";

const frame = {
  alignItems: "center" as const,
  justifyContent: "center" as const,
  gap: space.md,
  paddingVertical: space.xl,
};

export function LoadingState({ label = "Loading…" }: { readonly label?: string }) {
  return (
    <View style={frame} accessibilityRole="progressbar" accessibilityLabel={label}>
      <ActivityIndicator color={color.text} />
      <Text variant="caption" tone="secondary">{label}</Text>
    </View>
  );
}

/**
 * `error` is whatever was thrown. The sentence comes from `messageFor`, which
 * maps the backend's error code to copy -- a raw server message, HTTP status
 * or provider string never reaches a user (M-2.23).
 */
export function ErrorState({
  error, onRetry,
}: {
  readonly error: unknown;
  readonly onRetry: () => void;
}) {
  return (
    <View style={frame}>
      <Feather name="alert-circle" size={24} color={color.textSecondary} />
      <Text variant="body" tone="secondary" style={{ textAlign: "center" }}>
        {messageFor(error)}
      </Text>
      <Button label="Try again" variant="secondary" onPress={onRetry} />
    </View>
  );
}

/** M-3.11: an empty state always says what to do next. */
export function EmptyState({
  title, action,
}: {
  readonly title: string;
  readonly action: string;
}) {
  return (
    <View style={frame}>
      <Text variant="bodyStrong" style={{ textAlign: "center" }}>{title}</Text>
      <Text variant="caption" tone="secondary" style={{ textAlign: "center" }}>
        {action}
      </Text>
    </View>
  );
}
