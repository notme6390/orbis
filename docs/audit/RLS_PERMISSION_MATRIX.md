# ORBIS — RLS Permission Matrix (Decision 04 target vs current known state)

**⚠ UNVERIFIED LIVE.** Everything in "current known state" is static inspection
of `supabase/migrations/*.sql` (read-only) plus the 16 Dec 2026 PM audit
report. No policy has been executed against a live database. Do not treat any
cell as proven until Decision 02 acceptance runs with real JWTs.

Roles in schema (`workspace_memberships.role` check): `owner, admin, manager,
cashier, member, viewer`. Membership validation: personal workspaces allow
`owner/member/viewer`; business workspaces allow `owner/admin/manager/cashier`.
`is_workspace_writer` = owner/admin/manager/member.

## Decision 04 target

| Capability | Owner | Admin | Manager | Cashier |
|---|---|---|---|---|
| Full access incl. owner draws | ✅ | ❌ | ❌ | ❌ |
| Personal-workspace data | ✅ (own) | ❌ | ❌ | ❌ |
| Business operations | ✅ | ✅ | ✅ | Billing only |
| Authorize refunds | ✅ | (ops) | ✅ authorized | ❌ |
| Unrestricted ledger access | ✅ | — | ❌ | ❌ |
| Private reports | ✅ | — | — | ❌ |

(— = not specified in the directive summary; do not assume.)

## Current known state (static, unverified live)

| Area | Known state from migrations/audit |
|---|---|
| RLS enabled | All 23 original tables + `idempotency_keys` (audit migration). Anon: explicit grants revoked in audit migration; `pos_invoice_sequences` + `idempotency_keys` have no client grant. |
| Transactions/entries SELECT | Originally any workspace member — **cashier could read the full business ledger** (owner draws, expenses, balances). Audit migration restricts cashier to `type in ('sale','sale_refund')`; owner/admin/manager/member/viewer keep member-wide select. ⚠ Admin/manager therefore still see owner-draw headers in their workspace — **gap vs Decision 04 target** (admin/manager: no owner-draw). Needs a further policy change + live test. |
| Audit records SELECT | owner/admin/manager only. Whether admin/manager may see draw amounts in audit: still open. |
| POS expenses SELECT | owner/admin/manager; cashier cannot see. Insert via `post_pos_expense` RPC only. |
| Products/categories writes | owner/admin/manager; cashier read-only; no deletes. DB policies correct per audit; app-side Supabase gate left in place until live tests pass. |
| Business profile writes | owner/admin. |
| Workspace update | owner/admin. Membership set/remove: owner only (last-owner race addressed with workspace row lock in audit migration). |
| Debts direct client writes | Removed in audit migration (RPC-only: `create_debt_with_liability`, `record_debt_payment`). |
| POS refund RPC | `pos_refund_order` in unapplied migration: owner/admin/manager; cashier button hidden in UI. Unverified live. |
| Owner transfer groups SELECT | Requires membership in **both** workspaces — staff cannot see the group row. Business-side header visibility for admin/manager remains the gap above. |
| Identity mutation | Guard triggers in audit migration (workspace type, `workspace_id` moves, category kind/is_system). |
| Personal ↔ business isolation | Workspace-scoped policies throughout; asserted in `acceptance.sql`, **never executed**. |
| Still open | Archived-workspace read-only enforcement; direct-CRUD audit trail; stock-edit lost-update (route via adjustment RPC); `create_workspace` idempotency/duplicate race. |

## Gaps to close before claiming Decision 04 compliance
1. Admin/manager owner-draw visibility in transactions/entries (and audit).
2. Manager "no unrestricted ledger" — currently member-wide select.
3. Live JWT role-matrix execution for every role × table CRUD × RPC
   (see [SQL_ACCEPTANCE_RESULTS.md](SQL_ACCEPTANCE_RESULTS.md)).
