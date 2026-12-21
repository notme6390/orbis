# ORBIS — Project Status

**Current status (2026-12-21, Directive 013B.3 verification):**
Consolidated v1.0.0 Portfolio Edition candidate on `audit-fixes-full`,
PR #1 (`audit-fixes-full` -> `main`) open and unmerged; merging requires
separate founder/PM approval and would redeploy the three public demos.
Repository `notme6390/orbis` is public by the founder's choice for
portfolio presentation. Migrations 1-16 are applied to the dedicated
development Supabase project `orbis-dev`; latest live acceptance
**52/52 (run `mxvgvwwj`)**. GitHub CI at candidate `0646adf`: unit
164 passed / 0 failed, e2e 58 passed / 12 skipped, auth e2e 10 passed /
4 skipped / 1 flaky (POS auth timing), dependency audit 0
vulnerabilities. Premium Observatory UI (Directive 010), stack
consolidation (011), final quality review (012/012A/012B) and portfolio
documentation (013A/013B) are integrated on the candidate branch.
Public demos remain in fictional demo mode; branch previews connect
only to `orbis-dev`. Not production-ready: clean 1-16 install from an
empty database, physical-device PWA/thermal printing, GST/statutory
verification, offline writes and commercial hosting remain open.
This documentation-only commit also serves as the single controlled
Vercel preview deployment readiness verification under Directive
013B.3. Historical entries below are retained as a dated record and
are superseded where they conflict with this section.

**Directive 008 ORB-020..024 implemented locally (2026-12-19), branch
`feature/007b2-inventory`:** reporting parity (SQL by_product/by_category
full rows), incomplete P&L net profit N/A, supplier ageing separation,
refund COGS tests, turnover N/A rules. Migration 16
`20261219000500_directive_008_reporting.sql` (341 lines, md5
`81b192f76c25b78cdf6d3acc22cb3228`) embedded-verified 1-16 ALL PASS,
NOT yet applied to orbis-dev. Unit **156/156**, typecheck/lint pass.
No merge/production. See `docs/audit/DIRECTIVE_008_VERIFICATION.md`.

**Directive 007B.2 Stage C implemented locally (2026-12-19), branch
`feature/007b2-inventory`:** profitability matched-population reporting,
inventory analytics/turnover, supplier ageing CSV, owner/admin
management P&L, stock-count observation, multi-line PO/receipt UI.
Migration 15 `20261219000400_directive_007b2_stage_c.sql` (396 lines,
md5 `16152162b54497a62eabf0f067b76672`) applied once to orbis-dev;
live acceptance **47/47 PASS run `mxtiqvqs`**. Unit **149/149**,
typecheck/lint/build all apps pass, embedded 1-15 ALL PASS. Stage B
closure: migration 14 applied once, live **46/46** run `mxthhwt3`,
PR #5 remote head `984e6aa`, CI green (Vercel quota). Stage C head
upload/CI/preview to verify live. ORB-019 pending. Fresh-install
beyond migration 6 unproven; plan + approval gate in
`docs/audit/DIRECTIVE_008_READINESS_REPORT.md`. No merge/production.
See `docs/audit/DIRECTIVE_007B2_STAGE_C_VERIFICATION.md`.

**Directive 007B.2 Stage B closure corrections (2026-12-19), branch
`feature/007b2-inventory`:** migration 13 applied once, live **45/45**
(run `mxtggrpb`), PR #5 remote head `3478df0`. Closure: count-time
snapshot variance, uncosted pool + known-COGS/coverage, recipe-restock
rejection parity, archived cutover parity, unified wastage kinds,
recipe-archive RPC + active-archive guard. Migration 14
`20261219000300_directive_007b2_stage_b_closure.sql` (1,015 lines, md5
`f0c61127d653041cb9a99f28deda8057`) NOT yet applied; live 46th check
added. Unit **140/140**, typecheck/lint pass, embedded 1–14 ALL PASS.
Stage C plan only (`DIRECTIVE_007B2_STAGE_C_PLAN.md`), awaiting PM
authorization. ORB-019 pending. No merge/production.

**Directive 007B.2 Stage B implemented locally, uncommitted (2026-12-19),
branch `feature/007b2-inventory`:** recipes/versioning, checkout
consumption + COGS snapshots (direct/recipe/untracked/legacy), wastage,
stock counts, ORB-018 legacy cutover, ORB-014/015/016 corrections,
ORB-017 procurement UI (PO create/send, receive-against-PO incl. partial,
supplier returns, ageing/advances), POS Inventory Stage B UI + demo seed
recipe, Products costing badge (cashier-hidden). Unit **129/129**
(14 new Stage B), embedded-Postgres migration 13 ALL PASS (as reported),
live-acceptance 45th check + Playwright Stage B spec added (typechecked,
not executed locally). Migration 13
`20261219000200_directive_007b2_stage_b.sql` (1,608 lines) NOT yet applied
to orbis-dev; live 45 pending that apply. Stage A closed out: PR #5,
CI green (Vercel rate-limited), migration 12 applied once, live 44/44
(run `mxtdgy95`). ORB-019 + Money banner pending. No merge/production.
See `docs/audit/DIRECTIVE_007B2_STAGE_B_VERIFICATION.md`.

# ORBIS — Project Status

**Directive 007B.2 Phase 0 + Stage A implemented locally (2026-12-19),
branch `feature/007b2-inventory`:** inventory subledger (items/units/
conversions/opening/movements/adjustments/counts/low-stock), procurement
(PO/receipts/partial+over-receipt/payables/ageing/returns/reversals/
owner-approved advances), perpetual WAC, POS Inventory tab. Unit 115/115,
embedded-Postgres all 12 migrations PASS, Fixtures 1/2 exact. Migration 12
`20261219000100_directive_007b2_stage_a.sql` NOT yet applied to orbis-dev;
live acceptance check added (44). Stage B not started — PM review first.
See `docs/audit/DIRECTIVE_007B2_STAGE_A_VERIFICATION.md`. 007B.1 closed:
PR #4 head c74903e, CI green, auth e2e pass, migrations 9-11 applied,
live 43/43.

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

Status: consolidated candidate on audit-fixes-full, PR #1 open/unmerged, live 52/52 mxvgvwwj, unit 164/164. Not published.
