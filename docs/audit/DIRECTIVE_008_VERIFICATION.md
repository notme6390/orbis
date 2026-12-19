# Directive 008 — ORB-020..024 Verification Report (2026-12-19)

Branch: `feature/007b2-inventory`. Domain/SQL/UI fixes only.
**No merge, no production deployment, no real data, no paid services,
Zylocart untouched. Migration 16 NOT applied anywhere by this work**
(parent step: hash-guarded apply to orbis-dev + live acceptance).

Scope = readiness-report defects D4–D8, mapped ORB-020..024.

## Implemented

- **ORB-020 reporting parity (D4)**: migration 16
  `20261219000500_directive_008_reporting.sql` (341 lines, md5
  `81b192f76c25b78cdf6d3acc22cb3228`) replaces
  `pos_profitability_report`: `by_product` AND `by_category` now carry
  the full domain `ProfitabilityRow` field set (qty sold/refunded, sale
  + fully-costed lines, gross/refund/total-net/fully/partial/uncosted
  net revenue, known/fully COGS, COGS reversed, fully-costed gross
  profit/margin, revenue-weighted + sale-line coverage, completeness),
  sorted by total net revenue; top-level totals retained for UI
  compatibility. Completeness aligned to domain `finalize()` incl.
  refund-only ⇒ incomplete. POS Supabase mode renders by-product and
  by-category tables + incomplete-coverage warning (was totals only);
  demo mode gains the by-category table.
- **ORB-021 incomplete P&L N/A (D5)**: domain `managementPnl` and SQL
  `management_pnl_report` return net operating profit as `null` (N/A)
  when completeness is incomplete OR wastage has uncosted quantity,
  with `netOperatingProfitBasis` / `net_operating_profit_basis`
  explaining why; fully-costed gross profit remains as its own labelled
  population. SQL also exposes `wastage_uncosted_qty_milli` +
  `completeness`. One P&L card renders N/A (remote null no longer
  coerced to ₹0) + basis line.
- **ORB-022 supplier ageing separation (D7)**: buckets age gross open
  receipts only; `grossOpenPaise`, `unallocatedAdvancePaise`,
  `unlinkedReturnsPaise` separated, identity
  outstanding = gross − advance − unlinked; `advancePaise` = total
  credit components, visible even when net outstanding is positive
  (previously hidden unless net negative). Per-receipt
  `paymentAllocatedPaise` vs `returnedPaise` separated
  (`allocatedPaise` now means payment allocations only — semantic
  change, documented); ageing CSV columns
  `payment_allocated_paise,returned_paise`. SQL
  `supplier_ageing_report` mirrors all fields + totals. POS ageing UI
  shows gross buckets + advance/unlinked lines + net outstanding.
- **ORB-023 refund COGS tests (D8)**: new tests prove cumulative-exact
  restock COGS shares (3×₹33.33, restock/non-restock/cross-period
  restock ⇒ restored 3333/0/3333, cumulative ≤ original, non-restocked
  unit's COGS preserved), profitability Dec/Jan COGS-reversed split,
  stock quantity restored only for resellable units, recipe refund
  reverses no COGS. Legacy restocks without a movement remain unknown
  (not zero-costed) — unchanged, still documented.
- **ORB-024 turnover (D6)**: no assumed-zero opening estimate —
  turnover N/A when no pre-period movement history (opening valuation
  unknown), when uncosted pool exists at opening/closing (derived from
  signed movement pool deltas at period boundaries, not today's items)
  or uncosted quantity was consumed in period, when net known COGS is
  negative (refund restocks exceed consumption), or average valuation
  ≤ 0. Basis states period turnover, not annualised, with day count;
  `periodDays` + opening/closing/consumed uncosted quantities exposed.

## Actual local verification

- Unit: **156/156** (18 files; +7 Directive 008 tests in
  `packages/business/src/__tests__/directive-008.test.ts`; one Stage C
  turnover expectation updated to the ORB-024 N/A rule).
- Typecheck: Money/POS/One pass. Lint: all apps pass
  (`--max-warnings=0`).
- Embedded Postgres (PGlite, migrations 1–16, extended Stage C script):
  **ALL PASS** incl. by_product/by_category parity values, complete
  P&L numeric 128250, mixed-population P&L net profit `null` + N/A
  basis, ageing gross−advance−unlinked = outstanding,
  allocated+returned+outstanding = payable, cashier/manager denials.
  PGlite caveat: RLS live-only, RPC role checks via mocked `auth.uid()`.
- Playwright/build not run for this change; CI must confirm.
  Local `npm audit` registry-blocked; CI audit gate is authority.

## Limitations / parent next steps

1. Migration 16 not applied to orbis-dev; live acceptance (expect a
   48th check for parity/N/A/ageing separation) pending parent apply,
   hash-guarded (md5 above), once, after migration 15.
2. Fresh install still proven only through migration 6; include 16 in
   the readiness-report §3 plan when approved.
3. SQL costing classification: partially-costed requires known COGS > 0
   (consumption snapshot has no coverage bps); domain classification
   can differ for zero-known-COGS partial lines — noted, not hidden.
4. No merge/production without PM + Suhail approval; PR stack unchanged
   (PR #5 scope now migrations 12–16).
