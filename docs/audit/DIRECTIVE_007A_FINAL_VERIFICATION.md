# ORBIS — Directive 007A Final Verification Report 

**Date:** 18 December 2026 · **Branch:** `feature/007a-reliability`
Remote head `0f66764`, CI #157 green: unit 84/84 + Playwright 50 pass / 0 fail / 6 skip.
PR #1/#2/#3 unmerged; demos/production unchanged; no paid infra.

## 1. 25 new automated tests — PASS (84/84 total, CI #151)
7 POS 007A (PDF A4/58/80 + credit-note PDF totals, reversal modes,
customer snapshot/anonymize), 14 personal reliability (quarterly
recurring + month-end/leap clamp, goals, debt/EMI/net-worth, CSV
import validation/dedupe, exports), 4 business reliability (One
consolidation/elimination, owner-transfer reversal, reconciliation).
Detail: DIRECTIVE_007A_REPORT.md + test files. Not re-run here;
evidence = CI #151 + local 84/84 (2026-12-18).

## 2. Migration 8 + live acceptance
`20261218000200_directive_007a.sql` (773 lines) applied to orbis-dev
2026-12-18, "Success. No rows returned", run once. Customers,
credit-note reversals, quarterly advance, refund RPCs recreated
fix-forward; migrations 1–7 untouched. Live acceptance **37/37**
(run mxt6rk13, genuine JWTs) incl. 007A customers/reversal check.

## 3. Playwright execution — PASS (CI #157, head 0f66764)
Suite: 56 tests (Money 18, POS 14, One 9, auth 9, mobile @smoke 3,
setup 3), demo-mode fictional seed, Supabase auth specs env-gated
(self-skip in CI demo run: 6 of 9 auth tests skip without fictional
credentials — by design, not weakened). Local execution impossible:
browser download blocked, Chromium absent (verified 2026-12-18).
**New:** `e2e` job in `.github/workflows/ci.yml` (Chromium install,
all projects, report/trace/screenshot artifacts, 30-min timeout).
**Result: 50 passed, 0 failed, 6 skipped** (56 total) on CI #157.
Skips are the 6 env-gated Supabase auth specs (no fictional
credentials in CI demo run, by design). Initial CI failures were
fixed (refund-reversal ordering, selectors, row scoping — commit
5e7617a), never skipped/weakened. Screenshots/traces in CI artifacts.

## 4. PDF samples (fictional, verified PDF 1.4)
`docs/audit/samples/`: sample-invoice-a4/58mm/80mm.pdf (₹420),
sample-credit-note-a4/80mm.pdf (₹105, original-invoice reference).
Selectable text; Helvetica/"Rs."; GST/printer compatibility not claimed.

## 5. Credit-note reversal & reconciliation
Immutable reversal, owner/admin/manager, mandatory reason,
idempotent, duplicate denied, audit. Modes document_only (no cash
movement) / payout_never_made / repayment_received; stock only when
attested. Live-verified in 37/37; reports exclude reversed refunds.

## 6. Customers & isolation
Optional records, checkout attach + snapshot, search/history/CSV,
anonymize-on-delete, RLS workspace isolation, cross-workspace denied
(live check). Minimized personal data; no GSTIN/address captured.

## 7. Quarterly recurring
Domain/UI/SQL advance; month-end/leap clamp (anchor drift noted);
duplicate prevention via mark-paid idempotency; regression tests pass.

## 8. Money goals/debt/CSV
Goal lifecycle + withdrawal floor, loan proceeds/linked liability,
EMI principal/interest split, net worth incl. debts, CSV import
validation + duplicate detection, CSV/JSON exports reconciled.
Defects fixed with tests (see report §Money).

## 9. Orbis One
Consolidated history, internal-transfer elimination, owner
contribution/withdrawal + reversal, refund reporting counted once
(42000−10500=31500), per-entry export, workspace isolation,
reconciliation summary. Live RPC parity for owner-transfer reversal
still unverified (limitation).

## 10. TEST ENVIRONMENT indicators
Banner all 3 apps incl. sign-in (env flag or non-demo vercel.app
host); demos keep demo labelling. Preview visual confirmation
pending batched preview round.

## 11. Dependency audit
Local npm audit blocked (registry 403) — not a pass, not zero.
CI authority: audit gate green CI #157 at `0f66764` (full report in
CI logs; high/critical gate). @playwright/test 1.66.1 devDep only;
no runtime deps added.

## 12. PR structure & proposed merge sequence
- PR #1: `audit-fixes-full` → `main` (Directive 005; merging
  redeploys 3 public demos, demo mode, needs explicit approval).
- PR #2: `feature/pos-partial-refunds` → `audit-fixes-full` (006).
- PR #3: `feature/007a-reliability` → `feature/pos-partial-refunds`.
Proposed: approve+merge in order #1→#2→#3 retargeting bases, or one
approved stack merge. Nothing merged without Suhail.

## 13. Remaining limitations
Mobile device/screenshots beyond CI viewport pending;
thermal/GST unverified; PDF Helvetica/Rs. only; whole-refund CN
reversal only; Supabase-mode validation gaps (goal/recurring create,
CSV duplicate counting, EMI picker); import-key change may duplicate
pre-007A re-import once; P0 production/backup/GST gates;
orbis-schema-test deletion needs Suhail confirmation.
007B design: DIRECTIVE_007B_DESIGN.md (not started).
