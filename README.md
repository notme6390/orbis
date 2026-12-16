# ORBIS — Your Financial Universe

A monorepo of three standalone, separately deployable fintech products by **Suhail PM**:

| App | Path | What it is | Dev port |
|---|---|---|---|
| **Orbis Money** | `apps/money` | Intelligent personal finance: accounts, income/expenses, transfers, budgets, goals, recurring bills, debts, reports, CSV import/export, insights | 3001 |
| **Orbis POS** | `apps/pos` | Smart business management: café checkout, atomic invoicing, products/stock, expenses, daily sales, owner/cashier roles | 3002 |
| **Orbis One** | `apps/one` | Unified ecosystem: consolidated business+personal view, owner draws/contributions, reconciliation | 3003 |

Shared packages: `packages/money` (exact integer-paise arithmetic), `packages/personal`
(personal ledger domain), `packages/business` (POS + owner-transfer domain),
`packages/ui` (design tokens/components), `packages/db` (Supabase client factory).
Database: `supabase/migrations` — one shared dedicated ORBIS Supabase project design
(one Auth pool, one Postgres database, workspace-scoped RLS) for all three apps.

## Run it (demo mode — no credentials needed)

```bash
npm install
npm run dev:money   # http://localhost:3001
npm run dev:pos     # http://localhost:3002
npm run dev:one     # http://localhost:3003
npm test            # domain + acceptance-fixture tests
npm run build       # production builds for all three apps
```

Without Supabase env vars each app runs in **clearly labelled demo/local mode**:
fictional seed data, local profile instead of real auth, data in browser localStorage.
The same domain packages power demo and production rules, so behaviour cannot drift.

## Supabase mode (real accounts)

Copy `apps/<app>/.env.example` to `.env.local`, set `NEXT_PUBLIC_SUPABASE_URL` and
`NEXT_PUBLIC_SUPABASE_ANON_KEY` from a **new dedicated ORBIS Supabase project**
(never reuse another product's project), apply `supabase/migrations/*.sql` in order,
and see `docs/DEPLOYMENT.md`. Never put a service-role key in a `NEXT_PUBLIC_` variable.

> Status honesty: Supabase mode code is implemented against the migrations but has
> **not** been live-tested — no cloud project has been provisioned. See
> `docs/PROJECT_STATUS.md` for the audit checklist and known limitations.

## Principles

- Integer paise everywhere; no floating-point money. Signed asset/liability balances.
- Reversal-only corrections; idempotency keys; atomic RPC postings; RLS deny-by-default.
- Recording a payment/transfer never moves bank funds; balances are user-recorded.
- We never ask for bank passwords, OTPs, card numbers, CVVs or UPI PINs.
- No invented analytics: every number derives from records; demo data is fictional and labelled.

Docs: `docs/ORBIS_MASTER_PLAN.md`, `docs/PROJECT_STATUS.md`, `docs/DECISION_LOG.md`,
`docs/DATABASE_SCHEMA.md`, `docs/SECURITY.md`, `docs/DEPLOYMENT.md`.
