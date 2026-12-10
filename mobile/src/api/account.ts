/**
 * The account's own security: which devices can reach the money, and the two
 * credentials that protect it.
 *
 * **Changing either credential ends every session, including this one.**
 * Verified against the sandbox: `POST /me/pin` answers 204, and from that
 * moment the access token gives `TOKEN_REVOKED` and the refresh token gives
 * `TOKEN_REUSED` — "every session for it has been ended". That is the
 * server's intent, not a bug, and it is the right behaviour when the reason
 * for changing a PIN is that someone else knows it. The app's job is to say
 * so before the change and to sign out cleanly after it, rather than letting
 * the next background fetch drop the user on a sign-in screen with no
 * explanation.
 */
import { api } from "./client";

export interface Device {
  readonly deviceId: string;
  readonly name: string | null;
  /** A device becomes trusted once it has been confirmed by OTP. */
  readonly trusted: boolean;
  readonly lastSeenAt: string;
}

export const getDevices = (signal?: AbortSignal): Promise<{
  readonly devices: readonly Device[];
}> => api.get("/devices", signal ? { signal } : {});

/** 204 on success. The current PIN authorises the change, not the token. */
export const changePin = (
  args: { currentPin: string; newPin: string }, idempotencyKey: string,
): Promise<unknown> => api.post("/me/pin", {
  idempotencyKey,
  body: { currentPin: args.currentPin, newPin: args.newPin },
});

/** 204 on success. The PIN authorises a password change. */
export const changePassword = (
  args: { pin: string; newPassword: string }, idempotencyKey: string,
): Promise<unknown> => api.post("/me/password", {
  idempotencyKey,
  body: { pin: args.pin, newPassword: args.newPassword },
});
