/**
 * This installation's identity. Spec: M-2.20, M-0.3, M-9.6.
 *
 * The backend binds a session to a device (BACKEND B-7.1), so it needs a
 * stable per-installation string. M-2.20 is explicit about where it may *not*
 * come from: not IMEI, not the advertising ID, not any hardware identifier.
 * Those are shared across apps and follow the person after a reinstall, which
 * makes them a tracking identifier rather than a device binding -- and on both
 * stores, a policy problem.
 *
 * So: a random UUID made on first launch, kept in the Keychain / Keystore, and
 * meaningless anywhere else. Losing it is not a failure; the user confirms the
 * new device once and carries on.
 */
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";

const KEY = "device_fingerprint";

let cached: string | undefined;

export async function deviceFingerprint(): Promise<string> {
  if (cached) return cached;

  try {
    const stored = await SecureStore.getItemAsync(KEY);
    if (stored) {
      cached = stored;
      return stored;
    }
  } catch {
    // Secure storage can be unavailable (a locked device, a simulator quirk).
    // A per-session fingerprint still lets the call go through; the user is
    // asked to confirm the device, which is the correct outcome for a device
    // we genuinely cannot recognise.
  }

  const fresh = Crypto.randomUUID();
  cached = fresh;
  try {
    await SecureStore.setItemAsync(KEY, fresh, {
      // The value is needed on a cold start before the user unlocks anything,
      // and it is not itself a secret -- only a name for this installation.
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    });
  } catch {
    // Keep going on the in-memory value.
  }
  return fresh;
}
