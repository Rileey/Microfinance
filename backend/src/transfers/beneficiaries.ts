/**
 * Saved transfer recipients. Spec: BACKEND_DEV_SPEC.md B-6.31; handoff 5.1.
 *
 * B-6.31: saved only when the user asks, after a successful transfer. Both
 * halves matter -- saving every destination automatically builds a list the
 * user never agreed to, and saving before confirmation records a payee the
 * money may never have reached.
 */
import type { PoolClient } from "pg";

export interface Beneficiary {
  readonly id: string;
  readonly bankCode: string;
  readonly accountNumber: string;
  readonly accountName: string;
}

/**
 * Returns null when the transfer named is not this user's, or has not been
 * confirmed. The name saved is the one the partner resolved, taken from the
 * order rather than from the request.
 */
export async function saveBeneficiaryFromTransfer(
  client: PoolClient, userId: string, orderId: string,
): Promise<Beneficiary | null> {
  const { rows } = await client.query<Beneficiary & { id: string }>(
    `INSERT INTO beneficiaries (user_id, bank_code, account_number, account_name)
     SELECT o.user_id, o.bank_code, o.account_number, o.account_name
       FROM transfer_orders o
      WHERE o.id = $1 AND o.user_id = $2 AND o.state = 'confirmed'
     ON CONFLICT (user_id, bank_code, account_number)
       DO UPDATE SET account_name = EXCLUDED.account_name
     RETURNING id, bank_code AS "bankCode", account_number AS "accountNumber",
               account_name AS "accountName"`,
    [orderId, userId]);
  return rows[0] ?? null;
}

export async function listBeneficiaries(
  client: PoolClient, userId: string,
): Promise<Beneficiary[]> {
  const { rows } = await client.query<Beneficiary>(
    `SELECT id, bank_code AS "bankCode", account_number AS "accountNumber",
            account_name AS "accountName"
       FROM beneficiaries WHERE user_id = $1 ORDER BY created_at DESC`, [userId]);
  return rows;
}
