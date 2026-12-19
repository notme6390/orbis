# ORBIS — Project Status

**Directive 007B.1 implemented locally (2026-12-18), branch
`feature/007b-business-operations`** (stacked on 007A + ORB-008..013
commits): suppliers (demo+Supabase, cashier-denied, expense linking,
CSV), staff invitations (hashed single-use tokens, link workflow — no
automated email), tax-inclusive/exclusive pricing (exact paise, mixed
cart, snapshots, partial-refund parity), audit matrix + redacted error
logging, offline POS design + 007B.2 design (design only). Migration 10
`20261218000400_directive_007b.sql` (954 lines) verified on embedded
Postgres, **not applied to orbis-dev**; migration 9
`20261218000300_orb_008_013.sql` also pending apply. Live acceptance,
auth e2e execution, TEST-banner screenshots pending parent/browser +
secrets. No merge/production. See
`docs/audit/DIRECTIVE_007B1_FINAL_VERIFICATION.md`.

**Directive 007A implemented locally (2026-12-18), branch
`feature/007a-reliability`:** direct PDF (A4/58/80, selectable text,
zero-dependency), credit-note reversal (3 accounting modes), customers,
quarterly recurring, Money/One defect fixes, Playwright suite (56 listed,
**not yet executed green** — browser download blocked in sandbox), TEST
ENVIRONMENT banner. Tests **84/84**, typecheck/lint/build pass ×3.
Migration 8 `20261218000200_directive_007a.sql` applied to orbis-dev
2026-12-18 ("Success"); live acceptance **37/37 PASSED (run mxt6rk13)**;
preview E2E pending. `npm audit` blocked locally (CI authority; new
Playwright devDep to be audited on push). No merge/production.
See `docs/audit/DIRECTIVE_007A_REPORT.md`.

**Directive 006 conditionally CLOSED; Directive 007 gap analysis prepared
(2026-12-18):** 59/59 tests, live 36/36, 7 migrations, CI #115 green on
`feature/pos-partial-refunds` head `3c20117`, partial-refund preview E2E
PASS. Carried forward: direct PDF, credit-note reversal, customer info,
mobile E2E, thermal hardware, GST verification, browser regression
coverage — classified in `docs/audit/DIRECTIVE_007_GAP_ANALYSIS.md`
(no implementation until PM review). Separate PR for
`feature/pos-partial-refunds` → `audit-fixes-full` to be prepared;
PR #1 (`audit-fixes-full` → `main`) unmerged — merging it would redeploy
all three Vercel Production demos (demo mode, no Supabase env) and does
not apply DB migrations; see gap analysis §7. No merge/production without
Suhail approval. `npm audit` blocked locally; CI gate green = authority.


**PM Directive 006 live-verified (2026-12-18):** partial POS refunds
& credit notes on branch `feature/pos-partial-refunds` (remote head
`63894ad`, CI #106 green incl. npm audit gate). Tests **57/57**,
typecheck/lint/build pass (all 3 apps). Migration
`20261218000100_pos_partial_refunds.sql` applied to orbis-dev
("Success"); live acceptance **36/36 PASSED (run mxt4kzv4)** incl.
Test C true concurrency. NOT deployed, PR #1 unmerged, no production.
Next (needs approval): one batched POS preview + browser E2E/screenshots.
See `docs/audit/PARTIAL_REFUNDS_TEST_RESULTS.md`.

**PM Directive 005 Phase C PASSED (2026-12-17):** fresh disposable
Supabase `orbis-schema-test` (`ysmspulzmnfmccfrfdnd`, Mumbai, free) —
migrations 1–6 applied from scratch, all succeeded; schema counts match
upgraded `orbis-dev` (24 tables, RLS 24/24, 30 functions, 43 policies);
fresh-install acceptance **35/35 (run mxrawuf0)**. `orbis-dev`
preserved untouched; disposable project deletion awaits Suhail's final
confirmation. Next: Phase D connected Vercel previews (Money/POS/One,
orbis-dev only, demos unchanged) + Phase E E2E, as authorized by
Suhail. PR #1 open, CI green (npm audit 0 vulnerabilities, tests 44/44);
merge/production still NOT approved. See
`docs/audit/PM_DIRECTIVE_005.md`.

**ORB-004 live acceptance (2026-12-17): 30/30 PASSED** (run mxr2m6uk).
`orbis-dev` Supabase provisioned (free, Mumbai ap-south-1), migrations
1–5 + fix-forward `20261217000100_pos_checkout_safeupdate.sql` applied
(24 tables, RLS on all, 30 functions, 43 policies). Live JWT acceptance
suite (`supabase/tests/acceptance-live.mjs`): first run 25/30 (all 5
failures one bug — `pos_checkout` WHERE-less temp-table update rejected
by Supabase `pg_safeupdate`); after fix migration, re-run 30/30: POS
fixture invoice INV-000001 total 34650 paise, concurrent checkout exactly
one posting, 8 parallel invoices unique, POS refund cashier denied /
manager OK / concurrent capped, all previous 25 still pass.
Merge/production still NOT approved. Remaining blockers: `npm audit`
blocked (not a pass), GitHub Actions unverified, full `audit-fixes`
push/PR pending, preview deployments need Suhail authorization, partial
POS refunds next milestone, fresh-vs-upgrade paths, screenshots.
Details: `docs/audit/SQL_ACCEPTANCE_RESULTS.md`,
`docs/audit/PM_VERIFICATION_REPORT.md`.


**Updated:** 17 December 2026 · **Owner:** Suhail PM · **Engineer:** Aika
**Sequence:** Money → POS → One → audit. Suhail waived phase gates ("make the full project then we will audit").
**Deployment (2026-12-16):** private GitHub repo `notme6390/orbis` (40 commits on
`main` at deployment time; uploaded folder-by-folder via the browser because
connector writes returned 403). Vercel projects on account
`suhailpmtdr2222-6269` (Hobby): orbis-money / orbis-pos / orbis-one, root
directories `apps/money|pos|one`, **demo mode, no env vars, no Supabase**.
Live: https://orbis-money.vercel.app · https://orbis-pos.vercel.app ·
https://orbis-one-psi.vercel.app (HTTP 200 verified 2026-12-16). First
deployments were blocked by Vercel for vulnerable Next.js 15.5.4
(CVE-2025-66478); upgraded to `next ^15.5.31` and redeployed Ready.
**Not done (by instruction):** no Supabase cloud provisioning, no spending.
Hobby is non-commercial — revisit before any paid use.
**Preparation phase (2026-12-16, PM Decisions 01–10):** local branch
`audit-fixes`, 32/32 tests, migration `20261216000100_audit_fixes.sql`
unapplied. **Merge and production NOT approved.** Supabase provisioning
approved in principle by PM, still needs Suhail account authorization — not
done. Preview deployments only after DB tests + Suhail authorization. Partial
POS refunds approved for next milestone after DB validation. Audit docs in
`docs/audit/` (PM_DECISIONS, KNOWN_LIMITATIONS, RLS_PERMISSION_MATRIX,
SQL_ACCEPTANCE_RESULTS — NOT YET EXECUTED, FINANCIAL_RECONCILIATION,
DEPENDENCY_SECURITY, MIGRATION_VERIFICATION, PARTIAL_POS_REFUNDS_PLAN).
Blockers: live SQL acceptance, `npm audit` blocked (≠ pass), GitHub Actions
unverified, screenshots pending, repo visibility re-check needed (private vs
connector `private: false` conflict — not asserted).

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
| `npm test` (vitest) | **16/16 passed** at first build; **32/32** on `audit-fixes` branch after PM audit regression tests |
| Acceptance fixtures | Money ₹10k+₹30k−₹8k, transfer ₹5k → combined ₹32,000, budget 80%, duplicate-post, zero-income rate, month cutoff ✓ · POS ₹350−₹20+5% = ₹346.50 ✓ · One business ₹20,000 + personal ₹12,000 = ₹32,000, external ₹150,000/₹118,000 ✓ |
| `npm run typecheck` | Pass, all 3 apps (TypeScript strict) |
| `npm run lint` | Pass, all 3 apps, `--max-warnings=0` |
| `npm run build` | Pass, all 3 apps (Next.js 15.5.31 static `/`; 15.5.4 was blocked by Vercel, CVE-2025-66478) |
| Smoke test | All 3 production servers returned HTTP 200 with correct titles; manifest + service worker 200; servers stopped after |
| Secrets scan | No secret patterns in code/docs/SQL; `.env.example` only |
| RLS coverage (static) | 23/23 tables have RLS enabled; 46 policies |

## NOT verified — audit items (honest list)

1. **Supabase mode has never run against a live project.** Migrations, RLS policies, RPCs and `supabase/tests/acceptance.sql` are written and statically checked only — no Postgres/Docker/Supabase CLI exists in this environment. First `supabase db reset` + acceptance run may surface issues to fix forward. Cross-user isolation is asserted in SQL tests, not yet executed.
2. **Some Supabase-mode writes are intentionally gated** until live policy verification: POS product/profile writes (DB policies already allow owner/admin/manager; app-side gate), Money account-deletion self-service. POS refund RPC is implemented in the unapplied audit-fixes migration (`pos_refund_order`) and wired in the UI, but is **not live-verified**.
3. **Debt accounting (ORB-001, fixed on `audit-fixes` branch, not merged/deployed):** debts link to a `loan` liability account; EMI principal reduces cash + outstanding, interest is the only expense; net worth includes debts. SQL equivalent is in the unapplied migration.
11. **PM audit fixes branch:** `audit-fixes` (local only, not pushed/merged/deployed) addresses ORB-001..007 in domain code + regression tests (32/32) and adds `supabase/migrations/20261216000100_audit_fixes.sql` (**unapplied/unverified live**). See the PM audit findings report before merging.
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
- [ ] Decide: GitHub repo public vs private (currently **private**); merge `audit-fixes` after PM review; partial POS refunds; admin/manager activation; cashier ledger visibility policy.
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

## PM Directive 003 (2026-12-17)
Local Phases A–C prep done: secret scan clean, npm ci/test/typecheck/lint/build pass, npm audit BLOCKED (403, not a pass), migration checksums recorded, expanded live acceptance 35/35. Push/PR/previews pending Suhail/browser route; remote audit-fixes diverges (migration-only) — no force-push. See docs/audit/PM_DIRECTIVE_003.md. Merge/production not approved.

## PM Directive 004 local P1 (2026-12-17)
React 19.1.2/19.1.10 upgrades tested, build fails (Next bundled-React mismatch), reverted to 19.1.1 pin; next 15.5.31 carries RSC fixes, no react-server-dom packages present. CI now runs npm audit (full report + fail high/critical), awaiting first audit-fixes-full CI run. Fresh-vs-upgrade: no local Postgres/Docker; static equivalence documented, second free disposable Supabase project plan needs Suhail approval. See docs/audit/PM_DIRECTIVE_004.md. Tests 44/44, build pass after revert.

## PM Directive 005 (2026-12-17)
Phase C final migration verification PASSED: disposable free
`orbis-schema-test` (ysmspulzmnfmccfrfdnd, ap-south-1) created under
Suhail's authorization; migrations 1–6 applied fresh in order, all
succeeded; counts match orbis-dev (24 tables, RLS 24, 30 functions,
43 policies); acceptance 35/35 (run mxrawuf0). orbis-dev untouched.
Deletion of the disposable project needs Suhail's final confirmation.
Phases D (connected previews) and E (E2E) authorized, pending execution.
No merge, no production, no paid resources, demos/Zylocart unchanged.
