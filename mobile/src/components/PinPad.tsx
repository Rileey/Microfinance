/**
 * Four digits, and nothing that could keep them. Spec: M-4.10, M-7.2.
 *
 * It is a hidden input behind four boxes rather than four separate fields:
 * one field means one value, no focus juggling, and no partial PIN left in a
 * field the user navigated away from. Autofill, autocorrect, the password
 * manager and the suggestion bar are all off -- a keyboard that offers to
 * remember the PIN has leaked it.
 */
import { useRef, type ComponentRef } from "react";
import { Pressable, TextInput, View } from "react-native";
import { color, radius, space } from "../theme/theme";
import { Text } from "./Text";

export function PinPad({ value, onChange, autoFocus = true, disabled = false }: {
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly autoFocus?: boolean;
  readonly disabled?: boolean;
}) {
  const input = useRef<ComponentRef<typeof TextInput>>(null);

  return (
    <Pressable
      onPress={() => { input.current?.focus(); }}
      accessibilityRole="none"
      style={{ gap: space.sm }}
    >
      <View style={{ flexDirection: "row", gap: space.sm, justifyContent: "center" }}>
        {[0, 1, 2, 3].map((index) => (
          <View
            key={index}
            style={{
              width: 56, height: 64,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: color.border,
              alignItems: "center", justifyContent: "center",
            }}
          >
            <Text variant="title">{value[index] ? "•" : ""}</Text>
          </View>
        ))}
      </View>

      <TextInput
        ref={input}
        value={value}
        onChangeText={(text) => { onChange(text.replace(/\D/g, "").slice(0, 4)); }}
        keyboardType="number-pad"
        maxLength={4}
        autoFocus={autoFocus}
        editable={!disabled}
        accessibilityLabel="Transaction PIN"
        secureTextEntry
        autoComplete="off"
        textContentType="none"
        autoCorrect={false}
        spellCheck={false}
        importantForAutofill="no"
        caretHidden
        // Off-screen rather than hidden: a field with `display: none` does not
        // take the keyboard on either platform.
        style={{ position: "absolute", opacity: 0, height: 1, width: 1 }}
      />
    </Pressable>
  );
}
