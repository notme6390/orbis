# Directive 010.31 — Browser verification environment (ORB-066)

## Route chosen

GitHub Actions Playwright Chromium (already proven by the `e2e` CI job),
via a **manually triggered** workflow — `.github/workflows/verification.yml`
(`workflow_dispatch` only; no push/PR trigger, no trigger loops, no Vercel
deployment). Sandbox Chromium is not required.

## What it does

1. `npm ci`, cached Playwright Chromium (`playwright install --with-deps chromium`).
2. Production builds (`npm run build`) with `NEXT_PUBLIC_SUPABASE_URL` /
   `NEXT_PUBLIC_SUPABASE_ANON_KEY` blanked → demo mode, fictional seed only.
3. `next start` on 3001 (Money) / 3002 (POS) / 3003 (One).
4. `node e2e/scripts/verification.mjs`:
   - Screenshots: auth gate (1440/390), **all views** of all three apps at
     1440 light, primary view at 360/390/834/1024×768/1440 in light **and**
     dark, POS populated checkout at 1024×768 (ORB-038 counter check:
     Total payable + Complete sale inside viewport) and after a completed
     sale, touch-emulated captures. Demo/TEST/offline notices are captured
     as rendered, never hidden.
   - Axe-core scan per view (desktop light) plus primary view dark/mobile;
     violations counted by critical/serious/moderate/minor. The job fails
     on any critical/serious violation or page-level horizontal overflow
     > 1px — findings are in `register.json`/`register.md` either way.
   - Touch emulation (390px, `hasTouch`/`isMobile`): nav tap changes
     `aria-current`; POS product-tile tap adds to cart — independent of
     the keyboard fallback in `navTo`.
   - PWA: manifest identity/icons (192/512/maskable), service-worker
     registration scope/state per app.
   - Demo sign-out + browser-back: protected nav must stay hidden.
   - Output: `verification-artifacts/` — `screenshots/`, `index.html`
     gallery (source SHA + viewport/theme/overflow metadata per image),
     `register.json`, `register.md`.
5. Lighthouse 12 via `npx --yes lighthouse@12` (workflow-only tool, not a
   project dependency) against the local production builds, 1 or 3 runs
   per app (dispatch input, default 3); medians summarised by
   `e2e/scripts/lighthouse-summary.mjs`. CI-runner lab numbers only —
   not field Core Web Vitals; TBT is not INP.
6. Evidence uploaded as artifact `browser-verification-<sha>`,
   **14-day retention**; summary written to the job summary. Nothing is
   committed back to the repository.

## Packages / permissions / cost

- New direct devDependency: `axe-core@4.14.1` (already present in the
  lockfile transitively; promoted so the script's import is declared).
  Lighthouse is fetched by `npx` in-job only.
- Workflow permissions: `contents: read` only. No secrets are used —
  demo mode needs none. Authenticated session expiry/network tests remain
  in the existing `e2e-auth` job with fictional identities; this workflow
  records that item as BLOCKED rather than simulating it in demo mode.
- Expected runtime: ~10–20 min (build ~3–5, screenshots/axe ~5,
  Lighthouse 3×3 runs ~5). Free GitHub-hosted runner minutes only.
- Privacy: fictional demo data only; no credentials, cookies, tokens or
  authenticated traces in screenshots/logs/artifacts.

## Honest limits

- First execution happens on GitHub after this branch is pushed and the
  workflow is dispatched; until then screenshot/axe/Lighthouse results
  are **not yet evidence** — the register produced by that run is.
- Physical-device PWA install and screen-reader checks remain manual
  release gates (DEFERRED), reported separately from emulation.
- Corrected ORB-038/039 and ORB-050–054 captures come from this run's
  artifact (POS counter/cashier and One views at current SHA), replacing
  the Stage 1–4 archive as current-implementation evidence.
