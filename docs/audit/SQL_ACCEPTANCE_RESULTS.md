# ORBIS — SQL Acceptance Results (ORB-004)

## Fresh-install run — 2026-12-17, Supabase `orbis-schema-test` (Directive 005)
- Environment: https://ysmspulzmnfmccfrfdnd.supabase.co (free disposable,
  Mumbai ap-south-1), migrations 1–6 applied from scratch in
  chronological order, all succeeded.
- Schema counts match upgraded `orbis-dev`: 24 tables, RLS enabled on
  all 24, 30 functions, 43 policies.
- **Result: 35/35 passed (run mxrawuf0)** — the complete expanded
  acceptance suite (same suite that passed 35/35 on orbis-dev, run
  mxr336oi) passes against a fresh installation.
- `orbis-dev` untouched. Disposable project retained pending Suhail's
  final confirmation before deletion.

## Live run — 2026-12-17, Supabase `orbis-dev`
- Environment: https://xqpnndiyueowuklpwjil.supabase.co (free, ap-south-1),
  migrations 1–5 + fix-forward `20261217000100` applied (24 tables, RLS on all, 30 functions, 43 policies).
- Method: `supabase/tests/acceptance-live.mjs` — genuine Auth signup/login
  JWTs for 5 fictional users (owner/admin/manager/cashier/outsider,
  `orbis-test-<run>-<role>@example.com`), publishable key only, no
  service-role. Email confirmation off; signup returns a session directly.
- **Result (first run): 25/30 passed, 5 failed — all 5 from one root cause (below). Re-run after fix: 30/30 passed (run mxr2m6uk).**

## Root-cause failure: pos_checkout vs pg_safeupdate
Every `pos_checkout` call failed live with `UPDATE requires a WHERE clause`.
Supabase preloads `pg_safeupdate`, which rejects the WHERE-less temp-table
tax update (`update _cart set tax_paise = …`) inside `pos_checkout`
(migrations 3 and 5). This blocks: POS ₹346.50 fixture, checkout idempotent
replay/mismatch, concurrent identical checkout, invoice-number concurrency,
and the POS refund flow (needs a completed sale first).
Fix-forward migration `supabase/migrations/20261217000100_pos_checkout_safeupdate.sql`
(identical function + `where product_id is not null`) was **applied to
orbis-dev on 2026-12-17** and the suite re-run: **30/30 passed**
(run `mxr2m6uk`). POS fixture invoice INV-000001 total 34650 paise;
concurrent identical checkout produced exactly one posting; 8 parallel
checkouts produced unique invoice numbers; POS refund cashier denied,
manager OK, concurrent second refund capped; all previous 25 still pass.
Note: duplicate-line oversell rejection passed (fails before the tax update),
and cashier discount-cap rejection passed in run 1 (cap default 0).

## Actual output (run mxr2f2zv)
```
PASS  auth signup+login owner — JWT session
PASS  auth signup+login admin — JWT session
PASS  auth signup+login manager — JWT session
PASS  auth signup+login cashier — JWT session
PASS  auth signup+login outsider — JWT session
PASS  signup bootstrap personal workspace — 1 membership(s)
PASS  workspace creation + idempotent replay + payload mismatch — replay same id; mismatch: idempotency key reused with a different payload
PASS  RBAC assign admin/manager/cashier — roles verified via workspace_role RPC
PASS  RBAC cashier cannot set members / invalid personal role — only the workspace owner can manage members | role cashier is not valid for a personal workspace
PASS  accounts + categories setup — opening A=1000000 paise
PASS  post_transaction income + idempotent replay + mismatch rejection — same tx on replay; mismatch: idempotency key reused with a different payload
PASS  expense + transfer + Money fixture balances ₹27,000/₹5,000/₹32,000 — A=3300000 B=500000 paise
PASS  refund caps: partial ok, cumulative over-cap rejected, concurrent refunds capped — over-cap: refund exceeds refundable amount remaining; concurrent 1/2; then: refund exceeds refundable amount remaining
PASS  reversal restores balance; double reversal rejected — transaction already reversed
PASS  debt create (proceeds) + EMI split + overpayment rejected — outstanding=910000 liability=-910000; overpay: principal portion exceeds outstanding
PASS  POS catalogue setup (owner/manager write, cashier write denied) — cashier insert denied: new row violates row-level security policy for table "pos_products"
FAIL  POS checkout fixture ₹346.50 + change + ledger posting — checkout: UPDATE requires a WHERE clause
FAIL  POS idempotent replay + different-payload rejection — replay: UPDATE requires a WHERE clause
PASS  duplicate-line oversell prevention (3+3 > stock 5) — insufficient stock for one or more products
FAIL  concurrent identical checkout: exactly one posting, consistent replay — conc2: UPDATE requires a WHERE clause
FAIL  invoice numbering uniqueness under concurrency (8 parallel checkouts) — inv 1: UPDATE requires a WHERE clause
FAIL  POS refund: cashier denied, manager full refund, concurrent second refund capped — refundable sale: UPDATE requires a WHERE clause
PASS  owner draw/contribution + consolidated fixture ₹150k/₹118k — biz=2000000 per=1200000 receipts=15000000 outflows=11800000; contribution ok
PASS  owner-transfer privacy: admin/manager/cashier see no groups/personal/draw rows — all non-owners blind; admin draw denied: actor must be owner of both workspaces
PASS  cross-user isolation: outsider sees nothing of owner workspaces — not a workspace writer
PASS  cross-business isolation: biz member cannot read/write biz2 — not authorized to check out in this workspace
PASS  personal/business separation: cashier no personal, no pos_expenses — manager expenses=1, cashier=0
PASS  archived workspace rejects financial writes — rpc: workspace is archived and read-only | direct: workspace is archived and read-only
PASS  ledger reconciliation: balances = sum(entries), till reconciles — biz entries=1 sum=-5000; personal reconciles
PASS  anon access denied (no JWT) — anon select: permission denied for table workspaces; rpc: permission denied for function create_workspace

SUMMARY 25/30 passed, 5 failed (run mxr2f2zv)
```

## Coverage vs PM Decision 02
Covered live: signup/login, workspace creation + idempotent replay +
mismatch, RBAC (owner/admin/manager/cashier, cashier member-management and
product-write denial, invalid personal role), RLS cross-user isolation,
cross-business isolation, personal/business separation, owner-transfer
privacy for admin/manager/cashier (groups, personal rows, owner_* ledger
rows, personal accounts all invisible; admin draw denied), post_transaction,
transfer, reversal (+double-reversal rejection), refund cumulative cap +
concurrent refunds (exactly 1 of 2), debt create with proceeds + EMI split
+ overpayment rejection, duplicate-line oversell prevention, owner
draw/contribution + consolidated fixture (₹150,000/₹118,000), archived
workspace write rejection (RPC + direct), ledger reconciliation, anon denial.
POS fixture, checkout idempotency, concurrent checkout (exactly one
posting), invoice-number uniqueness under 8 parallel checkouts, and POS
refund (cashier denied / manager OK / concurrent capped) all pass live
after migration 20261217000100 (run mxr2m6uk, 30/30).
Fresh-vs-upgrade: covered 2026-12-17 — fresh `orbis-schema-test`
(migrations 1–6 from scratch) matches upgraded `orbis-dev` counts
(24/24 RLS/30 functions/43 policies) and passes the full suite 35/35
(run mxrawuf0). Not covered by API suite: direct SQL acceptance.sql,
app-level Supabase-mode UI flows (preview/E2E stage, Directive 005
Phases D–E).
