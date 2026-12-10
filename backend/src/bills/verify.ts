/**
 * Verifying a meter or a smartcard before a purchase.
 * Spec: BACKEND_DEV_SPEC.md B-6.17, B-6.53; handoff 6.3.2.
 *
 * The product reason this exists: a prepaid meter number keyed one digit wrong
 * belongs to a real stranger, and the purchase would succeed. Showing the
 * resolved customer name before the PIN screen is the only check between the
 * user and crediting someone else's meter.
 */
import type { PoolClient } from "pg";
import { MoneyError } from "../ledger/errors.ts";
import type { BillService, BillsProvider } from "../providers/bills.ts";
import { requiresVerification } from "./purchase.ts";

export interface VerifiedCustomer {
  readonly service: BillService;
  readonly biller: string;
  readonly customerRef: string;
  readonly customerName: string;
}

/**
 * Resolve a meter or smartcard to a customer name.
 *
 * Unlike a transfer's name enquiry, the result is not stored and the purchase
 * does not quote it. The difference is what a mistake costs: a wrong meter
 * number sends a token to a stranger's meter, which the aggregator will not
 * reverse, while the purchase itself cannot go to the wrong *account*. A
 * stored-enquiry gate here would be worth building if B-6.17 ever grows teeth;
 * today the handoff asks for the name to be shown, and that is what this does.
 */
export async function verifyBillCustomer(
  _client: PoolClient,
  provider: BillsProvider,
  service: BillService,
  biller: string,
  customerRef: string,
): Promise<VerifiedCustomer> {
  // Airtime and data have no verify step (B-6.17). Calling one anyway would
  // teach the client a step that does not exist for them.
  if (!requiresVerification(service)) {
    throw new RangeError(`${service} has no verify step (B-6.17)`);
  }

  let lookup;
  try {
    lookup = await provider.verifyCustomer(service, biller, customerRef);
  } catch (error) {
    // The aggregator being down is not the same as the meter being wrong, and
    // the client shows different copy for each (B-6.67).
    throw new MoneyError("BILLER_UNAVAILABLE",
      "the biller did not answer; please try again shortly",
      { service, biller }, { cause: error });
  }

  if (!lookup.found || !lookup.customerName) {
    throw new MoneyError("INVALID_METER",
      lookup.reason ?? "the biller does not recognise this number",
      { service, biller, customer_ref: customerRef });
  }

  return { service, biller, customerRef, customerName: lookup.customerName };
}
