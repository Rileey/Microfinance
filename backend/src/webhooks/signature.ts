/**
 * Webhook signature verification.
 * Spec: B-3.7 / B-6.9 / handoff 7.3 -- "verify every webhook signature and
 * reject unsigned events".
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * HMAC-SHA256 over the raw request body. The *raw* bytes, never a re-serialised
 * object: JSON.stringify does not promise key order, so re-encoding a parsed
 * body produces a different digest and a valid event looks forged.
 */
export function computeSignature(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

/** Constant-time comparison, so a wrong signature leaks nothing by timing. */
export function verifySignature(
  rawBody: string, secret: string, presented: string | undefined | null,
): boolean {
  if (!presented) return false;              // unsigned is rejected, not trusted
  const expected = computeSignature(rawBody, secret);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(presented, "utf8");
  if (a.length !== b.length) return false;   // timingSafeEqual throws on length mismatch
  return timingSafeEqual(a, b);
}
