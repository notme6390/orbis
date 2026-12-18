# ORBIS — Directive 005 Closure Verification (2026-12-18)

Targeted verification only. Code freeze maintained: no code changes, no
deployment, PR #1 unmerged, public demos untouched, no Supabase project
deleted, no paid resources. Method: publishable key + genuine
authenticated JWTs (fictional users created in-memory, passwords never
printed/committed; no service-role). Run `mxst6xjp`, 18/18 checks PASS.

## 1. Ledger verification

**Access limit, stated honestly:** Suhail's INV-000001 lives in his
"E2E Test Store" workspace. A newly created fictional owner querying
`pos_invoices` for `INV-000001` received **0 rows** — RLS correctly
denies non-members. The literal rows of that invoice were therefore
**not** inspected directly; inspecting them would need Suhail's own
authenticated session.

Instead the exact scenario was replicated in a fictional workspace
(product ₹100 + 5% tax = ₹105, stock 8, till opening ₹1,000). Its first
invoice is also numbered INV-000001 *within that workspace* — a
different record from Suhail's. Verified as the workspace owner:

- Original sale intact: `transactions.type='sale'`, `status='posted'`,
  `occurred_on=2026-12-18`, single entry **+10,500 paise**.
- Exactly **one** `sale_refund` transaction; single entry
  **−10,500 paise**; `occurred_on=2026-12-18`;
  `related_transaction_id` = original sale; reason in notes.
- Order `status='refunded'`, `refunded_paise=10500`,
  `refund_business_date=2026-12-18`,
  `refund_ledger_transaction_id` = the sale_refund row; invoice
  preserved with `status='credited'`.
- Till: 100,000 → 110,500 (sale) → **100,000** (refund). Sum of all
  workspace entries = sum of account balances (100,000 paise).
- Exactly one audit record `pos.refund`; `actor_id` = the manager who
  authorized it; `after` = {reason, total_paise: 10500,
  invoice_number, refund_business_date}.

This proves the RPC/ledger/audit behaviour behind the UI result
reported for Suhail's INV-000001 (stock 7→8, daily sales −₹105), but
is not a direct read of his rows.

## 2. Refund authorization (genuine sessions, no service-role)

- Manager: refund authorized via `pos_refund_order` — PASS
  (`total_paise=10500`, `refund_business_date=2026-12-18`).
- Cashier direct RPC: denied — "cashiers cannot refund —
  owner/admin/manager only" — PASS.
- Cashier UI: Refund button is not rendered for cashier role
  (`apps/pos/src/components/App.tsx`: `state.role !== "cashier"`,
  code-inspected; a live cashier browser session was not run).
- Personal denial: manager and cashier each saw 0 personal
  transactions, 0 personal accounts, 0 personal workspace rows for
  the owner's personal workspace (which contained a ₹1,234.50 income
  entry) — PASS.

## 3. Duplicate refund prevention (direct RPC)

- Exact replay (same key/payload, manager): returned
  `idempotent_replay: true`, no new posting.
- New idempotency key on the refunded order (owner): denied —
  "order already refunded".
- After both attempts: stock still 8 (restored once), exactly one
  `sale_refund`, exactly one `pos.refund` audit record, till still
  100,000 paise — no double restock/balance/ledger/audit.

## 4. Mobile verification

Viewport tooling unavailable in the automated browser (desktop width
only). **Limitation documented; manual verification by Suhail
requested.** Mobile screenshots/responsive testing move to Phase G
(UI/UX backlog P1).

## 5. Remaining untested Phase E browser workflows (backlog preserved)

Core smoke tests are not comprehensive coverage. Still untested in a
browser: Money budgets/goals/recurring/debt/CSV import-export;
POS inventory adjustment UI, invoice PDF/print, staff management UI,
low-stock, concurrent checkout UI; One contribution/reversal UI;
expired session, network interruption, duplicate clicks, multi-tab,
keyboard accessibility, mobile layouts. DB-level equivalents are
covered by the 35/35 acceptance suites; browser coverage remains in
`E2E_TEST_PLAN.md` / `UI_UX_BACKLOG.md`.

## Defects

None found by these checks. No code changed.

## Pending decisions

- Submit Directive 005 closure for PM approval.
- `orbis-schema-test` deletion: evidence preserved in reports;
  deletion still requires Suhail's explicit confirmation.
- PR #1 merge: separate approval. Phase F (Directive 006 partial
  refunds/credit notes) not started.
