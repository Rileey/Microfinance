# Wallet backend

Phase 1 of the build plan, complete: the ledger, funding, bills, transfers,
credentials, sessions, KYC, account provisioning and the HTTP API.
See `../DevDocs/BACKEND_DEV_SPEC.md`.

Handoff §9: *"Phase 2, the ledger, is the critical one; nothing after it should
start until its tests pass."* It was built first for that reason, and
everything since calls into it rather than around it.

198 tests pass. One runtime dependency (`pg`), no build step, no transpiler.

## Running it

Needs PostgreSQL 14+ and Node 22.6+ (Node runs the TypeScript directly, so
there is no build step and no transpiler dependency).

```bash
createdb wallet_dev wallet_test
cp .env.example .env

npm install
DATABASE_URL=postgres://localhost:5432/wallet_dev  npm run migrate
DATABASE_URL=postgres://localhost:5432/wallet_test npm run verify   # typecheck + migrate + test

# reconcile a day (exit 1 if anything is unexplained)
DATABASE_URL=postgres://localhost:5432/wallet_dev PROVIDER_MODE=sandbox \
  npm run reconcile -- 2026-12-09

# the API, with sandbox providers standing in for the partners
AUTH_TOKEN_SECRET=at-least-32-characters-of-local-secret \
WEBHOOK_SECRET=local-webhook-secret PRIVACY_POLICY_VERSION=2026-01-01 \
DATABASE_URL=postgres://localhost:5432/wallet_dev npm run start:sandbox
```

`npm start` with no `PROVIDER_MODE` refuses to boot: no live partner adapter
exists yet (`B-12.1` is still open), and a stub that pretended to be one is
worse than a process that will not start. `AUTH_TOKEN_SECRET` has no default
and must be at least 32 characters.

To drive the running API the way a client does — sign up, verify a BVN, receive
an inflow by webhook, spend it, read the ledger underneath — use
`../skills-main/verify-wallet-api/` (`launch.sh`, `doctor.sh`,
`journeys/*.sh`, `cleanup.sh`).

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
| `migrations/009_credentials.sql` | PIN and password hashes, their cost parameters, and the lockout counters |
| `migrations/010_sessions.sql` | OTP challenges, sign-up tokens, devices, refresh-token families |
| `migrations/011_transaction_device.sql` | `transactions.device_id` — what makes the new-device cap enforceable |
| `migrations/012_kyc.sql` | `kyc_records`, append-only `consent_records`, the virtual-account request queue |
| `migrations/013_order_device.sql` | `transfer_orders.device_id` — so the new-device cap survives a cooling-off |
| `migrations/014_reconciliation.sql` | `reconciliation_runs` and `reconciliation_breaks`; a break is evidence and cannot be rewritten |
| `src/money/kobo.ts` | Integer kobo, parsing, `formatNaira` |
| `src/ledger/postingRules.ts` | The posting rules from handoff §5.3, as data |
| `src/ledger/ledgerService.ts` | `postTransaction` — the one function every money movement goes through |
| `src/ledger/limits.ts` | Tier limit arithmetic, read from configuration |
| `src/providers/types.ts` | Provider-agnostic ports; nothing above this file names a partner |
| `src/providers/requery.ts` | The 1/5/15/60 back-off, and "a thrown call means unknown" |
| `src/auth/hashing.ts` | scrypt, with the cost parameters stored per hash |
| `src/auth/credentials.ts` | The PIN and password: setting, verifying, the lockout |
| `src/auth/otp.ts` | Six digits, five minutes, three resends, rate-limited by phone and IP |
| `src/auth/tokens.ts` | Access tokens, rotating refresh tokens, reuse detection, revocation |
| `src/auth/devices.ts` | Device records and the new-device spending cap |
| `src/auth/signup.ts` | Sign-up, login, new-device confirmation, credential changes |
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
| `src/kyc/identity.ts` | BVN/NIN verification; the comparison the registry's values never leave |
| `src/accounts/provisioning.ts` | The virtual-account queue and its back-off |
| `src/profile/me.ts` | `/me` and `/wallet`: limits as data, balance from entries |
| `src/http/envelope.ts` | The one error envelope, and the code → status table |
| `src/http/router.ts` | A decorator-free router: request id, body cap, `Idempotency-Key` |
| `src/http/routes.ts` | The endpoints. Each one reads a request, calls one action, shapes a reply |
| `src/http/server.ts` | The server and the worker loops |
| `src/providers/sandbox.ts` | Deterministic stand-ins for every partner; refuses to exist in production |
| `src/reconciliation/daily.ts` | The partner and aggregator runs, the break kinds, the ops queue |
| `src/cli/reconcile.ts` | `npm run reconcile [-- YYYY-MM-DD]` — one day, printed, exit 1 on breaks |
| `src/observability/logger.ts` | One JSON line per event, with a request id that reaches the workers |
| `src/observability/redact.ts` | The redaction layer every log field goes through; no call site opts out |
| `src/main.ts` | Entry point: required configuration, listen, drain on a signal |
| `src/db/` | Pool, `withTransaction`, migration runner |

The split follows `skills-main/code-structure`: `src/ledger`, `src/money`,
`src/auth` and `src/providers` are the service layer, which owns the reusable
*how*; `src/bills`, `src/transfers`, `src/kyc`, `src/accounts` and the workers
are the actions, which own the *why and when* and call `postTransaction`. The
HTTP layer is the thinnest part on purpose: a route reads a request, calls one
action, and shapes the reply. No money rule lives above `src/http`.

## The endpoints

Every write needs an `Idempotency-Key`; every authenticated route needs
`Authorization: Bearer <access token>`. Errors are always
`{"error":{"code","message","details"}}` — the code is the contract, the
message is for staff.

| Route | What it does |
|---|---|
| `GET /health` | Liveness, through the database. No auth, no detail in the reply |
| `POST /auth/otp/send` · `/auth/otp/verify` | Sign-up OTP, then a sign-up token |
| `POST /auth/register` · `/auth/login` · `/auth/device/confirm` · `/auth/refresh` | Sessions and device binding |
| `POST /kyc/bvn` | Tier 1 verification |
| `GET /me` · `GET /wallet` · `GET /devices` | Profile, limits, balance, account number |
| `POST /me/pin` · `/me/password` | Credential changes; both end every session |
| `POST /wallet/account` | Re-request a virtual account after a failure |
| `GET /transactions` · `GET /transactions/:id` | History (keyset paging) and receipts |
| `GET /bills/catalog` · `POST /bills/verify` · `POST /bills/purchase` | Bills |
| `GET /banks` · `POST /transfers/name-enquiry` · `POST /transfers` · `POST /transfers/:id/cancel` | Transfers out |
| `GET /beneficiaries` · `POST /beneficiaries` | Saved recipients |
| `POST /webhooks/:provider` | The partner's webhook; verified over the raw bytes |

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
- **A wallet debit cannot be posted without a verified PIN.** `postTransaction`
  requires a `PinVerification`, which only `verifyPin` can produce, so a new
  money path cannot compile without one. A debit with no user present needs a
  named waiver, which is written to the transaction's metadata.
- The PIN attempt counter is written in its own transaction. Inside the money
  transaction, throwing `PIN_INVALID` would roll the increment back with the
  failed debit and the lockout would never engage.
- A wrong password does not lock the PIN. Separate counters, because the two are
  typed at different rates by different threats.
- Weak PINs are rejected server-side: four digits, not all the same, not a run.
  A server that accepts `0000` has made the PIN decorative.
- OTP codes are hashed at rest, single-use, and replaced rather than added to on
  resend. Two live codes would double the guessing surface for no benefit.
- A wrong OTP's attempt count is written in its own transaction, like the PIN's.
  Inside the caller's, the count would roll back with the rejection and a
  six-digit code would be guessable without limit.
- A reused refresh token ends the whole family, and that revocation is committed
  before the rejection is thrown — otherwise it rolls back and the copied token
  keeps working.
- A credential change ends sessions immediately. Revoking the refresh rows alone
  would leave a stolen access token working for up to fifteen more minutes, so
  `users.sessions_valid_from` moves forward and older tokens are refused.
- A login from an unfamiliar device gets an OTP, not a session. Its debits are
  then capped for 24 hours — enforceable only because every debit records its
  device.
- The device comes from the PIN proof, not a separate argument, so a new money
  path cannot apply the PIN and skip the device cap.
- The device comes from the **session**, never the request body. A client that
  could name its own device could name a trusted one.
- The new-device cap is checked when a transfer is *accepted*, not only when it
  is debited, and a held order records the device that accepted it. Without
  both, a transfer large enough to be held escaped the cap entirely: the hold
  posts nothing, so the debit happened half an hour later in a worker with no
  device to check. A brand-new device was refused ₦25,000 outright and could
  move ₦50,000 by waiting.
- A login tells a wrong password and an unknown number apart to nobody. Same
  code, same message.
- A KYC mismatch returns one code and one message, whatever disagreed. The
  per-field verdict is written to `kyc_records.match_summary` for staff. An API
  that said which field was wrong would be an identity-lookup oracle for anyone
  holding a stolen BVN.
- The consent record and the mismatch record are written in their own
  transactions. In the request's, the rejection would roll both back — so the
  consent that authorised the lookup and the evidence staff need would both
  disappear at exactly the moment they matter.
- Verification grants the tier and queues the account number in one
  transaction, and the account number is created by a worker. A partner outage
  delays an account number; it cannot un-verify a user or strand them verified
  with no request queued.
- Identifiers are masked everywhere, admin included: `221****8901`.
- `kyc_records.encrypted_payload` is left NULL rather than filled with
  reversible encoding. B-4.10 needs a managed key service; a column that lies
  about being encrypted is worse than an empty one.
- A provider's exception message never becomes the client's error message. It
  is attached as the error's `cause`, which is logged and never serialised —
  the message could carry an endpoint, a payload or our own credentials.
- Every write endpoint requires an `Idempotency-Key`, declared per route rather
  than inferred from the method. A server-generated key would make every retry
  a second payment.
- The webhook signature is verified over the bytes as they arrived. A
  re-serialised body is a different string, so a valid event would look forged.
- An unexpected throw becomes a bare 500 with a reference. Nothing from a
  provider payload or a SQL error crosses the boundary.
- **Reconciliation writes no ledger entries, whatever it finds.** A break is a
  finding; the correction is a human decision, and B-6.38 puts two people on a
  manual reversal. A job that posted its own conclusions would be writing to the
  ledger on evidence nobody had read.
- A reconciliation break cannot have its facts edited or be deleted by the
  application role — only closed, with an explanation and a name. Gate two is
  an evidence gate.
- Re-running a day replaces that day's result rather than adding a second one.
  Ops re-run a day when the partner reissues a statement, and two runs would
  double every break in the queue.
- Only `successful` rows are compared. A pending transfer is the requery
  worker's business; calling it missing would open a break for the normal case
  every day.
- Business days are UTC everywhere, so a run means the same thing wherever the
  process is deployed.

## Deviations from the spec, on purpose

**scrypt, not Argon2id.** `B-7.8` proposes Argon2id and is itself marked
`[ASSUMPTION]`. Argon2id is the better algorithm, but every Node implementation
is a native module — this backend's first compiled dependency and first build
step. scrypt is memory-hard, in the standard library, and the usual second
recommendation. Parameters (N = 2^17, r = 8, p = 1) are stored per hash, so
moving to Argon2id later is a rehash on next use rather than a migration.

**No Redis or BullMQ yet.** The handoff picks Redis + BullMQ for the queue
(§4). The worker instead claims straight from `webhook_events` with
`FOR UPDATE SKIP LOCKED`, which is safe across any number of workers and needs
no extra infrastructure to test. BullMQ can drive the same functions later
without the logic changing. Flagged as a deviation, not a decision.

**A decorator-free HTTP layer, not NestJS.** `B-1.1` picks NestJS. NestJS
declares controllers with decorators, which need `emitDecoratorMetadata`, which
Node's type-stripping mode does not support — so adopting it means adding a
transpiler and a build step to a backend that has neither. The router in
`src/http/router.ts` is about 200 lines and provides what a money API cannot
forget per route: the single envelope, the `Idempotency-Key` requirement, a
request id, and a body cap. Every money rule lives below it, in code that knows
nothing about HTTP, so moving to NestJS later means rewriting that file and
nothing else.

**Sandbox providers, because no partner is chosen.** `B-12.1` is open, so
`src/providers/sandbox.ts` stands in for all five partners. It is deterministic — the last digit of a reference decides the outcome (`7`
fails, `8` never answers even on requery, `9` answers late, `0` fails a lookup)
— it never reaches the network, and it throws if `NODE_ENV=production`. Nothing it does
proves a real partner's payload shapes, header names or idempotency behaviour.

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
- `B-6.65` — the password policy. A length floor of 8 is enforced; nothing else,
  until the policy is agreed. Weak-PIN rejection *is* server-enforced, which is
  the other half of that question.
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
