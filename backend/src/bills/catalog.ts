/**
 * The bills catalogue. Spec: BACKEND_DEV_SPEC.md B-6.16, B-6.52; handoff 6.3.1.
 *
 * B-6.16 has two halves and the second is the one with teeth: "never block a
 * purchase on a catalogue refresh". So nothing here is on the purchase path,
 * and a stale list is always preferred to no list -- a user who cannot see the
 * networks cannot buy airtime, which is a worse failure than being offered a
 * data plan that was withdrawn an hour ago.
 */
import type { PoolClient } from "pg";
import { MoneyError } from "../ledger/errors.ts";
import { koboFromDb } from "../money/kobo.ts";
import type { BillService, BillsProvider, CatalogEntry } from "../providers/bills.ts";

/**
 * How long a copy is considered fresh. Short, per B-6.16: prices and plans
 * change, and a wrong price shown at the confirm screen is a support ticket.
 */
const FRESH_MINUTES = 15;

export interface Catalog {
  readonly service: BillService;
  readonly biller?: string | undefined;
  readonly entries: CatalogEntry[];
  /** True when the aggregator could not be reached and this is an old copy. */
  readonly stale: boolean;
  readonly fetchedAt: Date;
}

const cacheKey = (service: BillService, biller?: string): string =>
  biller ? `${service}:${biller}` : service;

/**
 * Serve a catalogue, refreshing it if the copy has gone stale.
 *
 * Returns a stale copy rather than throwing when the aggregator is unreachable.
 * It throws only when there is nothing cached at all, because then there is
 * genuinely nothing to show.
 */
export async function readCatalog(
  client: PoolClient,
  provider: BillsProvider,
  service: BillService,
  biller?: string,
): Promise<Catalog> {
  const cached = await readCached(client, service, biller);
  if (cached && !cached.stale) return cached;

  let entries: CatalogEntry[];
  try {
    entries = await provider.catalog(service, biller);
  } catch (error) {
    // Serve what we have. The user keeps a usable screen and the staleness is
    // reported, so the client can say so rather than pretend.
    if (cached) return cached;
    throw new MoneyError("BILLER_UNAVAILABLE",
      "the biller did not answer; please try again shortly",
      { service, biller: biller ?? null }, { cause: error });
  }

  // An aggregator that answers with nothing has told us something is wrong on
  // its side. An existing list is better than an empty screen.
  if (entries.length === 0 && cached) return cached;

  return store(client, provider, service, biller, entries);
}

/**
 * Refresh one catalogue regardless of age. For the scheduled job (B-5.3), so
 * the lists are usually warm before anyone asks for them.
 */
export async function refreshCatalog(
  client: PoolClient,
  provider: BillsProvider,
  service: BillService,
  biller?: string,
): Promise<Catalog | null> {
  try {
    const entries = await provider.catalog(service, biller);
    if (entries.length === 0) return null;
    return await store(client, provider, service, biller, entries);
  } catch {
    // A failed refresh leaves the previous copy in place and is not an error
    // anyone needs to see: the next read will try again and serve stale
    // meanwhile. The job's caller counts nulls for the ops dashboard.
    return null;
  }
}

async function store(
  client: PoolClient,
  provider: BillsProvider,
  service: BillService,
  biller: string | undefined,
  entries: CatalogEntry[],
): Promise<Catalog> {
  // Normalised before it is stored and before it is returned, so a catalogue
  // served from the aggregator and the same catalogue served from the cache are
  // the same objects. Two shapes for one list is the kind of difference that
  // shows up as a client bug weeks later.
  const normalised = parseEntries(entries);

  const { rows } = await client.query<{ fetched_at: Date }>(
    `INSERT INTO bill_catalog
       (cache_key, service, biller, payload, provider, fresh_until)
     VALUES ($1, $2::bill_service, $3, $4::jsonb, $5,
             now() + ($6 || ' minutes')::interval)
     ON CONFLICT (cache_key) DO UPDATE
       SET payload = EXCLUDED.payload, provider = EXCLUDED.provider,
           fetched_at = now(), fresh_until = EXCLUDED.fresh_until
     RETURNING fetched_at`,
    [cacheKey(service, biller), service, biller ?? null,
     JSON.stringify(normalised), provider.name, FRESH_MINUTES]);

  return {
    service, biller, entries: normalised, stale: false,
    fetchedAt: rows[0]!.fetched_at,
  };
}

async function readCached(
  client: PoolClient, service: BillService, biller?: string,
): Promise<Catalog | null> {
  const { rows } = await client.query<{
    payload: unknown; fetched_at: Date; stale: boolean;
  }>(`SELECT payload, fetched_at, fresh_until <= now() AS stale
        FROM bill_catalog WHERE cache_key = $1`, [cacheKey(service, biller)]);

  const row = rows[0];
  if (!row) return null;
  return {
    service, biller,
    entries: parseEntries(row.payload),
    stale: row.stale,
    fetchedAt: row.fetched_at,
  };
}

/**
 * The stored payload came from a third party, so amounts are re-parsed through
 * `koboFromDb` rather than trusted as numbers. B-0.4: money is integer kobo
 * everywhere, including in a cache.
 */
function parseEntries(payload: unknown): CatalogEntry[] {
  if (!Array.isArray(payload)) return [];
  return payload.map((raw) => {
    const entry = raw as Record<string, unknown>;
    const amount = entry.amountKobo;
    return {
      code: String(entry.code),
      name: String(entry.name),
      amountKobo: amount === undefined || amount === null
        ? undefined
        : koboFromDb(amount as string | number),
      description: entry.description === undefined || entry.description === null
        ? undefined
        : String(entry.description),
    };
  });
}
