# ORBIS — Directive 007A Consolidated Milestone Report

**Date:** 18 December 2026 · **Branch:** `feature/007a-reliability`
(from `feature/pos-partial-refunds`, incl. housekeeping commits)
**Scope:** Product Reliability, Feature Completion & Automated Verification.
No merge, no production deployment, no paid infrastructure, no real data.
PR #1 and the Directive 006 PR remain independently reviewable/unmerged.
Directive 007A needs its own PR targeting `feature/pos-partial-refunds`
(to be prepared by parent/browser flow; not created here).

## What was implemented

### POS — direct PDF generation
- Zero-dependency PDF 1.4 writer (`packages/business/src/pdf.ts`):
  invoices A4 + 58mm + 80mm, credit notes A4 + 80mm, selectable text,
  business identity, document number, original-invoice reference,
  itemized qty/price/discount/tax, exact totals, refund info, multi-page
  A4 for long lists. UI download buttons in Invoice/Credit-note views;
  browser print retained.
- Library assessment: pdf-lib/jsPDF rejected for now — new supply-chain/
  bundle surface, install/audit not verifiable in this environment;
  in-repo writer has no dependency risk. Trade-offs: Helvetica only,
  rupee sign as "Rs.", no logo/images.
- Sample fictional PDFs in `docs/audit/samples/` (5 files, `file` reports
  "PDF document, version 1.4"); totals reconcile to fixture
  (INV ₹420.00, CN ₹105.00).
- GST compliance and physical printer compatibility NOT claimed.

### POS — credit-note reversal
- New immutable `pos_refund_reversals` record + `pos_reverse_credit_note`
  RPC + domain `reverseCreditNote` + UI form. Owner/admin/manager only,
  mandatory reason, idempotent, duplicate rejected, audit-logged.
- Accounting modes (see CREDIT_NOTE_SPECIFICATION.md): `document_only`
  (no ledger/stock movement, refund stays effective — document reversal
  alone never increases cash), `payout_never_made` (correcting entry to
  original account), `repayment_received` (entry to stated account).
  Stock removed only when attested goods not retained. Effective totals/
  reports exclude non-document-only reversed refunds; order/invoice/
  payment status recomputed atomically. `pos_refund_partial`/
  `pos_refund_order` recreated fix-forward to exclude reversed refunds.

### POS — customers
- `pos_customers` (name + optional phone/email/notes, minimized), RLS:
  members incl. cashier read/create, manager+ update, owner/admin delete.
- Checkout attachment (demo atomic; Supabase via `pos_attach_customer`
  immediately after checkout), historical `customer_snapshot` on orders,
  search, history with spent/refunded totals, CSV export, deletion =
  anonymize with history / hard-delete without. Cross-workspace denied.

### Money — verification & fixes
- Quarterly recurring end-to-end (domain, UI, SQL advance logic in
  migration 8; DB constraint already allowed it), month-end/leap clamp,
  exact monthly-equivalent, invalid-frequency rejection.
- Confirmed defects fixed with regression tests: goal withdrawal floor +
  deterministic progress; debt outstanding>principal, EMI account
  validation, archived-debt net worth, loan-reversal desync; category
  spending classification; recurring mark-paid recovery; CSV import
  validation/dedupe key/parse errors, export numeric/formula handling,
  workspace-scoped JSON export. (Detail in test files.)

### One — verification & fixes
- New domain `reverseOwnerTransfer` (owner-only, idempotent, classification
  preserved, double-reversal rejected), `consolidatedExternalFlows`,
  `reconciliationSummary`; per-entry history export; asset-only transfer
  accounts; EMI split fields mapped in Supabase mode.
- SQL `reverse_owner_transfer` already existed; parity of new demo
  semantics with live RPC is **unverified live** (see below).

### Playwright suite
- `playwright.config.ts` + `e2e/` (56 listed tests: Money 18, POS 14,
  One 9, auth 9, mobile smoke 3, setup 3), demo-mode default with
  fictional seed, env-gated Supabase auth specs, credentials via env only.
  Coverage matrix: `docs/audit/PLAYWRIGHT_COVERAGE.md`.
- **Honest status: no spec has executed green in this sandbox** — browser
  download blocked (403 policy) and image Chromium is network-isolated.
  Typecheck + `--list` pass; demo servers boot (HTTP 200). First real run
  needs CI/machine with Chromium; selector fixes possible. Not cited as
  passing. Suggested CI wiring documented, not added (CI untouched).

### Shared platform
- TEST ENVIRONMENT banner on database-connected previews (env flag or
  non-demo `*.vercel.app` host), incl. sign-in screen, all 3 apps.
  Public demos keep demo labelling. Preview env should also set
  `NEXT_PUBLIC_ORBIS_ENVIRONMENT=test` when parent deploys.

## Database
- Migration 8: `20261218000200_directive_007a.sql` (fix-forward; 1–7
  untouched) — customers, reversals, quarterly advance, refund RPCs
  recreated. **Not yet applied to orbis-dev** (needs Suhail copy/paste
  flow + approval; run once only). POS tolerates pre-migration DB
  (customers/reversals fetch failures degrade to empty).
- Local verification: all 8 migrations applied in order to embedded
  Postgres (PGlite) + `supabase/tests/directive-007a-local.mjs` checks
  PASS (attach/isolation, cashier denials, reversal modes, replay,
  double-reversal denied, refund-after-reversal ₹210, anonymize +
  snapshot preserved). Note: PGlite runs as superuser — RLS policies are
  defined but not truly exercised locally.
- Live acceptance: new Directive 007A check added to
  `acceptance-live.mjs` (37th check) — **not yet run live**; run after
  migration 8 is applied to orbis-dev. Previous live result remains
  36/36 (Directive 006).

## Verification results (actual, 2026-12-18)
- `npm test`: **84/84** (11 files; was 59/59; +25 new: 7 POS 007A,
  14 personal reliability, 4 business reliability).
- `npm run typecheck`: pass ×3 apps. `npm run lint`: pass
  (`--max-warnings=0`) ×3. `npm run build`: pass ×3.
- `npm run test:e2e:typecheck`: pass. Playwright `--list`: 56 tests.
- Local SQL (PGlite): 8/8 migrations + 007A checks PASS (above).
- `npm audit`: **blocked locally** (registry policy 403) — not a pass and
  not "zero vulnerabilities". New devDependency `@playwright/test`
  1.66.1 must be audited by CI on push; CI is authority. No runtime
  dependencies added (PDF is zero-dependency).
- Screenshots: none saved this milestone (browser E2E not run here);
  sample PDFs saved instead. Mobile verification still pending.

## Remaining defects / limitations / unverified
1. Migration 8 not applied to orbis-dev; live acceptance 37th check,
   preview deployment + browser E2E (incl. PDF download, customer attach,
   reversal UI, TEST banner) pending parent/Suhail steps. Batch previews.
2. Playwright specs never executed green (above); mobile E2E unverified.
3. Thermal printer hardware, GST compliance: still unverified/not claimed.
4. Supabase-mode gaps: goal/recurring creation bypasses some domain
   validation; CSV import duplicate counting; EMI account picker absent;
   owner-transfer reversal RPC parity unverified live; assumed Supabase
   column names for EMI split mapping not live-verified.
5. PDF: Helvetica/"Rs." only, no logo; whole-refund reversal only
   (no partial CN reversal); customer GSTIN/address not captured.
6. Import key format changed — re-importing a pre-007A file may duplicate
   once. Month-end clamp anchor drifts (31 Jan→28 Feb→28 Mar).
7. P0 gates unchanged: production env/hosting terms, backup/restore +
   account deletion, GST verification before real/commercial use.
8. `orbis-schema-test` deletion still needs Suhail explicit confirmation.

## Directive 007B design (next, for PM review — not started)
Proposed scope, in order:
1. **Live closure of 007A**: apply migration 8 to orbis-dev, run
   acceptance (37 checks), one batched preview round (POS+Money+One),
   browser E2E + saved screenshots (desktop+mobile), Playwright in CI.
2. **Suppliers in Supabase mode** (table + RLS + CRUD; demo-only today).
3. **Staff invite/management UI** (invite→accept→role change→revoke,
   escalation denial tests).
4. **Offline POS queue design** (IndexedDB, exactly-once sync, conflict
   surfacing) — design first, build after PM approval.
5. **Tax-inclusive pricing** option (ADR-008 follow-up) with fixtures.
6. Hardening: audit-coverage matrix, dependency upgrades (Supabase libs,
   React pin re-verify), observability without financial payloads,
   README screenshots/docs refresh.
Acceptance per item: domain + SQL + live acceptance + browser evidence,
same honesty rules. GST/thermal/production remain separate P0 tracks.
