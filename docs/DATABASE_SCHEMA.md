# ORBIS — Database Schema

**Status:** migrations written 2026-12-15, **not yet applied to any database and not yet
executed against Postgres** (no local Postgres/Supabase CLI/Docker in the authoring
environment). Treat every claim below as design intent until
`supabase/tests/acceptance.sql` passes on a real instance.
**Design sources:** Money/POS/One Phase 0 reports (15 Dec 2026), `ORBIS_MASTER_PLAN.md`.

One dedicated ORBIS Supabase project (one Auth pool, one Postgres database) serves all
three apps; environments (dev/preview/production) are separated, products are not
(ADR-006). Separate deployments are **not** a security boundary — workspace membership
plus RLS is.

## Conventions

- **Money:** integer paise in `bigint` columns (`*_paise`). No floating-point money.
  Percentages are integer basis points (`*_basis_points`, 5% = 500).
- **Balances are derived**, never stored: `account_balances` view sums signed `entries`.
  Asset balance normally ≥ 0; a liability (credit card) carries a **negative** signed
  balance = amount owed. Net worth / net position = sum of all signed balances.
- **Workspace-scoped everything:** every financial table carries `workspace_id`;
  composite FKs `(child_id, workspace_id) → parent(id, workspace_id)` make
  cross-workspace references structurally impossible.
- **Ledger writes only via RPCs.** `transactions`, `entries`, `audit_records`,
  POS orders/items/payments/invoices and `owner_transfer_groups` have no client
  INSERT/UPDATE/DELETE policies.
- **Corrections are reversals**, never edits/deletes of posted rows (ADR-004).
- **Idempotency:** client-generated key per submission intent, unique per workspace
  (`unique (workspace_id, idempotency_key)`; owner transfers unique per actor).
  Same key + same payload returns the original; same key + different payload errors
  (detected via `payload_hash`, an md5 of canonical inputs — misuse detection, not crypto).
- **Dates:** `occurred_on` is the Asia/Kolkata business date that determines the
  reporting period; `created_at` is a UTC timestamp.
- **Archival, not deletion,** for accounts/categories/products/goals with history.
- **INR only** in MVP (`currency` CHECK-locked to `'INR'`); widening is a deliberate migration.

## Migrations

| File | Contents |
|---|---|
| `supabase/migrations/20261215000100_core.sql` | profiles, workspaces, memberships, accounts, categories, ledger, audit, RLS helpers, signup trigger, core RPCs |
| `supabase/migrations/20261215000200_personal.sql` | budgets, goals, goal_contributions, recurring_items, debts |
| `supabase/migrations/20261215000300_pos.sql` | business_profiles, POS catalogue/orders/items/payments/invoices/sequences/expenses, `pos_checkout`, `post_pos_expense` |
| `supabase/migrations/20261215000400_one.sql` | owner_transfer_groups, transfer FK, `post_owner_transfer`, `reverse_owner_transfer`, `consolidated_external_flows` |
| `supabase/seed.sql` | fictional demo data only; no-ops unless demo auth users exist |
| `supabase/tests/acceptance.sql` | fixture + idempotency + isolation assertions (not yet run) |

Migrations are append-only once applied anywhere shared: fix forward with a new file.

## ERD

```mermaid
erDiagram
  AUTH_USERS ||--|| PROFILES : "1:1"
  AUTH_USERS ||--o{ WORKSPACE_MEMBERSHIPS : "member of"
  WORKSPACES ||--o{ WORKSPACE_MEMBERSHIPS : "has"
  WORKSPACES ||--o| BUSINESS_PROFILES : "business only"
  WORKSPACES ||--o{ FINANCIAL_ACCOUNTS : "has"
  WORKSPACES ||--o{ CATEGORIES : "has"
  WORKSPACES ||--o{ TRANSACTIONS : "has"
  TRANSACTIONS ||--o{ ENTRIES : "posts"
  FINANCIAL_ACCOUNTS ||--o{ ENTRIES : "moved by"
  CATEGORIES ||--o{ TRANSACTIONS : "classifies"
  CATEGORIES ||--o{ BUDGETS : "budgeted"
  WORKSPACES ||--o{ GOALS : "has"
  GOALS ||--o{ GOAL_CONTRIBUTIONS : "funded by"
  WORKSPACES ||--o{ RECURRING_ITEMS : "has"
  WORKSPACES ||--o{ DEBTS : "has"
  WORKSPACES ||--o{ AUDIT_RECORDS : "audited"
  WORKSPACES ||--o{ POS_CATEGORIES : "has"
  POS_CATEGORIES ||--o{ POS_PRODUCTS : "groups"
  WORKSPACES ||--o{ POS_ORDERS : "has"
  POS_ORDERS ||--o{ POS_ORDER_ITEMS : "contains"
  POS_PRODUCTS ||--o{ POS_ORDER_ITEMS : "snapshotted in"
  POS_ORDERS ||--o{ POS_PAYMENTS : "paid by (recorded)"
  POS_ORDERS ||--|| POS_INVOICES : "invoiced as"
  WORKSPACES ||--o{ POS_INVOICE_SEQUENCES : "numbers"
  WORKSPACES ||--o{ POS_EXPENSES : "has"
  POS_ORDERS ||--o| TRANSACTIONS : "posts sale to ledger"
  POS_EXPENSES ||--o| TRANSACTIONS : "posts expense to ledger"
  OWNER_TRANSFER_GROUPS ||--o{ TRANSACTIONS : "links two headers"
  WORKSPACES ||--o{ OWNER_TRANSFER_GROUPS : "source/destination"
```

## Tables

### Core
- **profiles** — `id` FK to `auth.users`, `display_name`. Created by signup trigger.
- **workspaces** — `type` (`personal`/`business`), `name`, `currency='INR'`,
  `timezone='Asia/Kolkata'`, `created_by`, `archived_at`.
- **workspace_memberships** — PK `(workspace_id, user_id)`, `role` in
  `owner/admin/manager/cashier/member/viewer`. A trigger enforces role↔type validity:
  personal = owner/member/viewer; business = owner/admin/manager/cashier.
- **financial_accounts** — `account_type` (`cash/bank/wallet/savings/credit_card`),
  `kind` (`asset`/`liability`, CHECK-coupled: credit_card ⇔ liability), `archived_at`.
  No balance column.
- **categories** — `kind` (`income`/`expense`), `is_system`, unique active name per
  workspace+kind (case-insensitive).
- **transactions** — header: `type` in `opening, income, expense, transfer, refund,
  reversal, sale, business_expense, owner_draw_out/in, owner_contribution_out/in`;
  `category_id` (composite FK), `occurred_on`, `status` (`posted`/`reversed`),
  `reversal_of_id`, `related_transaction_id` (e.g. refund → original expense),
  `transfer_group_id` (FK added by One migration), `idempotency_key`, `payload_hash`.
- **entries** — signed `amount_paise <> 0`; composite FKs to transaction and account.
  Income/refund/sale/owner-in = positive; expense/business_expense/owner-out = negative;
  transfer = two entries summing to zero; opening = one entry excluded from reports.
- **audit_records** — append-only; `actor_id`, `action`, `entity_type/id`,
  `before`/`after` jsonb (must stay redacted — no secrets/PII beyond ids and amounts).
  No UPDATE/DELETE policy exists for anyone.

### Personal (Money)
- **budgets** — `(workspace, category, month)` unique; `month` is first-of-month;
  `limit_paise > 0`; no rollover.
- **goals / goal_contributions** — target + earmark contributions (signed, `<> 0`).
  Contributions are **earmarks only**: they do not move ledger money. Correct with an
  offsetting contribution (no update/delete).
- **recurring_items** — expected income/expense schedule (`weekly/monthly/quarterly/yearly`,
  `next_due_on`). A reminder/forecast record; posting still goes through the ledger RPCs.
- **debts** — `direction` (`i_owe`/`owed_to_me`), principal/outstanding paise, due date.
  A record, not a ledger posting; settling a debt is recorded as a normal transaction.

### POS
- **business_profiles** — 1:1 with a business workspace: display name, address/contact,
  `tax_identifier` (owner-supplied only, never invented), receipt footer,
  `business_day_cutoff` (default midnight), `cashier_discount_cap_basis_points` (default 0).
- **pos_categories / pos_products** — `price_paise >= 0`, `tax_rate_basis_points`,
  `stock_quantity` (NULL = untracked; otherwise checkout decrements atomically and
  rejects overselling — a simple counter, not inventory/COGS), `is_available`, `archived_at`,
  SKU unique per workspace when present.
- **pos_orders** — stored totals with CHECKs (`taxable = subtotal − discount`,
  `total = taxable + tax`), `business_date`, idempotency key + payload hash,
  `ledger_transaction_id` → the `sale` transaction.
- **pos_order_items** — full snapshots (name, unit price, tax rate, allocated discount,
  line tax/total) so history survives product edits/archival.
- **pos_payments** — recorded `cash/upi/card`; cash `tendered_paise`/`change_paise`;
  `reference_note` is free text, **not** payment verification. No card numbers/CVV/PIN/OTP ever.
- **pos_invoices / pos_invoice_sequences** — one invoice per order; unique
  `(workspace, series, period_key, sequence_value)` and `(workspace, invoice_number)`;
  immutable `snapshot` jsonb as issued. Sequence row is locked `FOR UPDATE` inside
  checkout, so concurrent checkouts serialize and rollbacks consume no number.
- **pos_expenses** — expense row + `business_expense` ledger entry posted atomically by
  `post_pos_expense`; `ledger_transaction_id` links them.

### One
- **owner_transfer_groups** — `kind` (`draw`/`contribution`), `classification`
  (`drawings`/`capital_introduced` — sole-proprietor only), source/destination
  workspace+account (composite FKs), `amount_paise > 0`, `status`, `reversal_of_group_id`,
  `reversal_reason`, unique `(actor_id, idempotency_key)`. Each side posts its own
  workspace-scoped transaction header linked by `transfer_group_id`.

## RPCs (all `SECURITY DEFINER` unless noted, fixed `search_path=''`, EXECUTE granted to `authenticated` only)

Definer is used because the ledger tables deliberately have no client write policies;
every RPC re-checks `auth.uid()` membership/role before writing. See SECURITY.md.

| RPC | Who | Effect |
|---|---|---|
| `create_workspace(type, name)` | any authenticated | workspace + owner membership + audit, atomically |
| `set_workspace_member(ws, user, role)` / `remove_workspace_member(ws, user)` | owner only | membership management; last-owner and self-demotion protected |
| `create_account_with_opening(...)` | writer | account + optional `opening` transaction/entry (signed opening; card owed = negative) |
| `post_transaction(...)` | writer | income/expense/refund/business_expense, sign derived, category-kind checked |
| `post_transfer(...)` | writer | one header, two zero-sum entries, same workspace |
| `reverse_transaction(id, reason, key)` | writer | negating `reversal` + original marked `reversed`; sale/owner types rejected (dedicated flows) |
| `pos_checkout(...)` | owner/admin/manager/cashier | DB prices, largest-remainder discount allocation, per-line tax-exclusive round-half-up, serialized invoice number, stock decrement, `sale` ledger posting, payment + invoice snapshot + audit — one transaction |
| `post_pos_expense(...)` | owner/admin/manager | expense row + ledger entry |
| `post_owner_transfer(...)` | owner of **both** workspaces | group + two headers/entries + audit, atomically |
| `reverse_owner_transfer(group, reason, key)` | owner of both | opposite-direction group linked to original; originals marked reversed |
| `consolidated_external_flows(ws_ids, from, to)` | any member (**SECURITY INVOKER**) | external receipts/outflows with owner transfers + openings eliminated; RLS scopes rows to caller's workspaces |

"Writer" = owner/admin/manager/member (not cashier, not viewer).

## Financial definitions

- Monthly income = income entries in month; expenses = expense entries minus refunds
  **in the refund month** (ADR-003); transfers/openings/owner transfers excluded.
  Reversed originals + their reversals are excluded from reports (status filter).
- Savings rate = (income − expenses) ÷ income; income 0 → undefined, display "—".
- Budget utilization = category spend in month ÷ limit (refunds reduce spend).
- POS: line subtotal = price × qty; discount allocated proportionally (largest remainder,
  exact to the paise); taxable = subtotal − discount (tax-exclusive, ADR-008);
  line tax = round-half-up(taxable × bps / 10000); total = taxable + tax.
  Fixture: ₹350 − ₹20 + 5% = **₹346.50** (per-line tax ₹11.31 + ₹5.19).
- Tax collected is a liability, not revenue. Pre-COGS dashboards must say
  "sales (net of tax) minus recorded expenses — before cost of goods", never "profit".
- One: combined cash = business + personal signed balances; consolidated external flows
  exclude owner transfers; reconciliation identity per workspace:
  opening + external receipts − external outflows ± owner transfers = closing.

## Known limitations (honest list)

- Migrations + acceptance tests are **written, not executed** — first real run may surface
  syntax/RLS issues; fix forward.
- No refund/void flow for finalized POS invoices yet (Phase 4); `reverse_transaction`
  rejects `sale` headers, so a wrong bill cannot be corrected in-system until then.
- Stock is a single counter: no ingredients/recipes/suppliers/COGS, no stock-movement history.
- Single payment row per order (no split payments); integer quantities only.
- No multi-currency, no offline writes, no bank/UPI integration — recording never moves money.
