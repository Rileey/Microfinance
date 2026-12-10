-- Daily reconciliation. Spec: B-8.11 [BLOCKER], B-0.6, B-5.4, D-11.1,
-- ADMIN A-3.8; handoff §7.5, §9.1 gate two.
--
-- Gate two is "two weeks of beta reconciling with zero unexplained
-- differences", so this is not a report: it is the evidence that the mirror in
-- our database matches the money at the partner. B-0.6 is the reason it has to
-- exist at all -- customer funds legally live at the partner bank, and our
-- ledger is a copy with an obligation to prove itself every day.
--
-- Two deliberate absences:
--
--   * **Nothing here corrects anything.** A break is a finding, not an
--     instruction. B-0.5 says corrections are new reversing entries, and which
--     correction to post is a compliance decision with a two-person reversal
--     (B-6.38) behind it. A reconciliation job that fixed its own findings
--     would be a robot writing to the ledger on evidence nobody had read.
--   * **The partner's statement is not stored row by row.** A-9.8 is still
--     open: nobody knows whether the statement is an API, a CSV or a PDF, or
--     what fields it carries. A table shaped for a guess would have to be
--     migrated the day the real format arrives. What *is* stored is every
--     difference, with the partner's own numbers on it.

CREATE TYPE reconciliation_source AS ENUM ('partner', 'aggregator');
CREATE TYPE reconciliation_status AS ENUM ('clean', 'breaks', 'failed');

-- One row per source per business day. Re-running a day replaces its result,
-- because B-5.4 requires every job to be safely re-runnable: ops will re-run a
-- day after the partner reissues a statement.
CREATE TABLE reconciliation_runs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source           reconciliation_source NOT NULL,
  business_day     date NOT NULL,
  status           reconciliation_status NOT NULL,
  -- What each side says, in kobo, for the day. Signed: credits positive.
  our_total_kobo   bigint NOT NULL DEFAULT 0,
  their_total_kobo bigint NOT NULL DEFAULT 0,
  -- Their closing balance, when the source reports one. The partner does; the
  -- aggregator reports a float balance instead, and may report neither.
  our_closing_kobo   bigint,
  their_closing_kobo bigint,
  entries_seen     integer NOT NULL DEFAULT 0,
  breaks_opened    integer NOT NULL DEFAULT 0,
  last_error       text,
  started_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz,
  UNIQUE (source, business_day)
);

CREATE INDEX reconciliation_runs_recent
  ON reconciliation_runs (business_day DESC, source);

CREATE TYPE reconciliation_break_kind AS ENUM (
  -- They have a movement we have no record of. The dangerous one: money moved
  -- at the partner and our ledger does not know.
  'missing_locally',
  -- We recorded a movement their statement does not show.
  'missing_at_source',
  -- Both have it, for different amounts.
  'amount_mismatch',
  -- They report the same reference twice.
  'duplicate_at_source',
  -- They say a purchase succeeded and we think it failed, or the reverse. This
  -- is the one that means a user was refunded for something they received.
  'status_mismatch',
  -- The day's totals or closing balances disagree, with no single entry to
  -- blame. Usually the sum of the others; recorded separately so a day with
  -- matching entries and a different balance is still visible.
  'total_mismatch'
);

CREATE TYPE reconciliation_break_status AS ENUM ('open', 'resolved');

CREATE TABLE reconciliation_breaks (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id         uuid NOT NULL REFERENCES reconciliation_runs(id) ON DELETE CASCADE,
  source         reconciliation_source NOT NULL,
  business_day   date NOT NULL,
  kind           reconciliation_break_kind NOT NULL,
  -- Whatever identifies the movement at the source: the partner's reference or
  -- our request id, depending on which side knows about it.
  reference      text,
  their_amount_kobo bigint,
  our_amount_kobo   bigint,
  transaction_id uuid REFERENCES transactions(id) ON DELETE SET NULL,
  -- The source's own words, for the human who has to explain this. Never
  -- returned to a customer (B-8.5).
  detail         jsonb NOT NULL DEFAULT '{}'::jsonb,
  status         reconciliation_break_status NOT NULL DEFAULT 'open',
  -- Filled when a human closes it. There is no audit_log table yet (B-6.40),
  -- so for now this is the only record of who decided what.
  resolution_note text,
  resolved_by     text,
  resolved_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX reconciliation_breaks_open
  ON reconciliation_breaks (business_day DESC)
  WHERE status = 'open';
CREATE INDEX reconciliation_breaks_run ON reconciliation_breaks (run_id);

-- The facts of a break are evidence and cannot be edited; only its resolution
-- can change. Same reasoning as `ledger_entries` (B-4.2): a finding that can be
-- rewritten is not evidence, and gate two is an evidence gate.
CREATE OR REPLACE FUNCTION reconciliation_breaks_are_evidence()
RETURNS trigger AS $$
BEGIN
  IF NEW.run_id        IS DISTINCT FROM OLD.run_id
  OR NEW.source        IS DISTINCT FROM OLD.source
  OR NEW.business_day  IS DISTINCT FROM OLD.business_day
  OR NEW.kind          IS DISTINCT FROM OLD.kind
  OR NEW.reference     IS DISTINCT FROM OLD.reference
  OR NEW.their_amount_kobo IS DISTINCT FROM OLD.their_amount_kobo
  OR NEW.our_amount_kobo   IS DISTINCT FROM OLD.our_amount_kobo
  OR NEW.transaction_id    IS DISTINCT FROM OLD.transaction_id
  OR NEW.detail        IS DISTINCT FROM OLD.detail
  OR NEW.created_at    IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION
      'reconciliation_breaks is evidence: only status, resolution_note, resolved_by and resolved_at may change (B-8.11)';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER reconciliation_breaks_no_rewrite
  BEFORE UPDATE ON reconciliation_breaks
  FOR EACH ROW EXECUTE FUNCTION reconciliation_breaks_are_evidence();

-- A run can be replaced on a re-run, so DELETE stays available to the app for
-- `reconciliation_runs` (and cascades to that run's breaks). An individual
-- break cannot be deleted: that is how a finding would disappear.
REVOKE DELETE ON reconciliation_breaks FROM wallet_app;
GRANT SELECT, INSERT, UPDATE ON reconciliation_breaks TO wallet_app;

GRANT SELECT ON reconciliation_runs, reconciliation_breaks TO wallet_readonly;
