# Directive 008 — Readiness Report (2026-12-19)

Prepared after Directive 007B.2 Stage C live verification. This report
states what is proven, what is not, and the gates for Directive 008
(integration / next phase). It authorises nothing: **no merge, no
production deployment, no real data, no paid services, Zylocart
untouched.** Every gate below needs separate PM + Suhail approval.

## 1. Verified evidence (actual, not extrapolated)

| Area | Evidence |
|---|---|
| Unit tests | **156/156** (17 files, incl. 9 Stage C) |
| Typecheck / lint / build | Money, POS, One all pass; lint `--max-warnings=0`; e2e tsconfig pass |
| Embedded Postgres | Migrations 1-16 ALL PASS (Stage A/B/C scripts; PGlite caveat: RLS is live-only, RPC role checks via mocked `auth.uid()`) |
| Migration 14 | `20261219000300_directive_007b2_stage_b_closure.sql`, 1,015 lines, md5 `f0c61127d653041cb9a99f28deda8057`, applied **once** to orbis-dev |
| Live acceptance (mig 14) | **46/46 PASS, run `mxthhwt3`** (uncosted pool, count snapshot, archive RPC, unified wastage) |
| Migration 15 | `20261219000400_directive_007b2_stage_c.sql`, 396 lines, md5 `16152162b54497a62eabf0f067b76672`, applied **once** to orbis-dev |
| Live acceptance (mig 15) | **47/47 PASS, run `mxtiqvqs`** (genuine JWTs: manager profitability matched populations reconcile exactly, cashier profitability denied, owner P&L with cash-flow/balance items separate, manager P&L denied, supplier ageing OK) |
| Migrations on orbis-dev | 1-15 applied in order, each once; applied files never edited, fix-forward only |
| Fresh install | Proven **only through migration 6** (see §3) |
| Dependency audit | Local `npm audit` registry-blocked (not a pass); CI audit gate is the authority |
| Playwright Stage C | Spec written/typechecked, **not run locally** (sandbox browser blocked); CI on the Stage C head must confirm |
| Stage C head upload/CI/preview | **Not asserted here** — verify live and record head + CI numbers before any merge decision (last recorded PR #5 remote head `984e6aa` predates Stage C) |

## 2. PR #1-#5 integration matrix (stacked, none merged)

Verify every head/CI status live before acting; heads below are the
last values recorded in repo docs, not live readings.

| PR | Base ← Head | Scope | Migrations | Last recorded evidence | Merge gate / impact |
|---|---|---|---|---|---|
| #1 | `main` ← `audit-fixes-full` | Directive 005 audit fixes (ORB-001..007) | 1-6 | CI green, npm audit 0 at that time, fresh-install 35/35 (`mxrawuf0`) | **Merging redeploys the 3 public demo-mode Vercel productions**; does not apply DB migrations. Needs Suhail approval covering deployments. Merge **last** in stack order. |
| #2 | `audit-fixes-full` ← `feature/pos-partial-refunds` | Directive 006 partial refunds + credit notes | 7 | Head `3c20117`, CI #115 green, live 36/36, preview E2E PASS | Preview only; retarget if #1 lands first. |
| #3 | `feature/pos-partial-refunds` ← `feature/007a-reliability` | Directive 007A PDF, credit-note reversal, customers, Playwright | 8 | Head `0f66764`, CI #157 green, unit 84/84, Playwright 50 pass/6 skip, live 37/37 | Preview only. |
| #4 | `feature/007a-reliability` ← `feature/007b-business-operations` | 007B.1 suppliers/staff/tax-inclusive + ORB-008..013 | 9-11 | Head `c74903e`, CI #216/#219 green, auth e2e pass, live 43/43 | Preview only. |
| #5 | `feature/007b-business-operations` ← `feature/007b2-inventory` | 007B.2 Stages A+B+closure+C: inventory, procurement, WAC, recipes/COGS, profitability, P&L, ageing | 12-15 | Mig 12 live 44/44 (`mxtdgy95`), mig 13 live 45/45 (`mxtggrpb`), mig 14 live 46/46 (`mxthhwt3`), mig 15 live 47/47 (`mxtiqvqs`), unit 156/156; Stage C head upload/CI/preview **unverified** | Preview only. Largest surface; fresh-install gap (§3) sits here. |

Rules: strictly sequential stack (each branch contains all prior
work). Merge bottom-up only with PM + Suhail approval per merge,
CI (build/e2e/e2e-auth/audit) green on the exact head, fresh-install
+ schema comparison (§3), full live acceptance re-run, preview
verification, and rollback/fix-forward notes. No destructive rollback
of applied migrations; corrections are new fix-forward migrations.
Older previews run against the newer orbis-dev schema (additive
migrations); verify Money/POS/One sign-in + core flows after each
batch. Public demos stay demo-mode, no Supabase env, until a separate
production decision. Vercel Hobby is non-commercial — revisit before
any paid use.

## 3. Fresh-install plan — NOT done, approval required

Current state: disposable free project **`orbis-schema-test`**
(ref `ysmspulzmnfmccfrfdnd`, Mumbai ap-south-1) has migrations
**1-6 only**, applied fresh 2026-12-17; schema counts matched
orbis-dev at that point (24 tables, RLS 24/24, 30 functions,
43 policies) and fresh acceptance passed 35/35 (run `mxrawuf0`).
**Migrations 7-15 have never been fresh-installed.** orbis-dev proves
the upgrade path only. This is the main integration blocker.

Plan (execute only after explicit Suhail + PM approval; this report
does not grant it, and nothing below was done for this report):

1. Confirm target identity first: project `orbis-schema-test`, ref
   `ysmspulzmnfmccfrfdnd`, fictional data only. Never run this on
   orbis-dev or any Zylocart resource. Deleting the disposable
   project still needs Suhail's separate explicit confirmation.
2. Hash-guard each file before applying (lines / md5 verified in
   repo 2026-12-19); apply **once, in order**, stop on first error:
   - 7 `20261218000100_pos_partial_refunds.sql` (565, `9505f352713323364d123aa25a309464`)
   - 8 `20261218000200_directive_007a.sql` (773, `e0122d97f9015b40215357d5baa01b93`)
   - 9 `20261218000300_orb_008_013.sql` (187, `b279b412d0196403f729ac3b94daceeb`)
   - 10 `20261218000400_directive_007b.sql` (954, `5430b74610bac220bd73bdf9cdfc22c3`)
   - 11 `20261218000500_recurring_concurrent_replay.sql` (80, `3e83dd3820ba00da8eb4f049989fa51a`)
   - 12 `20261219000100_directive_007b2_stage_a.sql` (1,151, `8e5662cd15109b62d3b15cd8e14ca9b4`)
   - 13 `20261219000200_directive_007b2_stage_b.sql` (1,608, `3262ff2fb1c8bac54c0380c7a9bf7ca3`)
   - 14 `20261219000300_directive_007b2_stage_b_closure.sql` (1,015, `f0c61127d653041cb9a99f28deda8057`)
   - 15 `20261219000400_directive_007b2_stage_c.sql` (396, `16152162b54497a62eabf0f067b76672`)
   - 16: only if a fix-forward migration 16 is created before the
     run; include it in order and record its hash the same way.
   Each paste is one clear step for Suhail in the same in-app
   browser, line count verified before running (clipboard does not
   reach his phone). Do not reapply 1-6.
3. After each migration, record Success/error verbatim. On failure:
   stop, do not edit the applied file, prepare a fix-forward
   migration, get approval, continue. A failure here is a finding,
   not a reason to retry blindly.
4. Schema comparison fresh vs orbis-dev: tables, RLS enabled count,
   functions, policies, grants (authenticated only on new RPCs),
   triggers, indexes. Report exact counts and every diff; counts
   alone do not prove equivalence.
5. Run the full live acceptance suite against the fresh install
   (expect 47 checks, or 48+ if migration 16 adds one); report the
   actual run id and pass/fail counts, nothing extrapolated.
6. Only then mark fresh-install proven for 1-15(/16) in
   `MIGRATION_VERIFICATION.md`, `KNOWN_LIMITATIONS.md` and
   `PROJECT_STATUS.md`.

## 4. Defect / limitation register (open items only)

Severity = impact on a merge/production decision, not effort.

| # | Item | Sev | Status / gate |
|---|---|---|---|
| D1 | Fresh install unproven beyond migration 6 | High | §3 plan; approval-gated; blocks merge confidence |
| D2 | Stage C head upload/CI/Playwright/preview unverified | High | Verify live, record head + CI; Playwright Stage C spec never executed locally |
| D3 | ORB-019 / ORB-013: Money preview TEST ENVIRONMENT banner not visually verified | Med | Pending Vercel quota; batch with next preview round |
| D4 | SQL `by_product` summary-only vs domain product/category detail | Med | Documented; parity work or explicit PM acceptance |
| D5 | P&L net operating profit is fully-costed basis while opex/wastage are business-wide; incomplete coverage = management estimate | Med | Labelled in UI; not statutory/GST accounting |
| D6 | Turnover: opening valuation assumed 0 when no prior movements (labelled estimate); uncosted inventory → N/A | Low | By design, labelled |
| D7 | Supplier ageing allocated amount derived (payable − outstanding; returns/allocations combined) | Low | Documented approximation |
| D8 | Refund COGS persistence relies on trigger/backfill from restock movements; legacy restocks without movement remain unknown | Med | Unknown stays unknown, never zero-costed |
| D9 | Uncosted pool depletes proportionally (not FIFO); value adjustment does not clear pool; partially-uncosted line contributes 0 known COGS | Low | Documented semantics; PM acceptance or redesign |
| D10 | Archived product reactivation also needs inventory item unarchive | Low | Two-step path; UI guidance candidate |
| D11 | Costs/margins visible to manager+ (not owner-only) | Med | Needs PM decision if restriction wanted |
| D12 | GST/input-credit/statutory invoicing compliance not claimed; tax-inclusive pricing is arithmetic only | High for commercial use | Official-source/accountant verification before real invoicing |
| D13 | Thermal printing untested on hardware (browser print CSS 58/80mm + A4; direct PDF exists) | Med | Real-printer test before POS production claim |
| D14 | No offline checkout/writes (online-first PWA shell; installability untested on real device) | Med | Design doc exists; implementation is its own directive |
| D15 | Staff invitations link-only (no automated email); staff directory shows user IDs in Supabase mode | Low | Product decision / profile join |
| D16 | Demo mode: multi-tab localStorage race (last write wins), demo auth is not authentication, fresh idempotency key per click | Low | Carried forward — re-verify current state before Directive 008 scope freeze |
| D17 | Local `npm audit` blocked; CI gate is authority, "zero total" not claimed | Low | Quote CI result only, with run reference |
| D18 | Vercel Hobby non-commercial; free-tier terms must be re-verified before deployment/production | Med | Commercial decision gate |

Closed since last register: ORB-014..018 (Stage B closure, live
46/46 `mxthhwt3`); Stage C profitability/P&L/ageing/count-observation
live-verified 47/47 (`mxtiqvqs`).

## 5. UI backlog (carried + Stage C)

P1
- TEST ENVIRONMENT indicator visible on preview sign-in/app
  (ORB-019/013) — verify Money/POS/One when quota allows, screenshot.
- Error banner off-screen from action (refund finding): scroll-into-
  view / inline errors everywhere; audit all forms.
- Mobile viewport E2E unverified (360/390): real-device/resize check
  + screenshots, incl. Stage C profitability card, multi-line PO /
  receipt forms, One P&L card, cashier denial view.
- Stage C preview walkthrough: period selector, matched-population
  warnings, product table, ageing + profitability CSV downloads,
  count-observation flow; desktop + mobile screenshots.

P2
- Empty/loading/error states audit all tabs; duplicate-submit
  disabled states (incl. multi-line forms).
- Accessibility: focus trap in refund form, labels, contrast, 44px
  targets, keyboard checkout.
- Money spending-by-category uncategorised fix: verify on preview.
- POS settlement "Default" label clarity; blank-tendered placeholder
  honoured: verify on preview.
- Supplier add in Supabase mode: confirm current behaviour, hide/
  disable with explanation if unavailable.

P3
- Light/dark parity, typography/financial readability, tables on
  mobile, sidebar collapse, PWA install prompt/device test,
  Lighthouse per app (record actual scores only), brand polish.

## 6. Readiness conclusion

Ready for Directive 008 **planning/review**: Stage C is implemented
and live-verified on orbis-dev (migrations 14/15, live 46/46
`mxthhwt3` → 47/47 `mxtiqvqs`, unit 156/156). **Not ready to merge
or deploy**: D1 (fresh install), D2 (Stage C CI/preview), D3
(banner) and the per-PR approvals in §2 remain open, and D12/D18
gate any commercial/production claim. Recommended Directive 008
order: (1) verify Stage C head + CI + batched previews incl.
ORB-019; (2) approved fresh-install run §3; (3) PM decisions on
D4/D11; (4) only then stack-merge decision, PR #1 last.


## Directive 008.1 update (2026-12-19)
- PR #5 head `b3d041b`, CI build + PR e2e-auth green, e2e 54 pass/6 skip/1 fail (selector fix Task 1).
- Migration 16 applied once, md5 `81b192f76c25b78cdf6d3acc22cb3228`.
- **Live 52/52 run `mxtyrrp6`** incl dedicated ORB-020..024: by_product/by_category/CSV reconcile, P&L basis N/A incomplete, ageing gross/outstanding/advances separated, refund COGS columns, valuation known/uncosted.
- Fresh-install: `orbis-schema-test` (ysmspulzmnfmccfrfdnd) migrations 1-6 only; clean 1-16 needs applying 7-16 (non-destructive, approval-gated) then schema compare; no reset/deletion done.
- ORB-019 pending preview quota. No merge/production.
