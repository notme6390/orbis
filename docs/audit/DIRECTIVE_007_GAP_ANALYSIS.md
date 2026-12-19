# ORBIS — Directive 007 Feature Gap Analysis

**Date:** 18 December 2026 · **Prepared for PM review — no implementation started**
**Basis:** `docs/ORBIS_MASTER_PLAN.md` (original product specs, 2026-12-15),
Phase 0 contracts/ADRs in `docs/DECISION_LOG.md`, PM Decisions 01–10 and
Directives 003–006, actual code on `feature/pos-partial-refunds`
(remote verified head `3c20117`, CI #115), live evidence in
`DIRECTIVE_006_FINAL_REPORT.md`, `PARTIAL_REFUNDS_TEST_RESULTS.md`,
`SQL_ACCEPTANCE_RESULTS.md`, `KNOWN_LIMITATIONS.md`, `UI_UX_BACKLOG.md`,
`E2E_TEST_PLAN.md`.

**Classification key:** **FV** Fully implemented and verified ·
**IU** Implemented but unverified · **PI** Partially implemented ·
**M** Missing · **D** Deferred (explicit decision) ·
**X** Requires external integration/approval.
Effort: S ≤1 day, M 2–5 days, L 1–3 weeks, XL >3 weeks (single engineer,
incl. tests/docs). Priority: P0 before any real-user/commercial use,
P1 next milestone, P2 soon after, P3 backlog.

> Honesty rule: "verified" requires automated test, live DB acceptance,
> or preview E2E evidence named in the cited docs. Demo-mode-only or
> code-inspected features are IU at best. Core smoke tests are not
> comprehensive browser coverage.

## 1. Cross-cutting platform

| # | Feature (original spec) | Apps | Class | Evidence / gap | Dependencies | Effort | Priority | Acceptance criteria |
|---|---|---|---|---|---|---|---|---|
| 1.1 | Standalone codebase, 3 independently deployable apps, monorepo shared packages | All | FV | Builds pass ×3; Vercel demos + previews deployed per app | — | — | — | CI build ×3 green on head |
| 1.2 | Integer-paise money, no float money, exact allocation | All | FV | 59/59 tests incl. fractional allocation | — | — | — | Existing suite stays green |
| 1.3 | Supabase Auth + RLS workspace isolation, deny-by-default | All | FV | Live acceptance 36/36 genuine JWTs; outsider/anon denied | orbis-dev | — | — | Acceptance suite green |
| 1.4 | Idempotency + duplicate prevention (checkout, refunds, transfers) | All | FV | Tests D/E live; concurrent checkout/refund exactly-one | — | — | — | Replay/mismatch tests green |
| 1.5 | Audit records for financial/privileged changes | All | PI | Refund/checkout audits verified; not every admin/profile change proven audited live | Schema review | M | P2 | Matrix of audited actions + tests per action |
| 1.6 | Demo/local mode, fictional labelled data | All | FV | Demos live; multi-tab anti-clobber added | — | — | — | Demo never silent fallback in prod config |
| 1.7 | PWA installable, offline where reliable (IndexedDB) | All | PI | Manifest+SW shell only, shell-only cache; install untested on device; **no offline writes/IndexedDB queue** | Device testing; sync design | L | P1 (POS) / P3 (Money/One) | Install on real Android+iOS; offline sale queues, syncs exactly once, conflicts surfaced |
| 1.8 | Responsive mobile/tablet/desktop + accessibility | All | IU | Responsive patterns exist; mobile E2E/screenshots unverified; a11y audit pending (focus trap, 44px, contrast, keyboard) | Viewport tooling/device | M | P1 | 360/390/768/1024/1440/1920 screenshots; keyboard-only checkout; WCAG AA contrast check |
| 1.9 | Light/dark themes, shared UI, brand (navy+emerald) | All | IU | Implemented; parity/typography audit pending (Phase G) | — | S | P3 | Visual audit both themes, all tabs |
| 1.10 | TEST ENVIRONMENT indicator on previews | All | M | Directive 005 requirement; not visible on sign-in/app | Env flag | S | P1 | Banner on every preview screen incl. sign-in; absent in prod/demo-labelled correctly |
| 1.11 | Error/loading/empty states, inline errors | All | PI | Top banner can be off-screen; audit all forms pending | — | M | P2 | Every form error visible at point of action; duplicate-submit disabled |
| 1.12 | Automated unit/integration/E2E testing | All | PI | 59 unit/domain + 36 live DB; **browser E2E is manual smoke only**, no Playwright suite | Playwright + preview auth fixtures | L | P1 | Playwright suite for E2E_TEST_PLAN core flows in CI/preview, mobile+desktop |
| 1.13 | Dependency security (`npm audit`) | All | FV* | *CI authority: CI #106/#115 green incl. audit gate (0 high/critical; earlier full audit 0 vulns). Local audit blocked by registry policy — not a pass, not counted | CI | S | P2 | Audit result recorded per release head from CI log |
| 1.14 | React/Next version currency | All | PI | Next 15.5.31 patched; React pinned 19.1.1 (19.1.2/19.1.10 break prerender); Supabase JS libs outdated | Upstream compat | M | P2 | Upgrade branch builds+tests green or documented pin re-verified per release |
| 1.15 | Backups/restore, data retention, account deletion | All | M | Not implemented/tested; Money account deletion gated | Supabase plan features; policy decision | M–L | P0 before real data | Restore drill from backup succeeds; deletion/export policy documented + tested |
| 1.16 | Production environment (separate DB, email confirmation ON, redirect URLs, rate limits, MFA review) | All | X | Only orbis-dev + disposable schema-test; email confirmation OFF on both (dev only) | Suhail approval; paid-plan decision | M | P0 before real users | Prod checklist in DEPLOYMENT.md all ticked with evidence |
| 1.17 | Commercial hosting terms (Vercel Hobby non-commercial; Supabase free limits/pausing) | All | X | Demos/previews only; terms must be re-verified | Suhail decision/spend | S | P0 before paid use | Written plan decision; no commercial use on Hobby |
| 1.18 | Observability: error tracking, logs, uptime, analytics privacy | All | M | None; sensitive-data logging rules documented only | External service choice | M | P2 | Errors captured without financial payloads; alert test |
| 1.19 | Docs set (ARCHITECTURE, INTEGRATION_PLAN, BRAND_GUIDELINES, ROADMAP, CHANGELOG) | All | PI | Master plan/status/decisions/schema/security/deployment exist; 5 named docs missing | — | M | P3 | Docs exist and match code |
| 1.20 | Screenshots for README/portfolio | All | PI | Desktop E2E captures in-session, no saved files; mobile none | Capture session | S | P2 | Saved real screenshots linked in README |

## 2. Orbis Money (personal finance)

Original spec: income/expense, accounts, transactions, transfers, monthly
budgets, savings goals, debt management, recurring expenses, analytics,
import/export, installable PWA.

| # | Feature | Class | Evidence / gap | Dependencies | Effort | Priority | Acceptance criteria |
|---|---|---|---|---|---|---|---|
| 2.1 | Accounts cash/bank/wallet/savings/credit-card liability, opening balance excluded | FV | Domain tests + Money preview E2E (₹10k opening, ₹15k, ₹13,800, reload persists) | — | — | — | Fixture + preview numbers reconcile |
| 2.2 | Income/expense/refund, categories, search | FV | Tests + preview; uncategorised grouping fixed | — | — | — | Category totals = ledger |
| 2.3 | Atomic transfers, reversal-only corrections | FV | Domain + live acceptance | — | — | — | Zero-sum entries; reversal restores balances |
| 2.4 | Monthly budgets + utilization | FV | Fixture 80%; budget upsert aligned | — | — | — | Over/under budget exact to paise |
| 2.5 | Savings goals + contributions | IU | Implemented; browser E2E + live RPC-ization of contributions not proven | E2E suite | S (verify) | P2 | Preview E2E goal lifecycle vs DB |
| 2.6 | Recurring bills/subscriptions, mark-paid | PI | Implemented; `quarterly` SQL/domain mismatch known; reminders in-app only, no push | Migration fix-forward | M | P2 | All frequencies incl. quarterly, month-end clamp, live test |
| 2.7 | Debts: linked liability, EMI principal/interest split, overpayment rejected, net worth | FV | ORB-001 fix + tests + live acceptance | — | — | — | EMI split exact; net worth includes debts |
| 2.8 | Loan proceeds workflow | IU | Domain+RPC built; browser E2E pending | E2E | S | P2 | Preview E2E borrow→spend→EMI reconciles |
| 2.9 | Capitalized interest / restructuring | D | Decision 05 deferred; outstanding>principal rejected | Modelling decision | M | P3 | PM-approved model + migration + tests |
| 2.10 | Analytics/insights (rule-based), charts, reports print/PDF | IU | Implemented, no fabricated analytics; print-to-PDF only; full browser verification pending | PDF decision (3.9) | M | P2 | Report totals = ledger for fixture month |
| 2.11 | CSV import (preview/validation/dup detection) + CSV/JSON export, formula-injection escaped | IU | Implemented; large-file/edge E2E pending | E2E | S | P2 | Import fixture incl. duplicates/errors; export re-import round-trip |
| 2.12 | Bank/UPI account aggregation, auto-sync | X/D | Not in MVP spec; never ask bank credentials (principle) | Regulated aggregator | XL | P3 | Only via licensed AA with consent flow |
| 2.13 | Multi-currency | M | INR/paise only by design | Schema+FX design | L | P3 | PM decision first |
| 2.14 | Shared/family budgets, multi-user personal workspace | M | Single-owner personal model | Permissions design | L | P3 | Role matrix + RLS tests |

## 3. Orbis POS (café/small business)

Original spec: billing, invoices, orders, menu/product management,
inventory, suppliers, business expenses, financial reporting,
employee roles/permissions, thermal receipt printing, offline billing/sync.

| # | Feature | Class | Evidence / gap | Dependencies | Effort | Priority | Acceptance criteria |
|---|---|---|---|---|---|---|---|
| 3.1 | Checkout: search/category grid, cart, dine-in/takeaway, discount (cashier cap), tax-exclusive totals, cash tendered/change, recorded UPI/card | FV | Fixture ₹346.50; preview INV-000001..005; blank-tendered + settlement fixes | — | — | — | Fixture + E2E totals exact |
| 3.2 | Atomic idempotent checkout, serialized immutable invoices, ledger sale posting | FV | Live concurrent checkout exactly-one; 8 parallel unique invoices | — | — | — | Acceptance green |
| 3.3 | Full + partial/line/quantity refunds, multiple per invoice, remaining qty/amount, mandatory reason, history, employee, settlement method | FV | Directive 006: 59/59, live 36/36, preview E2E CN-000001/2 | — | — | — | Tests A–E live (done) |
| 3.4 | Default no-restock; resellable-only optional restock; movement record | FV | Live stock 10−4+1=7; full refund no restock; E2E restock ticked 5→6 | — | — | — | Stock reconciles per policy |
| 3.5 | Credit notes: unique CN series, workspace numbering, period key, contents | FV | Gapless sequence live; immutable snapshot | — | — | — | CN sequence no gaps/dupes under concurrency |
| 3.6 | **Direct PDF generation** for invoices/credit notes | PI | Browser print-to-PDF + HTML download only; no PDF library, no verified PDF file | Library choice (bundle size) | M | P1 | Downloaded PDF opens, text selectable, totals match, 58/80/A4 variants |
| 3.7 | **Credit-note reversal/void** | M | Carried forward from Directive 006 closure | Accounting design (reversal-only) | M | P1 | Reversal restores ledger/stock once, audit, cannot double-reverse |
| 3.8 | **Customer information management** (name/phone on order/invoice/CN, history) | M | Not captured | Privacy/consent design | M | P1 | Optional customer attach; RLS; export; deletion path |
| 3.9 | Products/categories/stock, inventory adjust (atomic), low stock | FV/PI | Create/edit/archive + adjust RPC verified; low-stock alerts IU | — | S | P2 | Adjust lost-update test; low-stock list correct |
| 3.10 | Suppliers | PI | Demo only; **Supabase mode: no table, add unavailable** | Migration | M | P1 | Supplier CRUD live + RLS + purchase link optional |
| 3.11 | Business expenses, dashboard/daily/monthly sales, refund/tax reports, CSV | FV | Reports reconciled E2E (Gross 630/Refunds 315/Net 315); date-grouping + count fixes | — | — | — | Report = ledger by day/month/tax rate |
| 3.12 | Employee roles owner/admin/manager/cashier, least privilege, owner privacy | FV/PI | DB/RPC/RLS verified (manager refund PASS, cashier denied, personal 0 rows); staff invitation/management UI completeness IU | Invite flow design | M | P1 | Invite→accept→role change→revoke E2E; escalation denied |
| 3.13 | Held orders / hold-resume | IU | Listed in build; live E2E pending | E2E | S | P2 | Hold→resume→checkout stock/ledger once |
| 3.14 | Split payments, variants/modifiers, recipes/ingredients/COGS, KOT, multi-branch | D | Explicitly deferred; inventory basic count; no fake profit | Product decisions | L–XL each | P3 | PM scope per item before build |
| 3.15 | Tax-inclusive menu pricing (`prices_include_tax`) | M | Tax-exclusive only (ADR-008) | Migration + checkout branch | M | P1 if café menus incl. tax | Fixture incl.-tax totals/refunds exact |
| 3.16 | **GST compliance** (GSTIN, CGST/SGST/IGST split, HSN/SAC, e-invoice/IRN, returns) | X | NOT claimed; single % tax; needs official-source verification + accountant | External verification; possibly GSP | L–XL | **P0 before commercial invoicing** | Written compliance checklist signed off; invoice fields verified |
| 3.17 | **Thermal printer** 58/80mm hardware, direct printing, cash drawer | IU/X | Browser print CSS only, untested on hardware | Physical printer | M | P1 | Print on real 58+80mm, cut/drawer behaviour recorded |
| 3.18 | Offline billing/sync | PI | See 1.7; online-first only | IndexedDB queue + conflict rules | L | P1 | Airplane-mode sale→sync exactly once |
| 3.19 | Payment processing (UPI/card gateway, verification) | X/D | Recorded only, never processed/verified — by design | Gateway + compliance | XL | P3 | Only with PM/commercial decision |
| 3.20 | Tables/floor plan, kitchen display, online ordering | M/D | Not in MVP | Product decision | XL | P3 | Scope first |

## 4. Orbis One (unified platform)

Original spec: unified auth, separate business/personal workspaces,
business↔personal transfers/contributions, consolidated reporting, shared
financial intelligence, secure workspace switching, multiple businesses,
advanced analytics, strict private separation.

| # | Feature | Class | Evidence / gap | Dependencies | Effort | Priority | Acceptance criteria |
|---|---|---|---|---|---|---|---|
| 4.1 | Unified auth (one Supabase pool), workspace switching | FV | Same account across previews; switching E2E PASS | — | — | — | Cross-app login + switch, no data bleed |
| 4.2 | Owner draws/contributions atomic two-header, sole-proprietor classification, reversal | FV | Preview ₹500 draw reconciled; live acceptance | — | — | — | Balances both sides exact; reversal once |
| 4.3 | Consolidated overview, external flows with owner-transfer elimination | FV | Fixture ₹32,000 / ₹150k / ₹118k; refund counted once (31500) | — | — | — | Consolidated = business+personal−internal |
| 4.4 | Staff privacy (cashier business-only, no personal/aggregates/exports) | FV | Live 0-row personal denial; UI staff view | — | — | — | RLS+UI+export denial tests |
| 4.5 | Unified history + CSV export, reconciliation/link-integrity | IU | Implemented; full browser E2E pending | E2E | S | P2 | Export totals = consolidated report |
| 4.6 | Embedded POS checkout / Money editing inside One | D | ADR-010: summary + deep link MVP | Package composition | L | P3 | No duplicated billing logic |
| 4.7 | Multiple businesses UI | PI | Schema workspaces support it; UI scope open decision | UX design | M | P2 | Create/switch 2 businesses, isolation tests |
| 4.8 | Consolidated net worth (vs combined cash) | D | Deferred open decision | Modelling | M | P3 | PM decision + fixture |
| 4.9 | Shared financial intelligence / advanced analytics | PI | Rule-based insights only; no forecasting/AI claims | Data quality first | L | P3 | Every insight traceable to records |
| 4.10 | Loan/salary/distribution owner-transfer types | D | Reserved, sole-proprietor only (ADR-009) | Tax/accounting advice | M | P3 | Classification verified before enabling |
| 4.11 | Cross-domain session carry (shared subdomain SSO) | X | Separate Vercel domains sign in separately | Custom domain decision | M | P3 | One login across apps on own domain |

## 5. Verification debt (carried forward, Directive 006 closure)

| Item | Class | Effort | Priority | Acceptance |
|---|---|---|---|---|
| Mobile E2E + screenshots (360/390) | IU | M | P1 | Real viewport/device evidence saved |
| Remaining Phase E browser workflows (E2E_TEST_PLAN list) | PI | L | P1 | Playwright/manual matrix with pass/fail per workflow |
| Thermal hardware test | IU/X | M | P1 | See 3.17 |
| GST verification | X | L | P0 commercial | See 3.16 |
| Direct PDF + CN reversal + customer info | PI/M | M each | P1 | See 3.6–3.8 |
| Disposable `orbis-schema-test` deletion | X | S | P2 | Suhail explicit confirmation; evidence preserved (done) |
| README/status honesty refresh (stale "not live-tested" lines) | PI | S | P2 | No stale claims |

## 6. Recommended Directive 007 sequencing (for PM approval)

1. **P0 gates before real/commercial use:** production environment +
   hosting-terms decision (1.16/1.17), backup/restore + deletion (1.15),
   GST verification (3.16). No real financial data until these close.
2. **P1 product completeness:** direct PDF (3.6), CN reversal (3.7),
   customer info (3.8), suppliers live (3.10), staff invite UI (3.12),
   TEST indicator (1.10), mobile E2E + Playwright core suite (1.8/1.12),
   thermal hardware (3.17), offline POS queue design+build (3.18).
3. **P2 hardening:** audit coverage matrix, recurring quarterly fix,
   goals/loan-proceeds/import E2E verification, dependency upgrades,
   observability, screenshots/docs refresh.
4. **P3/deferred:** recipes/COGS, split payments, variants, KOT,
   multi-branch, multi-currency, aggregation, payment gateway,
   advanced analytics — each needs its own PM scope decision.

## 7. PR #1 merge — production deployment implications

- PR #1 is `audit-fixes-full` → `main`, open/unmerged. Directive 006 is
  **not** in PR #1; it is on `feature/pos-partial-refunds` (remote head
  `3c20117` at report time), for which a **separate PR targeting
  `audit-fixes-full`** is to be prepared (housekeeping, not merged).
- **Merging PR #1 into `main` will trigger Vercel Production deployments**
  for all three projects (orbis-money/pos/one track `main` as Production),
  replacing the current public demo builds. Production env has **no
  Supabase env vars**, so the deployed apps remain in demo/local mode with
  fictional data — no real data is exposed by the merge itself — but the
  public demos' code/behaviour will change (audit fixes, in-page refund,
  ungated POS writes in Supabase mode, etc.).
- Merging does **not** apply database migrations anywhere. `orbis-dev`
  already has migrations 1–7 (ahead of `main`); a future production
  Supabase project would still need migrations applied in order +
  acceptance + auth hardening (email confirmation ON) as a separate,
  approved operation.
- Order matters: merge feature PR into `audit-fixes-full` first (after
  approval), re-verify CI/preview, then PR #1 to `main` carries both.
  Merging PR #1 first leaves Directive 006 to be re-targeted to `main`.
- Rollback = revert merge commit on `main` (redeploys previous demo code);
  DB state on orbis-dev is unaffected either way.
- **Neither branch is to be merged without Suhail's approval.** Production
  deployment approval is separate from merge approval if env vars are ever
  added to Production.

## 8. Dependency audit verification (latest head)

- Local `npm audit` re-run 2026-12-18: **blocked** (registry policy 403,
  `policy_denied`) — recorded as blocked, **not a pass**.
- Authority is CI: `.github/workflows/ci.yml` runs full `npm audit`
  report + `npm audit --audit-level=high` gate on every push/PR.
  CI #106 (`63894ad`) and CI #115 (`3c20117`) green, i.e. audit gate
  passed on the latest verified head; no dependency files changed in
  Directive 006. Next head must show its own green CI before closure
  claims are extended to it.
