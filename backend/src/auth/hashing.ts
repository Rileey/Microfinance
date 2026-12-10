/**
 * Password and PIN hashing. Spec: BACKEND_DEV_SPEC.md B-7.8, B-6.2.
 *
 * **Deviation from B-7.8, flagged.** That item proposes Argon2id, itself marked
 * [ASSUMPTION]. This uses scrypt from `node:crypto` instead. Argon2id is the
 * better algorithm and the usual first recommendation; every Node
 * implementation of it is a native module, which would be this backend's first
 * compiled dependency and its first build step. scrypt is memory-hard, in the
 * standard library, and the second recommendation on the same lists. The
 * parameters are stored per hash, so moving to Argon2id later is a rehash on
 * next use, not a migration. If the hosting supports native modules and
 * security review prefers Argon2id, switch -- the interface does not change.
 *
 * Parameters below follow the current OWASP scrypt guidance (N = 2^17, r = 8,
 * p = 1). Documented here because B-7.8 requires the chosen parameters to be
 * written down.
 */
import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { promisify } from "node:util";

// promisify picks scrypt's three-argument overload, which drops the options
// object the cost parameters live in. Narrowed here rather than at each call.
const scryptAsync = promisify(scrypt) as (
  secret: string, salt: Buffer, keyLength: number, options: ScryptOptions,
) => Promise<Buffer>;

export interface HashParams {
  readonly algorithm: "scrypt";
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly keyLength: number;
}

/**
 * The production cost. `N` is lowered only when NODE_ENV is exactly "test":
 * the suite creates users and verifies PINs hundreds of times, and at the real
 * cost that is minutes of scrypt per run, which makes the money tests too slow
 * to run on every change. Gated on NODE_ENV rather than on a bare env var so a
 * misconfigured deployment cannot weaken it -- there is no variable to set in
 * production that would.
 */
const TEST_N = 2 ** 12;

/**
 * Read at call time, not at module load. Evaluated at load it would depend on
 * whether whoever sets NODE_ENV is imported before this file, which ES module
 * hoisting makes easy to get wrong -- and getting it wrong silently means the
 * suite runs at full cost or, worse, production runs at test cost.
 */
export function currentParams(): HashParams {
  return {
    algorithm: "scrypt",
    N: process.env.NODE_ENV === "test" ? TEST_N : 2 ** 17,
    r: 8,
    p: 1,
    keyLength: 64,
  };
}

export interface StoredHash {
  /** `salt:derivedKey`, both hex. */
  readonly hash: string;
  readonly params: HashParams;
}

/** scrypt's memory cost is N * r * 128 bytes; at these parameters, ~128 MiB. */
const maxmem = (params: HashParams): number => params.N * params.r * 256;

export async function hashSecret(
  secret: string, params: HashParams = currentParams(),
): Promise<StoredHash> {
  const salt = randomBytes(16);
  const derived = await scryptAsync(secret.normalize("NFKC"), salt, params.keyLength, {
    N: params.N, r: params.r, p: params.p, maxmem: maxmem(params),
  });
  return { hash: `${salt.toString("hex")}:${derived.toString("hex")}`, params };
}

/**
 * Constant-time comparison, and no early return on a malformed stored value:
 * both would leak through timing what the caller is not entitled to know.
 */
export async function verifySecret(
  secret: string, stored: string | null, params: HashParams | null,
): Promise<boolean> {
  const [saltHex, keyHex] = (stored ?? "").split(":");
  const effective = params ?? currentParams();

  // A user with no credential set still costs a full derivation, so "no PIN
  // set" and "wrong PIN" take the same time from outside.
  const salt = saltHex ? Buffer.from(saltHex, "hex") : randomBytes(16);
  const expected = keyHex ? Buffer.from(keyHex, "hex") : randomBytes(effective.keyLength);

  const derived = await scryptAsync(
    secret.normalize("NFKC"), salt, expected.length, {
      N: effective.N, r: effective.r, p: effective.p, maxmem: maxmem(effective),
    });

  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected) && Boolean(saltHex && keyHex);
}

/** Does this hash need redoing because the cost has since been raised? */
export function needsRehash(params: HashParams | null): boolean {
  const current = currentParams();
  return !params || params.algorithm !== current.algorithm
    || params.N < current.N || params.r < current.r;
}
