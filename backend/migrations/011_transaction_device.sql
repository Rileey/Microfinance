-- 011_transaction_device.sql — which device authorised each money movement.
-- Spec: BACKEND_DEV_SPEC.md B-7.5; handoff 7.1.

BEGIN;

-- B-7.5 caps debits from a new device for its first 24 hours. The cap can only
-- be enforced if a debit records which device it came from, so this column is
-- what makes that item implementable rather than aspirational. It is also the
-- answer to "which device spent this money?" in a dispute.
ALTER TABLE transactions
  ADD COLUMN device_id uuid REFERENCES devices(id) ON DELETE SET NULL;

-- The cap sums a device's debits over a window, so it reads by device and time.
CREATE INDEX transactions_device_recent
  ON transactions (device_id, created_at DESC) WHERE device_id IS NOT NULL;

COMMENT ON COLUMN transactions.device_id IS
  'The device whose PIN entry authorised this movement. NULL for a worker '
  'posting or an admin action, which have no device.';

COMMIT;
