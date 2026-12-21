# Directive 010.29 — Stage 7 Report (Performance, Polish, PWA, RC prep)

Baseline PR #10 `d291076`. No financial/schema/RLS/authz changes. No merge/deploy.

## Performance (measured, local prod builds)
| App | Stage 1 | Stage 7 baseline | Δ |
|---|---|---|---|
| Money | 175 kB | **179 kB** | +2.3% |
| POS | 215 kB | **220 kB** | +2.3% |
| One | 168 kB | **173 kB** | +3.0% |
Shared JS 103 kB all apps. All increases <5% (Stages 2–6 features/a11y).
Fonts: latin Inter 48kB + Newsreader 58kB downloaded; latin-ext (121kB) only via unicode-range when needed; font-display swap; zero external requests.
Lighthouse/LCP/CLS/TBT: **BLOCKED** in sandbox (no Chromium) — not fabricated; measure in CI/local browser. No code-splitting change made without profiling evidence (single-route SPA; view split is a Stage-8 candidate, risk > benefit unmeasured).

## PWA (ORB-061) — fixed
- Manifests: added `id`/`scope`, Observatory theme `#0C1A24`/background `#F7F4EE` (was stale `#0F172A`), categories, **192/512 PNG + 512 maskable** icons per app accent (was SVG-only — not installable on Chrome/Android), short names.
- Layouts: `viewport` export (device-width, viewportFit cover for safe-area, light/dark themeColor), PNG+SVG icons, apple-touch icon, appleWebApp capable.
- SW `orbis-shell-v3` (identical ×3): precaches shell+icons only; navigations network-first, response never stored; Authorization/non-GET/cross-origin//api//auth/Supabase bypass entirely — **no authenticated financial data cached**; old caches purged on activate; skipWaiting+clients.claim for updates.
- No offline writes/invoice/inventory/queue. Physical-device install: NOT TESTED (emulation only available); iOS standalone via apple meta, unverified on device.

## States polish (ORB-062)
Empty/Skeleton/Error shared components in use (Money 11, POS 14, One 5 usages); N/A never ₹0 preserved; rectangular Observatory + accents unchanged.

## Verification register
- Unit **164/164**, typecheck 3/3, lint 3/3, prod builds 3/3 — PASS (local).
- E2E/auth/audit/live: CI after upload authoritative (baselines 58/6, auth 4+1flaky+4, audit 0, live 52/52 `mxup29kh`).
- ORB-055 POS auth flake: intermittent, not claimed resolved; no timeout/retry increase.
- ORB-056/057/058/059/063/065 runtime/axe/touch/screenshots/preview-SHA: BLOCKED sandbox Chromium/Vercel quota — deferred, documented.
- Portfolio README proposal: `DIRECTIVE_010_PORTFOLIO_README_PROPOSAL.md`.
- Consolidation plan (planning only): PRs #6→#7→#8→#9→#10→Stage7 in dependency order into audit-fixes-full, CI per step, recovery refs 5a8c0f9/d434226/46d35bb/fda613c/4666695/d291076, rollback = revert merge commit per stage; main merge redeploys demos — separate PM+owner approval. Production gates remain: GST, thermal, commercial hosting, backup/restore, account deletion, clean 1–16 install, offline.

## Upload set
apps/{money,pos,one}/public/{manifest.webmanifest,sw.js,icon-192.png,icon-512.png,icon-maskable-512.png}, apps/{money,pos,one}/src/app/layout.tsx, this report + portfolio proposal. Branch feature/010-performance-final-polish from feature/010-mobile-accessibility, PR into it.
