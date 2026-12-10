/**
 * Access and refresh tokens. Spec: B-7.1, B-7.2, B-6.44, B-6.45; handoff 7.1.
 *
 * The access token is signed with HMAC-SHA256 over a compact payload, using
 * `node:crypto`. No JWT library: the only claims needed are the five below, and
 * a hand-written verifier that rejects everything it does not understand is
 * easier to audit than a library's algorithm negotiation -- which is where
 * JWT's well-known failures live (`alg: none`, HS/RS confusion).
 *
 * The refresh token is opaque random bytes, stored hashed, single use. B-7.1's
 * reuse detection is the reason the chain is recorded: presenting a spent token
 * means it was copied, and the right response is to end every session descended
 * from that login, not just that one.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { withTransaction } from "../db/pool.ts";
import { MoneyError } from "../ledger/errors.ts";

/** B-7.1: fifteen minutes. */
const ACCESS_TTL_SECONDS = 15 * 60;
const REFRESH_TTL_DAYS = 30;

export interface AccessClaims {
  readonly userId: string;
  readonly deviceId: string | null;
  readonly sessionFamily: string;
  /**
   * Milliseconds, not the seconds a JWT `iat` would carry. B-7.2 compares this
   * against `users.sessions_valid_from` to decide whether a credential change
   * has ended the session, and at second precision a token issued in the same
   * second as the change compared as either older or newer depending on which
   * way the comparison rounded -- so a PIN change sometimes failed to revoke,
   * and a fresh token sometimes failed to authenticate. Both showed up as
   * tests. This is not a JWT, so nothing requires seconds.
   */
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface SessionTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accessExpiresAt: Date;
  readonly refreshExpiresAt: Date;
}

/**
 * The signing key. Read at call time, and absent is fatal rather than
 * defaulted: a development default would eventually be deployed, and a known
 * signing key is every account at once.
 */
function signingKey(): Buffer {
  const secret = process.env.AUTH_TOKEN_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("AUTH_TOKEN_SECRET must be set to at least 32 characters");
  }
  return Buffer.from(secret, "utf8");
}

const b64 = (value: Buffer | string): string =>
  Buffer.from(value as never).toString("base64url");

function sign(payload: string): string {
  return createHmac("sha256", signingKey()).update(payload).digest("base64url");
}

function issueAccessToken(claims: Omit<AccessClaims, "expiresAt">): string {
  const expiresAt = claims.issuedAt + ACCESS_TTL_SECONDS * 1000;
  const body = b64(JSON.stringify({
    u: claims.userId, d: claims.deviceId, f: claims.sessionFamily,
    i: claims.issuedAt, e: expiresAt,
  }));
  return `v1.${body}.${sign(body)}`;
}

/**
 * Verify an access token's signature and expiry. Says nothing about whether the
 * session is still valid -- that is `authenticate`'s job, because B-7.2 needs a
 * database read to answer it.
 */
export function readAccessToken(token: string): AccessClaims {
  const [version, body, signature] = token.split(".");
  if (version !== "v1" || !body || !signature) {
    throw new MoneyError("TOKEN_INVALID", "malformed access token", {});
  }

  const expected = Buffer.from(sign(body), "utf8");
  const given = Buffer.from(signature, "utf8");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    throw new MoneyError("TOKEN_INVALID", "access token signature does not verify", {});
  }

  let parsed: { u: string; d: string | null; f: string; i: number; e: number };
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw new MoneyError("TOKEN_INVALID", "unreadable access token", {});
  }

  if (typeof parsed.e !== "number" || parsed.e <= Date.now()) {
    throw new MoneyError("TOKEN_EXPIRED", "access token has expired", {});
  }

  return {
    userId: parsed.u, deviceId: parsed.d, sessionFamily: parsed.f,
    issuedAt: parsed.i, expiresAt: parsed.e,
  };
}

const hashToken = (token: string): string =>
  createHmac("sha256", signingKey()).update(token).digest("hex");

/** Start a session: a new refresh family and the first pair of tokens. */
export async function startSession(
  client: PoolClient, userId: string, deviceId: string | null,
): Promise<SessionTokens> {
  const family = (await client.query<{ id: string }>(
    `SELECT gen_random_uuid() AS id`)).rows[0]!.id;
  return issuePair(client, userId, deviceId, family, null);
}

/**
 * B-7.1 / B-6.45: rotate. A token presented twice has been copied, so the whole
 * family goes -- including the session the legitimate user is holding. That is
 * the intended trade: one forced re-login against an attacker keeping a
 * foothold indefinitely.
 */
export async function rotateSession(refreshToken: string): Promise<SessionTokens> {
  const outcome = await withTransaction((client) => claimRefresh(client, refreshToken));

  if (outcome.kind === "reused") {
    // In its own transaction, committed before the rejection. Inside the
    // caller's, the revocation would roll back with the throw and a copied
    // token would keep working -- which is the entire point of B-7.1's reuse
    // detection. Found by a test that kept using the family afterwards.
    await withTransaction((client) =>
      revokeFamily(client, outcome.familyId, outcome.reason));
    throw new MoneyError("TOKEN_REUSED",
      "this refresh token was already used; every session for it has been ended", {});
  }
  if (outcome.kind === "unknown") {
    throw new MoneyError("TOKEN_INVALID", "unknown refresh token", {});
  }
  if (outcome.kind === "expired") {
    throw new MoneyError("TOKEN_EXPIRED", "refresh token has expired", {});
  }
  return outcome.tokens;
}

type RefreshOutcome =
  | { kind: "ok"; tokens: SessionTokens }
  | { kind: "unknown" }
  | { kind: "expired" }
  | { kind: "reused"; familyId: string; reason: string };

async function claimRefresh(
  client: PoolClient, refreshToken: string,
): Promise<RefreshOutcome> {
  const { rows } = await client.query<{
    id: string; family_id: string; user_id: string; device_id: string | null;
    used_at: Date | null; revoked_at: Date | null; expires_at: Date;
  }>(`SELECT id, family_id, user_id, device_id, used_at, revoked_at, expires_at
        FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE`,
     [hashToken(refreshToken)]);

  const row = rows[0];
  if (!row) return { kind: "unknown" };

  if (row.used_at || row.revoked_at) {
    return {
      kind: "reused",
      familyId: row.family_id,
      reason: row.used_at
        ? "refresh token reuse detected (B-7.1)"
        : "token already revoked",
    };
  }

  if (row.expires_at <= new Date()) return { kind: "expired" };

  return {
    kind: "ok",
    tokens: await issuePair(client, row.user_id, row.device_id, row.family_id, row.id),
  };
}

async function revokeFamily(
  client: PoolClient, familyId: string, reason: string,
): Promise<void> {
  await client.query(
    `UPDATE refresh_tokens
        SET revoked_at = COALESCE(revoked_at, now()), revoked_reason = $2
      WHERE family_id = $1 AND revoked_at IS NULL`, [familyId, reason]);
}

/**
 * B-7.2: a password or PIN change ends every session. The refresh rows are
 * revoked and `users.sessions_valid_from` is moved forward, which is what makes
 * already-issued access tokens stop working immediately instead of in fifteen
 * minutes.
 */
export async function revokeAllSessions(
  client: PoolClient, userId: string, reason: string,
): Promise<void> {
  await client.query(
    `UPDATE refresh_tokens
        SET revoked_at = COALESCE(revoked_at, now()), revoked_reason = $2
      WHERE user_id = $1 AND revoked_at IS NULL`, [userId, reason]);
  await client.query(
    `UPDATE users SET sessions_valid_from = now() WHERE id = $1`, [userId]);
}

export interface Authenticated {
  readonly userId: string;
  readonly deviceId: string | null;
  readonly kycTier: number;
}

/**
 * The check every authenticated endpoint makes. Signature and expiry come from
 * the token; everything else is read fresh, because a frozen account or a
 * revoked session must take effect now rather than when the token lapses.
 */
export async function authenticate(
  client: PoolClient, token: string,
): Promise<Authenticated> {
  const claims = readAccessToken(token);

  const { rows } = await client.query<{
    status: string; kyc_tier: number; sessions_valid_from: Date;
  }>(`SELECT status, kyc_tier, sessions_valid_from FROM users WHERE id = $1`,
     [claims.userId]);

  const user = rows[0];
  if (!user) throw new MoneyError("TOKEN_INVALID", "unknown subject", {});

  // Exact, in milliseconds. See AccessClaims.issuedAt.
  if (claims.issuedAt < user.sessions_valid_from.getTime()) {
    throw new MoneyError("TOKEN_REVOKED",
      "this session ended when the password or PIN changed", {});
  }
  if (user.status === "closed") {
    throw new MoneyError("TOKEN_REVOKED", "this account is closed", {});
  }

  if (claims.deviceId) {
    await client.query(
      `UPDATE devices SET last_seen_at = now() WHERE id = $1`, [claims.deviceId]);
  }

  return { userId: claims.userId, deviceId: claims.deviceId, kycTier: user.kyc_tier };
}

async function issuePair(
  client: PoolClient,
  userId: string,
  deviceId: string | null,
  familyId: string,
  replaces: string | null,
): Promise<SessionTokens> {
  const refreshToken = randomBytes(32).toString("base64url");
  const issuedAt = Date.now();

  const { rows } = await client.query<{ id: string; expires_at: Date }>(
    `INSERT INTO refresh_tokens
       (family_id, user_id, device_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4, now() + ($5 || ' days')::interval)
     RETURNING id, expires_at`,
    [familyId, userId, deviceId, hashToken(refreshToken), REFRESH_TTL_DAYS]);

  const issued = rows[0]!;
  if (replaces) {
    await client.query(
      `UPDATE refresh_tokens SET used_at = now(), replaced_by = $2 WHERE id = $1`,
      [replaces, issued.id]);
  }

  return {
    accessToken: issueAccessToken({
      userId, deviceId, sessionFamily: familyId, issuedAt,
    }),
    refreshToken,
    accessExpiresAt: new Date(issuedAt + ACCESS_TTL_SECONDS * 1000),
    refreshExpiresAt: issued.expires_at,
  };
}
