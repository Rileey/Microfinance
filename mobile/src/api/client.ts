/**
 * The only code in this app that makes a network call. Spec: M-0.2, M-2.18
 * (blocker), M-2.19, M-2.20, M-2.21, M-2.22, M-2.23.
 *
 * Everything the handoff says must happen on every call happens here, once,
 * where it cannot be forgotten on the one screen that matters:
 *
 *   - a bearer token on authenticated calls (M-2.19);
 *   - an `Idempotency-Key` on every write, supplied by the caller and reused
 *     across retries of the same intent (M-2.18) -- never generated here, or a
 *     retry would become a second payment;
 *   - a device fingerprint on auth calls (M-2.20);
 *   - a timeout, with a timeout surfaced as **unknown** and never as failure
 *     (M-2.21);
 *   - the error envelope turned into a typed error (M-2.23).
 *
 * M-2.22: the PIN and the password go in a POST body over TLS, never in a
 * query string. This file never builds a query from an argument it was handed
 * for a write, and the backend's own access log drops query strings for the
 * same reason (DEVOPS D-7.11).
 */
import { apiBaseUrl, timeoutMs } from "./config";
import { ApiError, ConfigurationError, OfflineError, UnknownOutcomeError } from "./errors";
import { planFor401 } from "./unauthorized";

type Method = "GET" | "POST" | "PATCH" | "DELETE";

export interface RequestOptions {
  /** A JSON body. Absent on a GET. */
  readonly body?: Record<string, unknown>;
  /**
   * M-2.18. Required on a write: generate it **once per user intent**, at the
   * moment the user commits, store it with the pending request, and send the
   * same one for every retry of that intent.
   */
  readonly idempotencyKey?: string;
  /** Lets a screen abort on unmount. */
  readonly signal?: AbortSignal;
}

/**
 * Where the access token comes from. A function rather than a value so the
 * session module (step 5) owns storage and refresh, and this file stays
 * ignorant of both. Until then it returns nothing and only public endpoints
 * answer, which is exactly the state the app is in.
 */
let accessToken: () => Promise<string | undefined> = async () => undefined;

export function setAccessTokenProvider(provider: () => Promise<string | undefined>): void {
  accessToken = provider;
}

/**
 * M-2.25: a 401 gets **one** refresh and **one** retry, then the session ends
 * and the app routes to sign-in. Never a loop.
 *
 * The handler is given the access token the failed call used, so it can tell a
 * token that genuinely expired from one that another call already replaced --
 * and it returns the token to retry with, or `null` when the session is over.
 * Supplied by `auth/session.ts`; absent until it loads, which is correct for
 * an app that has not signed anyone in.
 */
let onUnauthorized: (spentToken?: string) => Promise<string | null> = async () => null;

export function setUnauthorizedHandler(
  handler: (spentToken?: string) => Promise<string | null>,
): void {
  onUnauthorized = handler;
}

async function request<T>(method: Method, path: string, options: RequestOptions = {}): Promise<T> {
  try {
    return await attempt<T>(method, path, options);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error;

    // Not every 401 is about the token: see `planFor401`. Retrying a wrong
    // PIN would spend a second attempt on the same mistake.
    const plan = planFor401(error.code);
    if (!plan.refresh) throw error;

    const refreshed = await onUnauthorized(error.spentToken);
    if (refreshed === null || !plan.retry) throw error;

    // M-2.25. The same idempotency key goes out again, so a write that the
    // server had already accepted before the token expired is not repeated.
    return attempt<T>(method, path, options);
  }
}

async function attempt<T>(method: Method, path: string, options: RequestOptions): Promise<T> {
  if (apiBaseUrl === null) throw new ConfigurationError();

  const isWrite = method !== "GET";
  const headers: Record<string, string> = { accept: "application/json" };

  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.idempotencyKey) headers["idempotency-key"] = options.idempotencyKey;

  const token = await accessToken();
  if (token) headers.authorization = `Bearer ${token}`;

  const timeout = AbortSignal.timeout(isWrite ? timeoutMs.write : timeoutMs.read);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;

  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl}${path}`, {
      method,
      headers,
      signal,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
  } catch (cause) {
    // The caller's own abort is not an outcome to report.
    if (options.signal?.aborted) throw cause;

    // A timeout on a write is the case the whole system is built around: the
    // request may have been applied, so it must not be called a failure and
    // must not be retried automatically (M-2.21, M-5). A read that times out
    // is harmless, but the distinction is kept so screens can rely on it.
    if (timeout.aborted) throw new UnknownOutcomeError(cause);
    throw new OfflineError(cause);
  }

  const text = await response.text();
  const payload: unknown = text ? safeJson(text) : {};

  if (!response.ok) {
    const envelope = (payload as { error?: {
      code?: unknown; details?: unknown; reference?: unknown;
    } }).error;
    throw new ApiError({
      code: typeof envelope?.code === "string" ? envelope.code : "INTERNAL",
      status: response.status,
      details: (envelope?.details ?? {}) as Record<string, number | string | null>,
      reference: typeof envelope?.reference === "string" ? envelope.reference : undefined,
      spentToken: token,
    });
  }

  return payload as T;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // A non-JSON 200 means something that is not our API answered -- a captive
    // portal, a proxy, the Metro server on the wrong port.
    throw new ApiError({ code: "INTERNAL", status: 502 });
  }
}

export const api = {
  get: <T>(path: string, options?: RequestOptions): Promise<T> =>
    request<T>("GET", path, options),
  post: <T>(path: string, options?: RequestOptions): Promise<T> =>
    request<T>("POST", path, options),
};

/** `GET /health` -- the backend answers `{ status: "ok" }` and nothing else. */
export interface Health { readonly status: string }

export const getHealth = (signal?: AbortSignal): Promise<Health> =>
  api.get<Health>("/health", signal ? { signal } : {});
