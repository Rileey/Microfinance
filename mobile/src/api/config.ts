/**
 * Which server this build talks to. Spec: M-1.6, M-0.2, M-0.3.
 *
 * Three environments, three base URLs, and nothing else in the app knows a
 * URL. M-0.2 is the rule underneath this file: the only host this app ever
 * calls is our own backend. No provider SDK, no provider URL, no key -- the
 * app is a client of one API and nothing more.
 *
 * In development the host is not written down anywhere, because it changes
 * with the coffee shop. It is derived from the Metro bundler's own address:
 * if the device can load the JS bundle, it can reach the laptop, so the IP
 * Metro served from is by definition the right one. That is what makes a
 * physical phone work on the office Wi-Fi with no edit to this file.
 */
import Constants from "expo-constants";

export type Environment = "dev" | "staging" | "production";

/** The port `backend/` listens on by default (`PORT`, see its README). */
const LOCAL_API_PORT = 3000;

export const environment: Environment = __DEV__ ? "dev" : "staging";

/**
 * The machine running Metro, e.g. `192.168.0.14:8081`. Undefined in a
 * production bundle, and that is the point: this derivation is dev-only.
 */
function metroHost(): string | undefined {
  const hostUri = Constants.expoConfig?.hostUri ?? Constants.experienceUrl;
  return hostUri?.replace(/^\w+:\/\//, "").split(":")[0];
}

function resolveBaseUrl(): string | null {
  // An explicit override always wins -- a tunnel, a staging box, a colleague's
  // machine. `EXPO_PUBLIC_` is inlined at build time, so it is public by
  // definition: a URL may live here, a secret never may (M-0.3).
  const override = process.env.EXPO_PUBLIC_API_URL;
  if (override) return override.replace(/\/+$/, "");

  if (environment === "dev") {
    const host = metroHost();
    if (host) return `http://${host}:${LOCAL_API_PORT}`;
    // Simulators share the host's loopback; a physical device does not, which
    // is why the message says what to do rather than failing silently.
    return `http://localhost:${LOCAL_API_PORT}`;
  }

  // Deliberately not invented. There is no staging or production deployment
  // yet (DEVOPS D-1 is open), and a plausible-looking URL compiled in here
  // would be found by a build long before anyone noticed it pointed nowhere.
  return null;
}

/**
 * `null` when this build has nowhere to call. Null rather than a throw,
 * because this is read while a module loads: a throw here would take the app
 * down before the first frame, with a blank screen and no way to say why. The
 * client turns it into one refusal at the point of the call instead, and the
 * screens that display it say "not configured".
 */
export const apiBaseUrl: string | null = resolveBaseUrl();

/**
 * M-2.21. A read that hangs costs a pull-to-refresh; a write that hangs may
 * already have moved money, so it is given longer before the app gives up on
 * hearing the answer -- and giving up is still not the same as failure.
 */
export const timeoutMs = {
  read: 15_000,
  write: 30_000,
} as const;
