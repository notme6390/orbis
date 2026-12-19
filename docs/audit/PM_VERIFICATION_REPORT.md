# ORBIS — PM Verification Report

**Date:** 17 December 2026 · **Branch:** `audit-fixes` (local; GitHub branch
carries migrations 5–6 only) · **Founder:** Suhail PM · **Engineer:** Aika
**Merge/production:** NOT approved — this report is for PM review.

## Headline results (actual, verified)

- **Live database acceptance: 30/30 passed** (run `mxr2m6uk`,
  `supabase/tests/acceptance-live.mjs`, genuine Auth JWTs, 5 fictional
  users, publishable key only, no service-role).
- **Unit/regression tests: 44/44** (`npm test`).
- Dedicated free `orbis-dev` Supabase (Mumbai, ap-south-1) provisioned
  with Suhail's authorization; migrations 1–5 + fix-forward
  `20261217000100_pos_checkout_safeupdate.sql` applied: 24 public tables,
  RLS enabled on all 24, 30 public functions, 43 policies.
- Public demos unchanged (demo mode): orbis-money / orbis-pos /
  orbis-one-psi on vercel.app. Repo `notme6390/orbis` is public by
  founder decision (portfolio; no secrets exposed, credential scan clean).

## What the live run proved

Auth signup/login ×5; workspace creation + idempotent replay + payload
mismatch rejection; RBAC owner/admin/manager/cashier (cashier denied
member management, product writes, POS refund, personal data); cross-user
and cross-business isolation; personal/business separation;
owner-transfer privacy (admin/manager/cashier see zero groups, personal
rows, `owner_*` ledger rows, personal accounts; admin draw denied);
post_transaction/transfer/reversal (+double-reversal rejected); refund
cumulative cap + concurrent refunds exactly 1 of 2; debt create with
proceeds + EMI split + overpayment rejected; duplicate-line oversell
prevention; POS fixture invoice INV-000001 total **34650 paise (₹346.50)**;
checkout idempotent replay + mismatch rejection; **concurrent identical
checkout = exactly one posting**; **8 parallel checkouts = unique invoice
numbers**; POS refund manager OK / cashier denied / concurrent capped;
owner draw/contribution + consolidated fixture (business ₹20,000,
personal ₹12,000, external ₹150,000/₹118,000); archived-workspace write
rejection (RPC + direct); ledger reconciliation sum(entries)=balances;
anon denial.

## Bugs found live and fixed forward

1. Migration 5 constraint-name collision (`financial_accounts_kind_check`,
   ERROR 42710) — renamed to `financial_accounts_type_kind_check`, re-run
   guards added; applied successfully.
2. `pos_checkout` WHERE-less temp-table update rejected by Supabase
   `pg_safeupdate` (`UPDATE requires a WHERE clause`) — first acceptance
   run 25/30, all 5 failures this bug. Fix-forward migration
   `20261217000100` applied; re-run 30/30.

## Decisions 01–10 status

| # | Decision | Status |
|---|---|---|
| 01 | ORB-004 dev/test Supabase | **Done** — orbis-dev free/ap-south-1, fictional data only, demos unchanged. Fresh-vs-upgrade comparison still pending. |
| 02 | Database acceptance | **Done (API/JWT suite 30/30).** Not covered: fresh-vs-upgrade paths, direct SQL `acceptance.sql`, app-level Supabase-mode UI (preview stage). |
| 03 | Partial POS refunds | **Next milestone** — design in `PARTIAL_POS_REFUNDS_PLAN.md`; full-order refund now DB-validated, so gate is met. Not implemented. |
| 04 | Owner financial privacy | **Implemented + live-verified** (RLS/RPC/UI; non-owners blind to draws/personal). |
| 05 | Debt modelling | **Implemented + live-verified** (linked liability, EMI split, overpayment rejected, legacy migration + backup). Capitalized interest deferred. |
| 06 | Additional corrections (12) | **Implemented** (archived rejection, audit records, atomic inventory, idempotent workspace/forms, legacy fingerprints fail-closed, schema alignment, POS reporting, Asia/Kolkata default, multi-tab sync, overflow bounds, PWA cache hardening). |
| 07 | GitHub/branch | **Partial** — credential scan clean; migrations 5–6 on GitHub `audit-fixes`; full branch push/PR pending (connector write 403; browser/VS Code route). No force-push, no merge. |
| 08 | Dependency security | **Blocked, not a pass** — `npm audit` returns registry 403 here; must run in CI or locally. Next ^15.5.31 patched; React 19.1.1 pinned; Supabase libs outdated, upgrade+test before production. |
| 09 | Preview deployments | **Not started** — DB acceptance passed; needs Suhail's authorization. Demos stay unchanged. |
| 10 | Deliverables | **Done** — `docs/audit/` set incl. this report; screenshots still pending real capture. |

## Remaining blockers / next steps

1. `npm audit` in an authorized environment (CI/local) — blocked ≠ pass.
2. GitHub Actions actual status unverified (check Actions tab).
3. Full `audit-fixes` push + PR for PM review (no merge without approval).
4. Preview deployments (Money/POS/One → orbis-dev) — Suhail authorization.
5. Partial POS refunds milestone (Decision 03), incl. credit-note series,
   restock default, refund destination, tax-credit timing decisions.
6. Fresh-install vs upgrade migration path comparison.
7. Real screenshots from live demos/previews (none fabricated).
8. Thermal printing/PWA install on hardware, GST compliance — unproven,
   not claimed. Vercel Hobby is non-commercial if ORBIS becomes paid.

## Honest limitations

See `KNOWN_LIMITATIONS.md`. ORBIS is not production-ready: no merge, no
production deployment, no real financial data, preview-stage app-to-DB
UI flows untested live.
