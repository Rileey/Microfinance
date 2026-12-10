/**
 * The webhook receiver. Spec: BACKEND_DEV_SPEC.md B-5.2, B-6.9; handoff 6.2.2.
 *
 * It does exactly three things and returns: verify the signature, save the raw
 * event, acknowledge. Every bit of processing happens in a worker. A slow
 * receiver causes provider retries, which cause duplicate events, which the
 * system then has to dedupe -- so keeping this fast removes a whole class of
 * problem rather than handling it.
 *
 * There is no HTTP framework here yet. A NestJS controller in Phase 1 calls
 * `receiveWebhook` and maps the result to a status code; the rule that the
 * request path does no work belongs to this function, not to the controller.
 */
import type { PoolClient } from "pg";
import type { AccountsProvider } from "../providers/types.ts";
import { verifySignature } from "./signature.ts";

export interface RawWebhook {
  /** The body exactly as received. Not a re-serialised object -- see signature.ts. */
  readonly rawBody: string;
  readonly signature: string | undefined;
  /** The id of the HTTP request that delivered it, kept on the row so the
   *  funding worker's lines name the delivery they came from (B-8.17). */
  readonly requestId?: string | null | undefined;
}

export type ReceiveOutcome =
  | { readonly outcome: "accepted"; readonly eventRowId: string; readonly eventId: string }
  | { readonly outcome: "duplicate"; readonly eventRowId: string; readonly eventId: string }
  | { readonly outcome: "rejected"; readonly reason: "bad_signature" | "unparseable" };

/**
 * Returns what the caller should acknowledge with:
 *   accepted | duplicate -> 200. A duplicate is a provider retry doing its job,
 *                           not an error, and a non-200 only makes it retry again.
 *   rejected             -> 401. Never processed, but still recorded.
 */
export async function receiveWebhook(
  client: PoolClient, provider: AccountsProvider, raw: RawWebhook,
): Promise<ReceiveOutcome> {
  const signatureValid = verifySignature(raw.rawBody, provider.webhookSecret(), raw.signature);

  let payload: unknown;
  try {
    payload = JSON.parse(raw.rawBody);
  } catch {
    return { outcome: "rejected", reason: "unparseable" };
  }

  // An event we cannot identify cannot be deduplicated, so it cannot be stored
  // safely. Recorded against a synthetic id so the rejection is still visible.
  const eventId = extractEventId(payload);

  if (!signatureValid) {
    // handoff 7.3: reject unsigned events. Stored anyway -- a burst of bad
    // signatures is something ops needs to see, and it must never be processed.
    await client.query(
      `INSERT INTO webhook_events
         (provider, event_id, payload, signature_valid, status, origin_request_id)
       VALUES ($1, $2, $3, false, 'rejected', $4)
       ON CONFLICT (provider, event_id) DO NOTHING`,
      [provider.name, eventId ?? `unsigned-${Date.now()}`, JSON.stringify(payload),
       raw.requestId ?? null]);
    return { outcome: "rejected", reason: "bad_signature" };
  }

  if (!eventId) return { outcome: "rejected", reason: "unparseable" };

  const inflow = provider.parseInflow(payload);

  // B-4.3: the unique index is the dedupe mechanism. DO NOTHING plus a second
  // read tells us which of the two we had, without a race.
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO webhook_events
       (provider, event_id, payload, signature_valid, status, occurred_at, origin_request_id)
     VALUES ($1, $2, $3, true, 'received', $4, $5)
     ON CONFLICT (provider, event_id) DO NOTHING
     RETURNING id`,
    [provider.name, eventId, JSON.stringify(payload), inflow?.occurredAt ?? null,
     raw.requestId ?? null]);

  const row = inserted.rows[0];
  if (row) return { outcome: "accepted", eventRowId: row.id, eventId };

  const existing = await client.query<{ id: string }>(
    `SELECT id FROM webhook_events WHERE provider = $1 AND event_id = $2`,
    [provider.name, eventId]);
  return { outcome: "duplicate", eventRowId: existing.rows[0]!.id, eventId };
}

/** Providers disagree on where the event id lives; accept the common shapes. */
function extractEventId(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  for (const key of ["event_id", "eventId", "id", "reference"]) {
    const value = p[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  const data = p.data;
  if (typeof data === "object" && data !== null) return extractEventId(data);
  return null;
}
