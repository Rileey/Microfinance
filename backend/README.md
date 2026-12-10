# Wallet backend

Phases 2 and 3 of the build plan: the ledger, funding, bills and transfers.
See `../DevDocs/BACKEND_DEV_SPEC.md`.

Handoff §9: *"Phase 2, the ledger, is the critical one; nothing after it should
start until its tests pass."* Nothing in this directory handles HTTP, auth or a
provider yet, on purpose.

## Running it

Needs PostgreSQL 14+ and Node 22.6+ (Node runs the TypeScript directly, so
there is no build step and no transpiler dependency).

```bash
createdb wallet_dev wallet_test
cp .env.example .env

npm install
DATABASE_URL=postgres://localhost:5432/wallet_dev  npm run migrate
DATABASE_URL=postgres://localhost:5432/wallet_test npm run verify   # typecheck + migrate + test
```

`npm run verify` is what CI runs. The tests need a real PostgreSQL: the
concurrency test exists to prove `SELECT ... FOR UPDATE` and passes trivially
against a mock.

## Layout

| Path | What it owns |
|---|---|
| `migrations/001_ledger.sql` | Tables, the append-only trigger, the deferred debits-equal-credits constraint |
| `migrations/002_system_accounts.sql` | The five system accounts and the `tier_limits` configuration |
| `migrations/003_roles.sql` | Least-privilege roles; the application role cannot UPDATE or DELETE `ledger_entries` |
| `migrations/004_webhooks.sql` | `virtual_accounts` and `webhook_events`, deduplicated on `(provider, event_id)` |
| `migrations/005_webhook_retries.sql` | Retry backoff, so a failing event is not re-claimed in a loop |
| `migrations/006_bills.sql` | `bill_orders`, the electricity token, and the requery schedule |
| `migrations/007_transfers.sql` | `transfer_orders`, `name_enquiries`, `beneficiaries`, and the `fraud_settings` thresholds |
| `migrations/008_catalog.sql` | `bill_catalog`, the short-TTL copy of the aggregator's lists |
| `src/money/kobo.ts` | Integer kobo, parsing, `formatNaira` |
| `src/ledger/postingRules.ts` | The posting rules from handoff §5.3, as data |
| `src/ledger/ledgerService.ts` | `postTransaction` — the one function every money movement goes through |
| `src/ledger/limits.ts` | Tier limit arithmetic, read from configuration |
| `src/providers/types.ts` | Provider-agnostic ports; nothing above this file names a partner |
| `src/providers/requery.ts` | The 1/5/15/60 back-off, shared by bills and transfers |
| `src/fraud/settings.ts` | Fraud thresholds, read from the database so they change without a deploy |
| `src/webhooks/signature.ts` | HMAC verification over the raw body, constant-time |
| `src/webhooks/receiver.ts` | Verify, store, acknowledge — no processing in the request path |
| `src/workers/fundingWorker.ts` | Claims events, confirms with the partner, posts, handles suspense/held/retry |
| `src/bills/purchase.ts` | Buying airtime, data, electricity, TV; turns a provider answer into ledger state |
| `src/workers/billsRequeryWorker.ts` | Resolves pending purchases on the 1/5/15/60 back-off |
| `src/transfers/nameEnquiry.ts` | Resolves a destination account and proves later that it was resolved |
| `src/transfers/send.ts` | Sending money out: the acceptance gate, the cooling-off, the debit, the partner answer |
| `src/transfers/beneficiaries.ts` | Saved recipients, written only on request after a confirmed transfer |
| `src/workers/transfersWorker.ts` | Dispatches held transfers and requeries unanswered ones |
| `src/bills/catalog.ts` | The catalogue, cached with a short TTL; serves stale rather than nothing |
| `src/bills/verify.ts` | Resolving a meter or smartcard to a customer name before purchase |
| `src/transactions/history.ts` | Paginated history and receipt data — the read side |
| `src/db/` | Pool, `withTransaction`, migration runner |

The split follows `skills-main/code-structure`: this is the service layer, which
owns the reusable *how*. The actions that own the *why/when* — buy airtime, send
a transfer, credit an inflow — arrive in Phases 2–3 and call `postTransaction`.

## The §10.1 test suite

| Handoff §10.1 test | State |
|---|---|
| Ledger: every posting rule balances to zero | passing |
| Property test: random fund/buy/refund/transfer sequences | passing, over six fixed seeds |
| Concurrency: 20 parallel purchases against a ₦1,000 balance | passing |
| Idempotency: the same request twice posts once | passing |
| Limits: single, daily and balance caps at the exact boundary | passing |
| Webhooks: duplicate, out-of-order, unsigned, late | passing |
| Pending purchases: timeout stays pending, resolves on requery | passing |

**All seven pass.** The handoff's §10.1 gate is met.

## Rules that are enforced, not documented

- `ledger_entries` rejects UPDATE and DELETE by trigger *and* by role grant.
- A transaction whose entries do not sum to zero cannot COMMIT.
- A debit locks the wallet row before reading its balance.
- A debit checks tier limits structurally, inside `postTransaction`, so a new
  caller cannot forget. Waiving it requires a named reason, which is written to
  the transaction's metadata.
- Tier limits come from the `tier_limits` table, never from code.
- An unsigned or tampered webhook is recorded and never processed.
- The receiver writes one row and returns; all work happens in the worker.
- A webhook is a hint: the worker confirms every inflow with the partner before
  crediting, and credits the amount the partner confirms.
- An inflow to an unknown account number goes to `suspense`, never to a guess.
- A failing event backs off 1/5/15/60 minutes and then stops being claimed,
  becoming dead-letter depth rather than an infinite retry.
- A purchase debits the wallet and creates its pending row in one database
  transaction, before the aggregator is called. There is always a row to
  requery and always a debit to reverse.
- A purchase is refunded only on confirmed failure. A timeout, a 5xx or an
  explicit "processing" leaves it pending and schedules a requery.
- Every requery uses the same `request_id`. A fresh one would ask about a
  different purchase and could double-deliver.
- A transfer cannot be sent without a current name enquiry for that exact
  destination, belonging to that user. B-6.26 says the client cannot proceed
  without the resolved name; stored enquiries make that a server rule rather
  than a UI convention.
- A transfer debits the wallet into `transfers_pending` before the partner is
  called, so the money is always in one nameable place.
- Money leaves `transfers_pending` only on an answer. A timeout schedules a
  requery; it never reverses.
- A transfer reversal waives the balance cap, by name. Refusing a user their own
  money back would strand it in `transfers_pending`.
- A cooling-off order posts nothing. It can therefore be cancelled without a
  reversal, and the balance and freeze are re-checked at dispatch against how
  things are then, not how they were at acceptance.
- A beneficiary is saved only when the user asks, only after the transfer is
  confirmed, and under the name the bank resolved.
- The catalogue is never on the purchase path. An unreachable aggregator serves
  the last copy, marked stale; a purchase does not read the catalogue at all.
- Aggregator commission posts as its own transaction, `bills_float` →
  `fees_revenue`. Netting it off the purchase would make the user's receipt
  disagree with what they agreed to pay.
- History direction comes from the ledger entries, not from the transaction's
  type string. The entries are the record; a label that disagrees with them is
  how a refund comes to be displayed as a purchase.
- History pages by keyset, not `OFFSET`. A list read newest-first while new rows
  arrive at that same end is exactly where `OFFSET` skips rows between pages.
- A receipt is scoped to its owner inside the query. "Not found" and "not yours"
  are indistinguishable, so no one can probe which references exist.

## Deviations from the spec, on purpose

**No Redis or BullMQ yet.** The handoff picks Redis + BullMQ for the queue
(§4). The worker instead claims straight from `webhook_events` with
`FOR UPDATE SKIP LOCKED`, which is safe across any number of workers and needs
no extra infrastructure to test. BullMQ can drive the same functions later
without the logic changing. Flagged as a deviation, not a decision.

**No HTTP layer yet.** `receiveWebhook` is a function, not a controller. A
NestJS controller in Phase 1 calls it and maps the outcome to a status code;
the rule that the request path does no work lives in the function, not the
route.

## Open questions this code is waiting on

- `B-12.8` — where a held credit sits, and how it is released. A cap-breaching
  inflow is detected, refused and kept as a `held` event so nothing is lost, and
  it shows up in the ops queue. The release path is deliberately absent: a wrong
  guess there is a wrong ledger, and handoff §1.3 makes that unrecoverable.
- `A-9.3` — does an admin freeze stop credits as well as debits? Today it stops
  debits only, which is what handoff §7.4 says.
- `B-12.10` — the full error-code list, so the API envelope can be finalised.
  `B-6.67` lists the codes the client maps to copy, and the ones this code can
  emit now match it — except `NAME_ENQUIRY_REQUIRED`, which needs adding to the
  list. A transfer sent without a current resolution is not the same as one
  whose lookup failed, and collapsing them would hide a client bug behind copy
  about the recipient's bank. `BENEFICIARY_COOLING_OFF` is in the list but is
  not an error here: a held transfer is accepted, and returns state
  `cooling_off` with the time it will go, which is more than a code carries.
- `B-6.62` — receipt as JSON from `GET /transactions/{id}` or a server-rendered
  PDF. `getReceipt` returns the data either answer needs, so this is not
  blocking, but the mobile team is waiting on the decision (M-12.3).
- `B-8.7` — the cooling-off threshold and delay. Seeded at ₦50,000 and 30
  minutes in migration 007 as placeholders; both are rows, so sign-off changes
  a value rather than a deploy. Cancelling a held transfer is not named in the
  handoff either: a delay whose transfer cannot be stopped only slows fraud
  down, so it is implemented and flagged with the same item.
- Handoff §8 question 5 — the partner's reversal process. Until it is known, a
  transfer the partner never resolves ends the same way as `B-6.25`: requery
  stops, the money stays in `transfers_pending`, and `stuckPendingTransfers`
  shows it to ops. Uncomfortable and correct — a guessed reversal can pay the
  recipient and refund the sender.
- Whether a reversed transfer should give the user back their daily tier-limit
  headroom. Today it does not, matching bill refunds: `debitedToday` counts
  debits and a reversal does not cancel one. Changing it changes limit
  semantics for every flow, so it needs a decision rather than a patch.
- `B-6.25` — what happens to a purchase the aggregator never resolves. After the
  full back-off the requery stops and the purchase is left pending, debited, and
  visible to ops via `stuckPendingPurchases`. No automatic refund: the choice is
  between stranding a user's money and refunding something that may have been
  delivered, and that is a compliance call.
