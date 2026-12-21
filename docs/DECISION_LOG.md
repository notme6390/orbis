# ORBIS — Decision Log (ADRs)

Decisions adopted 2026-12-15 when Suhail waived the phase gates ("make the full
project then we will audit") and the Phase 0 recommendations were taken as defaults.
Each ADR records context, decision, and consequence. Anything the audit reverses gets
a superseding ADR — entries are never silently edited.

---

## ADR-001 — V2 package names
**Context:** Headquarters master plan named packages `database/finance/validation/config`;
the V2 shared standard names them `db/money/personal/business` (+ `ui`, `auth`).
**Decision:** Adopt V2 names: `packages/db`, `packages/money`, `packages/personal`,
`packages/business`, `packages/ui` (and `packages/auth` if/when needed).
**Consequence:** Master plan package list is superseded on this point; domain logic
lives in `personal`/`business` so Orbis One composes packages instead of copying app code.

## ADR-002 — No transfer-links table
**Context:** Spec listed a transfer-links table alongside transactions/entries.
**Decision:** An internal transfer is one `transactions` row of type `transfer` with two
zero-sum entries. No link table.
**Consequence:** One source of truth; a link table could only duplicate and disagree.
(Cross-workspace owner transfers are different — two headers genuinely need the
`owner_transfer_groups` link row; see ADR-009.)

## ADR-003 — Refunds reduce expenses in the refund month
**Context:** A refund could restate the original expense month or count when received.
**Decision:** Refund counts in the month it occurs (cash reality), linked to the original
via `related_transaction_id`, same category.
**Consequence:** Closed months are never restated by refunds; budget utilization for the
refund month improves. Reversals are different: a reversed original + its reversal are
both excluded from reports, which does restate — acceptable because a reversal means
"this entry was wrong", while a refund is a real later event.

## ADR-004 — Reversal-only corrections
**Context:** Editing/deleting posted financial rows destroys auditability.
**Decision:** Posted transactions are never edited or hard-deleted. Correction =
reversal transaction (negating entries, `reversal_of_id`, reason in notes) + a new
correct transaction. Accounts/categories/products/goals are archived, not deleted.
Audit records are append-only for everyone.
**Consequence:** History and reports are reproducible; UI must make correction flows
first-class. Finalized POS invoices have no void/refund until that workflow is built
and tested — an explicit MVP limitation, not an oversight.

## ADR-005 — Demo/local mode alongside Supabase mode
**Context:** Portfolio/demo use should not require provisioning cloud resources or
expose real data; development must proceed before any Supabase project is approved.
**Decision:** Apps support a demo/local mode with fictional data, clearly labelled,
in addition to Supabase mode. Demo data is never presented as real records, and
`supabase/seed.sql` contains fictional data only and no-ops without demo auth users.
**Consequence:** Demo mode must never silently fall back in a production deployment;
mode selection is explicit configuration (see DEPLOYMENT.md).

## ADR-006 — One shared Supabase project for all three apps
**Context:** Separate projects per product would make atomic cross-workspace owner
transfers impossible without a data migration + identity remapping, or a saga that can
half-post.
**Decision:** One dedicated ORBIS Supabase project — one Auth pool, one Postgres
database, one migration history — shared by Money, POS, and One from day one.
Environments (dev/preview/production) are separated; products are not. Separate from
Zylocart absolutely; no Zylocart resources are reused.
**Consequence:** Same user id owns personal + business workspaces ("owner of both" is a
membership check). A bad migration can affect all three apps, so migration discipline
(append-only, reviewed, tested against Postgres) is load-bearing. Sessions do not
automatically carry across different app domains.

## ADR-007 — POS posts to the ledger
**Context:** If POS sales/expenses lived only as orders/invoices, Orbis One could not
derive business cash and would have to invent it.
**Decision:** `pos_checkout` posts a `sale` transaction + entry to a business asset
account (till/bank/wallet) in the same DB transaction as order/payment/invoice;
`post_pos_expense` likewise posts `business_expense`. Orders/expenses link back via
`ledger_transaction_id`.
**Consequence:** One ledger model consolidates cleanly; checkout requires a settlement
account to exist. Tax collected sits inside the sale total in the till account —
reports must split net-of-tax vs tax and never call tax revenue (a separate tax-payable
liability account is future work).

## ADR-008 — Tax-exclusive POS pricing
**Context:** Menu prices could include tax or have tax added; the Phase 0 fixture
(₹350 − ₹20 + 5% = ₹346.50) assumes tax added on top.
**Decision:** Tax-exclusive: taxable = subtotal − allocated discount; per-line tax =
round-half-up(taxable × rate_basis_points / 10000), rounded once per line.
Discount allocation is proportional with largest-remainder rounding, exact to the paise.
**Consequence:** A business whose menu prices include tax is not correctly served yet;
adding a per-business `prices_include_tax` policy is a future migration + checkout
branch, snapshotted on the invoice. The 5% fixture rate is illustrative, not a GST claim.

## ADR-009 — Owner transfers: two headers + group, sole-proprietor classification
**Context:** One header spanning two workspaces would break workspace-scoped RLS;
classification differs by business structure.
**Decision:** Each side posts its own header (`owner_draw_out/in`,
`owner_contribution_out/in`) in its own workspace, linked by `owner_transfer_groups`.
Only the owner of **both** workspaces can post/reverse. MVP classification is
sole-proprietor only: draw = drawings (not business expense, not personal income);
contribution = capital introduced (not revenue, not personal expense). Loan/salary/
distribution are reserved, not enabled. Reversal posts the opposite-direction movement
linked via `reversal_of_group_id` with a mandatory reason; it may drive a recorded
balance negative (allow with visible warning — records stay honest).
**Consequence:** Staff see at most the business-side header in their workspace;
the group row itself requires membership in both workspaces. Whether admin/manager may
see the draw amount in reconciliation is still an open product decision for the audit.

## ADR-010 — Orbis One: business summary + deep link, not embedded checkout (MVP)
**Context:** Embedding full POS checkout in One doubles the regression/printing/offline
surface.
**Decision:** One MVP = consolidated overview + personal module + business
summary/reports + owner transfers + unified history/export, deep-linking to the POS
app for billing. Full in-One checkout is a later phase, only as package composition.
**Consequence:** Billing stays single-implementation; One's genuine new work is unified
identity/navigation, cross-workspace authorization, atomic transfers, consolidated
reporting with elimination, and reconciliation — reused Money/POS code is not claimed
as new independent work.

## ADR-011 — Integer paise, signed balances, opening as excluded entry
**Context:** Floating-point money and stored balance columns both corrupt quietly.
**Decision:** All money is `bigint` paise; balances derive from signed entries
(liability owed = negative); opening balance is an `opening` transaction excluded from
income/expense reports; idempotency keys are unique per workspace with payload-hash
mismatch detection.
**Consequence:** `bigint` serializes as string at JSON boundaries — app code must not
route money through JS `number` arithmetic.

## Open decisions carried to audit
- Repository creation/visibility and who provisions the ORBIS Supabase project
  (no GitHub push, cloud provisioning, spending, or public deployment without Suhail's approval).
- Invoice series format/reset scope (schema supports `period_key`; default never resets).
- Staff visibility of business-side draw amount (ADR-009).
- Multi-business UI scope; consolidated net worth (deferred — combined cash only).
- Cashier discount cap default (schema default 0 bp).

## PM Decisions 01–10 (2026-12-16) — preparation phase
Recorded in full in `docs/audit/PM_DECISIONS.md`. Summary: merge/production
NOT approved; SQL acceptance (fresh + upgrade, real JWTs, exactly-one-posting
concurrency) required before merge and NOT YET EXECUTED; partial POS refunds
approved after DB validation; owner-privacy least-privilege matrix (owner
full; admin no owner-draw/personal; manager ops + authorized refunds, no
owner-draw/personal/unrestricted ledger; cashier billing only); debt
linked-liability approved, capitalized interest deferred; 12-corrections list
directed (verbatim items to be filed in-repo — not reconstructed) with
Asia/Kolkata default timezone; branch strategy `audit-fixes`, patch/VS Code,
PR preferred, no force-push; blocked `npm audit` ≠ pass; preview deployments
only after DB tests + Suhail authorization; audit deliverables in
`docs/audit/`. Supabase provisioning approved in principle by PM, awaiting
Suhail account authorization — not done. Nothing merged/pushed/deployed in
this phase; Zylocart untouched.

## 2026-12-17 — Repository visibility
notme6390/orbis was verified public (contrary to the original private choice; no secrets exposed). Founder Suhail PM decided: keep the repository public for portfolio purposes. This supersedes the private-destination requirement for the audit-fixes push; credential scan must still pass before any push.

## 2026-12-17 — ORB-004 database acceptance passed 30/30
Dedicated free `orbis-dev` Supabase (ap-south-1) provisioned with Suhail's
authorization; migrations 1–5 applied, then fix-forward
`20261217000100_pos_checkout_safeupdate.sql` after live acceptance exposed
`pos_checkout` failing under Supabase `pg_safeupdate`
(`UPDATE requires a WHERE clause`). Re-run of
`supabase/tests/acceptance-live.mjs` with genuine JWTs: **30/30 passed**
(run mxr2m6uk). Merge into `main` and production deployment remain NOT
approved pending PM review; preview deployments require Suhail's
authorization (Decision 09); partial POS refunds are the next milestone
(Decision 03).

## 2026-12-18 — PM Directive 006 partial refunds implemented (local)
Directive 005 closed; freeze lifted only for partial POS refunds & credit
notes on `feature/pos-partial-refunds`. Decisions applied: cumulative
round-half-up allocation from original snapshots with exact final
remainder; default NO restock for full and partial refunds (resellable
confirmation only); credit notes `CN-000001` workspace series with
configurable period key; owner/admin/manager only, cashier denied in UI,
RPC and RLS reads; finalized refund records immutable. GST compliance not
claimed. Migration not yet applied to orbis-dev; merge/production remain
NOT approved.

## 2026-12-18 — Directive 006 conditionally closed; Directive 007 preparation
PM accepted 59/59 tests, 36/36 live acceptance, 7 migrations, CI #115,
partial-refund E2E, concurrency, exact reconciliation, credit notes,
inventory controls. Carried forward (not waived): direct PDF generation,
credit-note reversal, customer information, mobile E2E, thermal printer
testing, GST verification before commercial use, remaining browser
regression coverage. Housekeeping: limitations/status updated, dependency
audit verified via CI authority (local audit blocked, not a pass),
separate PR `feature/pos-partial-refunds` → `audit-fixes-full` to be
prepared, PR #1 merge production implications documented in
`docs/audit/DIRECTIVE_007_GAP_ANALYSIS.md` §7. Gap analysis prepared for
PM review; no major implementation, merge, production deployment, paid
infrastructure, or destructive DB change without approval.
