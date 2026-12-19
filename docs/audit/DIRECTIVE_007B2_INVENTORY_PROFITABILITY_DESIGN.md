# ORBIS POS — Inventory & Profitability Design (Directive 007B.2)

**Date:** 18 December 2026 · **Status:** design only — no implementation,
no migration, no production enablement
**Branch context:** `feature/007b-business-operations`
**Scope:** purchase orders, goods receipt, supplier payments/payables,
ingredients, units/conversions, recipe versions, automatic consumption,
weighted-average costing, COGS, wastage, gross margin, low stock,
historical snapshots, refund/correction handling, posting examples that
avoid double-counting, database relationships, effort, PM decisions.

> This document designs the inventory/profitability layer deferred in
> `DIRECTIVE_007_GAP_ANALYSIS.md` 3.14 ("recipes/ingredients/COGS …
> explicitly deferred; inventory basic count; no fake profit"). It does not
> authorise building, merging, deploying, or claiming profit, GST, or
> accounting compliance. Until this layer exists and is verified, reports
> must keep saying "sales (net of tax) minus recorded expenses — before
> cost of goods", never "profit" (`docs/DATABASE_SCHEMA.md`).

---

## 1. Grounding — what exists today

Briefly, so the design extends proven mechanisms:

- **Products carry a simple counter.** `pos_products` (`20261215000300`):
  `price_paise`, `tax_rate_basis_points`, `stock_quantity int` (NULL =
  untracked; otherwise `pos_checkout` decrements atomically under row lock
  and rejects overselling), `is_available`, `archived_at`, SKU unique per
  workspace. Comment in schema: "Simple counter only: no
  recipes/ingredients/COGS (later phase)." Quantities are integers only.
- **Checkout snapshots history.** `pos_orders` + `pos_order_items` store
  name/unit-price/tax/discount-allocated/line totals; `pos_invoices.snapshot`
  is immutable; one `sale` ledger transaction + entry posts the total to the
  settlement account. Tax is tax-exclusive, per-line round-half-up;
  discount allocated by largest remainder. Money is integer paise, rates are
  basis points, balances are derived from `entries`, corrections are
  reversals (ADR-004), writes are RPC-only under RLS with composite
  `(id, workspace_id)` FKs.
- **Refunds are snapshot-based** (Directive 006): `pos_refunds` /
  `pos_refund_items` / `credit_notes`, cumulative round-half-up allocation,
  default **no restock**, resellable-only restock via inventory adjustment.
  `adjust_pos_inventory` (manager+, reason + idempotency key, audit record)
  is the existing atomic stock-correction RPC; demo domain mirrors it with
  `InventoryAdjustment {deltaQty, resultingQty, reason, actorId,
  idempotencyKey}`.
- **Expenses are cash-basis records.** `pos_expenses` + `post_pos_expense`
  post a `business_expense` ledger entry (negative) to a payment account on
  `expense_date`, with free-text `vendor`, `category_label`, `payment_method`.
  There is no supplier table in Supabase mode (demo-only `Supplier {id,
  workspaceId, name, phone, archivedAt}`; `DIRECTIVE_007B_DESIGN.md` §2
  proposes `pos_suppliers` as 007B work). **This is the double-count trap:**
  today, buying milk is an expense when paid. Once purchases capitalise into
  inventory and COGS expenses them again on sale, the same rupees must not
  hit profit twice (§10).
- **Ledger types today:** `opening, income, expense, transfer, refund,
  reversal, sale, business_expense, debt_payment, sale_refund,
  owner_draw_out/in, owner_contribution_out/in`. There are no inventory-asset,
  payable, COGS, or wastage account concepts; `financial_accounts` are
  cash/bank/wallet/savings/credit-card with signed derived balances.
  Consolidated One reporting eliminates owner transfers and counts external
  flows — inventory movements must not masquerade as external cash flows.
- **Roles:** business owner/admin/manager/cashier; catalogue writes
  manager+, checkout incl. cashier (discount-capped), refunds/expenses/
  inventory adjust manager+, expenses/audit invisible to cashier.

Design consequence: add an **inventory subledger** (items, movements,
cost layers-by-average) beside the cash ledger, linked by explicit posting
rules, rather than overloading `pos_products.stock_quantity`,
`pos_expenses`, or `transactions` until none of them mean anything precise.

## 2. Goals, non-goals, principles

**Goals:** know what stock exists (finished goods + ingredients), what it
cost, what each sale consumed, and therefore defensible **gross margin**
(net sales − COGS) per product/day/period; manage suppliers through
PO → receipt → payable → payment without double-counting; surface low stock
and wastage; keep every historical number reproducible after prices,
recipes, and costs change.

**Non-goals (v1):** full double-entry accounting / balance sheet / P&L
statutory reporting; GST input-credit, HSN, e-invoice, or tax-return logic
(GST verification remains P0-separate, gap 3.16); multi-branch/warehouse
transfers; batch/expiry/FEFO lot tracking (see §15 decision — perishables
may force a v1.1); manufacturing beyond recipe consumption (no prep batches
in v1 unless PM scopes them); supplier portal/EDI; payment processing
(payments are *recorded*, never moved/verified, as everywhere in ORBIS);
multi-currency (INR paise only); offline inventory writes (offline POS
design covers checkout capture only — consumption posts at sync, §8.4).

**Principles:**

1. **Movements are the truth; quantities and values are derived.**
   Append-only stock movements with signed quantity + value; on-hand and
   inventory value reconcile to their sum. Corrections are reversing
   movements, never edits/deletes — mirroring ledger ADR-004.
2. **One economic event, one profit impact.** Purchase ≠ expense; receipt
   capitalises, sale expenses via COGS, wastage expenses separately,
   payment settles a payable. §10 is normative.
3. **Snapshot at posting.** Sale lines snapshot recipe version, ingredient
   quantities, unit costs, and COGS; receipts snapshot PO prices; historical
   margin never restates when master data changes.
4. **Exact integer arithmetic.** Money paise (`bigint`), quantities in
   integer milli-units of a base unit (§5), unit costs as rational
   paise-per-base-unit carried to sufficient precision with defined rounding
   (§7). No floats for money or cost.
5. **Server-authoritative, RPC-only writes, RLS + composite FKs,**
   idempotency keys + payload hashes, audit records — same contract as
   checkout/refunds/adjustments.
6. **No fake profit.** Margin UI shows its inputs and coverage (e.g. "% of
   sales with recipe costing"); uncosted sales are labelled, not assumed
   zero-cost.

## 3. Domain model overview

```text
pos_suppliers ──< purchase_orders ──< purchase_order_items >── inventory_items
                      │                                            │  ▲
                      └──< goods_receipts ──< goods_receipt_items ─┘  │
supplier_payments >── supplier_payables (derived)                     │
                                                                      │
pos_products ──< recipe_versions ──< recipe_lines >───────────────────┘
     │                                                                │
     └── pos_order_items ──< sale_consumptions >── stock_movements ───┘
wastage_records ──────────────────────────────────> stock_movements
stock_counts (physical count) ────────────────────> stock_movements
```

Two kinds of sellable/stock relationship must coexist:

- **Direct-stock product:** the product itself is stocked (e.g. bottled
  drink, packaged snack). Sale consumes 1 unit of its linked inventory item.
  This subsumes today's `stock_quantity` counter.
- **Recipe product:** the product is made to order (e.g. cappuccino). Sale
  consumes ingredient quantities per the active recipe version; the finished
  product itself holds no stock.
- **Untracked product:** no item, no recipe (e.g. service charge). Sale
  posts revenue with COGS = unknown/uncosted, flagged in margin coverage —
  never silently zero.

A product has exactly one costing mode at a time (`direct` / `recipe` /
`untracked`); changing mode is a manager action effective for future sales,
with history preserved by snapshots. Hybrids (recipe + stocked finished
units, e.g. pre-made sandwiches) are deferred (§15).

## 4. Suppliers, purchase orders, goods receipt

### 4.1 Suppliers

Adopt/extend the 007B §2 proposal: `pos_suppliers (id, workspace_id, name,
phone, email, address, tax_identifier [owner-supplied only, never invented],
payment_terms_days, notes, archived_at, …)`, member read, manager+ write,
archival not deletion. Demo `Supplier` migrates to this shape. Supplier
identity is required on POs/receipts/payables; free-text `pos_expenses.vendor`
remains only for non-inventory expenses (§10.4).

### 4.2 Purchase orders

`purchase_orders (id, workspace_id, supplier_id, po_number [server sequence,
e.g. PO-000001, gapless per workspace like invoices], status, ordered_on,
expected_on, notes, created_by, idempotency_key, payload_hash, …)` with
`purchase_order_items (po_id, inventory_item_id, description_snapshot,
ordered_qty_milli, purchase_unit, unit_price_paise_per_purchase_unit,
tax_rate_basis_points, line_total_paise)`.

- Lifecycle: `draft → sent/approved → partially_received → received →
  closed`, plus `cancelled` (only before any receipt; after receipt, close
  with short-close reason). Drafts are editable by manager+; once sent,
  lines are frozen — changes via cancel-and-reissue or an amendment record,
  never silent edit of what the supplier was asked for.
- A PO is a **commitment, not a posting**: no stock, no payable, no ledger
  entry, no profit impact. Open-PO value is reported as commitment only.
- Prices on the PO are expected prices. They do not set inventory cost;
  receipt does (§4.3). Tax on purchases is recorded as stated on the
  supplier bill; whether recoverable input tax is excluded from inventory
  cost is a PM/accountant decision (§15) — v1 default: **landed cost
  includes tax paid** unless GST design says otherwise, and UI must not
  claim input credit.
- Direct purchase without PO (small cash buys) must be possible or staff
  will bypass the system: a receipt with `purchase_order_id = null` +
  reason ("market purchase") follows identical receipt/payable rules.

### 4.3 Goods receipt

`goods_receipts (id, workspace_id, supplier_id, purchase_order_id nullable,
supplier_invoice_ref [free text as printed on their bill], received_on
[business date], received_by, status posted/reversed, idempotency_key, …)`
with `goods_receipt_items (receipt_id, po_item_id nullable,
inventory_item_id, received_qty_milli [base units, converted §5],
purchase_qty + purchase_unit as delivered, unit_cost_paise_per_purchase_unit
as billed, line_cost_paise, …)`.

Posting a receipt, atomically via RPC (`post_goods_receipt`), manager+:

1. Validate supplier/items belong to workspace, quantities > 0, PO (if any)
   is open and supplier matches; over-receipt beyond ordered qty requires
   explicit manager override flag + reason (tolerance % is a PM decision).
2. For each line: convert to base units, compute line cost, update the
   item's weighted-average cost (§7), insert `stock_movements`
   (`type=receipt`, +qty, +value).
3. Create/increase **supplier payable** for the receipt total (§6) — or, if
   paid immediately, record payable + payment together so the audit trail
   still shows both legs (§10).
4. Update PO received quantities/status; write audit record.
5. No cash-ledger entry and no expense at receipt (§10). Inventory asset
   value rises; payable rises; profit unchanged.

Receipt reversal (wrong supplier/qty/price): reversing receipt + movements
at the **original receipt cost** (not current average), payable adjusted if
unpaid; if already paid, creates supplier credit/advance to be applied or
refunded — never edits the original. If stock has already been consumed
below the reversal quantity, reversal still posts and may drive on-hand
negative — flagged for count/correction (§9.3), not blocked silently.
Partial returns to supplier (damaged goods) are a distinct
`supplier_return` movement + payable reduction/credit, not a receipt edit.

## 5. Inventory items, units, and conversions

`inventory_items (id, workspace_id, name, sku nullable, kind
[ingredient / finished_good / packaging / consumable], base_unit,
reorder_level_milli nullable, par_level_milli nullable, is_perishable,
archived_at, …)` plus derived/current fields maintained transactionally:
`on_hand_milli`, `avg_cost` (§7), `inventory_value_paise` (derived/
reconciled, §7.3). Direct-stock products link 1:1 to a `finished_good`
item; ingredients need not be sellable products.

**Units.** Each item has one **base unit** in which stock, recipes, and
costing are kept: `g`, `ml`, `pcs` (extensible list: `kg`/`l` are purchase
units, not base, to keep integers fine-grained). Quantities are integer
**milli-base-units** (`qty_milli`: 1 g = 1000, 0.5 pcs = 500 where fractional
pieces are meaningful). Purchase/recipe units convert by exact rational
factors stored per item:

`inventory_item_units (item_id, unit_label [kg, l, dozen, crate-24, bag-5kg…],
numerator, denominator)` meaning `1 purchase_unit = numerator/denominator
base_units` (e.g. 1 kg = 1000 g; 1 crate = 24 pcs; 1 bag = 5000 g).
Conversion must be exact in milli-units or the RPC rejects with a clear
error — no silent rounding of quantities. Yield/prep loss (e.g. trimming)
is modelled in recipe quantity or wastage, not hidden in conversion factors.

**Cost precision.** Unit cost is stored as paise per base unit scaled by
10^6 (`avg_cost_micro_paise_per_base`) or equivalently as exact
`(value_paise, qty_milli)` pair from which cost derives (§7). Line costs
round half-up to paise once, at posting, with the rounding residual staying
in inventory value (§7.3) so value always reconciles.

## 6. Supplier payments and payables

Payables are **derived**, like account balances: `payable(supplier) =
Σ receipts + Σ debit adjustments − Σ payments − Σ returns/credits`, with a
materialised per-receipt allocation for ageing:

- `supplier_payments (id, workspace_id, supplier_id, paid_on,
  amount_paise > 0, payment_method [cash/upi/card/bank], account_id
  [financial_accounts], reference_note, created_by, idempotency_key, …)`
  posted via RPC: cash-ledger entry **−amount** on the payment account
  (type proposal §10.3), payable reduced. Overpayment beyond outstanding
  creates an **advance** (negative payable) explicitly shown, not rejected
  outright — advances are normal with suppliers — but capped/flagged per PM
  policy.
- Allocation: FIFO to oldest open receipts by default, manager may allocate
  to specific receipts; allocations stored (`supplier_payment_allocations`)
  so ageing (current / 1–30 / 31–60 / 60+ days by `received_on` + terms) and
  "which bill is unpaid" are answerable. Unallocated advance applies to the
  next receipt automatically only with manager confirmation.
- Payment reversal = reversing ledger entry + de-allocation; original
  retained. Bounced/failed recorded payments follow the same reversal path
  with reason. Recording never moves money (no gateway/bank integration).
- Cashier: no access to suppliers/POs/receipts/payables/payments or costs
  (extends today's expenses/audit invisibility). Manager+ operate;
  owner/admin see all. Cost/margin visibility by role is a PM decision
  (§15) — default: manager+ see COGS/margin, cashier sees neither costs nor
  supplier prices.

## 7. Weighted-average costing (WAC)

### 7.1 Method

Perpetual weighted average per inventory item, recalculated **only on
receipt** (and receipt reversal/return adjustments), never on sale:

```text
before: qty Q0 (milli), value V0 (paise), avg = V0 / Q0
receipt: qty Qr, cost Cr (paise, incl. allocated delivery charges §7.2)
after:  Q1 = Q0 + Qr,  V1 = V0 + Cr,  avg1 = V1 / Q1
sale/wastage of qty q: cost = round_half_up(avg × q);  Q -= q;  V -= cost
```

Worked example: 10 kg milk @ ₹60/kg (V=₹600) then 10 kg @ ₹70/kg (V=₹1,300,
avg ₹65/kg). Cappuccino uses 150 ml → COGS milk = 0.150 × 6500p = 975p.
Next receipt at ₹80/kg re-averages only the remaining stock. Sales never
change the average; they consume at it.

Edge rules: receipt into zero/negative on-hand — average resets to receipt
cost for the positive portion, with negative-stock value handled per §9.3
and flagged; zero-cost receipts (free samples) require reason and dilute
average (that is correct WAC) but are reportable; cost corrections after
consumption post a value-only adjustment movement (§12), never restate past
COGS.

### 7.2 Landed cost

Delivery/freight/handling charges on a receipt are allocated to lines
proportionally by line cost (largest remainder, exact to paise, same engine
as discount allocation) and included in inventory cost — or expensed
immediately if PM prefers; one policy, consistently applied, stated in UI.
Default proposal: capitalise delivery, expense unrelated charges. Supplier
discounts/rebates reduce receipt cost if on the bill; later rebates post as
value adjustment + payable/credit, not retroactive COGS restatement.

### 7.3 Value reconciliation invariant

For every item, at all times: `on_hand = Σ movement qty`,
`inventory_value = Σ movement value`, and `avg = value / on_hand` when
on-hand > 0. Materialised `on_hand_milli` / `value_paise` on the item row
are updated in the same transaction as movements (row lock, like checkout
stock) and verified by a reconciliation check in acceptance tests.
Rounding residuals remain in value, so consuming the last unit takes the
exact remaining value (final-unit rule, mirroring refund cumulative
rounding) — value reaches exactly zero when quantity does, never ±few paise
of dust.

## 8. Recipes, versions, and automatic consumption

### 8.1 Recipe model

`recipe_versions (id, workspace_id, product_id, version_no, status
[draft/active/superseded], effective_from, yield_qty_milli [usually 1
serving], notes, created_by, activated_by/at, …)` +
`recipe_lines (recipe_version_id, inventory_item_id, qty_milli_per_yield,
unit_snapshot, wastage_allowance_basis_points nullable)`.

- Exactly one active version per recipe product; activating a new version
  supersedes the old for future sales. Versions are immutable once active
  (edit = new draft version). Drafts don't affect sales or costing previews
  except a clearly-labelled "what-if" margin.
- Lines reference ingredients/packaging (cup, lid, sleeve are legitimate
  COGS lines). Sub-recipes (e.g. sauce used in multiple products) deferred;
  v1 flattens ingredients (§15).
- Theoretical recipe cost = Σ line qty × current avg cost; shown with
  snapshot time. It is an estimate until sale snapshots actuals.

### 8.2 Consumption at sale

Inside `pos_checkout` (extended RPC, same transaction as order/invoice/
ledger/stock today), for each order line by costing mode:

- `direct`: movement `sale_consumption` −qty of linked item at current avg;
  line COGS = movement value. Replaces today's counter decrement; oversell
  rule per §9.3.
- `recipe`: for each recipe line, required = line qty × sold qty (÷ yield);
  movement per ingredient; line COGS = Σ ingredient costs. Ingredient
  availability check per §9.3.
- `untracked`: no movement; COGS null/uncosted flag.

Snapshots written to `sale_consumptions (order_item_id, inventory_item_id,
recipe_version_id nullable, qty_milli, unit_cost_micro_paise, cost_paise,
movement_id)` and `pos_order_items.cogs_paise` (+ `costing_mode`,
`recipe_version_id`). If any required ingredient/item row lock or validation
fails, the whole checkout rolls back — no sale without its consumption, no
consumption without its sale. Duplicate cart lines aggregate before
consumption (ORB-002 parity). Discounts/tax do not affect COGS quantity;
free/comp items (100% discount) still consume and carry COGS — margin shows
the giveaway honestly.

### 8.3 What consumption is not

No consumption on held orders, provisional offline capture, PO, or receipt.
No theoretical-vs-actual variance engine in v1 beyond wastage/count
reporting (§9) — but movements carry `source_type/source_id` so variance
reporting can be built without schema change.

### 8.4 Offline interaction

Per `OFFLINE_POS_ARCHITECTURE.md`, consumption posts at sync inside
`pos_checkout`, at sync-time average cost and active recipe version — which
may differ from capture-time expectations. COGS is not shown on provisional
receipts, and margin reports attribute COGS to the posted business date
(§8.3 date policy there). Ingredient stock conflicts at sync follow the
same `needs_review` path as finished-stock conflicts; the sale is never
force-posted by skipping consumption.

## 9. Wastage, adjustments, counts, low stock, negative stock

### 9.1 Wastage

`wastage_records (id, workspace_id, item_id, qty_milli, reason_code
[expired/spoiled/damaged/prep_loss/spillage/other], note, recorded_by,
occurred_on, idempotency_key, movement_id, cost_paise snapshot)` via RPC,
manager+ (cashier may *report* pending wastage only if PM wants that
workflow; default manager records). Posts movement `wastage` −qty at current
avg; value hits profit as **wastage expense**, separate from COGS (§10), so
gross margin stays clean and wastage % of sales/purchases is visible.
Recipe `wastage_allowance` is planning info only; actual wastage is recorded
explicitly, never auto-posted per sale (that would double-count prep loss
already in recipe quantities).

### 9.2 Adjustments and physical counts

Generalise `adjust_pos_inventory` to inventory items: reason-mandatory,
idempotent, audited movement `adjustment` (±qty at current avg; value-only
adjustment for cost corrections, §12). Physical count flow:
`stock_counts` + lines (expected vs counted) → manager approves → variance
movements `count_variance` at current avg, profit impact shown separately
from COGS/wastage. Counts never overwrite on-hand directly. Count freeze
during trading is operational guidance; system records count timestamp and
movements since.

### 9.3 Negative stock policy

Today checkout rejects overselling tracked products. With ingredients, hard
rejection can stop the till because a receipt wasn't entered. PM decision
(§15); design supports per-workspace policy: `block` (current behaviour,
default for direct goods) vs `allow_negative_with_flag` (sale posts,
on-hand goes negative, dashboard/alert + count task created, COGS at last
avg). Negative on-hand value/average rules (§7.1) and a daily negative-stock
report are required if allowance is enabled. Silent negative stock with no
flag is not an option.

### 9.4 Low stock

Per item `reorder_level` / `par_level` (base units). Low-stock list =
on-hand ≤ reorder level (including negative), with days-of-cover estimate
from trailing consumption (labelled estimate), last supplier, last cost,
suggested order qty to par in purchase units (rounded up to whole purchase
units). Alerts are in-app list/dashboard badge in v1 (no push/email
promise). Direct products also surface low stock in catalogue as today
(gap 3.9). Reorder suggestions never auto-create POs without manager action;
one-click draft PO from low-stock list is a v1 convenience if effort allows.

## 10. Posting model — avoiding double-counting (normative)

### 10.1 The rule

Every rupee of ingredient/goods cost hits profit **exactly once**: as COGS
when sold, as wastage/count-variance when lost, or remains in inventory
asset value while on hand. Cash timing (payable/payment/advance) affects
cash and payables, never profit directly. Non-inventory operating expenses
(rent, wages, utilities) continue through `pos_expenses` as today.

### 10.2 Event-by-event postings

| Event | Stock qty/value | Payable | Cash ledger (`entries`) | Profit impact |
|---|---|---|---|---|
| PO sent | — | — | — | — (commitment only) |
| Goods receipt ₹10,000 on credit | +₹10,000 | +₹10,000 | — | — |
| Supplier payment ₹10,000 | — | −₹10,000 | −₹10,000 (payment account) | — |
| Sale: net sales ₹500, COGS ₹180 | −₹180 | — | +₹575 incl. tax as today* | +₹500 revenue, −₹180 COGS |
| Wastage ₹40 | −₹40 | — | — | −₹40 wastage |
| Count shortage ₹25 | −₹25 | — | — | −₹25 variance |
| Supplier return ₹300 (unpaid) | −₹300 at receipt cost | −₹300 | — | — |
| Rent paid ₹20,000 | — | — | −₹20,000 `business_expense` | −₹20,000 opex |

\* Sale ledger posting is unchanged from today (total incl. tax to
settlement account; tax is a liability, not revenue — reporting already
separates net sales/tax). COGS/wastage/variance are **subledger profit
postings**, not cash entries: they must not create `entries` against cash/
bank accounts or One consolidated external flows would double-count.
Whether they also post to non-cash ledger accounts (inventory/COGS accounts
in `financial_accounts`) is an architecture decision (§10.3/§15); v1
recommendation is subledger + reporting views, with a defined upgrade path.

### 10.3 Ledger integration options

- **A. Subledger only (recommended v1):** `stock_movements` carry value;
  reports compute COGS/wastage/margin from movements + order snapshots;
  `transactions/entries` remain cash/settlement truth. Supplier payment
  needs a cash entry type that is *not* `business_expense` (else opex
  double-counts): propose new type `supplier_payment` excluded from expense
  reports and One external-outflow double-count rules reviewed explicitly
  (cash did leave the business — One must count it once as external outflow,
  while POS profit must not count it as expense; these are different
  reports and both must be specified/tested).
- **B. Full accrual ledger:** add inventory-asset, accounts-payable, COGS,
  wastage accounts and balanced multi-entry postings. More correct
  accounting, much larger blast radius (balances, net worth, One
  consolidation, reversal rules). Defer until PM wants balance-sheet
  reporting; design movements so B can be layered without restating history.

### 10.4 Migration of today's expense habit

The dangerous transition: staff currently record "milk ₹600" in
`pos_expenses`. After go-live, inventory purchases must go through
receipt+payment; `pos_expenses` categories for inventory-like spend are
retired/renamed with UI guidance ("Buying stock? Use Goods Receipt"), and
reports for periods spanning cutover footnote the basis change. Historical
expenses are **not** restated into inventory/COGS. Opening stock at cutover
posts as `opening` movements at manager-entered cost with a corresponding
opening payable or owner-capital note per PM/accountant direction — never
as a fake purchase expense. Double-count acceptance test: buy → pay → sell
fixture must show cost once in margin and cash once in balances (§14).

### 10.5 Gross margin definitions

```text
net_sales      = taxable_paise (subtotal − discount), excl. tax, net of
                 refund net-sales reversals in refund period (ADR-003)
cogs           = Σ sale_consumptions cost − refund COGS reversals (§11)
gross_profit   = net_sales − cogs        (costed sales only; see coverage)
gross_margin_% = gross_profit / net_sales (undefined → "—" if net_sales 0)
coverage_%     = net_sales with costing / total net_sales
operating result (labelled, not "net profit" unless PM/accountant approve)
               = gross_profit − wastage − count variance − opex
                 (pos_expenses excl. supplier payments) 
```

Per-product margin uses order-item snapshots; per-day/period uses business
date of sale (COGS follows sale date, refund COGS follows refund date).
Tax collected never enters margin. Owner draws/contributions never enter
margin. Reports show coverage and uncosted sales alongside every margin
figure; margin over partial coverage must not be presented as whole-business
margin.

## 11. Refunds, returns, and corrections

- **Sale refund (Directive 006 flow, extended):** revenue/tax reversal as
  today. COGS reversal depends on goods: resellable units restocked
  (existing opt-in) reverse consumption at **original snapshot cost**
  (movement `refund_restock` +qty/+value; recipe products restock
  ingredients only if genuinely reusable — default no ingredient restock
  for prepared items, manager-confirmed per refund); non-restocked refunds
  (consumed/damaged/not returned) keep COGS in place — the business lost
  both revenue and goods, margin shows it. Partial refunds reverse COGS by
  cumulative allocation per line (same cumulative round-half-up discipline
  as money) so full refund reverses exact original COGS.
- **Credit-note reversal** (007A) reverses the refund's COGS/stock legs
  symmetrically, once, idempotently — mirroring its money legs.
- **Wrong receipt/PO/payment:** reversal documents (§4.3, §6), never edits.
  Cost-only errors (price typo discovered after consumption): value
  adjustment movement + payable adjustment; past COGS stands, future avg
  corrects; material errors disclosed in period notes, not restated.
- **Wrong recipe:** activate corrected version for future sales; past
  snapshots stand. If consumption was materially wrong, manager posts
  adjustment movements with reason referencing affected period.
- **Wrong wastage/count:** reversing movement with reason; original kept.
- All corrections: manager+, reason mandatory, idempotency key, audit
  record, business-date attribution = correction date (no backdating into
  reported periods without PM period-close design).

## 12. Historical snapshots and reporting

Snapshots that must survive master-data change: PO line description/price/
unit; receipt line cost/conversion; order-item name/price/tax/discount
(existing) + costing mode/recipe version/COGS; consumption qty/unit-cost;
wastage/count cost; supplier payment allocation. Archiving suppliers/items/
products/recipes never deletes history; FKs use composite workspace keys
and restrict deletion where history exists.

Reports (v1): inventory valuation (qty × avg = value, by item/kind);
stock movement ledger per item; COGS + gross margin by day/product/category
with coverage; wastage + variance by reason/period; purchases by
supplier/period; payables ageing + advances; low-stock/reorder list;
negative-stock exceptions; theoretical recipe cost vs selling price
(food-cost % per product). Every report states date basis, costing coverage,
and cutover basis (§10.4). CSV export with formula-injection escaping as
existing exports. Cashier role: none of the cost/supplier/margin reports.

## 13. Database relationships and RPC surface (design)

New tables (all `workspace_id`-scoped, RLS deny-by-default, composite FKs
`(id, workspace_id)`, archival over deletion, `created_by/at` + audit):

```text
pos_suppliers(id, workspace_id, …)                    unique(id, workspace_id)
inventory_items(id, workspace_id, base_unit, on_hand_milli, value_paise, …)
inventory_item_units(item_id, workspace_id, unit_label, num, den)
purchase_orders(id, workspace_id, supplier_id→pos_suppliers, po_number,
                status, idempotency_key, unique(workspace_id, po_number),
                unique(workspace_id, idempotency_key))
purchase_order_items(id, workspace_id, po_id, item_id, …)
goods_receipts(id, workspace_id, supplier_id, po_id nullable, status,
               idempotency_key unique per workspace)
goods_receipt_items(id, workspace_id, receipt_id, po_item_id nullable,
                    item_id, qty_milli, line_cost_paise, …)
supplier_payments(id, workspace_id, supplier_id, account_id, amount_paise,
                  ledger_transaction_id, idempotency_key)
supplier_payment_allocations(payment_id, receipt_id, amount_paise)
recipe_versions(id, workspace_id, product_id→pos_products, version_no,
                status, unique(workspace_id, product_id, version_no),
                partial unique: one active per product)
recipe_lines(id, workspace_id, recipe_version_id, item_id, qty_milli)
stock_movements(id, workspace_id, item_id, type [opening/receipt/
                sale_consumption/refund_restock/wastage/adjustment/
                count_variance/supplier_return/reversal], qty_milli signed,
                value_paise signed, unit_cost snapshot, source_type/id,
                business_date, actor_id, idempotency_key, reversal_of_id)
sale_consumptions(id, workspace_id, order_item_id, item_id,
                  recipe_version_id nullable, movement_id, qty_milli,
                  cost_paise)
wastage_records / stock_counts / stock_count_lines (→ movement links)
```

Changed tables: `pos_products` gains `costing_mode`, `inventory_item_id`
nullable (direct mode); `stock_quantity` deprecated → migrated to opening
movements for linked items, then read-only/removed in a later migration
(never dual-maintained). `pos_order_items` gains `costing_mode`,
`recipe_version_id`, `cogs_paise` nullable (null = uncosted, distinct from
0 = genuinely zero cost). `transactions.type` gains `supplier_payment`
(§10.3A) with report/consolidation rules updated in the same migration.
`pos_expenses` gains optional `supplier_id` for non-inventory supplier
expenses (e.g. repair service) — still expense, never inventory.

RPCs (all `SECURITY DEFINER`, `search_path=''`, role re-check, idempotency
+ payload hash, audit in-transaction): `post_goods_receipt`,
`reverse_goods_receipt`, `post_supplier_return`, `post_supplier_payment`,
`reverse_supplier_payment`, `activate_recipe_version`,
`record_wastage`, `adjust_inventory_item` (generalised), `post_stock_count`,
extended `pos_checkout` (consumption), extended refund RPCs (COGS legs).
PO/supplier/item/recipe draft CRUD via RLS policies (manager+ write) or
RPCs where invariants demand it (activation, PO send/close). No client
write policies on movements/consumptions/payments/receipts. Row-lock order
defined to avoid deadlocks (items sorted by id, as checkout locks products
today). Demo domain (`packages/business`) mirrors the same rules with parity
tests, fictional seed only.

Migration strategy: additive fix-forward migrations; backfill = opening
movements only where manager supplies cost (else items start uncosted with
coverage flags); fresh-install + upgrade acceptance both required, per
existing ORBIS practice. No production data exists to migrate; orbis-dev
fictional data may be reseeded.

## 14. Posting examples (acceptance fixtures)

**Fixture 1 — buy, pay, sell, waste (no double count).**
Receipt 20 kg milk @ ₹65/kg on credit: stock +20,000 g / +₹1,300, payable
₹1,300, profit 0. Pay supplier ₹1,300 from bank: bank −₹1,300, payable 0,
profit 0, opex 0. Sell 10 cappuccinos @ ₹150 + 5% tax, recipe 150 ml milk
(+ other ingredients ₹12/cup): net sales ₹1,500, tax ₹75, cash/UPI +₹1,575,
milk COGS 10×₹9.75=₹97.50, other COGS ₹120, gross profit ₹1,282.50,
margin 85.5% on costed sales. Waste 500 ml spoiled: −₹32.50 wastage.
Inventory milk: 18,000 g / ₹1,170. Total profit impact: revenue once, milk
cost once (COGS+wastage), purchase/payment never expensed. ✔

**Fixture 2 — WAC.** §7.1 numbers: avg ₹65/kg after two receipts; sale
consumes at ₹65; third receipt re-averages remainder only. Final-unit
consumption zeroes value exactly.

**Fixture 3 — partial refund.** Sell 3 units, COGS ₹30/unit snapshot;
refund 1 resellable: revenue/tax reversed per Directive 006 allocation,
COGS reversed ₹30, stock +1 at ₹30. Refund 1 consumed: revenue reversed,
COGS stands. Full sequence sums to original totals to the paise.

**Fixture 4 — direct goods + oversell policy.** Bottled drink direct item,
on-hand 2, sell 3: `block` → checkout rejects, nothing posts;
`allow_negative` → posts, on-hand −1 flagged, COGS at last avg, count task
raised. Policy is workspace config, tested both ways.

**Fixture 5 — PO partial receipt + over-receipt + return.** PO 100 pcs,
receive 60 (payable 60×price, PO partially_received), receive 50 with
override (110 total, reason recorded), return 10 damaged unpaid (stock/
payable −10×receipt cost). PO closes; ageing reflects net payable.

**Fixture 6 — cutover.** Opening stock entered with cost, no expense;
first sale COGS from opening avg; pre-cutover `pos_expenses` milk purchases
remain historical opex, footnoted, not restated; margin coverage flags
pre-cutover sales as uncosted.

## 15. Decisions needed from PM / owner (accountant where noted)

1. Ledger model §10.3 A (subledger, recommended) vs B (accrual accounts);
   `supplier_payment` treatment in One consolidated flows.
2. Purchase tax in landed cost vs recoverable (accountant/GST — no claim
   until verified); delivery-charge capitalisation policy.
3. Negative-stock policy by item kind; ingredient shortage at checkout:
   block vs allow-and-flag.
4. Batch/expiry tracking for perishables in v1 or v1.1; prep/sub-recipes;
   hybrid recipe+stocked products.
5. Cost/margin/supplier-price visibility by role (manager vs admin/owner).
6. PO approval thresholds (who may send/approve above ₹X), over-receipt
   tolerance, advance-payment limits.
7. Opening-stock valuation source at cutover; expense-category retirement
   list; reporting label approval ("gross profit/margin", "operating
   result" vs "profit").
8. Units list beyond g/ml/pcs; fractional pieces allowed for which items;
   recipe wastage-allowance use in theoretical cost.
9. Wastage recording role (cashier-report workflow?), count frequency/
   approval, variance thresholds requiring owner review.
10. Sequencing vs suppliers-live (007B §2), tax-inclusive pricing (007B §5),
    offline POS sync consumption, and staff-invite roles — shared surfaces.

## 16. Effort and sequencing (estimate only)

Gap analysis rates recipes/COGS **L–XL**. Indicative slices, single
engineer incl. tests/docs: suppliers+items+units+PO/receipt/payables
(M–L); WAC movements + adjustments/wastage/counts/low-stock (M); recipes+
checkout consumption+refund COGS (L); margin/purchases/ageing reports +
demo parity + live acceptance (M). Total **XL (>3 weeks)** for the full
design; a narrower v1 (direct goods + ingredients without PO approval
workflow, subledger model A) is L. No slice is enableable for real profit
claims until §14 fixtures + live JWT/RLS acceptance + reconciliation
invariants (§7.3) pass and PM approves reporting labels.

## 17. Risks and honest limitations

- WAC is an approximation: it does not track lot/expiry cost, and margin
  during rapid price changes lags replacement cost. Label method in UI.
- Garbage-in risk dominates: unrecorded receipts/wastage or wrong recipes
  produce precise-looking wrong margin. Coverage %, negative-stock,
  variance, and wastage reports are controls, not decoration.
- Prepared-item ingredient restock, staff meals/comps, and owner personal
  use of stock need explicit policies or margin leaks silently (record as
  wastage/comp consumption with reason codes).
- No period close: late receipts/corrections change current avg/value;
  historical COGS snapshots protect past margin, but inventory valuation is
  as-of-now unless movement-date reconstruction is built.
- GST, statutory accounting, and food-safety/expiry compliance are not
  addressed or claimed by this design.

---

*Design only. No code, migration, or deployment is authorised by this
document. "Profit" remains unclaimed until this layer is built, verified,
and approved.*
