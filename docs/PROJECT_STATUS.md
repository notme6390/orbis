# ORBIS — Project Status

**Updated:** 15 December 2026 · **Owner:** Suhail PM · **Engineer:** Aika
**Sequence:** Money → POS → One → audit. Suhail waived phase gates ("make the full project then we will audit").
**Not done (by instruction):** no GitHub repo/push, no Supabase cloud provisioning, no public deployment, no spending.

## What exists

- **Orbis Money** (`apps/money`, port 3001): auth/demo entry, accounts (cash/bank/wallet/savings/credit-card liability), categories, income/expense/refund, atomic transfers, reversal-only corrections, budgets, goals, recurring bills/subscriptions, debts, dashboard + accessible charts, reports (print/PDF), CSV import (preview/validation/duplicate detection) + CSV/JSON export (formula-injection escaped), rule-based insights, PWA shell, light/dark, settings/data wipe (demo).
- **Orbis POS** (`apps/pos`, port 3002): checkout (search/category grid, cart, dine-in/takeaway, discount with cashier 10% cap, tax-exclusive totals, cash tendered/change, recorded UPI/card), held orders, atomic idempotent checkout posting a ledger sale, serialized immutable invoices with 58/80mm + A4 browser print, orders/refunds (owner-only), products/categories/stock/suppliers, business expenses, dashboard/daily sales, reports + CSV export, business profile, owner/cashier role switch (demo).
- **Orbis One** (`apps/one`, port 3003): consolidated overview (business/personal/combined cash, external flows with owner-transfer elimination), personal + business summaries, owner draws/contributions (atomic two-header, sole-proprietor classification, reversal), unified history + CSV export, reconciliation + link-integrity checks, staff privacy view (cashier: business only).
- **Packages:** `money` (paise arithmetic), `personal` (ledger domain), `business` (POS + owner transfers), `ui`, `db`.
- **Database:** `supabase/migrations` (4 files, 23 tables, RLS on all, 46 policies, 19 functions incl. `post_transaction`, `post_transfer`, `reverse_transaction`, `create_account_with_opening`, `pos_checkout`, `post_pos_expense`, `post_owner_transfer`, `reverse_owner_transfer`, `consolidated_external_flows`), fictional `seed.sql`, `supabase/tests/acceptance.sql`.

## Verified results (actual, 2026-12-15)

| Check | Result |
|---|---|
| `npm install` | OK, lockfile committed in tree (`package-lock.json`) |
| `npm test` (vitest) | **16/16 passed** — money arithmetic (5), Money acceptance fixture (7), POS + One fixtures (4) |
| Acceptance fixtures | Money ₹10k+₹30k−₹8k, transfer ₹5k → combined ₹32,000, budget 80%, duplicate-post, zero-income rate, month cutoff ✓ · POS ₹350−₹20+5% = ₹346.50 ✓ · One business ₹20,000 + personal ₹12,000 = ₹32,000, external ₹150,000/₹118,000 ✓ |
| `npm run typecheck` | Pass, all 3 apps (TypeScript strict) |
| `npm run lint` | Pass, all 3 apps, `--max-warnings=0` |
| `npm run build` | Pass, all 3 apps (Next.js 15.5.4 static `/`) |
| Smoke test | All 3 production servers returned HTTP 200 with correct titles; manifest + service worker 200; servers stopped after |
| Secrets scan | No secret patterns in code/docs/SQL; `.env.example` only |
| RLS coverage (static) | 23/23 tables have RLS enabled; 46 policies |

## NOT verified — audit items (honest list)

1. **Supabase mode has never run against a live project.** Migrations, RLS policies, RPCs and `supabase/tests/acceptance.sql` are written and statically checked only — no Postgres/Docker/Supabase CLI exists in this environment. First `supabase db reset` + acceptance run may surface issues to fix forward. Cross-user isolation is asserted in SQL tests, not yet executed.
2. **Some Supabase-mode writes are intentionally gated** with explicit errors until live policy verification: POS product/profile writes, POS refund RPC (absent in DB — finalized invoices immutable there), Money account-deletion self-service. Demo mode implements these flows locally.
3. **Debt principal repayment** updates outstanding + records interest expense, but the principal cash outflow is not auto-posted to an account (debts are tracked outside the ledger; net worth excludes debt-table balances). Decide modelling (liability account per debt) before real use.
4. **Thermal printing** is browser print CSS (58/80mm layouts) — untested on hardware. PDF = print-to-PDF. No direct printer integration, no offline checkout/writes (online-first shell only, by design).
5. **GST/statutory invoicing compliance not claimed.** Tax is a configurable % added on top; tax sits inside the sale total (no tax-payable account). Verify with official sources/accountant before real invoicing.
6. **Admin/manager roles** exist in schema only; UI activates owner/cashier.
7. **Recipes/ingredients/COGS, variants, split payments, KOT, multi-branch** deferred. Inventory = basic stock count + deduction. No fake profit: reports label simplified cash result.
8. **PWA icons** are a generated SVG orbit mark; installability not tested on a real device. No push notifications (recurring reminders are in-app).
9. **Free-tier terms** (Supabase/Vercel) must be re-verified before any deployment; nothing is deployed.
10. Demo data is fictional and labelled; demo auth is a local profile, **not** authentication.

## Audit checklist for Suhail / PM

- [ ] Run each app in demo mode; walk Money fixture numbers, POS checkout ₹346.50 case, One draw + staff-view privacy.
- [ ] Create dedicated ORBIS Supabase project; apply migrations; run `supabase/tests/acceptance.sql` with real auth user IDs; fix forward.
- [ ] Test RLS with owner/cashier/outsider identities incl. aggregates + exports.
- [ ] Decide: GitHub repo public vs private; debt modelling; POS refund RPC; admin/manager activation.
- [ ] Verify GST/invoice requirements; test 58/80mm print on real printer; PWA install on phone.
- [ ] Re-verify hosting free-tier terms before deployment approval.

## How to run

```bash
npm install
npm run dev:money   # :3001
npm run dev:pos     # :3002
npm run dev:one     # :3003
npm test && npm run typecheck && npm run lint && npm run build
```
