# ORBIS — Security

**Status:** design + migrations written 2026-12-15. **Nothing here has been verified
against a running database yet** (no local Postgres/Supabase in the authoring
environment; `supabase/tests/acceptance.sql` is written but unrun). No production
compliance, certified security, or GST/legal compliance is claimed. ORBIS is separate
from Zylocart: no Zylocart database, secrets, or resources are reused, ever.

## Security boundary

Workspace membership + Postgres Row Level Security. The three apps are separate
deployments over **one** Supabase project (ADR-006); deployment separation is not a
security boundary and is never relied on as one. Client-supplied workspace IDs are
untrusted until membership is proven server-side.

## RLS model

- RLS **enabled, deny-by-default** on every table. No policy = no access.
  `pos_invoice_sequences` has no client policy at all (RPC-internal only).
- Policies are per-operation and gated on membership/role through helper functions
  `workspace_role`, `is_workspace_member`, `has_workspace_role`, `is_workspace_writer`.
  Helpers are `SECURITY DEFINER` (to avoid recursive RLS on `workspace_memberships`)
  with `search_path=''` and fully-qualified names; EXECUTE is revoked from
  `public`/`anon` and granted to `authenticated` only.
- Role validity is enforced by trigger: personal = owner/member/viewer;
  business = owner/admin/manager/cashier. MVP UI assigns owner (+ cashier for POS);
  admin/manager/member/viewer exist in schema and policies but should only be enabled
  after their permission matrix is tested.
- **Ledger is read-only for clients:** `transactions`, `entries`, `audit_records`,
  `pos_orders/items/payments/invoices`, `pos_expenses` (insert), and
  `owner_transfer_groups` have no client write policies. All writes go through RPCs.
- **Cashier restrictions:** cashier reads catalogue/orders/invoices in their business
  workspace and can check out (discount capped by `cashier_discount_cap_basis_points`,
  default 0). Cashier cannot write products/categories/profile, cannot see
  `pos_expenses` or audit records, and — not being a member of the personal workspace —
  cannot see any personal rows. `owner_transfer_groups` requires membership in **both**
  workspaces, so business-only staff cannot even learn the personal workspace exists
  from that table. Aggregates are a leak surface: `consolidated_external_flows` is
  `SECURITY INVOKER` so RLS scopes it to the caller's own workspaces; app-level
  consolidated views/exports must apply the same rule (a total a cashier can see is a
  personal-data leak even with no personal row shown).
- Views use `security_invoker = true` (`account_balances`) so view-owner rights never
  bypass caller RLS.
- Audit records are append-only: no UPDATE/DELETE policy for anyone, including owners.

## RPC authorization

Posting RPCs are `SECURITY DEFINER` because they write tables clients cannot write
directly. That makes in-function authorization load-bearing; each RPC therefore:

1. checks `auth.uid()` membership/role for the target workspace(s) before any write
   (owner-of-both for owner transfers; writer for ledger posting; owner for membership
   changes; checkout roles for POS);
2. validates amounts (> 0), account/category ownership + archival state, category-kind
   match, discount caps, tendered ≥ total, stock sufficiency;
3. reads prices/tax from the database (`pos_checkout` accepts no price fields at all);
4. runs with `search_path=''` and fully-qualified names;
5. writes an audit record in the same transaction;
6. is idempotent per key, with payload-mismatch detection.

EXECUTE on all RPCs is revoked from `public`/`anon`, granted to `authenticated`.
The internal `_post_owner_transfer_internal` is granted to nobody (only called by the
two public wrappers, which run as definer). `handle_new_user` (signup trigger) is
definer and granted to nobody.

**Service-role key:** server-only, never in a browser bundle, and avoided entirely in
MVP flows — user-scoped sessions + RLS are the boundary. If a server job ever needs it,
that is a reviewed decision, not a shortcut around RLS.

## Threat notes

| Threat | Mitigation in design | Still to verify |
|---|---|---|
| Cross-user data access (IDOR via workspace/account IDs) | RLS membership policies; composite FKs; RPC re-checks | acceptance isolation checks on real Postgres; fuzz IDs in app tests |
| Cashier → personal finance leakage (rows, aggregates, exports, counts) | no personal membership; both-workspace policy on transfer groups; invoker aggregates | export/search/cache leak tests with cashier identity |
| Price/tax tampering at checkout | no price fields accepted; DB prices; stored-total CHECKs | tampered-payload integration test |
| Duplicate posting (double-tap, retry, concurrent submit) | idempotency keys + payload hash; unique constraints | concurrent duplicate test |
| Invoice number duplication/gaps | sequence row `FOR UPDATE`; rollback consumes no number | two-cashier concurrency test |
| History rewriting | no client update/delete on ledger/audit/invoices; reversal-only corrections; invoice snapshots | attempt direct writes as each role |
| search_path hijacking of definer functions | `search_path=''` + qualified names everywhere | grep migrations in CI |
| SQL injection | parameterized RPCs/PostgREST; no dynamic SQL in migrations | app-layer review |
| CSV formula injection on export | server-generated export; neutralize cells starting `= + - @` (and tab/CR) by prefixing `'` | export test with hostile descriptions |
| Credential/data oversharing | never request/store bank passwords, OTPs, card numbers, CVVs, UPI PINs; payment rows store method/amount/reference-note only | UI copy review |
| Secrets in repo | `.env.example` without values; anon key is public-by-design, service-role never committed | secret scanning in CI before any public repo |
| Shared counter device / shared login | individual cashier accounts; no shared owner login; PIN switching deferred to its own design | operational guidance |
| Session sharing across app domains | shared account ≠ shared browser session; each app signs in separately unless a parent domain is adopted | document in deployment guide |

## Data protection rules

- Fictional data only in seeds, demos, screenshots, and portfolio material.
- Logs must be redacted: no tokens, no full financial payloads, no PII beyond ids.
- Exports contain only workspaces the actor may access, and the export itself should
  be audit-logged (app-layer responsibility).
- Account deletion + retention policy must be documented before any public launch with
  real users. Backups/restore must be tested before real business data depends on ORBIS.
- Recording a payment/transfer never moves or verifies real money; UI copy must say so.

## Unverified items (explicit)

1. Migrations have never been applied; RLS policies, triggers, and RPCs are unexecuted code.
2. `acceptance.sql` fixtures/isolation checks are written, not run — no PASS is claimed.
3. Concurrency behaviour (invoice serialization, stock, idempotency races) is designed,
   not load-tested.
4. Supabase/Vercel free-tier terms (pausing, commercial use, limits) must be re-verified
   against current official terms before deployment.
5. GST/invoicing legal requirements are unverified; no compliance claim until checked
   against official sources.
6. Auth settings (email confirmation, password policy, rate limits, MFA availability)
   are Supabase-project configuration, not yet set or reviewed.
