# ORBIS PM Directive 003 — Local Execution Report (2026-12-17)

Production/merge NOT approved. This covers local Phases A–C + E/F/G planning.
Browser push/PR/previews are handled with Suhail separately.

## Phase A — Repository synchronization (prep done, push pending)
- GitHub default branch: `main` (verified earlier via connector + browser; local repo has no remote configured, branches: audit-fixes, master).
- Local `audit-fixes` HEAD at start: `f51c7c2`. Remote `audit-fixes` contains ONLY browser-uploaded migration files (commits abd48bf, 4a0dc3e, 6266d51) — histories DIVERGE. Force-push is prohibited.
- Safe sync route (recommended): Suhail pushes local history to a NEW branch `audit-fixes-full` from his authorized Git environment, opens PR `audit-fixes-full → main`; remote `audit-fixes` (migration-only) is then deleted/ignored after PR creation. Alternative: merge remote audit-fixes into local (creates merge commit, migration files identical content) then normal push — also non-force. Package + exact commands: see push instructions in goal files.
- Tracked files: 108. Credential scan: gitleaks not available; grep-pattern scan of tracked files AND full git history (12 commits, added lines) for service-role/secret keys, GitHub tokens, AWS keys, private keys, DB connection strings with passwords, JWTs — **clean, no matches**. Only `.env.example` files (blank values). Publishable/anon key is not committed. Test-user passwords are generated in-memory by acceptance script, never printed/committed.

## Phase B — Dependency and CI verification
Actual local run 2026-12-17:
- `npm ci`: PASS (434 packages)
- `npm test`: PASS 44/44 (7 files)
- `npm run typecheck`: PASS (3 apps)
- `npm run lint`: PASS (--max-warnings=0)
- `npm run build`: PASS (3 apps, Next.js 15.5.31)
- `npm audit`: **BLOCKED** — 403 policy_denied from registry proxy. NOT a pass. Must run in GitHub Actions or Suhail's local environment.
- GitHub Actions: results still unverified (parent/browser to check Actions tab after push).
- Installed: next 15.5.31, eslint-config-next 15.5.31, react/react-dom 19.1.1, @supabase/supabase-js 2.57.4, @supabase/ssr 0.7.0.
- Advisory check (web, 2026-12-17): Next 15.5.31 is the 15 Dec 2026 security release fixing 8 advisories; no published advisory against 15.5.31 found. React server packages: fixes landed in 19.1.2+ (later 19.1.10); installed react 19.1.1 is pinned to Next's bundle (19.1.10 previously broke build) — Next bundles its own RSC code, but the react pin must be re-evaluated before production (P1). OSV lists 0 advisories for @supabase/supabase-js/@supabase/ssr; installed versions are old (latest supabase-js 2.120.x) — upgrade + test before production (P2).

## Phase C — Migration integrity (static; no new cloud DB)
Checksums (SHA-256) of applied migrations — treat as immutable, fix-forward only:
- 20261215000100_core.sql 824df9ee…421 (511 lines)
- 20261215000200_personal.sql 74b5b8cb…a7 (125)
- 20261215000300_pos.sql fdeb7371…b6 (463)
- 20261215000400_one.sql 9b80890c…d97 (216)
- 20261216000100_audit_fixes.sql 8cd358d2…524 (1494)
- 20261217000100_pos_checkout_safeupdate.sql 4c8ea180…ca (241)
Static inventory across migrations 1–6: 24 create-table, 22 indexes, 43 function definitions (create-or-replace; 30 live), 9 triggers, 52 policy creations (43 live after drops), 32 grant/revoke statements, RLS enabled on all 24 tables (live-verified).
Fresh-vs-upgrade: orbis-dev itself WAS the upgrade path (1→6 sequentially on empty DB, existing fictional records preserved through fix-forwards, reconciliation passed). A true fresh-install comparison (all 6 on a second disposable DB + schema diff) still requires a disposable database — NOT done, needs approval for a second free project or local Postgres. Seed behavior: supabase/seed.sql not applied to orbis-dev (fictional acceptance data instead).
Expanded acceptance (Phase C): added 5 boundary cases — outsider vs all 23 tables (own bootstrap data only), cashier direct-write denial ×4, anon RPC denial ×4, invalid inputs, manager member-management denial. **Live result: 35/35 passed (run mxr336oi).**

## Phase D — Previews: awaiting Suhail authorization (parent handles)
Requirements noted: orbis-dev only, TEST ENVIRONMENT label, noindex, fictional data, separate PWA namespaces, auth redirects, logout cache clearing, demos unchanged.

## Phase E — E2E plan (docs/audit/E2E_TEST_PLAN.md)
## Phase F — Partial refunds spec updated (PARTIAL_POS_REFUNDS_PLAN.md): no-restock default, explicit resellable confirmation, settlement destination recorded, original payment method preferred, no payment-processing implication, owner/admin/manager only. Implementation gated on UI workflows passing.
## Phase G — UI audit checklist (docs/audit/UI_AUDIT_CHECKLIST.md): 360/390/768/1024/1440/1920, themes, Lighthouse, screenshots from previews only.

## Defect classification
- P0: none known.
- P1: npm audit unverified (blocked); React 19.1.1 pin vs RSC advisories; GitHub Actions unverified; fresh-install schema diff not done.
- P2: Supabase client libs outdated; partial refunds not implemented; preview/E2E not run; screenshots pending.
- P3: eslint 9.36 deprecated warning; tsconfig.tsbuildinfo tracked (build noise).
