# Directive 007B.2 — Stage B Verification Report (2026-12-19)

Branch: `feature/007b2-inventory`, stacked on Stage A (PR #5, remote head
`fff52f8`, local `44a6540` at Stage B start). Stage B is implemented
**locally and uncommitted** at the time of this report: domain + SQL first,
then POS UI, live-acceptance check, Playwright spec and these docs.
No merge, no production deployment, no real data, no paid services,
Zylocart untouched. **Migration 13 is NOT yet applied to orbis-dev** and
live acceptance has NOT yet run at 45 checks — both are the immediate
next steps for the parent/Suhail, in that order.

Phase 0 (Stage A close-out) evidence is recorded in
`DIRECTIVE_007B2_STAGE_A_VERIFICATION.md`: PR #5, CI green
(build/e2e/e2e-auth; Vercel rate-limited), migration 12 applied once
(md5 `8e5662cd15109b62d3b15cd8e14ca9b4`), live acceptance 44/44
(run `mxtdgy95`), unit 115/115 then, ORB-019 pending.

## What Stage B implements

**Recipes / bill of materials** (`packages/business/src/recipes.ts`,
migration 13 tables `pos_recipes`/`pos_recipe_lines`): versioned recipes
per product, draft → active → superseded/archived, immutable once active,
yield in milli product-units, exact-division consumption quantities.
Activation supersedes the prior active version and switches the product
to `costing_mode = 'recipe'`; activation is blocked while legacy tracked
stock remains (cutover first). Theoretical cost at current WAC and
estimated margin at list price are computed in domain and shown
manager-only in the POS Inventory tab.

**Checkout consumption + COGS snapshots** (domain `checkout` +
`planConsumption`; SQL `pos_checkout` replaced): costing modes
`direct` (linked finished-good item), `recipe` (active recipe
ingredients), `untracked` (no consumption, COGS 0, excluded from costed
coverage), and legacy `costing_mode IS NULL` (pre-cutover
`stock_quantity` counter, unchanged behaviour). Demand is aggregated
across the whole cart before anything posts, so shared-ingredient
oversell rejects atomically; negative inventory is rejected. COGS is
snapshotted per order item (`pos_sale_consumption`, manager+ RLS;
domain `OrderItemSnapshot.cogsPaise`/`consumptionLines`). Checkout return
payloads, invoice snapshots, invoice print/PDF and credit-note documents
carry **no cost data** (verified by inspection: PDF/invoice renderers use
explicit price/tax/total fields only). Cashiers can sell recipe/direct
products but see no recipes, costs, margins or consumption rows (no nav,
no Products costing column, RLS zero rows, RPC denial).

**Refunds**: direct-goods resellable restock restores inventory at the
cumulative exact share of snapshot COGS (`refund_restock` movement);
non-restock and recipe refunds restore no ingredients and COGS stands.
SQL rejects restocking a prepared (recipe) item outright; the domain
records the restocked quantity with `cogsRestoredPaise = 0` and no
movement (documented divergence, same stock outcome).

**Wastage** (`postWastage`/`wastageReport`; SQL `pos_wastage_post`):
manager+, reason required, valued at WAC, reported separately from sales
COGS, reversible in domain (`reverseStockMovement`, wastage/adjustment
only). Kind vocabularies differ by layer — domain
`spoilage|expired|damaged|preparation_loss|spillage`, SQL
`spoilage|damage|expired|staff_meal|comp|other`; the POS UI maps
`damaged → damage` and `preparation_loss|spillage → other` for Supabase
mode. Unifying the vocabulary is a Stage C cleanup candidate.

**Stock counts** (`startStockCount`/`approveStockCount`; SQL
`pos_stock_count_start`/`pos_stock_count_approve`): variance is counted
minus **current** on-hand at approval, so intervening sales/receipts are
not double-counted as shrinkage; surplus into zero stock is flagged
uncosted (SQL) / needs an explicit added value (domain). SQL counts are
multi-line documents; domain sessions are per item; the UI creates
single-line counts in both modes.

**ORB-018 legacy cutover** (`migrateProductStockToInventory`; SQL
`pos_migrate_product_stock`): exactly once per product. Tracked products
become direct finished-good items with an opening movement at value 0
flagged `uncosted` (legacy cost basis unknown — margins stay honest until
valued receipts arrive); untracked become `untracked`; recipe products
are skipped. Product ids and order history are preserved. Domain also
migrates archived tracked products (marked archived); SQL currently
skips archived products entirely, leaving them legacy — noted divergence.
POS UI: "Migrate product stock to inventory" with confirm text and a
result summary, both modes.

**ORB-014 / ORB-015 / ORB-016 corrections**: supplier returns use
cumulative exact allocation on both legs (payable + inventory), capped at
received quantity, exact at full return; receipt reversal after partial
consumption is blocked by default and available as an explicit
controlled correction recording `variance_paise` (never invented
inventory value); duplicate receipt/payment/adjustment/return/wastage/
count/cutover replays post nothing twice (idempotency keys + payload
hashes; SQL advisory locks per key).

**ORB-017 procurement UI coverage** (POS Inventory tab, demo + Supabase):
PO create (supplier + item + qty + unit + price, send immediately or
draft, send-draft action), receive against PO (first open line; entering
less than ordered is a partial receipt), direct receipt (existing),
supplier return form (optional linked receipt), supplier ageing buckets
per supplier with advance/credit display and pay-in-full, advances note
(overpayment needs explicit owner approval; pay-in-full never overpays).
Ageing in Supabase mode is derived from loaded
receipts/payments/allocations/returns; the outstanding RPC remains
authoritative for payment.

**POS UI** (`apps/pos/src/components/App.tsx`,
`apps/pos/src/lib/supabase-data.ts`, demo seed): Inventory tab renamed
Stage A → Stage B; Recipes section (list with product/version/status,
theoretical cost + estimated margin, ingredient availability, create
draft with dynamic ingredient lines, activate, archive); wastage form +
all-time report; stock-count form; cutover button; procurement section
above; Products costing-mode badge + inventory-link status (hidden from
cashiers). Supabase load now fetches recipes/lines, stock movements,
purchase orders/items, goods-receipt items, payment allocations, supplier
returns and stock counts (all manager+ RLS; pre-migration databases
tolerated as empty), and maps product `costing_mode`/`inventory_item_id`
and item `uncosted`. Demo seed adds Fixture-A ingredients (opening stock,
no payable) and an active Cappuccino recipe; tracked products stay
legacy so cutover remains demo-able. Recipe **archive is demo-only**:
migration 13 has no archive RPC and no update policy on `pos_recipes`;
Supabase mode shows a clear error and superseding via a new version is
the workaround.

## ORB-014 … ORB-019 status

| Item | Status |
|---|---|
| ORB-014 cumulative exact supplier returns | Implemented domain + SQL; unit + embedded-PG verified; live pending migration 13 |
| ORB-015 receipt-reversal controlled correction/variance | Implemented domain + SQL; unit + embedded-PG verified; live pending |
| ORB-016 idempotent replay / concurrency | Implemented; unit replay tests pass; live check adds parallel same-key supplier payment + parallel direct checkout (pending live run) |
| ORB-017 procurement UI coverage | Implemented (PO create/send, receive-against-PO incl. partial, supplier return, ageing, advances note); browser e2e not yet executed |
| ORB-018 legacy stock cutover | Implemented domain + SQL + UI; exactly-once unit/embedded verified; live check exercises it (pending live run) |
| ORB-019 | **Pending** (unchanged from Stage A report) |

## Fixture results by layer (actual)

- **Unit** (`directive-007b2-stage-b.test.ts`, 14 new tests; suite
  **129/129**, 15 files): Fixture A cappuccino exact COGS 28,450 paise for
  10 (milk 18,500 ml remaining), theoretical cost 2,845/unit, margin
  9,155 paise / 7,629 bps at ₹120, cashier checkout + replay without
  double consumption; Fixture B shared-ingredient aggregate oversell
  rejects atomically; shared-demand cost allocation exact
  largest-remainder; Fixture D recipe versioning keeps sold snapshot,
  active immutable; recipe validation / exact-yield / no-active-recipe /
  theoretical extrapolation; Fixture E wastage at WAC (500 ml = 3,250
  paise), no ledger transaction, report separate, reversal nets;
  Fixture F direct refund restock restores COGS cumulatively,
  non-restock and recipe refunds do not; credit-note reversal inventory
  modes; Fixture G / ORB-018 cutover exactly once incl. archived +
  untracked + recipe; ORB-014, ORB-015, ORB-016 as above; free/100%-
  discount product still consumes; legacy + untracked snapshots; stock
  count variance vs approval-time on-hand.
- **Embedded Postgres** (`supabase/tests/directive-007b2-stage-b-local.mjs`,
  as reported by the Stage B domain/SQL implementation): all 13
  migrations apply in order; legacy behaviour, cutover exactly-once,
  recipe versioning, cappuccino fixture (milk 18,500 ml, snapshot COGS
  exact, invoice snapshot has no COGS), oversell atomicity, recipe
  refund, wastage, stock count, direct COGS + cumulative restock —
  **ALL PASS**. Caveat as before: PGlite superuser, so RLS enforcement
  is proven live, not here; RPC role checks are exercised.
- **Live acceptance**: one new check added —
  "Directive 007B.2 Stage B recipes/consumption/wastage/refund COGS"
  (45th) — Fixture A via manager receipts + recipe draft/activate RPCs,
  cashier checkout ×10, COGS 28,450, milk 18,500,000 milli, cashier
  zero rows on `pos_recipes`/`pos_sale_consumption`, wastage 500 ml =
  3,250 with replay, atomic oversell (order count unchanged), ORB-018
  cutover of a 5-unit legacy product + two parallel direct checkouts
  (exactly one succeeds), recipe restock denied + consumed partial
  refund leaving ingredients unchanged, ORB-016 parallel same-key
  supplier payment posting once. `node --check` passes. **Not run live**:
  migration 13 must be applied to orbis-dev first; until then this check
  fails on missing RPCs/tables by design.
- **Browser e2e**: one new Playwright POS spec (seeded recipe cost/margin
  visible, draft create + activate, wastage ₹32.50 + report, cutover,
  Products direct badge, cashier nav/costing-column hidden) plus the
  Stage A spec retitled to Stage B. E2E typecheck passes; **not executed
  locally** (sandbox browser) — CI must confirm.

## Migration 13

`supabase/migrations/20261219000200_directive_007b2_stage_b.sql` —
1,608 lines, SHA-256
`097d8a575150e1bc8a734cf6ea6a85193c77c9749d62def630a53dc277e4efaa`.
Fix-forward only, apply after migration 12, once, line-count verified,
stop on error. Adds product costing columns, `inventory_items.uncosted`,
`goods_receipts.variance_paise`, wastage/refund-restock movement types,
`pos_recipes`, `pos_recipe_lines`, `pos_sale_consumption`,
`pos_stock_counts` (all RLS manager+, RPC-only writes), recipe/wastage/
count/cutover RPCs, and replaces `post_supplier_return`,
`reverse_goods_receipt`, `pos_checkout`, `pos_refund_partial`.

## Security

RLS deny-by-default; recipes, recipe lines, sale consumption, stock
counts, movements, procurement and payables are owner/admin/manager only
(cashier zero rows, verified in the pending live check); composite
workspace FKs; RPC-only writes with manager assertion, idempotency keys +
payload hashes and deterministic lock ordering; audit records for recipe
draft/activate, wastage, counts, cutover and procurement actions;
archived-workspace write rejection. COGS never enters checkout returns,
invoice/credit-note snapshots, print or PDF. **Margin/cost visibility is
currently manager+** (owner/admin/manager) in both UI and RLS — if the PM
wants margins restricted to owner/admin, that is a deliberate follow-up
decision, not yet taken. GST/input-credit and statutory accounting are
not claimed; purchase-tax treatment remains configuration.

## Known limitations / pending

1. Migration 13 not applied to orbis-dev; live acceptance 45 not run.
2. Browser e2e (new Stage B spec) not executed locally; CI confirmation
   pending. Screenshots pending Vercel preview quota.
3. Money 007b preview banner still pending (Vercel quota carry-over).
4. Recipe archive demo-only (no SQL RPC); wastage kind vocabulary
   differs domain vs SQL (UI maps); recipe-restock and archived-cutover
   divergences noted above.
5. Manager+ can see costs/margins (see Security).
6. Compact UI forms: PO create/receive and recipe lines are single-PO-line
   / manual-entry by design; full multi-line procurement and profitability
   reporting are Stage C. Ageing report is summary-level, no export yet.
7. Demo-mode state is local and user-editable, as elsewhere; demo seed
   recipe consumes seeded ingredients on Cappuccino sales.
8. ORB-019 pending. No merge/production without Suhail + PM approval.

## Stage C design proposal (outline only — not implemented)

Profitability reporting on top of Stage B snapshots: gross margin by
product/period from `pos_sale_consumption` (revenue excl. tax − COGS,
with uncosted-coverage % shown, never silently exact), wastage % of
consumption by kind/item, inventory valuation + turnover + low-stock/
par reorder suggestions, supplier ageing/outstanding export, and Orbis
One consolidated P&L integration (COGS + wastage as cost legs, supplier
payments remaining balance-sheet only). Plus the cleanup items above:
recipe-archive RPC, unified wastage kinds, margin-permission decision,
multi-line PO/receipt UI. Requires PM approval of definitions
(margin basis, period/business-date rules, uncosted handling) before
implementation.

## Integration strategy (PR #1–#5)

Stacked PRs merge bottom-up only, each with Suhail + PM approval, CI
green (build/e2e/e2e-auth/audit) and migrations applied to orbis-dev in
numeric order exactly once (12 done, 13 next) with live acceptance
re-run after each: PR #1 `audit-fixes-full` → `main` remains the base and
unmerged (merging redeploys the three demo-mode Vercel productions; it
does not apply migrations); Directives 006/007A/007B.1/007B.2 branches
stack above it in order, PR #5 being Stage A. Stage B lands on
`feature/007b2-inventory` above PR #5 (same branch, new commits) after
migration 13 + live 45/45 + CI e2e pass. No production deployment, paid
services or real data at any step; public demos stay demo-mode until a
separate production decision.
