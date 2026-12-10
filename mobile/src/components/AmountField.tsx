/**
 * How much. Spec: M-3.9, M-0.4, M-3.4.
 *
 * The state is **kobo**, an integer, always. The display string is derived
 * from it and thrown away. The alternative -- keeping what the user typed and
 * parsing it at submit -- is how `1,0OO` or a trailing space reaches a ledger.
 */
import { TextInput, View } from "react-native";
import { color, control, radius, space, type } from "../theme/theme";
import { formatNaira, parseNairaInput } from "../money/naira";
import { Text } from "./Text";

export function AmountField({
  valueKobo, onChange, label = "Amount", error, hint, editable = true, autoFocus = false,
}: {
  readonly valueKobo: number | null;
  readonly onChange: (kobo: number | null) => void;
  readonly label?: string;
  readonly error?: string | undefined;
  readonly hint?: string | undefined;
  readonly editable?: boolean;
  readonly autoFocus?: boolean;
}) {
  // What the user sees while typing: plain digits and at most one point. The
  // naira sign sits outside the field so it can never be parsed back in.
  const text = valueKobo === null ? "" : (valueKobo / 100).toFixed(2).replace(/\.00$/, "");

  return (
    <View style={{ gap: space.xs }}>
      <Text variant="label" tone="secondary">{label}</Text>
      <View style={{
        flexDirection: "row", alignItems: "center",
        minHeight: control.minHeight + 12,
        paddingHorizontal: space.md,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: color.border,
        opacity: editable ? 1 : 0.5,
      }}>
        <Text variant="title" tone="secondary">{"₦"}</Text>
        <TextInput
          value={text}
          onChangeText={(next) => {
            const cleaned = next.replace(/[^\d.]/g, "");
            if (cleaned === "") { onChange(null); return; }
            const kobo = parseNairaInput(cleaned);
            // An unparseable edit is ignored rather than cleared: deleting the
            // user's number because they typed a second point is infuriating.
            if (kobo !== null) onChange(kobo);
          }}
          editable={editable}
          autoFocus={autoFocus}
          keyboardType="decimal-pad"
          placeholder="0"
          placeholderTextColor={color.textSecondary}
          accessibilityLabel={label}
          style={{
            flex: 1,
            paddingHorizontal: space.sm,
            color: color.text,
            fontSize: type.display.fontSize,
            fontWeight: type.display.fontWeight,
          }}
        />
      </View>
      {valueKobo !== null && valueKobo > 0 ? (
        <Text variant="caption" tone="secondary">{formatNaira(valueKobo)}</Text>
      ) : null}
      {error ? <Text variant="caption">{error}</Text> : null}
      {!error && hint ? <Text variant="caption" tone="secondary">{hint}</Text> : null}
    </View>
  );
}
