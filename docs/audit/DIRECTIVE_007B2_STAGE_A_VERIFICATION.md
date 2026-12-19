# Directive 007B.2 — Phase 0 + Stage A Verification Report (2026-12-19)

Branch: `feature/007b2-inventory` (from `feature/007b-business-operations`
local head `11d019f`). **Stage B NOT started** (no recipes, no checkout
consumption, no wastage records, no profitability reports). No merge, no
production deployment, no real data, no paid services, Zylocart untouched.
Awaiting PM review of this Stage A report before Stage B.

## Phase 0 — 007B.1 verification updated with actual evidence

`DIRECTIVE_007B1_FINAL_VERIFICATION.md` now carries a Phase 0 addendum:
PR #4 head `c74903e`, CI #216/#219 green (106/106 unit, 13 files),
authenticated Supabase E2E executed and passing after repo secrets were
configured (ORB-008 closed), migrations 9+10+11 applied once each to
orbis-dev (checksums below, not reapplied), live acceptance **43/43**
(run `mxt9xwsj`, genuine JWTs), supplier RLS + staff lifecycle verified
live, mixed tax-inclusive/exclusive verified, ORB-008..013 closed except
Money 007b preview banner (Vercel free deployment quota; POS/One banners
visually verified, Money verified on 007a preview). Playwright demo suite
green in CI; exact counts are in the CI runs (auth job green; one push run
had a flaky auth navigation timeout, PR run green — recorded, not hidden).

Migration checksums (SHA-256, recorded versions; do not reapply):
- 9 `20261218000300_orb_008_013.sql`
  `287a3cd094ff22d2b737c96ff314baaaa33cd85bd8cdd4019652ca21113267cc`
- 10 `20261218000400_directive_007b.sql`
  `09da6536aad56e283f355f9189e7fb7fb120cb9c37405a0fbae36fe47d4c10e2`
- 11 `20261218000500_recurring_concurrent_replay.sql`
  `bd40dca995edd6bb2c423eb8c01e161c78d8bcac524d52d14a15615e2954a0a6`

## Stage A implemented

**Inventory foundation** (`packages/business/src/inventory.ts`, migration
12 `20261219000100_directive_007b2_stage_a.sql`, 1151 lines, SHA-256
`de5a76649386237cb3f30f87d6c4d0791ffe8f2bb6057ab9e81ba0978b608ed8`):
items (ingredient/finished_good/packaging/consumable), base units g/ml/pcs,
integer milli-base-units, item-specific exact rational conversions
(incompatible dimensions rejected without explicit conversion; fractional
pieces only when configured), opening stock, append-only stock movements,
reorder/par levels, reason-based adjustments, physical-count variance,
value-only adjustments (purchase-price variance), low-stock + valuation +
reconciliation (movements = truth; materialised qty/value verified).
Negative inventory rejected everywhere. `pos_products.stock_quantity`
remains the single authoritative checkout counter until Stage B
switch-over; Stage A RPCs never touch it (no dual counters).

**Procurement & payables**: purchase orders (gapless PO-000001 per
workspace, draft→sent→partially_received→received→closed/cancelled,
commitment only — no stock/payable/ledger), partial receipts, direct
purchases with reason, supplier invoice refs, purchase discounts and
attributable delivery charges allocated largest-remainder exact to paise,
supplier payments with FIFO/explicit allocation, outstanding balances,
ageing buckets by due date (terms snapshotted on receipt), supplier
returns at original receipt cost, receipt reversal at original cost
(blocked if it would drive stock/value negative), controlled payment
reversal (reversing ledger entry + de-allocation), advances only with
explicit owner approval. Over-receipt blocked without override reason;
overpayment blocked without owner-approved advance. Purchase tax:
configurable `included_in_cost` (default) / `excluded_from_cost`;
payable always includes tax billed; **GST input-credit not claimed**.

**Posting model (no double-count)**: receipt capitalises inventory +
payable (no expense, no cash); supplier payment posts one
`supplier_payment` ledger entry (external cash outflow counted exactly
once in Orbis One consolidated flows; excluded from operating-expense
categories); COGS/wastage profit legs arrive with Stage B consumption.
Domain + SQL parity; POS Inventory tab (demo + Supabase) for items,
direct receipt, valuation/low-stock, pay-in-full; cashier has no nav,
no RLS access, RPC denial.

**Weighted-average costing**: perpetual, recalculated on receipt only;
exact integer/rational arithmetic, half-up at posting, final consumption
removes residual value (zero qty ⇒ zero value, enforced by check
constraint + movement guard); free/zero-value lines require a reason;
freight allocated proportionally with deterministic remainder.

**Security**: RLS deny-by-default, owner/admin/manager only (cashier zero
rows), composite workspace FKs, RPC-only writes for
movements/receipts/payments/returns, idempotency keys + payload hashes,
deterministic item lock ordering in receipts, audit records for every
privileged action, archived-workspace write rejection.

## Fixture results (actual)

- **Fixture 1 (Stage A legs)** domain + SQL: 20 L @ ₹65 → stock 20,000 ml /
  ₹1,300, payable ₹1,300, due +15d terms snapshot; pay ₹1,300 →
  outstanding 0, operating expense 0, external outflow once; consume
  1,500 ml at WAC = ₹97.50; 500 ml = ₹32.50; remaining 18 L / ₹1,170.
  (Sale/recipe/wastage-record legs are Stage B; WAC values proven here.)
- **Fixture 2** domain + SQL: 10 L@₹60 + 10 L@₹70 → avg ₹65; consume 5 L →
  15 L / ₹975; +5 L@₹80 → 20 L / ₹1,375, avg ₹68.75. Exact.
- PO partial receipt + over-receipt block, cashier denial, advance gate,
  negative-stock denial, reconciliation balanced: SQL local PASS.
- Discount+delivery allocation exact; FIFO allocation; ageing/advance;
  payment reversal; receipt-reversal negative guard; count variance;
  residual-value final consumption: domain PASS.

## Actual test results (2026-12-19, local)

- Unit: **115/115** (106 prior + 9 new Stage A), 14 files.
- Typecheck/lint/build: pass, all three apps. E2E typecheck pass;
  1 new Playwright POS inventory spec added, **not executed locally**
  (sandbox browser blocked) — CI must confirm.
- Embedded Postgres (`supabase/tests/directive-007b2-stage-a-local.mjs`):
  all 12 migrations apply in order; Fixture 1/2, PO, denials,
  reconciliation, audit — **ALL PASS**. Caveat: PGlite superuser, RLS
  enforcement proven live, not here; RPC role checks exercised.
- Live acceptance: Stage A check added to `acceptance-live.mjs`
  (expect 44 checks). **Not run live** — migration 12 not yet applied to
  orbis-dev. Apply once (line-count verified, stop on error), then run.
- Dependency audit: local `npm audit` registry-blocked (not a pass);
  CI audit gate is authority. No dependency changes in Stage A.

## Remaining / blocked (parent + Suhail/PM)

1. Upload `feature/007b2-inventory`; PR (target
   `feature/007b-business-operations`); CI green incl. Playwright + audit.
2. Apply migration 12 to orbis-dev once; run live acceptance (44 checks)
   with genuine JWTs (supplier/inventory RLS, cashier/outsider isolation).
3. Money 007b preview banner after Vercel quota resets (Phase 0 carry-over).
4. PM review of this report before Stage B (recipes, consumption,
   wastage, profitability). Offline decisions recorded design-only;
   no offline writes implemented.

## Known limitations (Stage A)

- No checkout consumption/recipes/wastage/profitability yet (Stage B/C);
  `consumeAtWac`/`consume_inventory_at_wac` is the costing primitive only.
- Receipt reversal after partial consumption at a lower average is
  rejected (negative-value guard) rather than variance-posted; explicit
  value adjustment is the documented correction path.
- Supplier-return partial value uses floor allocation (full-line exact);
  cumulative-return exactness refinement noted for Stage B.
- Ageing/valuation UI is summary-level; full reports are Stage C.
- Demo-mode inventory state is local and user-editable, as elsewhere.
