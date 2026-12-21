# Directive 007B.2 — Stage C Verification Report (2026-12-19)

Branch: `feature/007b2-inventory`, PR #5 into
`feature/007b-business-operations`. No merge, no production deployment,
no real data, no paid services, Zylocart untouched.

**Status: implemented locally; NOT yet uploaded, migration 15 NOT yet
applied to orbis-dev, live acceptance/CI/preview pending parent steps.**

## Implemented

- **Profitability domain** (`packages/business/src/profitability.ts`):
  immutable snapshot classification fully/partially/uncosted; total,
  fully-costed, partially-costed and uncosted net revenue kept separate;
  known COGS, fully-costed COGS/gross profit/margin (N/A when net
  revenue <= 0), revenue-weighted and sale-line coverage, completeness;
  per-product/category rows, best sellers, high/low margin; daily/
  weekly (Mon-Sun)/monthly/custom periods, Asia/Kolkata default;
  refunds recognised on refund business date, document-only credit-note
  reversals do not remove refunds, non-document-only reversals do;
  CSV with matched populations. Cashier denied.
- **Inventory analytics**: known valuation + uncosted quantities,
  historical opening/closing known valuation, known COGS, turnover
  (N/A with uncosted inventory or non-positive average; labelled
  estimate when opening assumed 0), wastage, low stock, advisory-only
  par reorder suggestions (never auto-creates POs).
- **Supplier ageing** receipt-level report + CSV (current/1-30/31-60/
  over-60/settled by due date).
- **Management P&L** owner/admin only: revenue/refunds/net revenue,
  COGS, fully-costed gross profit, wastage, opex, net operating profit
  on fully-costed basis; cash flow and inventory/supplier-liability
  balance items separate; supplier payments settle liabilities, not
  expense/COGS; owner flows not revenue/opex; incomplete coverage
  warning propagates; not statutory/GST.
- **Stock-count observation**: `recordStockCountObservation` domain +
  `pos_stock_count_observe` RPC; approval baseline is expected at
  observation; movements after observation make count stale (fresh
  count required); counted qty must match recorded observation.
- **Migration 15** `20261219000400_directive_007b2_stage_c.sql`
  (396 lines, md5 `16152162b54497a62eabf0f067b76672`): refund-item
  COGS-restored columns + backfill + sync trigger, count observation
  columns/RPC, replaced count approve, `pos_profitability_report`
  (manager+), `management_pnl_report` (owner/admin),
  `supplier_ageing_report` (manager+), grants authenticated only.
- **UI**: POS Reports profitability card (period selector, matched
  populations, warnings, product table, analytics line, profitability
  + ageing CSV; cashier sees denial text only; Supabase mode uses RPC
  totals), multi-line PO form, multi-line direct goods receipt,
  multi-line receive-against-PO with per-line quantities, count
  observation wiring, One owner/admin Management P&L card (demo domain
  / Supabase RPC).
- **Tests**: 9 new Stage C unit tests; live-acceptance 47th check
  added; Playwright Stage C spec (profitability report + multi-line PO).

## Fixtures verified (unit + embedded Postgres)

- Retained fixture: revenue Rs1,500 ex-tax, COGS Rs217.50, fully-costed
  gross Rs1,282.50, margin 85.5%, wastage Rs32.50 separate, supplier
  payment not opex.
- Mixed fully/uncosted: total Rs2,000, fully Rs1,500, uncosted Rs500,
  fully gross Rs1,282.50 (not Rs1,782.50), revenue coverage 75%,
  sale-line coverage 50%, CSV parity, cashier CSV denial.
- Partially uncosted recipe + free/100%-discount line; margin N/A.
- Cross-period refund + refund-only period margin N/A; recipe COGS not
  reversed. Historical COGS immutable after expensive receipt.
- Period presets/timezone boundary; stock-count observation with
  intervening wastage reconciled, post-observation movement stale.
- Multi-line PO partial receipts across lines, exact payable,
  over-receipt blocked, ageing CSV. Opex separation in P&L.
- Embedded Postgres migrations 1-15 ALL PASS
  (`supabase/tests/directive-007b2-stage-c-local.mjs`): profitability
  150000/21750/128250, margin 8550 bps, complete; cashier denied;
  P&L opex 0 with liabilities present; manager P&L denied; ageing
  bucket; stale count denied. PGlite caveat: RLS live-only, RPC role
  checks via mocked auth.uid().

## Actual local verification

- Unit: **149/149** (17 files, +9 Stage C).
- Typecheck: Money/POS/One pass; e2e tsconfig pass.
- Lint: all apps pass (--max-warnings=0).
- Production builds: all three apps pass.
- Embedded Postgres Stage C script: ALL PASS.
- Playwright not run locally (sandbox browser blocked) - CI must confirm.
- Local npm audit registry-blocked; CI audit gate is authority, not
  claimed zero total.

## Permissions

Owner/admin: P&L + profitability + inventory/procurement. Manager:
profitability/inventory/procurement, no unrestricted P&L. Cashier:
no costs/margins/profitability/ageing (domain, RPC, UI, CSV denied).
Live genuine-JWT verification pending migration 15 application.

## Limitations

- SQL `by_product` is summary-only vs domain product/category detail.
- Turnover opening valuation assumed 0 when no prior movements
  (labelled estimate); uncosted inventory makes turnover N/A.
- P&L net operating profit is fully-costed basis while opex/wastage
  are business-wide; incomplete coverage = management estimate.
- Ageing allocated amount derived as payable minus outstanding
  (returns/allocations combined).
- Refund COGS persistence relies on trigger/backfill from restock
  movements; legacy restocks without movement remain unknown.
- Fresh-install disposable verification only proven through migration
  6; migrations 7-15 fresh install not claimed.
- ORB-019 Money preview TEST banner still pending Vercel quota.

## PR integration matrix (no merge authorised)

PR #1 audit-fixes-full -> main (migrations 1-6; merge redeploys demos);
PR #2 feature/pos-partial-refunds -> audit-fixes-full (7);
PR #3 feature/007a-reliability -> feature/pos-partial-refunds (8);
PR #4 feature/007b-business-operations -> feature/007a-reliability
(9-11); PR #5 feature/007b2-inventory -> feature/007b-business-
operations (12-15). Merge bottom-up only with PM + Suhail approval,
CI/audit green, fresh-install + schema comparison, full live
acceptance, preview verification, rollback/fix-forward docs.

## Parent next steps

1. Upload changed files to PR #5 branch; verify CI build/e2e/e2e-auth/audit.
2. Apply migration 15 once to orbis-dev hash-guarded (md5 above);
   do not reapply migrations 1-14.
3. Run live acceptance expecting 47 checks; report actual run/counts.
4. Verify Money TEST banner when Vercel quota allows; batch previews.
5. No merge/production without PM + Suhail approval.
