/**
 * The redaction layer. Spec: B-8.5, B-9.10, D-7.10, D-7.11.
 *
 * B-8.5: "never log full BVN, PIN, password, OTP or provider secret keys."
 * Getting that right at every call site is not a plan -- one forgotten field is
 * a breach -- so redaction happens here, once, on everything the logger is
 * about to serialise. A call site cannot opt out.
 *
 * Three layers, because each one alone has a hole:
 *
 *  1. **By key.** A field whose name means "secret" never has its value
 *     written, whatever the value is. Names are normalised (`new_pin`,
 *     `newPin`, `NEWPIN` are one name), so a casing or snake/camel difference
 *     cannot slip a field past the list.
 *  2. **By shape, inside strings.** A crafted payload (B-9.10) can put a BVN
 *     under a harmless name, and a provider's exception text can carry a DSN
 *     with its own password in it -- the thing B-8.5's `cause` channel
 *     deliberately logs. So every string is also scanned: long digit runs are
 *     masked to their last four, `password=...` style pairs and URL userinfo
 *     are cut out, and token-shaped strings are replaced whole.
 *  3. **By exclusion.** Request and webhook bodies are never passed to the
 *     logger at all (D-7.11), and this module drops them if they ever are.
 *
 * Numbers are left alone: a kobo amount of ten digits is not an account
 * number, and masking money would make the logs useless for the thing they
 * exist for. Everything sensitive in this system arrives as a string.
 */

export const REDACTED = "[redacted]";

/**
 * Field names whose value is never written. Normalised the same way the
 * incoming key is: lower-cased with every non-alphanumeric character removed.
 */
const DENIED_KEYS = new Set([
  // B-8.5's four, with the aliases the code and the API actually use.
  "pin", "newpin", "oldpin", "currentpin", "pinhash", "pinverification",
  "password", "newpassword", "oldpassword", "currentpassword", "passwordhash",
  "otp", "otpcode", "code", "verificationcode",
  "bvn", "nin", "bvnhash", "ninhash", "dateofbirth", "dob",
  // Credentials and secrets of ours and of a provider's.
  "token", "accesstoken", "refreshtoken", "tokenhash", "authorization",
  "cookie", "setcookie", "secret", "webhooksecret", "clientsecret",
  "apikey", "secretkey", "privatekey", "signingkey", "signature",
  "databaseurl", "connectionstring",
  // Whole payloads. These are dropped rather than walked: a body is not ours
  // to classify field by field, and D-7.11 bans logging them outright.
  "body", "rawbody", "payload", "headers", "requestbody",
]);

/**
 * `code` is denied, which deserves a note: an OTP arrives under that name
 * (`POST /auth/otp/verify`), and so does a money error code -- the single most
 * useful field in these logs. Rather than guess which one a value is, the
 * field worth logging has a different name: call sites write `error_code`, and
 * `code` is always redacted. One rename, no ambiguity.
 */

const normalise = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Words that make a field secret wherever they appear in its name.
 *
 * The deny list above matches whole names, and a `log-redaction` journey run
 * found the hole that leaves: a field called `pin_field` is on no list, and a
 * four-digit PIN is too short for the digit-run rule below to catch. So the
 * key is also split into words -- on separators and on camelCase -- and any
 * field with one of these as a word is redacted. `pin_field`, `userPin` and
 * `pin.hash` all match; `pending` and `running` do not, which is why this is a
 * word test and not a substring test.
 *
 * `key` is deliberately absent: `idempotency_key` is logged on purpose, and it
 * is how a retried payment is traced. `signature` too: `signature_valid` is a
 * boolean an operator needs when a webhook is rejected.
 */
const SENSITIVE_WORDS = new Set([
  "pin", "pins", "password", "passwords", "passwd", "pwd", "passphrase",
  "otp", "bvn", "nin", "secret", "secrets", "token", "tokens",
  "authorization", "cookie", "credential", "credentials",
]);

/** `newPinHash` and `new_pin_hash` both become ["new", "pin", "hash"]. */
const wordsOf = (key: string): string[] =>
  key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);

/** A string long enough to be a secret and shaped like one carries no words. */
const OPAQUE = /^[A-Za-z0-9_-]{40,}$/;
/** `v1.<base64url>.<hmac>` -- our access token, and anything JWT-shaped. */
const THREE_PART_TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/;
/** Ten or more digits in a row: BVN, NIN, an account number, a card. */
const DIGIT_RUN = /\d{10,}/g;
/** `password=hunter2`, `api_key: abc`, `secret=...` inside free text. */
const INLINE_SECRET =
  /\b(pass(?:word)?|pwd|secret|api[_-]?key|token|otp|pin|bvn|nin)\b\s*[=:]\s*("?)([^\s,;&"')]{4,})\2/gi;
/**
 * `API key 'sk_live_...'` -- the same thing said in prose, which is how a
 * provider's SDK phrases it in the exception text B-8.5 routes into the logs.
 * Only a quoted value, and only a long one: that is what stops this from
 * eating "PIN verified at acceptance".
 */
const QUOTED_SECRET =
  /\b(pass(?:word)?|secret|api[_-]?key|key|token)\b[^'"\n]{0,12}(['"])([^'"\n]{8,})\2/gi;
/**
 * A secret key by its own shape. Stripe-style prefixes are the convention
 * across the aggregators in this market, and one appearing anywhere in a
 * string is a provider secret key whatever the surrounding words are (B-8.5).
 */
const PREFIXED_KEY = /\b(?:sk|pk|rk|whsec)_[A-Za-z0-9_-]{8,}/gi;
/** `Authorization: Bearer <token>`, as a header dumped into free text. */
const BEARER = /\bBearer\s+[A-Za-z0-9._-]{8,}/gi;
/** `postgres://user:hunter2@host` -- the DSN a driver puts in its message. */
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi;

const MAX_STRING = 512;

/**
 * Masks a digit run to its last four. Kept visible rather than removed because
 * the last four of an account number is how a human matches a log line to a
 * transaction, and four digits identify nobody on their own.
 */
const maskDigits = (run: string): string => `${"*".repeat(run.length - 4)}${run.slice(-4)}`;

function redactString(value: string): string {
  if (THREE_PART_TOKEN.test(value) || OPAQUE.test(value)) return REDACTED;

  const scrubbed = value
    .replace(URL_USERINFO, `$1${REDACTED}@`)
    .replace(PREFIXED_KEY, REDACTED)
    .replace(BEARER, `Bearer ${REDACTED}`)
    .replace(INLINE_SECRET, (_match, name: string) => `${name}=${REDACTED}`)
    .replace(QUOTED_SECRET, (_match, name: string) => `${name} ${REDACTED}`)
    .replace(DIGIT_RUN, maskDigits);

  return scrubbed.length > MAX_STRING ? `${scrubbed.slice(0, MAX_STRING)}...` : scrubbed;
}

interface Walk {
  readonly path: string;
  readonly depth: number;
  /** The objects on the way in, so a cycle is reported instead of chased. */
  readonly ancestors: readonly object[];
}

const MAX_DEPTH = 6;
const MAX_ARRAY = 20;

function redactValue(value: unknown, walk: Walk): unknown {
  if (value === null || value === undefined) return value;

  switch (typeof value) {
    case "string": return redactString(value);
    case "number": case "boolean": return value;
    case "bigint": return value.toString();
    case "function": case "symbol": return "[unserialisable]";
    default: break;
  }

  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return redactError(value, walk);

  if (walk.depth >= MAX_DEPTH) return "[truncated]";
  // A cycle in a logged object is a bug, not a reason to take down the process
  // that was trying to report one.
  if (walk.ancestors.includes(value as object)) return "[circular]";

  const inner: Walk = {
    path: walk.path,
    depth: walk.depth + 1,
    ancestors: [...walk.ancestors, value as object],
  };

  if (Array.isArray(value)) {
    const kept = value.slice(0, MAX_ARRAY).map((item) => redactValue(item, inner));
    return value.length > MAX_ARRAY
      ? [...kept, `[+${value.length - MAX_ARRAY} more]`]
      : kept;
  }

  return redactFields(value as Record<string, unknown>, inner);
}

/**
 * An Error becomes an object, including its `cause` chain -- which is where
 * B-8.5 puts a provider's own exception text, so that it is logged here and
 * never serialised to a client. The chain runs through the same redaction as
 * everything else, because a driver's message carries its connection string.
 */
function redactError(error: Error, walk: Walk): Record<string, unknown> {
  const rendered: Record<string, unknown> = {
    name: error.name,
    message: redactString(error.message),
  };

  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") rendered.error_code = code;

  if (error.stack) {
    // Through the same scrub: a stack's first line is the message, so a
    // sanitised `message` beside a raw stack would leak what it just removed.
    rendered.stack = error.stack.split("\n").slice(0, 8)
      .map((line) => redactString(line.trim()));
  }

  if (error.cause !== undefined && walk.depth < MAX_DEPTH) {
    rendered.cause = redactValue(error.cause, {
      path: `${walk.path}.cause`,
      depth: walk.depth + 1,
      ancestors: [...walk.ancestors, error],
    });
  }

  return rendered;
}

function redactFields(fields: Record<string, unknown>, walk: Walk): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(fields)) {
    const path = walk.path ? `${walk.path}.${key}` : key;
    if (DENIED_KEYS.has(normalise(key))
        || wordsOf(key).some((word) => SENSITIVE_WORDS.has(word))) {
      out[key] = REDACTED;
      continue;
    }
    out[key] = redactValue(value, { ...walk, path });
  }

  return out;
}

/** The entry point: redact a log line's fields. */
export function redact(fields: Record<string, unknown>): Record<string, unknown> {
  return redactFields(fields, { path: "", depth: 0, ancestors: [] });
}
