/**
 * Fraud thresholds, read from the database.
 * Spec: BACKEND_DEV_SPEC.md B-8.7, B-8.10; handoff 7.4.
 *
 * B-8.10 requires every threshold to be changeable without a deploy, so these
 * are rows, not constants -- the same reasoning as tier limits (B-0.9). The
 * seeded figures in migration 007 are placeholders awaiting sign-off.
 */
import type { PoolClient } from "pg";
import { koboFromDb, type Kobo } from "../money/kobo.ts";

export interface FraudSettings {
  /** First transfer to a never-used destination at or above this cools off. */
  readonly newBeneficiaryThresholdKobo: Kobo;
  readonly newBeneficiaryDelayMinutes: number;
  /** B-7.5: total debits allowed from an untrusted device in its window. */
  readonly newDeviceCapKobo: Kobo;
  readonly newDeviceTrustHours: number;
}

export async function loadFraudSettings(client: PoolClient): Promise<FraudSettings> {
  const { rows } = await client.query<{
    key: string; value_kobo: string | null; value_int: number | null;
  }>(`SELECT key, value_kobo, value_int FROM fraud_settings`);

  const byKey = new Map(rows.map((r) => [r.key, r]));
  const read = (key: string) => {
    const row = byKey.get(key);
    // Missing configuration is not a reason to let a control lapse silently: a
    // rule that quietly stops applying is worse than one that errors.
    if (!row) throw new Error(`fraud setting '${key}' is not configured`);
    return row;
  };

  return {
    newBeneficiaryThresholdKobo: koboFromDb(read("new_beneficiary_threshold_kobo").value_kobo),
    newBeneficiaryDelayMinutes: read("new_beneficiary_delay_minutes").value_int ?? 0,
    newDeviceCapKobo: koboFromDb(read("new_device_cap_kobo").value_kobo),
    newDeviceTrustHours: read("new_device_trust_hours").value_int ?? 24,
  };
}
