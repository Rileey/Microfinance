# Wallet backend

Phase 2 of the build plan: the ledger. See `../DevDocs/BACKEND_DEV_SPEC.md`.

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
| `src/money/kobo.ts` | Integer kobo, parsing, `formatNaira` |
| `src/ledger/postingRules.ts` | The posting rules from handoff §5.3, as data |
| `src/ledger/ledgerService.ts` | `postTransaction` — the one function every money movement goes through |
| `src/ledger/limits.ts` | Tier limit arithmetic, read from configuration |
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
| Webhooks: duplicate, out-of-order, unsigned, late | **blocked** — needs the Phase 2 webhook receiver |
| Pending purchases: timeout stays pending, resolves on requery | **blocked** — needs the Phase 3 bills module |

The two blocked tests are tracked as `QA_TEST_SPEC.md` Q-3.5 and Q-3.6. Phase 2
is not complete until the webhook one passes.

## Rules that are enforced, not documented

- `ledger_entries` rejects UPDATE and DELETE by trigger *and* by role grant.
- A transaction whose entries do not sum to zero cannot COMMIT.
- A debit locks the wallet row before reading its balance.
- A debit checks tier limits structurally, inside `postTransaction`, so a new
  caller cannot forget. Waiving it requires a named reason, which is written to
  the transaction's metadata.
- Tier limits come from the `tier_limits` table, never from code.

## Open questions this code is waiting on

- `B-12.8` — where a held credit sits, and how it is released. `postTransaction`
  currently refuses a cap-breaching credit with `BALANCE_CAP_EXCEEDED`; the
  caller decides, and the hold itself is not built.
- `A-9.3` — does an admin freeze stop credits as well as debits? Today it stops
  debits only, which is what handoff §7.4 says.
- `B-12.10` — the full error-code list, so the API envelope can be finalised.
