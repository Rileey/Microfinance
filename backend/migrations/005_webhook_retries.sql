-- 005_webhook_retries.sql — bounded retries with backoff for webhook events.
-- Spec: BACKEND_DEV_SPEC.md B-5.6 ("bounded retries", "alert on dead-letter
-- depth rather than retrying forever").
--
-- Without this, a permanently failing event is re-claimed by the worker on
-- every pass, which burns a provider call each time and never drains.

BEGIN;

ALTER TABLE webhook_events
  ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now();

-- The claim index has to cover the new gate, or the worker scans the table.
DROP INDEX webhook_events_queue;
CREATE INDEX webhook_events_queue
  ON webhook_events (status, next_attempt_at, received_at)
  WHERE status IN ('received', 'failed');

COMMENT ON COLUMN webhook_events.next_attempt_at IS
  'Earliest time the worker may claim this event again. Backed off 1/5/15/60 '
  'minutes per attempt, matching the requery schedule in handoff 6.3.8.';

COMMENT ON COLUMN webhook_events.attempts IS
  'Processing attempts. At or beyond the worker''s maximum the event stops '
  'being claimed and becomes dead-letter depth for ops (B-5.6).';

COMMIT;
