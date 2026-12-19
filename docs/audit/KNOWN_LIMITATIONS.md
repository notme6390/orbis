# ORBIS — Known Limitations (updated 18 December 2026)

## Update 2026-12-18 — Directive 007A implemented locally (supersedes carried-forward list below)
- Direct PDF, credit-note reversal, customer info: implemented + unit/SQL
  verified (84/84 tests; embedded-Postgres migration checks). Migration 8
  NOT yet applied to orbis-dev; live/preview verification pending.
- Playwright suite added (56 tests listed) but **never executed green**
  (browser download blocked in sandbox); mobile E2E still unverified.
- Thermal hardware + GST verification still outstanding/not claimed.
- See DIRECTIVE_007A_REPORT.md for full remaining list.

## Update 2026-12-18 — Directive 006 conditionally CLOSED (supersedes 006 header below)
- Partial POS refunds & credit notes: implemented, migration
  `20261218000100_pos_partial_refunds.sql` applied to orbis-dev ("Success",
  run once), live acceptance **36/36**, unit tests **59/59**, CI #115 green
  on remote head `3c20117`, preview E2E PASS (INV-000004/000005).
  See DIRECTIVE_006_FINAL_REPORT.md. PR #1 still unmerged; Directive 006
  NOT in PR #1 (separate `feature/pos-partial-refunds` branch; separate PR
  to `audit-fixes-full` to be prepared, not merged without Suhail approval).
- Carried forward: direct PDF generation (browser print-to-PDF + HTML only),
  credit-note reversal, customer information, mobile E2E, thermal printer
  hardware, GST verification before commercial use, remaining browser
  regression coverage. Full classification: DIRECTIVE_007_GAP_ANALYSIS.md.
- `npm audit` blocked locally (registry 403, not a pass); CI audit gate is
  authority and green on latest verified head.
- Disposable `orbis-schema-test` deletion still needs Suhail explicit
  confirmation. Production/demos unchanged; Vercel Hobby non-commercial.

## Update 2026-12-18 (Directive 006)
- Partial POS refunds + credit notes implemented on
  `feature/pos-partial-refunds` (57/57 unit tests; migration verified on
  embedded Postgres). NOT yet applied to orbis-dev, not deployed, PR #1
  still unmerged. Live concurrent-refund acceptance, preview E2E,
  screenshots and CI on the branch are pending approval.
- Inventory policy changed: refunds (full and partial) no longer restock
  by default; only resellable-confirmed units restock.
- GST credit-note compliance NOT claimed. Credit-note void/reversal not
  implemented. Customer identity not captured on orders/credit notes.
- npm audit still blocked locally (CI gate is the authority).

## Update 2026-12-17 (supersedes stale items below)
- SQL HAS run live: orbis-dev + fresh orbis-schema-test, acceptance 35/35 both.
- npm audit 0 via CI; GitHub Actions green; repo public by Suhail decision.
- POS Supabase writes ungated; refund in-page fix awaiting Dec 18 preview deploy (Vercel quota).
- Partial refunds: detailed plan ready, not implemented. TEST indicator + mobile E2E pending.
- Disposable orbis-schema-test deletion needs Suhail final confirmation.

Honest list. Nothing here is dressed up; "unverified" means exactly that.

## Database / Supabase
- **SQL has never run live.** No Postgres/Docker/Supabase CLI in the build
  environment; migrations (incl. `20261216000100_audit_fixes.sql`, unapplied)
  and `supabase/tests/acceptance.sql` are statically inspected only. RLS,
  RPCs, concurrency behaviour, and PostgREST/JWT contract are all unverified
  until Decision 02 acceptance runs. First live run may surface fix-forward
  issues.
- **No Supabase project provisioned** (PM approved in principle; Suhail account
  authorization still required). Live Vercel demos run demo/local mode only.
- Some Supabase-mode writes remain app-gated pending live policy verification
  (POS product/profile writes, Money account deletion). POS full-refund RPC
  exists only in the unapplied migration.
- Schema/app mismatches found in audit (goals `target_date` vs `deadline`,
  goal-contribution NOT NULL columns, recurring kind/columns, budget upsert)
  are aligned where safe in the migration; RPC-izing goal contributions /
  recurring payment / budget upsert is proposed, not done.

## Demo mode
- **Multi-tab race:** demo localStorage has no sync/CAS — two tabs can both
  sell the last unit; last write wins. Proposed fix (storage-event reload /
  version check) not implemented.
- Demo auth is a local profile, **not authentication**. Demo data is fictional
  and labelled.
- Legacy demo debts without `accountId` count in net worth but cannot record
  payments until migrated/recreated. Legacy demo rows without idempotency
  fingerprints replay without payload comparison.
- UI generates a fresh idempotency key per click; double-click protection
  relies on button state (one key per form attempt proposed).

## Finance modelling
- **Capitalized interest deferred** (Decision 05): outstanding > principal is
  rejected pending a modelling decision.
- **GST / statutory invoicing compliance is NOT claimed.** Tax is a
  configurable % added on top (tax-exclusive); tax sits inside the sale total,
  no tax-payable account. Verify with official sources/accountant before real
  invoicing. Menu prices that include tax are not correctly served yet.
- Partial/line POS refunds and credit-note numbering: designed
  ([PARTIAL_POS_REFUNDS_PLAN.md](PARTIAL_POS_REFUNDS_PLAN.md)), not implemented;
  full-order refund only, and only in the unapplied migration for Supabase mode.
- Recipes/ingredients/COGS, variants, split payments, KOT, multi-branch
  deferred. Inventory = basic stock count + deduction. Reports label
  simplified cash result; no fake profit.
- Amounts are `number` paise within `MAX_SAFE_INTEGER` (≈₹90 trillion) by
  design, now enforced. Product-form UI validation for negative price/tax text
  is domain-enforced only.

## Platform / deployment
- **Vercel Hobby is non-commercial** — revisit before any paid use. Free-tier
  terms (Vercel/Supabase) must be re-verified before deployment.
- Thermal printing is browser print CSS (58/80mm + A4) — **untested on
  hardware**. PDF = print-to-PDF; no PDF library. No direct printer
  integration, no offline checkout/writes (online-first PWA shell only:
  manifest + service worker, installability untested on a real device, no push
  notifications).
- Admin/manager roles exist in schema; UI activates owner/cashier only.
- **Screenshots pending** — must be captured from the live URLs; none fabricated.
- **`npm audit` blocked** in the build environment (registry policy 403) —
  vulnerability scan unverified, not a pass (Decision 08).
- **GitHub Actions unverified** — workflow exists; current run status could
  not be read via connector; CI on `main` does not include `audit-fixes`.
- Repository visibility (`notme6390/orbis`) needs re-checking: earlier
  verification said private, later connector search metadata showed
  `private: false`. Not asserted either way here.
- Business-day cutoff/timezone parity between demo and SQL, Supabase-mode POS
  reporting data loading, and report-date timezone generation remain open for
  the DB-validation phase. Default timezone per Decision 06: Asia/Kolkata.

## Directive 007B.1 additions (2026-12-18)
- Staff invitations: link workflow only — no automated email delivery;
  link shown once, share privately. Staff directory shows user IDs in
  Supabase mode (no profile/email join yet).
- Suppliers: no purchase orders/payables/balances until 007B.2; history =
  recorded expenses only.
- Tax-inclusive pricing is arithmetic only — GST compliance not claimed.
- Offline POS and 007B.2 inventory/profitability are design-only;
  no offline financial writes.
- Migrations 9 and 10 not yet applied to orbis-dev; RLS for new tables
  verified by policy inspection + RPC checks locally, live JWT
  verification pending.
