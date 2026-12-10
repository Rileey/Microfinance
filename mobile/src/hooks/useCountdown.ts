/**
 * Seconds left until an instant. Spec: M-4.2 (a visible countdown to OTP
 * expiry), M-4.10 (a PIN lock counts down too).
 *
 * The clock is an external store rather than a piece of state, which is what
 * it is: the app does not own the time and cannot be the thing that advances
 * it. Reading it at render instead of decrementing a counter also means the
 * number is right after a resume from background, where a self-decrementing
 * counter would be as many seconds wrong as the phone was asleep.
 */
import { useSyncExternalStore } from "react";

/**
 * Twice a second, so a tick never looks like it stalled, while the snapshot
 * stays whole seconds -- an unchanged snapshot is not a re-render.
 */
const subscribe = (onChange: () => void): (() => void) => {
  const timer = setInterval(onChange, 500);
  return () => { clearInterval(timer); };
};

const secondsNow = (): number => Math.floor(Date.now() / 1000);

export function useCountdown(until: string | number | null): number {
  const target = until === null ? null
    : typeof until === "number" ? until : Date.parse(until);
  const now = useSyncExternalStore(subscribe, secondsNow, secondsNow);

  if (target === null || Number.isNaN(target)) return 0;
  return Math.max(0, Math.ceil(target / 1000 - now));
}

/** `95` -> `1:35`, for a countdown a user reads at a glance. */
export const asClock = (seconds: number): string =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
