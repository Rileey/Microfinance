/**
 * The session, and the one refresh. Spec: M-2.25 (401 → one refresh → one
 * retry), M-9.5, M-7.1.
 *
 * Everything here is pure logic over injected storage and an injected refresh
 * call, which is what lets `sessionManager.test.ts` run the concurrency rule
 * on Node with no device: the hard part of M-2.25 is not the refresh, it is
 * what happens when six screens get a 401 in the same tick.
 *
 * The rules, in the order they matter:
 *
 *   1. **One refresh at a time.** Six concurrent 401s share one in-flight
 *      promise. Six refreshes would be six rotations of the same family, and
 *      the backend treats a reused refresh token as theft (`TOKEN_REUSED`) --
 *      so racing refreshes do not merely waste calls, they sign the user out.
 *   2. **A failed refresh ends the session.** Cleared storage, one
 *      notification, and the caller routes to sign-in. Never a loop.
 *   3. **Rotation is atomic from the caller's view.** The new pair is stored
 *      before the promise resolves, so no caller can read a token that is
 *      already spent.
 */

export interface Session {
  readonly userId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  /** Epoch milliseconds. */
  readonly accessExpiresAt: number;
  readonly refreshExpiresAt: number;
}

export interface SessionStorage {
  read(): Promise<Session | null>;
  write(session: Session): Promise<void>;
  clear(): Promise<void>;
}

export interface SessionManagerDeps {
  readonly storage: SessionStorage;
  /** `POST /auth/refresh`. Rejects when the token is spent, revoked or expired. */
  refresh(refreshToken: string): Promise<Omit<Session, "userId">>;
  /** For tests; defaults to the clock. */
  now?: () => number;
}

export type SessionListener = (session: Session | null) => void;

export class SessionManager {
  private current: Session | null = null;
  private loaded = false;
  private inFlight: Promise<Session | null> | null = null;
  private readonly listeners = new Set<SessionListener>();
  private readonly deps: SessionManagerDeps;
  private readonly now: () => number;

  constructor(deps: SessionManagerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /** Read storage once at start-up. Safe to call more than once. */
  async load(): Promise<Session | null> {
    if (this.loaded) return this.current;
    this.current = await this.deps.storage.read();
    this.loaded = true;
    this.announce();
    return this.current;
  }

  subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  get session(): Session | null {
    return this.current;
  }

  /** After sign-up or sign-in. */
  async start(session: Session): Promise<void> {
    this.current = session;
    this.loaded = true;
    await this.deps.storage.write(session);
    this.announce();
  }

  /**
   * Sign out. The server-side revoke is the caller's job and is deliberately
   * not awaited here: if the network is down the user must still be able to
   * get their tokens off the phone.
   */
  async end(): Promise<void> {
    this.current = null;
    this.loaded = true;
    this.inFlight = null;
    await this.deps.storage.clear();
    this.announce();
  }

  /** The access token to send, or null when there is no session. */
  async accessToken(): Promise<string | undefined> {
    await this.load();
    return this.current?.accessToken;
  }

  /**
   * What a 401 calls. Returns the new access token, or null once the session
   * is over -- in which case the caller must not retry and must route to
   * sign-in (M-2.25: never loop).
   *
   * @param spentToken the access token the failed call used. A 401 raised with
   *        an older token than the one now stored means another caller already
   *        refreshed, so this one just takes the new token: a second rotation
   *        would spend a token nobody used.
   */
  async refreshAfterUnauthorized(spentToken?: string): Promise<string | null> {
    await this.load();
    const session = this.current;
    if (!session) return null;

    if (spentToken !== undefined && spentToken !== session.accessToken) {
      return session.accessToken;
    }

    // The single flight. Everyone who arrives while this runs awaits the same
    // promise rather than starting a rotation of their own (M-9.5).
    this.inFlight ??= this.rotate(session.refreshToken)
      .finally(() => { this.inFlight = null; });

    const refreshed = await this.inFlight;
    return refreshed?.accessToken ?? null;
  }

  private async rotate(refreshToken: string): Promise<Session | null> {
    try {
      const tokens = await this.deps.refresh(refreshToken);
      const userId = this.current?.userId;
      if (!userId) return null;

      const next: Session = { userId, ...tokens };
      this.current = next;
      await this.deps.storage.write(next);
      this.announce();
      return next;
    } catch {
      // The refresh token is spent, revoked or expired. There is nothing left
      // to try, so the session ends here rather than being retried into a loop.
      await this.end();
      return null;
    }
  }

  /** True when the stored refresh token is already past its expiry. */
  get expired(): boolean {
    return this.current !== null && this.current.refreshExpiresAt <= this.now();
  }

  private announce(): void {
    for (const listener of this.listeners) listener(this.current);
  }
}
