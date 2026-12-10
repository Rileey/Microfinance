/**
 * The app's one session, stored where the OS keeps secrets. Spec: M-1.3,
 * M-2.19, M-2.25, M-7.2.
 *
 * `SessionManager` holds the rules; this file gives it a Keychain / Keystore
 * to write to and a real `/auth/refresh` to call, then hands the result to the
 * API client. It is a module-level singleton because there is exactly one
 * signed-in user per installation, and passing a session object through every
 * screen would mean a screen could hold a stale one.
 */
import * as SecureStore from "expo-secure-store";
import { refreshSession } from "../api/auth";
import { setAccessTokenProvider, setUnauthorizedHandler } from "../api/client";
import { SessionManager, type Session, type SessionStorage } from "./sessionManager";

const KEY = "session_v1";

const storage: SessionStorage = {
  async read(): Promise<Session | null> {
    try {
      const raw = await SecureStore.getItemAsync(KEY);
      return raw ? (JSON.parse(raw) as Session) : null;
    } catch {
      // A corrupt or unreadable entry is a signed-out app, not a crash.
      return null;
    }
  },
  async write(session: Session): Promise<void> {
    await SecureStore.setItemAsync(KEY, JSON.stringify(session), {
      // The tokens are only needed while someone is using the phone, and they
      // must not travel to a new device in a backup (M-7.2).
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  },
  async clear(): Promise<void> {
    await SecureStore.deleteItemAsync(KEY);
  },
};

export const sessionManager = new SessionManager({
  storage,
  async refresh(refreshToken: string) {
    const tokens = await refreshSession(refreshToken);
    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessExpiresAt: Date.parse(tokens.accessExpiresAt),
      refreshExpiresAt: Date.parse(tokens.refreshExpiresAt),
    };
  },
});

// The client asks for a token on every call and asks for a new one on a 401.
// Wired here, once, so no screen ever handles a token itself (M-2.19).
setAccessTokenProvider(() => sessionManager.accessToken());
setUnauthorizedHandler((spent) => sessionManager.refreshAfterUnauthorized(spent));

/** What a sign-up or sign-in reply becomes. */
export const toSession = (reply: {
  userId: string; accessToken: string; refreshToken: string;
  accessExpiresAt: string; refreshExpiresAt: string;
}): Session => ({
  userId: reply.userId,
  accessToken: reply.accessToken,
  refreshToken: reply.refreshToken,
  accessExpiresAt: Date.parse(reply.accessExpiresAt),
  refreshExpiresAt: Date.parse(reply.refreshExpiresAt),
});

export type { Session };
