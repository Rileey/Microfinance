/**
 * Device binding. Spec: BACKEND_DEV_SPEC.md B-7.5, B-6.60; handoff 7.1.
 *
 * B-7.5 has two halves and the second is the one that needs database support:
 * a login from a new device requires an OTP, **and** debits from that device
 * are capped for its first 24 hours. The cap is only enforceable because every
 * debit records its device (migration 011) -- without that column the item
 * reads as implemented and does nothing.
 *
 * The device key is a label the client chooses, never proof of anything. Anyone
 * can send any value; what makes it useful is that an unfamiliar one costs an
 * OTP, and a fresh one starts capped.
 */
import type { PoolClient } from "pg";
import { loadFraudSettings } from "../fraud/settings.ts";
import { MoneyError } from "../ledger/errors.ts";
import { koboFromDb, type Kobo } from "../money/kobo.ts";

export interface DeviceRecord {
  readonly deviceId: string;
  readonly trusted: boolean;
  /** True when this key has not been seen for this user before. */
  readonly isNew: boolean;
}

/**
 * Find or create the device row. A device seen before keeps its trust and its
 * first-seen time; a new one starts untrusted, which is what triggers the OTP
 * in the login flow and the cap on the debit path.
 */
export async function recordDevice(
  client: PoolClient, userId: string, deviceKey: string, name?: string | undefined,
): Promise<DeviceRecord> {
  const { rows } = await client.query<{
    id: string; trusted: boolean; is_new: boolean;
  }>(`INSERT INTO devices (user_id, device_key, name)
      VALUES ($1, $2, $3)
      ON CONFLICT (user_id, device_key) DO UPDATE
        SET last_seen_at = now(), name = COALESCE(EXCLUDED.name, devices.name)
      RETURNING id, trusted, (xmax = 0) AS is_new`,
     [userId, deviceKey, name ?? null]);

  const row = rows[0]!;
  return { deviceId: row.id, trusted: row.trusted, isNew: row.is_new };
}

/** After the OTP a new device demands (B-7.5). Trust starts the clock, not
 *  the first sighting: an unverified device should not age into the cap. */
export async function trustDevice(
  client: PoolClient, userId: string, deviceId: string,
): Promise<void> {
  await client.query(
    `UPDATE devices SET trusted = true, trusted_at = now()
      WHERE id = $1 AND user_id = $2`, [deviceId, userId]);
}

export async function listDevices(client: PoolClient, userId: string): Promise<Array<{
  deviceId: string; name: string | null; trusted: boolean; lastSeenAt: Date;
}>> {
  const { rows } = await client.query<{
    id: string; name: string | null; trusted: boolean; last_seen_at: Date;
  }>(`SELECT id, name, trusted, last_seen_at FROM devices
       WHERE user_id = $1 ORDER BY last_seen_at DESC`, [userId]);
  return rows.map((r) => ({
    deviceId: r.id, name: r.name, trusted: r.trusted, lastSeenAt: r.last_seen_at,
  }));
}

/**
 * B-7.5's cap. Throws `NEW_DEVICE_CAP` with the figures, so the client can
 * explain the limit rather than showing a generic refusal (B-6.60).
 *
 * A trusted device, and a device past its window, are both unaffected. The
 * window runs from when the device was trusted: a device that logged in once
 * and was never verified does not become trusted by waiting.
 */
export async function assertWithinDeviceCap(
  client: PoolClient, deviceId: string, amountKobo: Kobo,
): Promise<void> {
  const settings = await loadFraudSettings(client);

  const { rows } = await client.query<{
    capped: boolean; spent: string;
  }>(`SELECT
        (NOT d.trusted
         OR COALESCE(d.trusted_at, d.first_seen_at)
            > now() - ($2 || ' hours')::interval) AS capped,
        COALESCE((
          SELECT SUM(t.amount_kobo)
            FROM transactions t
            JOIN ledger_entries e ON e.transaction_id = t.id
            JOIN ledger_accounts a ON a.id = e.ledger_account_id
           WHERE t.device_id = d.id
             AND e.direction = 'debit'
             AND a.owner_type = 'user' AND a.owner_id = t.user_id
             AND t.created_at > now() - ($2 || ' hours')::interval
        ), 0)::text AS spent
      FROM devices d WHERE d.id = $1`,
     [deviceId, settings.newDeviceTrustHours]);

  const row = rows[0];
  // A device id that does not resolve is not a reason to allow an uncapped
  // debit. It is a reason to stop.
  if (!row) {
    throw new MoneyError("DEVICE_NOT_TRUSTED", "unknown device", {});
  }
  if (!row.capped) return;

  const spent = koboFromDb(row.spent);
  if (spent + amountKobo > settings.newDeviceCapKobo) {
    throw new MoneyError("NEW_DEVICE_CAP",
      "this device is new; its spending is limited for now", {
        cap_kobo: settings.newDeviceCapKobo,
        spent_kobo: spent,
        amount_kobo: amountKobo,
        window_hours: settings.newDeviceTrustHours,
      });
  }
}
