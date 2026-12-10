/**
 * Resolving a destination account to a name, and proving later that it was
 * resolved. Spec: BACKEND_DEV_SPEC.md B-6.26; handoff 6.4 step 2.
 *
 * B-6.26 says the client "cannot proceed without" the account name. Left to the
 * client that is a UI convention, and B-0.2 puts every rule about money on the
 * server. So a resolution is stored and `POST /transfers` must quote its id:
 * a transfer to an account nobody resolved is refused here, not in the app.
 */
import type { PoolClient } from "pg";
import { MoneyError } from "../ledger/errors.ts";
import type { TransfersProvider } from "../providers/transfers.ts";

/**
 * How long a resolution stays usable. Short because an account can be closed
 * or renamed, and a stale name on the confirm screen is how money reaches the
 * wrong person. Long enough to type a PIN.
 */
const ENQUIRY_TTL_MINUTES = 15;

export interface ResolvedAccount {
  readonly enquiryId: string;
  readonly bankCode: string;
  readonly accountNumber: string;
  readonly accountName: string;
  readonly expiresAt: Date;
}

export async function resolveAccountName(
  client: PoolClient,
  provider: TransfersProvider,
  userId: string,
  bankCode: string,
  accountNumber: string,
): Promise<ResolvedAccount> {
  const enquiry = await provider.nameEnquiry(bankCode, accountNumber);

  // An unresolved account is a dead end, not a warning. Nothing is stored, so
  // there is no id for a transfer to quote.
  if (!enquiry.resolved || !enquiry.accountName) {
    throw new MoneyError("NAME_ENQUIRY_FAILED",
      enquiry.reason ?? "the partner could not resolve this account",
      { bank_code: bankCode, account_number: accountNumber });
  }

  const { rows } = await client.query<{ id: string; expires_at: Date }>(
    `INSERT INTO name_enquiries
       (user_id, bank_code, account_number, account_name, provider, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + ($6 || ' minutes')::interval)
     RETURNING id, expires_at`,
    [userId, bankCode, accountNumber, enquiry.accountName, provider.name,
     ENQUIRY_TTL_MINUTES]);

  const row = rows[0]!;
  return {
    enquiryId: row.id, bankCode, accountNumber,
    accountName: enquiry.accountName, expiresAt: row.expires_at,
  };
}

/**
 * Check that the transfer about to be dispatched is going to the account the
 * partner resolved, for this user, recently enough.
 *
 * The destination is re-checked against the stored row rather than trusted from
 * the request. Otherwise a client could resolve one account, then send to
 * another while quoting the first enquiry's id -- and the receipt would show a
 * name that belongs to someone else.
 */
export async function requireEnquiry(
  client: PoolClient,
  userId: string,
  enquiryId: string,
  bankCode: string,
  accountNumber: string,
): Promise<string> {
  const { rows } = await client.query<{ account_name: string }>(
    `SELECT account_name FROM name_enquiries
      WHERE id = $1 AND user_id = $2 AND bank_code = $3 AND account_number = $4
        AND expires_at > now()`,
    [enquiryId, userId, bankCode, accountNumber]);

  const row = rows[0];
  if (!row) {
    throw new MoneyError("NAME_ENQUIRY_REQUIRED",
      "no current name enquiry for this destination; resolve the account again",
      { bank_code: bankCode, account_number: accountNumber });
  }
  return row.account_name;
}
