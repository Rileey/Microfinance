/**
 * Pick one of a short list: a network, a DisCo, a bouquet, a bank. Spec:
 * M-3.12, M-3.15, M-3.6.
 *
 * Selection is shown by fill and by `accessibilityState`, never by colour
 * alone -- there is no colour, and after the restyle there still must not be
 * one carrying meaning by itself.
 */
import { Pressable, ScrollView, View } from "react-native";
import { color, control, onInverted, radius, space } from "../theme/theme";
import { Text } from "./Text";

export interface Option {
  readonly code: string;
  readonly name: string;
  readonly detail?: string | undefined;
}

export function OptionGroup({
  options, selected, onSelect, label, layout = "wrap",
}: {
  readonly options: readonly Option[];
  readonly selected: string | null;
  readonly onSelect: (code: string) => void;
  readonly label?: string;
  /**
   * `wrap` for a choice that is the point of the screen — a bank, a network —
   * where seeing every option at once matters more than the space it costs.
   * `row` for a filter above content: it scrolls sideways in one line, so
   * seven options do not push the list itself off the screen.
   */
  readonly layout?: "wrap" | "row";
}) {
  const chips = (
    <>
        {options.map((option) => {
          const active = option.code === selected;
          return (
            <Pressable
              key={option.code}
              onPress={() => { onSelect(option.code); }}
              accessibilityRole="radio"
              accessibilityState={{ selected: active }}
              accessibilityLabel={option.detail
                ? `${option.name}, ${option.detail}` : option.name}
              style={({ pressed }) => ({
                minHeight: control.minHeight,
                justifyContent: "center",
                paddingHorizontal: space.md,
                paddingVertical: space.sm,
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: color.border,
                backgroundColor: active ? color.text : color.surface,
                opacity: pressed ? 0.7 : 1,
              })}
            >
              <Text variant="bodyStrong" style={active ? { color: onInverted } : undefined}>
                {option.name}
              </Text>
              {option.detail ? (
                <Text
                  variant="caption"
                  tone={active ? "inverted" : "secondary"}
                  style={active ? { opacity: 0.8 } : undefined}
                >
                  {option.detail}
                </Text>
              ) : null}
            </Pressable>
          );
        })}
    </>
  );

  return (
    <View style={{ gap: space.xs }}>
      {label ? <Text variant="label" tone="secondary">{label}</Text> : null}
      {layout === "row" ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ flexDirection: "row", gap: space.sm }}
        >
          {chips}
        </ScrollView>
      ) : (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          {chips}
        </View>
      )}
    </View>
  );
}
