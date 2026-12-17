# ORBIS — Migration Verification

## Status: migrations 1–5 + 20261217000100 applied live to orbis-dev (2026-12-17).
Acceptance 30/30 (run mxr2m6uk). See [SQL_ACCEPTANCE_RESULTS.md](SQL_ACCEPTANCE_RESULTS.md).

## Inventory (chronological, `supabase/migrations/`)
| # | File | Lines | Contents (summary) | Applied? |
|---|---|---|---|---|
| 1 | `20261215000100_core.sql` | 511 | profiles, workspaces, memberships + role validation, financial_accounts, categories, transactions, entries, audit_records; RLS + policies; `create_workspace`, `set/remove_workspace_member`, `create_account_with_opening`, `post_transaction`, `post_transfer`, `reverse_transaction` | Yes — orbis-dev 2026-12-17 |
| 2 | `20261215000200_personal.sql` | 125 | budgets, goals, goal_contributions, recurring_items, debts; RLS + policies | Yes — orbis-dev 2026-12-17 |
| 3 | `20261215000300_pos.sql` | 463 | business_profiles, pos_categories/products/orders/order_items/payments/invoice_sequences/invoices/expenses; RLS + policies; `pos_checkout`, `post_pos_expense` | Yes — orbis-dev 2026-12-17 |
| 4 | `20261215000400_one.sql` | 216 | owner_transfer_groups; `post_owner_transfer`, `reverse_owner_transfer`, `consolidated_external_flows` | Yes — orbis-dev 2026-12-17 |
| 5 | `20261216000100_audit_fixes.sql` | 1016 | Audit corrections ORB-001..007: debt liability link + RPCs, refund validation + composite FKs, idempotency registry, cashier ledger restriction, guard triggers, explicit grants, `pos_refund_order`, schema/app alignment | Yes — orbis-dev 2026-12-17 (after constraint-name fix) |

| 6 | `20261217000100_pos_checkout_safeupdate.sql` | 241 | Fix-forward: `pos_checkout` temp-table update gains `where product_id is not null` (pg_safeupdate) | Yes — orbis-dev 2026-12-17 |

Plus `supabase/seed.sql` (fictional only) and `supabase/tests/acceptance.sql`
(never executed). No `supabase/config.toml` exists yet.

## Rules
- **Fix-forward only:** never edit an already-uploaded/applied migration;
  corrections are new migrations (as #5 does).
- Migrations 1–4 are on `main` in `notme6390/orbis`; #5 and #6 were uploaded
  to GitHub branch `audit-fixes` for copy/paste application. Full
  `audit-fixes` push/PR still pending; nothing merged.

## Verification plan (Decision 02)
1. **Fresh install:** empty DB → apply 1→5 in order → acceptance suite.
2. **Upgrade:** apply 1→4 → seed representative data (incl. legacy-shaped
   rows: unlinked debts, pre-existing refunds) → apply 5 → acceptance suite +
   data-integrity checks (no rows lost/altered beyond intended alignment).
3. Real JWT role tests and concurrency tests per SQL_ACCEPTANCE_RESULTS.md.
4. Record actual results there; only then consider merge (PR preferred, no
   force-push) and preview deployment with Suhail's authorization.

## Live application — 2026-12-17 (orbis-dev)
Migrations 1–5 applied to the dedicated free `orbis-dev` project
(ap-south-1): 24 public tables, RLS enabled on all, 30 public functions,
43 policies. First acceptance run 25/30; all 5 failures were
`pos_checkout` → `UPDATE requires a WHERE clause` (pg_safeupdate).
Fix-forward `20261217000100_pos_checkout_safeupdate.sql` applied
2026-12-17; re-run **30/30 passed** (run mxr2m6uk).
Fresh-vs-upgrade path comparison still pending.
