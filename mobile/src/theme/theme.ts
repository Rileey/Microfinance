/**
 * The theme. Spec: M-3.1 (blocker), M-3.2, M-3.4, M-3.5.
 *
 * Every colour, size, space and radius in the app is here. No screen and no
 * component may write a raw value -- not a hex string, not a pixel number for
 * spacing or type. A designer restyles this app by editing this file and
 * nothing else, which is the whole point of M-3.1, and it only stays true if
 * the rule is kept from the first screen rather than retrofitted.
 *
 * The palette is deliberately four values (M-3.2). Visual design is deferred
 * (M-0.6): shipping a colour now would mean unpicking it later, and black and
 * white forces the layout and the copy to carry the screen -- which is also
 * what makes M-3.6 (status in words, never colour) survive the restyle.
 */

export const color = {
  /** Primary text, icons, and the filled surfaces that invert them. */
  text: "#000000",
  /** Page and card backgrounds. */
  surface: "#FFFFFF",
  /** Labels, captions, anything subordinate. */
  textSecondary: "#666666",
  /** Borders, dividers, and the fill of a resting control. */
  border: "#E5E5E5",
} as const;

/**
 * Text on an inverted (text-coloured) surface. Named rather than reusing
 * `color.surface`, so a dark theme can part the two without touching a screen.
 */
export const onInverted = color.surface;

/** A 4pt scale. Screens compose these; they never add a number of their own. */
export const space = {
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
  xl: 32,
  xxl: 48,
} as const;

/**
 * Type scale. `body` is 16 and nothing below `caption` exists, because M-3.4
 * sets a 16px floor for body text and the target device is a low-end Android
 * phone held at arm's length in sunlight.
 */
export const type = {
  display: { fontSize: 40, fontWeight: "700", letterSpacing: -1 },
  title: { fontSize: 24, fontWeight: "700" },
  heading: { fontSize: 18, fontWeight: "600" },
  body: { fontSize: 16, fontWeight: "400" },
  bodyStrong: { fontSize: 16, fontWeight: "600" },
  label: { fontSize: 14, fontWeight: "500" },
  caption: { fontSize: 13, fontWeight: "400" },
} as const;

export const radius = {
  sm: 8,
  md: 12,
  lg: 20,
  pill: 999,
} as const;

export const border = {
  hairline: 1,
} as const;

/**
 * Minimum interactive height (M-3.4, M-3.15). A control shorter than this is a
 * bug, not a style choice: it fails a thumb on a moving bus.
 */
export const control = {
  minHeight: 48,
  minTouch: 48,
} as const;

/** No custom font files in the MVP (M-3.5): the system face, everywhere. */
export const theme = {
  color, onInverted, space, type, radius, border, control,
} as const;

export type Theme = typeof theme;
