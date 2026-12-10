/**
 * The auth endpoints, as the server actually answers them. Spec: M-2.1 to
 * M-2.5, M-4.1 to M-4.3, M-11.9e.
 *
 * Shapes are taken from the running API, not from the handoff's table: where
 * the two differ the server wins, and the differences are noted where they
 * change what a screen must do.
 */
import * as Crypto from "expo-crypto";
import { api } from "./client";
import { deviceFingerprint } from "./device";

/** What the server calls a device. Our fingerprint, under the server's name. */
const deviceFields = async (): Promise<{ deviceKey: string; deviceName: string }> => ({
  deviceKey: await deviceFingerprint(),
  // Shown to the user on the devices list, so it is a label, not an identifier.
  deviceName: "Wallet app",
});

export interface OtpIssued {
  /** ISO 8601. The OTP screen counts down to it (M-4.2). */
  readonly expiresAt: string;
  /** M-4.2 caps resends at three; the server is the one counting. */
  readonly resendsLeft: number;
}

export interface SessionTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accessExpiresAt: string;
  readonly refreshExpiresAt: string;
}

/** M-2.1 / B-6.41. 202, and it says nothing about whether the number is known. */
export const sendOtp = (phone: string): Promise<OtpIssued> =>
  api.post<OtpIssued>("/auth/otp/send", { body: { phone } });

/** M-2.2 / B-6.42. A sign-up token, not a session. */
export const verifyOtp = (phone: string, code: string): Promise<{
  readonly signupToken: string; readonly expiresAt: string;
}> => api.post("/auth/otp/verify", { body: { phone, code } });

/**
 * M-2.3 / B-6.43. The account is created here, not at OTP verify, so an
 * abandoned sign-up leaves nothing behind.
 *
 * `idempotencyKey` is required by the server (M-11.9e) and is the caller's to
 * generate -- one per attempt at registering, reused if that attempt is
 * retried. `newIntent()` is what makes one.
 */
export async function register(args: {
  signupToken: string; password: string; pin: string; idempotencyKey: string;
}): Promise<{ readonly userId: string } & SessionTokens> {
  return api.post("/auth/register", {
    idempotencyKey: args.idempotencyKey,
    body: {
      signupToken: args.signupToken,
      password: args.password,
      pin: args.pin,
      ...await deviceFields(),
    },
  });
}

/**
 * M-2.4 / B-6.44. Two outcomes, both 200 and neither an error: a session, or
 * an OTP challenge because the device is not recognised (B-7.1). The second is
 * not a failure and must not be shown as one.
 */
export type LoginResult =
  | ({ readonly outcome: "session"; readonly userId: string } & SessionTokens)
  | ({ readonly outcome: "device_otp_required" } & OtpIssued);

export async function login(phone: string, password: string): Promise<LoginResult> {
  return api.post<LoginResult>("/auth/login", {
    body: { phone, password, ...await deviceFields() },
  });
}

/** B-6.45. Confirms this device after the OTP login sent one. */
export async function confirmDevice(phone: string, code: string): Promise<
  { readonly userId: string } & SessionTokens
> {
  const { deviceKey } = await deviceFields();
  return api.post("/auth/device/confirm", { body: { phone, code, deviceKey } });
}

/** M-2.5. Called only by the session manager, and only one at a time. */
export const refreshSession = (refreshToken: string): Promise<SessionTokens> =>
  api.post<SessionTokens>("/auth/refresh", { body: { refreshToken } });

/**
 * One idempotency key per **user intent** (M-2.18). Made where the user
 * commits, kept with the pending request, and reused for every retry of that
 * intent -- a new one only when the user starts something genuinely new.
 */
export const newIntent = (): string => Crypto.randomUUID();
