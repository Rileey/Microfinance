-- 015: the request id that started a job, carried into the job.
-- Spec: B-8.17, D-7.9 (both blockers), B-8.5.
--
-- A money journey here does not finish inside the request that starts it. A
-- transfer is accepted by POST /transfers and debited by a worker minutes
-- later; a deposit is a webhook row that the funding worker posts on its next
-- tick; a virtual account is asked for during KYC and provisioned on a retry
-- schedule. Logging the request id on the request side alone therefore traces
-- the half of every journey that was never the hard half to debug.
--
-- So the queue rows carry it. Each of these tables is a queue a worker drains,
-- and each row remembers the id of the HTTP request that created it. The
-- worker logs that id beside its own job name, and one grep for a request id
-- returns the whole journey across the async boundary (D-7.9).
--
-- Nullable, and no foreign key: there is no requests table to point at, rows
-- created before this migration have no id to record, and a row created by a
-- job rather than a request (a requery that enqueues another, reconciliation)
-- legitimately has none. A null here means "not started by a request", which
-- is information, not a defect.
--
-- uuid rather than text because that is what the router mints
-- (`randomUUID`), and a typed column rejects a client-supplied header that
-- tried to put something else there.

ALTER TABLE transfer_orders          ADD COLUMN origin_request_id uuid;
ALTER TABLE bill_orders              ADD COLUMN origin_request_id uuid;
ALTER TABLE virtual_account_requests ADD COLUMN origin_request_id uuid;
ALTER TABLE webhook_events           ADD COLUMN origin_request_id uuid;

-- Not indexed. These are read by id when a worker picks a row up and written
-- once; the only query that filters on this column is a human grepping logs,
-- which never touches the database. An index here would cost every insert on
-- the busiest tables in the system to speed up nothing that runs.
