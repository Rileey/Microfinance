/**
 * Text, with the type scale attached. Spec: M-3.1, M-3.4, M-3.5, M-3.14.
 *
 * Screens say what a piece of text *is* (`variant="caption"`), never how big
 * it is. That is what lets the theme file restyle the app, and it is what
 * keeps the 16px body floor from being whittled away one screen at a time.
 */
import { Text as RNText, type TextProps as RNTextProps } from "react-native";
import { color, type as typeScale } from "../theme/theme";

type Variant = keyof typeof typeScale;
type Tone = "primary" | "secondary" | "inverted";

export interface TextProps extends RNTextProps {
  readonly variant?: Variant;
  readonly tone?: Tone;
}

const tones: Record<Tone, string> = {
  primary: color.text,
  secondary: color.textSecondary,
  inverted: color.surface,
};

export function Text({
  variant = "body", tone = "primary", style, ...props
}: TextProps) {
  return (
    <RNText
      // M-3.14: OS font scaling is respected, but capped before a money figure
      // breaks its row. The cap is generous; clipping an amount is worse than
      // a slightly smaller one.
      maxFontSizeMultiplier={2}
      {...props}
      style={[typeScale[variant], { color: tones[tone] }, style]}
    />
  );
}
