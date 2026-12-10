/**
 * A labelled input. Spec: M-3.12, M-3.4, M-3.13, M-4.10.
 *
 * `secret` is not merely `secureTextEntry`: it also turns off autocorrect,
 * autocapitalisation, the OS password manager and the clipboard-driven
 * suggestion bar. A PIN pad that offers to save the PIN to the keychain, or
 * that leaves the PIN in the autocorrect dictionary, has leaked it (M-4.10).
 */
import { useId } from "react";
import { TextInput, View, type TextInputProps } from "react-native";
import { color, control, radius, space, type } from "../theme/theme";
import { Text } from "./Text";

export interface TextFieldProps extends Omit<TextInputProps, "style"> {
  readonly label: string;
  /** Shown under the field. A sentence, never a code (M-2.23). */
  readonly error?: string | undefined;
  readonly hint?: string | undefined;
  /** A PIN or a password: no autofill, no autocorrect, no suggestions. */
  readonly secret?: boolean;
}

export function TextField({
  label, error, hint, secret = false, ...props
}: TextFieldProps) {
  const id = useId();

  return (
    <View style={{ gap: space.xs }}>
      <Text variant="label" tone="secondary" nativeID={id}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        accessibilityLabelledBy={id}
        placeholderTextColor={color.textSecondary}
        {...(secret ? {
          secureTextEntry: true,
          autoComplete: "off" as const,
          textContentType: "none" as const,
          autoCorrect: false,
          spellCheck: false,
          autoCapitalize: "none" as const,
          importantForAutofill: "no" as const,
        } : {})}
        {...props}
        style={{
          minHeight: control.minHeight,
          paddingHorizontal: space.md,
          borderRadius: radius.md,
          borderWidth: 1,
          // No red border: there is no red. The sentence below the field is
          // what reports the problem, and a screen reader reads it (M-3.6).
          borderColor: color.border,
          backgroundColor: color.surface,
          color: color.text,
          fontSize: type.body.fontSize,
        }}
      />
      {error ? <Text variant="caption">{error}</Text> : null}
      {!error && hint ? <Text variant="caption" tone="secondary">{hint}</Text> : null}
    </View>
  );
}
