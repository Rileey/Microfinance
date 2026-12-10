/**
 * Spec: M-9.5, M-2.25.
 *
 * "Concurrent 401s trigger exactly one refresh; a failed refresh clears the
 * session and routes to login." That is a concurrency rule, which is to say
 * the kind of thing that works on a desk and fails on a train, so it is
 * tested here rather than trusted.
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { SessionManager, type Session, type SessionStorage } from "./sessionManager.ts";

const session = (accessToken: string): Session => ({
  userId: "user-1",
  accessToken,
  refreshToken: `refresh-for-${accessToken}`,
  accessExpiresAt: 1_000,
  refreshExpiresAt: 100_000,
});

class MemoryStorage implements SessionStorage {
  stored: Session | null = null;
  clears = 0;
  async read(): Promise<Session | null> { return this.stored; }
  async write(value: Session): Promise<void> { this.stored = value; }
  async clear(): Promise<void> { this.stored = null; this.clears += 1; }
}

/** A refresh that does not settle until the test says so. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let storage: MemoryStorage;

beforeEach(() => { storage = new MemoryStorage(); });

describe("the session manager", () => {
  it("refreshes exactly once for simultaneous 401s (M-9.5)", async () => {
    storage.stored = session("access-1");
    let calls = 0;
    const gate = deferred<Omit<Session, "userId">>();

    const manager = new SessionManager({
      storage,
      refresh: async () => { calls += 1; return gate.promise; },
    });
    await manager.load();

    // Six screens all get a 401 in the same tick, all holding `access-1`.
    const waiting = Promise.all(
      Array.from({ length: 6 }, () => manager.refreshAfterUnauthorized("access-1")),
    );
    gate.resolve({
      accessToken: "access-2",
      refreshToken: "refresh-2",
      accessExpiresAt: 2_000,
      refreshExpiresAt: 200_000,
    });

    const results = await waiting;
    assert.equal(calls, 1, "one rotation, not six");
    assert.deepEqual(results, Array.from({ length: 6 }, () => "access-2"));
    assert.equal(storage.stored?.accessToken, "access-2");
    // The user id survives a rotation: the server does not resend it.
    assert.equal(storage.stored?.userId, "user-1");
  });

  it("does not rotate for a 401 raised with an already-replaced token", async () => {
    storage.stored = session("access-2");
    let calls = 0;
    const manager = new SessionManager({
      storage,
      refresh: async () => { calls += 1; throw new Error("should not be called"); },
    });
    await manager.load();

    // A call that was in flight during someone else's refresh comes back 401
    // holding the old token. The new one is already here.
    const token = await manager.refreshAfterUnauthorized("access-1");
    assert.equal(token, "access-2");
    assert.equal(calls, 0);
  });

  it("ends the session when the refresh is refused, and never loops", async () => {
    storage.stored = session("access-1");
    let calls = 0;
    const manager = new SessionManager({
      storage,
      refresh: async () => { calls += 1; throw new Error("TOKEN_REUSED"); },
    });
    await manager.load();

    const seen: (Session | null)[] = [];
    manager.subscribe((value) => seen.push(value));

    assert.equal(await manager.refreshAfterUnauthorized("access-1"), null);
    assert.equal(storage.stored, null, "tokens are off the phone");
    assert.equal(storage.clears, 1);
    assert.equal(manager.session, null);
    assert.deepEqual(seen.at(-1), null, "the app was told to route to sign-in");

    // A second 401 arriving after the session ended must not start another
    // rotation -- that is the loop M-2.25 forbids.
    assert.equal(await manager.refreshAfterUnauthorized("access-1"), null);
    assert.equal(calls, 1);
  });

  it("allows a new refresh after an earlier one finished", async () => {
    storage.stored = session("access-1");
    let calls = 0;
    const manager = new SessionManager({
      storage,
      refresh: async () => {
        calls += 1;
        return {
          accessToken: `access-${calls + 1}`,
          refreshToken: `refresh-${calls + 1}`,
          accessExpiresAt: 2_000,
          refreshExpiresAt: 200_000,
        };
      },
    });
    await manager.load();

    assert.equal(await manager.refreshAfterUnauthorized("access-1"), "access-2");
    assert.equal(await manager.refreshAfterUnauthorized("access-2"), "access-3");
    assert.equal(calls, 2, "the single flight clears after it settles");
  });

  it("knows a stored session whose refresh token has expired", async () => {
    storage.stored = { ...session("access-1"), refreshExpiresAt: 50 };
    const manager = new SessionManager({
      storage,
      refresh: async () => { throw new Error("unused"); },
      now: () => 1_000,
    });
    await manager.load();
    assert.equal(manager.expired, true);
  });

  it("reports no session when storage is empty, without calling refresh", async () => {
    const manager = new SessionManager({
      storage,
      refresh: async () => { throw new Error("should not be called"); },
    });
    assert.equal(await manager.accessToken(), undefined);
    assert.equal(await manager.refreshAfterUnauthorized("anything"), null);
  });
});
