-- 008_catalog.sql — the cached bills catalogue.
-- Spec: BACKEND_DEV_SPEC.md B-6.16, B-6.52; handoff 6.3.1.

BEGIN;

-- B-6.16: "cache from the aggregator with a short TTL; never block a purchase
-- on a catalogue refresh."
--
-- In the database rather than in process memory for two reasons. Every instance
-- then shares one copy, so a refresh is not multiplied by the instance count.
-- And a copy that outlives the process is what lets us serve a STALE catalogue
-- when the aggregator is down: the alternative is a cold instance that cannot
-- show the user a list of networks at all.
CREATE TABLE bill_catalog (
  -- 'airtime', 'data:MTN', 'tv:DStv' ... one row per list the client asks for.
  cache_key    text PRIMARY KEY,
  service      bill_service NOT NULL,
  biller       text,
  payload      jsonb NOT NULL,
  provider     text NOT NULL,
  fetched_at   timestamptz NOT NULL DEFAULT now(),
  -- When the copy stops being fresh. Past this it is still served, and marked
  -- stale, while a refresh is attempted.
  fresh_until  timestamptz NOT NULL
);

CREATE INDEX bill_catalog_service ON bill_catalog (service, biller);

COMMENT ON COLUMN bill_catalog.fresh_until IS
  'After this the row is stale, not invalid. A stale catalogue is served with '
  'a flag; an empty one is not an option the user can act on (B-6.16).';

GRANT SELECT, INSERT, UPDATE, DELETE ON bill_catalog TO wallet_app;
GRANT SELECT ON bill_catalog TO wallet_readonly;

COMMIT;
