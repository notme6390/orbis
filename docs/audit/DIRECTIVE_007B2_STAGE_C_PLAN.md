# Directive 007B.2 — Stage C Implementation Plan (Profitability)

Status: **PLAN ONLY — awaiting PM final implementation authorization.**
Stage B closure corrections (migration 14) must land first. No Stage C
code, no merge, no production deployment under this plan.

## 1. Product profitability (domain + SQL views/RPCs)

Per product / category / period, from immutable snapshots only:

- Revenue excluding tax = Σ order-item taxable value (original allocated
  discounts already reflected in taxable snapshot) − dated refund taxable
  reversals (refund date, not sale date).
- COGS = Σ `pos_sale_consumption.cogs_paise` − eligible COGS reversals
  (direct resellable restock `cogsRestoredPaise`); recipe COGS never
  reversed by refund. Historical COGS is **never** recalculated at
  current ingredient prices.
- Known COGS vs unknown: consumption rows carry `known_cogs_paise` and
  `uncosted_qty_milli` (migration 14). Report known COGS, uncosted
  quantity/coverage %, and label gross profit "costed sales only" when
  coverage < 100%. Unknown cost is never presented as zero cost.
- Gross profit = net revenue ex-tax − COGS (known basis, labelled).
- Gross margin % = gross profit / net revenue; **N/A** when net revenue
  ≤ 0 (zero/negative/refund-only periods), never a misleading %.
- Untracked products: revenue shown, COGS excluded, coverage reduced.

## 2. Business reporting (POS Reports + exports)

- Ranges: daily / weekly / monthly / custom; business-date boundaries,
  default timezone Asia/Kolkata, configurable per workspace.
- Product & category profitability, best sellers (qty + revenue),
  high/low margin (costed only, min-volume guard), wastage by
  item/reason (unified kinds), inventory valuation (known value +
  uncosted qty separately), inventory turnover (COGS ÷ average
  valuation; N/A when valuation 0/uncosted-dominant), low-stock/reorder
  (par − on-hand suggestions), supplier ageing + outstanding.
- CSV exports mirror on-screen figures, same permission gate, no cost
  columns for cashier exports (cashier: no profitability export at all).

## 3. Orbis One consolidated management P&L

Lines: Revenue → sales refunds → net revenue → COGS → gross profit →
wastage → operating expenses → net operating profit. Separate sections:
cash flow (supplier payments, owner flows), supplier liabilities
(payables), inventory assets (known valuation + uncosted qty note).

Double-counting rules (already enforced in posting model, re-asserted
in reports): goods receipt capitalizes inventory + payable (no expense);
supplier payment settles liability, counted once as cash outflow, never
opex/COGS; COGS recognized at sale; wastage separate from COGS; owner
contributions/withdrawals are equity/cash, never revenue/opex. Cash flow
≠ profitability, presented side by side. No statutory accounting claim.

## 4. Procurement improvements

- Multi-line purchase orders and goods receipts (domain already
  multi-line; complete UI + SQL partial receipts across lines).
- Exact outstanding qty per PO line and supplier liability per receipt.
- Concurrent receipts serialized by PO-line locks; over-receipt blocked
  unless explicit documented override policy is approved by PM.
- Supplier ageing CSV export; payment allocation visibility per receipt
  (allocated / unallocated advance / outstanding).

## 5. Permissions (enforce RLS + RPC + payload + export + UI)

| Capability | Owner | Admin | Manager | Cashier |
|---|---|---|---|---|
| Business P&L (One) | ✓ | ✓ | ✗ (no unrestricted) | ✗ |
| Inventory valuation | ✓ | ✓ | ✓ | ✗ |
| Product profitability/margins | ✓ | ✓ | ✓ | ✗ |
| Ingredient/recipe costs | ✓ | ✓ | ✓ | ✗ |
| Procurement/suppliers | ✓ | ✓ | ✓ | ✗ |
| Owner withdrawals/personal | ✓ | ✗* | ✗ | ✗ |
| Billing/checkout, availability | ✓ | ✓ | ✓ | ✓ |

*Admin business scope only; personal finance stays owner-only (existing
privacy rule). Indirect leakage review: aggregates, related-record joins,
exports and RPC return payloads checked per role with genuine JWTs.

## 6. Integration strategy — PRs #1–#5

Stack (each PR bases on the previous; verify heads live before acting):

| PR | Base → Head | Scope | Migrations | Deployment impact |
|---|---|---|---|---|
| #1 | `main` ← `audit-fixes-full` | Directive 005 audit fixes | 1–6 | **Merge redeploys 3 public demos** — needs Suhail approval covering deployments |
| #2 | `audit-fixes-full` ← `feature/pos-partial-refunds` | Directive 006 partial refunds/credit notes + gap analysis | 7 | Preview only |
| #3 | `feature/pos-partial-refunds` ← `feature/007a-reliability` | Directive 007A PDF/reversal/customers/Playwright | 8 | Preview only |
| #4 | `feature/007a-reliability` ← `feature/007b-business-operations` | 007B.1 suppliers/staff/tax-inclusive + ORB-008..013 | 9–11 | Preview only |
| #5 | `feature/007b-business-operations` ← `feature/007b2-inventory` | 007B.2 Stage A+B (+closure) inventory/recipes | 12–14 | Preview only |

- Dependencies: strictly sequential; each branch contains all prior work.
  Migrations applied to `orbis-dev` in order 1–13 (14 pending closure);
  applied migration files are never modified — fix-forward only.
- Backward compatibility: older previews run against newer `orbis-dev`
  schema (additive migrations; legacy `stock_quantity` path preserved
  until cutover). Verify Money/POS/One preview sign-in + core flows
  after each migration batch; Money TEST-banner check pending Vercel
  quota (ORB-019).
- CI: each PR head must be green (build/e2e/e2e-auth + audit gate)
  before merge consideration; Vercel preview rate-limit failures are
  quota, not code.
- Recommended merge order (only with separate PM + Suhail approval):
  #5→#4 branch, #4→#3, #3→#2, #2→#1, finally #1→`main` last because it
  redeploys public demos. Alternatively squash-merge the stack bottom-up
  after full regression + live acceptance on the final head.
- Rollback: no destructive rollback of applied migrations; fix-forward
  migrations + branch revert. Demo deployments roll back via Vercel
  previous deployment. `orbis-dev` is fictional-data only; production
  environment does not exist yet and is out of scope.
- Blockers: PM Stage B closure acceptance; migration 14 application +
  live acceptance; ORB-019 banner; dependency audit wording (CI gate,
  not "zero total" unless full report supports it); fresh-install
  verification beyond migration 6 on disposable project (deletion needs
  Suhail confirmation).

## 7. Stage C acceptance sketch

Fixture 1 café profitability (revenue ex-tax ₹1,500, COGS ₹217.50,
gross ₹1,282.50, margin 85.5%, wastage ₹32.50 separate, supplier
payment not opex, One P&L/cash-flow separation), uncosted-coverage
labelling, N/A margin periods, role matrix JWT tests, CSV parity,
concurrent multi-line receipts. Exact counts reported, nothing
extrapolated.
