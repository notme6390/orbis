# ORBIS — Partial Refunds Test Results (Directive 006, 2026-12-18)

Actual results only. Branch `feature/pos-partial-refunds` (from Directive
005 closure commit `a0e3c36`, which contains the verified `f4f2de4` tree).
No deployment, no merge, no production. Migration
`20261218000100_pos_partial_refunds.sql` (565 lines) **applied to
orbis-dev 2026-12-18, "Success"** (Suhail copy/paste flow, run once).
Live acceptance then run against orbis-dev: **36/36 PASSED (run
mxt4kzv4)** — see below. Preview deploy/E2E still pending approval.

## Unit/domain tests — PASS
`npm test`: **57/57** (8 files; was 46/46, +11 new in
`packages/business/src/__tests__/partial-refunds.test.ts`).
- **Test A** 4×₹100+5% = ₹420; refunds 1/2/1 = ₹105/₹210/₹105, remaining
  ₹105 after second, additional refund rejected. Credit notes CN-000001/2/3.
- **Test B** ₹500−₹50+5% = ₹472.50; partials sum exactly 47250 paise;
  discount portions sum 5000, tax portions sum 2250 (first tax 563 paise,
  cumulative round-half-up of 562.5).
- **Test D** exact idempotent replay returns existing refund; stock,
  balance, audit count, refund count unchanged.
- **Test E** same key, different payload → rejected.
- Mixed tax rates (5%/12%), multiple items, ₹7.77 discount fractional
  allocation: partials reconcile to the paise (total/tax/discount).
- One-paise lines, over-quantity, zero quantity, foreign item, duplicate
  selections aggregating past cap, cashier denial, missing reason.
- Inventory: default no restock (full + partial); consumed no restock;
  damaged restock rejected; resellable restock + movement record.
- Reporting: gross on sale date, refunds negative on refund date by
  settlement method; monthly report, tax-by-rate summary; Orbis One
  monthly flows count each refund once (42000−10500=31500).
- Archived workspace rejects refunds. Preview calc = posted calc.

## Live acceptance vs orbis-dev — PASS 36/36 (run mxt4kzv4, 2026-12-18)
`node supabase/tests/acceptance-live.mjs` with genuine Auth JWTs
(owner/admin/manager/cashier/outsider, fictional data, publishable key
only). All 35 prior checks still pass plus the new Directive 006 check:
- **Test A live:** 4×₹100+5% = ₹420; partials 1/2/1 = ₹105/₹210/₹105,
  remaining after final = 0, additional refund rejected
  ("already refunded"). Credit notes CN-000002/3/4 (CN-000001 was the
  preceding full-refund check in the same workspace).
- **Test C live concurrency:** two simultaneous partial refunds of
  quantity 2 against remaining 3 — exactly 1 succeeded, 1 rejected.
- **Test D:** exact idempotent replay → `idempotent_replay: true`.
- **Test E:** same key, different payload → rejected.
- Cashier partial refund RPC denied ("cashiers cannot refund");
  cashier reads 0 `pos_refunds` rows (RLS).
- Inventory: stock 10−4+1 = 7 (only resellable-confirmed unit
  restocked); full-refund check: stock stays 3, **no default restock**
  under Directive 006 policy.
- Ledger reconciliation, isolation, privacy, archived-workspace and
  anon checks all still PASS. SUMMARY 36/36, exit 0.

## SQL migration — PASS locally (embedded Postgres) and live (above)
All 7 migrations applied in order to PGlite (embedded Postgres, auth stub)
via `supabase/tests/partial-refunds-local.mjs`, then exercised:
- Tests A (10500/21000/10500, CN-000001…), B (11813+35437=47250), D replay,
  E mismatch rejection — all as specified.
- Cashier RPC denied; outsider (cross-workspace) denied; manager allowed.
- Over-refund after full refund rejected; till balance back to 0;
  3 refunds = 3 items = 3 credit notes = 3 `sale_refund` txns = 3 audits;
  order `refunded`, invoice `credited`, refunded_paise 42000.
- Stock 10−4+1 = 7 (only the resellable-confirmed unit restocked).
- Full-refund wrapper `pos_refund_order`: works, **no restock by default**
  (stock unchanged), credit note issued.
- Immutability trigger rejects UPDATE on `pos_refunds`.
- RLS: cashier sees 0 refund/credit-note rows; manager sees them.
- **Test C (true concurrency)** cannot run on single-connection PGlite;
  serialization is by `SELECT … FOR UPDATE` on the order row + advisory
  idempotency lock. **Verified live** in run mxt4kzv4 (above).

## Typecheck / lint / build — PASS
- `npm run typecheck`: Money, POS, One all pass.
- `npm run lint` (`--max-warnings=0`): all pass.
- `npm run build`: all three apps compiled, static pages generated.
- `npm audit`: blocked locally (registry policy); **CI #106 on
  `63894ad` green**, including the `npm audit --audit-level=high` gate
  and full audit report. No dependencies changed in this milestone.

## UI E2E / screenshots — NOT RUN
No browser E2E or screenshots this milestone (no deployment authorized).
Refund workflow is implemented in the POS Orders view (line picker, qty
steppers capped at remaining, restock toggle default off, condition,
reason, settlement method/account, preview, review→confirm, processing
state, credit-note view/print/download, refund history) and must be
verified on a preview after migration + deploy approval. Mobile layout
uses the existing responsive patterns but is unverified (Phase G backlog).

## Remaining before PM acceptance
1. ~~Apply migration to orbis-dev~~ — done 2026-12-18, Success.
2. ~~Live acceptance 36 checks~~ — done, 36/36 (run mxt4kzv4).
3. ~~CI green on feature branch~~ — CI #106 green on `63894ad`.
4. One batched POS preview deployment + browser E2E + screenshots
   (desktop + mobile) — pending approval, not yet run.
