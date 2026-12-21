# ORBIS — Directive 006 Final Verification Report
## Partial POS Refunds & Credit Notes

**Date:** 18 December 2026  
**Branch:** `feature/pos-partial-refunds`  
**Remote head / verified commit:** `3c20117`  
**Status:** Submitted for PM closure. PR #1 unmerged; production unchanged.  
**Evidence basis:** Existing test, live-acceptance, CI and preview E2E results
only — no test was repeated for this report. Fictional data throughout.

## 1. Summary of results

| Check | Actual result |
|---|---|
| Unit/domain tests | **59/59 PASS** (8 files; baseline 46/46, +13 new) |
| Live DB acceptance (orbis-dev, genuine JWTs) | **36/36 PASS** (run `mxt4kzv4`, exit 0) |
| Embedded-Postgres migration exercise | PASS (all 7 migrations in order) |
| Typecheck / lint / build | PASS (Money, POS, One; lint `--max-warnings=0`) |
| CI on remote head `3c20117` | **CI #115 SUCCESS** (1m52s; Vitest 59, typecheck, builds; head checks 5/5 incl. Vercel orbis-pos). Earlier CI #106 green on `63894ad` incl. `npm audit --audit-level=high` gate |
| Preview E2E (partial refunds) | PASS (see §10) |
| `npm audit` locally | Blocked by registry policy — not claimed as a pass; CI audit gate is the authority |

## 2. The 13 new automated test cases — all PASS

11 in `packages/business/src/__tests__/partial-refunds.test.ts` (initial
Directive 006 set), plus 2 added with the E2E fixes in local commit
`8b79868` (uploaded to remote head `3c20117`):

1. **Test A** — ₹105 + ₹210 + ₹105 = ₹420 (4 × ₹100 + 5% tax), remaining
   ₹105 after second refund, additional refund rejected.
2. **Test B** — combined partial refunds equal exactly ₹472.50
   (₹500 − ₹50 discount + 5% tax).
3. **Tests D+E** — exact idempotent replay returns existing refund with no
   extra posting; same key with different payload rejected.
4. Default no restock; consumed/damaged never restock; resellable restocks
   with movement record.
5. Full refund also defaults to no restock; explicit restock restores.
6. Multi-item mixed-rate (5%/12%) partials reconcile to the paise.
7. One-paise line split across quantities never goes negative, sums exact.
8. Over-quantity, zero quantity, foreign item, cashier, missing reason —
   all rejected.
9. Daily/monthly/tax reports: gross on sale date, refunds negative on
   refund date.
10. Archived workspace rejects refunds.
11. `computePartialRefund` preview matches posted refund.
12. Legacy full refund + partial refund: report entries = count,
    sum = `refundsPaise` (E2E fix — refund report count/list mismatch).
13. `lastBusinessDates`: 7 distinct consecutive dates across DST
    (E2E fix — report date grouping), in
    `packages/personal/src/__tests__/decisions-04-06.test.ts`.

## 3. Database migrations and live acceptance

Migrations applied to **orbis-dev** in order (previously applied migrations
never modified; fix-forward only):

1. `20261215000100_core.sql`
2. `20261215000200_personal.sql`
3. `20261215000300_pos.sql`
4. `20261215000400_one.sql`
5. `20261216000100_audit_fixes.sql`
6. `20261217000100_pos_checkout_safeupdate.sql`
7. `20261218000100_pos_partial_refunds.sql` (565 lines) — applied
   2026-12-18, **"Success. No rows returned"**, run once.

Directive 006 schema: `pos_refunds`, `pos_refund_items`, `credit_notes`,
`pos_credit_note_sequences`; workspace isolation, FKs, unique identifiers,
immutability triggers (UPDATE on `pos_refunds` rejected — verified),
atomic RPC with order-row `SELECT … FOR UPDATE` + advisory idempotency
lock, audit logging, RLS (cashier reads 0 refund/credit-note rows;
manager reads them). Compatibility with existing full-order refund records
preserved (`pos_refund_order` wrapper; legacy refunds unified in reporting,
test 12 above).

**Live acceptance 36/36 (run `mxt4kzv4`)** against orbis-dev with genuine
Auth JWTs (owner/admin/manager/cashier/outsider, fictional data,
publishable key only, no service-role): all 35 prior checks (isolation,
privacy, ledger reconciliation, archived workspace, anon) still pass,
plus the Directive 006 check (§4–§8).

## 4. Multiple and concurrent partial refunds

- **Multiple (Test A, live):** 4 × ₹100 + 5% = ₹420; partials 1/2/1 =
  ₹105/₹210/₹105; remaining after final = 0; additional refund rejected
  ("already refunded"). Original invoice preserved.
- **Concurrent (Test C, live):** two simultaneous partial refunds of
  quantity 2 against remaining 3 — **exactly 1 succeeded, 1 rejected**.
  No excessive quantity or amount. (True concurrency cannot run on
  single-connection embedded Postgres; it was verified live, not claimed
  from the local run.)
- Embedded-Postgres exercise: 3 refunds = 3 refund items = 3 credit notes
  = 3 `sale_refund` transactions = 3 audit records; order `refunded`,
  invoice `credited`, `refunded_paise` 42000; till balance back to 0.

## 5. Discount, tax and refund reconciliation (exact, integer paise)

Allocation: cumulative round-half-up per original line component
(subtotal / allocated discount / tax) by refunded quantity, from original
invoice snapshots (not current prices); final eligible refund takes the
exact remainder. Any partial sequence sums to the invoice total, discount
total and tax total to the paise (domain + SQL parity).

- Test A: 10500 + 21000 + 10500 = **42000 paise**.
- Test B: 11813 + 35437 = **47250 paise**; discount portions
  1250 + 3750 = **5000**; tax portions 563 + 1687 = **2250**
  (first tax = cumulative round-half-up of 562.5).
- Mixed tax rates (5%/12%), multiple items, ₹7.77 discount fractional
  allocation: partials reconcile to the paise (total/tax/discount).
- Ledger: one `sale_refund` transaction per refund on the actual refund
  date, related to the original sale; original sale stays gross on the
  sale date; account balance returns to pre-sale after full refund.
- Preview E2E reports (Dec 2026): Gross ₹630, Refunds ₹315, **Net ₹315**,
  net tax ₹15.

## 6. Credit notes — generation, numbering, PDF

- One credit note per finalized refund, issued atomically; format
  `CN-000001`, `CN-000002`, …; workspace-specific gapless sequence
  (`pos_credit_note_sequences`) under sequence-row lock; configurable
  accounting period (`period_key`, e.g. `FY2026-27`; POS UI uses default).
- Live evidence: Test A issued CN-000002/3/4 (CN-000001 was the preceding
  full-refund check in the same workspace). Preview E2E: CN-000001 and
  CN-000002, ₹105 each (₹100 + ₹5 tax), original invoice total preserved
  at ₹315, invoice print view "PARTIALLY CREDITED".
- Contents: immutable snapshot — business info (owner-supplied only),
  credit-note number, original invoice reference, refund date, refunded
  products/quantities, per-line discount portion and tax adjustment,
  subtotal/discount/tax/total, settlement method (recorded only; no
  payment processing implied), reason, authorized employee ID.
- **PDF status (honest):** credit-note view in-page; print / Save-as-PDF
  via browser print; downloadable standalone HTML. **No PDF-generation
  library and no separately verified PDF file output**; direct
  thermal-printer output unverified. **GST/statutory compliance is NOT
  claimed** — requirements not verified against official sources.
  Credit notes cannot be voided/reversed in this milestone; customer
  identity is not captured. See `CREDIT_NOTE_SPECIFICATION.md`.

## 7. Inventory — default no-restock and optional restock

- Default: **DO NOT RESTOCK** (full and partial). Optional restock only on
  explicit resellable/reusable confirmation; consumed/damaged never
  restock (damaged restock rejected). Refunded qty, restocked qty, reason,
  authorized employee and inventory movement recorded.
- Live: stock 10 − 4 + 1 = **7** (only the resellable-confirmed unit
  restocked); full-refund check stock stayed **3** — no default restock
  confirmed live under Directive 006 policy.
- Preview E2E: sale stock 8 → 5; refund #1 (no restock) stock unchanged;
  refund #2 (restock ticked) stock 5 → 6.

## 8. Authorization and duplicate prevention

- Owner/admin/manager authorized within their workspace; **manager refund
  PASS** (embedded Postgres + prior live checks); **cashier denied** at
  RPC ("cashiers cannot refund", live) and reads 0 `pos_refunds` rows
  (RLS, live) — enforcement in DB policies/RPC, not only hidden UI.
  Cross-workspace outsider denied. Owner financial privacy preserved
  (prior 35 checks still pass).
- **Duplicate prevention (Test D, live):** exact replay →
  `idempotent_replay: true`, no additional stock/ledger/audit posting.
  **Test E (live):** same key, different payload → rejected.
  Over-quantity/over-refund after full refund rejected; UI quantity
  clamped to remaining refundable (E2E: entering 3 clamped to 2).

## 9. Orbis One consolidated reporting

- Domain test: Orbis One monthly flows count each refund **once**
  (42000 − 10500 = 31500); no duplication or omission. Daily/monthly POS
  reports: gross on sale date, refunds negative on refund date by
  settlement method; tax summary by rate nets refund tax.
- Orbis Money workspaces unaffected by POS refunds. All three apps
  typecheck/lint/build PASS after shared-package changes.

## 10. Preview deployment and E2E evidence

- **Preview:** https://orbis-pos-git-feature-pos-partial-refunds-suhailpmtdr2222-6269.vercel.app
- **Actual deployed commit SHA:** `3c20117` (branch head; Vercel orbis-pos
  preview Ready for this commit; Preview env = orbis-dev, Supabase mode,
  workspace "E2E Test Store", Owner role). Earlier E2E preview was commit
  `587247b` (https://orbis-ohwfipkwo-suhailpmtdr2222-6269.vercel.app).
  Production orbis-pos remained on `main`; public demos untouched.
  No manual deployment was triggered for the fix verification — the
  preview auto-built from the branch push.
- **E2E 1 (`587247b`):** INV-000004, 3 × ₹100 + 5% = ₹315; partial refund
  ₹105 (no restock) → CN-000001, remaining ₹210; over-refund clamp
  verified; partial refund ₹105 (restock) → CN-000002; final
  "PARTIALLY REFUNDED (₹210 of ₹315)", refund history and reports correct.
- **E2E 2 (`3c20117`, after fixes):** INV-000005 ₹210; partial refund ₹105
  → Orders list refreshed **in place without reload** to
  "PARTIALLY REFUNDED (₹105 of ₹210)", banner "Refund recorded; credit
  note issued. Original invoice preserved."
- **Screenshots:** captured during the browser E2E sessions at each step,
  but **no saved screenshot files/paths are available** to attach;
  none are fabricated. Mobile-width screenshots not captured (viewport
  tooling limitation) — Phase G.

## 11. Defects found, fixed, and remaining limitations

Fixed during Directive 006 verification (local `8b79868`, in `3c20117`):
1. Stale Orders list after sale/refund (Supabase refund fell through to
   demo path; reload skipped on throw) — fixed; re-verified in E2E 2.
2. Reports last-7-days date grouping (fixed 24h subtraction across DST;
   locale-dependent date format) — fixed; test 13.
3. Refund report count/list mismatch (legacy full refunds counted but not
   listed) — fixed; test 12.

Remaining / known limitations (not dressed up):
- GST credit-note compliance NOT claimed; no PDF library (browser
  print-to-PDF + HTML download only); thermal printing untested on
  hardware; credit-note void/reversal not implemented; customer identity
  not captured.
- Mobile/responsive E2E and screenshots unverified (Phase G backlog);
  remaining untested Phase E browser workflows stay in the E2E backlog —
  core smoke tests are not comprehensive coverage.
- `npm audit` blocked locally; CI gate is the authority (green).
- Disposable `orbis-schema-test` deletion still requires Suhail's explicit
  confirmation. Vercel Hobby is non-commercial — revisit before paid use.
- `KNOWN_LIMITATIONS.md` Directive 006 header predates migration/live/
  preview completion; this report and `PARTIAL_REFUNDS_TEST_RESULTS.md`
  carry the current status.

## 12. Branch and PR structure

- **`feature/pos-partial-refunds`** — Directive 006 branch, based on the
  verified `audit-fixes-full` tree (via Directive 005 closure `a0e3c36`
  locally). Remote head **`3c20117`**; CI #115 green.
- **PR #1** (`audit-fixes-full` → `main`) — **open and unmerged**.
  **Directive 006 changes are NOT included in PR #1**; they live only on
  the separate feature branch, keeping PR #1 independently reviewable.
  No PR has been opened for the feature branch yet.
- Production and public demos unchanged; no merge, no production
  deployment, no paid infrastructure, Zylocart untouched.

## 13. Supporting documents

- `docs/audit/PARTIAL_REFUNDS_TEST_RESULTS.md`
- `docs/audit/CREDIT_NOTE_SPECIFICATION.md`
- `docs/audit/FINANCIAL_RECONCILIATION.md` (Directive 006 section)
- `docs/audit/PARTIAL_POS_REFUNDS_PLAN.md`
- `docs/audit/KNOWN_LIMITATIONS.md`
- `docs/PROJECT_STATUS.md`, `docs/DECISION_LOG.md`

Submitted for PM closure of Directive 006. No unrelated development
performed.
