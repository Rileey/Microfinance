-- 002_system_accounts.sql — the five system ledger accounts and tier limits.
-- Spec: BACKEND_DEV_SPEC.md §4.3 (handoff §5.2), B-2.4 / B-2.5.

BEGIN;

INSERT INTO ledger_accounts (owner_type, owner_id, code, currency, normal_side)
VALUES ('system', NULL, 'bank_settlement',   'NGN', 'debit'),  -- asset: money held at the BaaS partner
       ('system', NULL, 'bills_float',       'NGN', 'debit'),  -- asset: pre-funded with the aggregator
       ('system', NULL, 'fees_revenue',      'NGN', 'credit'), -- revenue: fees and commissions earned
       ('system', NULL, 'transfers_pending', 'NGN', 'credit'), -- clearing: sent, not yet confirmed
       ('system', NULL, 'suspense',          'NGN', 'credit'); -- clearing: unmatched inflows

-- B-2.4 / handoff §2.2: "read the limits from the partner's documentation and
-- store them as configuration, never hard-coded". This table IS that
-- configuration. The figures seeded below are the CBN published wallet limits
-- (handoff §2.2) and are a STARTING POINT only -- the partner bank may be
-- stricter, and where the partner exposes limits by API they are synced here.
-- balance_cap_kobo NULL means unlimited (tier 3).
CREATE TABLE tier_limits (
  tier                smallint PRIMARY KEY CHECK (tier BETWEEN 1 AND 3),
  single_limit_kobo   bigint NOT NULL CHECK (single_limit_kobo > 0),
  daily_limit_kobo    bigint NOT NULL CHECK (daily_limit_kobo > 0),
  balance_cap_kobo    bigint CHECK (balance_cap_kobo IS NULL OR balance_cap_kobo > 0),
  source              text NOT NULL DEFAULT 'cbn-published-default',
  updated_at          timestamptz NOT NULL DEFAULT now()
);

INSERT INTO tier_limits (tier, single_limit_kobo, daily_limit_kobo, balance_cap_kobo) VALUES
  (1,   5000000,   5000000,  30000000),   -- N50,000 daily / N300,000 cap
  (2,  20000000,  20000000,  50000000),   -- N200,000 daily / N500,000 cap
  (3, 500000000, 500000000,      NULL);   -- N5,000,000 daily / unlimited cap

COMMIT;
