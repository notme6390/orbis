# PM Directive 005 — Final Database Verification & Connected Previews (2026-12-17)

Authorization: Suhail authorized both account actions on 2026-12-17 —
(01) free disposable Supabase `orbis-schema-test` (Mumbai ap-south-1),
fresh-install + upgrade comparison, acceptance tests, sanitized
evidence preserved, final confirmation required before deletion,
`orbis-dev` not to be modified/deleted; (02) after Phase C passes,
three isolated Vercel previews (Money/POS/One) connected exclusively
to `orbis-dev`, fictional data, access protection. Restrictions: no
paid resources, no public-demo changes, no Zylocart changes, no real
customer data, no production deployment, no merging PR #1.

## Phase C — Final migration verification: PASSED
- Disposable project created: `orbis-schema-test`, ref
  `ysmspulzmnfmccfrfdnd`, Mumbai (ap-south-1), free tier, same org as
  `orbis-dev`. Confirm-email disabled for acceptance signups (as on
  orbis-dev; dev/test only).
- All six repository migrations applied from scratch in chronological
  order:
  1. `20261215000100_core.sql` (511 lines) — Success
  2. `20261215000200_personal.sql` (125 lines) — Success
  3. `20261215000300_pos.sql` (463 lines) — Success
  4. `20261215000400_one.sql` (216 lines) — Success
  5. `20261216000100_audit_fixes.sql` (1,494 lines) — Success
  6. `20261217000100_pos_checkout_safeupdate.sql` (241 lines) — Success
- Schema comparison vs upgraded `orbis-dev`: counts match exactly —
  **24 public tables, RLS enabled on all 24, 30 public functions,
  43 policies**. No unexpected differences at this level; no
  fix-forward migration required.
- Fresh-install acceptance: **35/35 passed (run mxrawuf0)** — complete
  expanded suite (auth/RBAC/RLS isolation, Money/POS/One fixtures,
  idempotency, concurrency, refunds, debt EMI, owner-transfer privacy,
  archived-workspace rejection, reconciliation, anon denial).
- Upgrade path record/balance preservation: `orbis-dev` itself was the
  sequential upgrade path and passes the same suite 35/35
  (run mxr336oi); it was not deleted, reset, or destructively modified.
- Sanitized evidence: this file, MIGRATION_VERIFICATION.md,
  SQL_ACCEPTANCE_RESULTS.md. No secrets, passwords, or service-role
  keys recorded.
- Deletion: NOT done. Verify ref `ysmspulzmnfmccfrfdnd` and obtain
  Suhail's final confirmation before deleting `orbis-schema-test`.

## Phase D — Connected previews: authorized, pending
Three isolated Vercel previews (Money/POS/One) connected exclusively
to `orbis-dev`, public demos unchanged, fictional data, TEST
ENVIRONMENT indicators, access protection. To be executed now that
Phase C has passed; preview URLs to be recorded here when live.

## Phase E — End-to-end testing: authorized, pending
Browser-level flows per Directive 003/005 (registration/login,
persistence, Money/POS/One workflows, isolation, mobile, error
handling, duplicate submissions) with actual screenshots. Results to
be recorded here; nothing marked passed until executed.

## Standing status
- PR #1 (`audit-fixes-full` → `main`) open, unmerged; CI green on
  latest head (npm audit 0 vulnerabilities, unit tests 44/44,
  typecheck/lint/build pass). Re-run CI after any further changes.
- React/Next compatibility + security review documented in
  DEPENDENCY_SECURITY.md / PM_DIRECTIVE_004.md.
- Remaining blockers: Phase D preview URLs, Phase E E2E results +
  screenshots, disposable-project deletion confirmation, merge
  approval (not granted), partial POS refunds (next milestone).

## Phase D/E update (2026-12-17 evening)
- Previews live connected only to orbis-dev (branch aliases):
  Money/POS/One `*-git-audit-fixes-full-suhailpmtdr2222-6269.vercel.app`;
  Preview env vars only, production demos unchanged. No TEST indicator yet (P1 backlog).
- E2E: Money register/login/account/income/expense/persistence PASS (₹13,800);
  One cross-app/switching/owner-draw ₹500 PASS; POS profile/account/product/
  checkout INV-000001 ₹105 PASS after ungating writes; default settlement +
  blank tendered fixed PASS (INV-000002/3).
- Refund: in-page reason form committed `5b6c958`, uploaded `12a0962`, CI green;
  preview deploy blocked by Vercel free 100 deployments/day — retest Dec 18.
  Do not buy plan/retry repeatedly (PM instruction).
- Tests 46/46, npm audit 0, CI green, PR #1 open unmerged.

## Dec 18 retest checklist
1. Deploy POS preview from audit-fixes-full HEAD; confirm deployed commit = GitHub HEAD.
2. Refund INV-000001 in-page reason; verify message, invoice preserved, refund
   amount ₹105, ledger sale_refund entry, stock 7→8 if restocked, daily sales net.
3. Duplicate refund attempt denied/capped; reload persistence.
4. Manager allowed, cashier denied (UI + RPC).
5. Screenshots desktop+mobile; CI green confirm; final report to PM.
6. Ask Suhail final confirmation before deleting orbis-schema-test (ysmspulzmnfmccfrfdnd).

## Sanitized evidence summary
Phase C fresh 35/35 (mxrawuf0), orbis-dev 35/35 (mxr336oi), schema 24/24 RLS/
30 functions/43 policies both, migrations 1–6 Success, CI green, audit 0.
No secrets/passwords/service-role keys in docs.
