/**
 * Re-fetch when the user comes back to a screen (M-4.17).
 *
 * Two different things count as coming back, and only one of them is
 * navigation: moving to another tab and back, and sending the app to the
 * background and returning to it. A credit can land in either gap, so a
 * balance that only refreshes on the first is a balance the user has to
 * distrust. `useFocusEffect` alone covers navigation; AppState covers the
 * other, gated on focus so that the three mounted tabs behind this one do not
 * all fire a request when the app wakes.
 *
 * The callback is held in a ref because a caller's closure reads state, so it
 * is a new function every render; in the dependency array it would re-run the
 * effect on every state change, and a refresh that sets state would then
 * refresh again. The ref keeps the subscription fixed and the state fresh.
 *
 * The first focus is skipped: that is the mount, and the screen's own initial
 * fetch is already in flight.
 */
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef } from "react";
import { AppState } from "react-native";

export function useRefreshOnReturn(refresh: () => void): void {
  const latest = useRef(refresh);
  useEffect(() => { latest.current = refresh; }, [refresh]);

  const focused = useRef(false);
  const mounted = useRef(false);

  useFocusEffect(useCallback(() => {
    focused.current = true;
    if (mounted.current) latest.current();
    else mounted.current = true;
    return () => { focused.current = false; };
  }, []));

  useEffect(() => {
    let previous = AppState.currentState;
    const subscription = AppState.addEventListener("change", (next) => {
      const returned = previous !== "active" && next === "active";
      previous = next;
      if (returned && focused.current) latest.current();
    });
    return () => { subscription.remove(); };
  }, []);
}
