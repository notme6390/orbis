# Directive 010.3 — Stage 1 Closure Addendum

Date: 19 December 2026 · PR #6 `feature/010-premium-ui` → `audit-fixes-full` (open, unmerged)
No financial logic, schema, RLS, authorization or label changes. Stage 2 not begun.

## ORB-025 Typography — done, measured
- Locally bundled OFL variable fonts in `packages/ui/fonts/` with licences:
  Inter Variable (latin 48,368 B + latin-ext 85,164 B), Newsreader Variable
  (latin 58,084 B + latin-ext 36,244 B). Total 227,860 B raw; browsers fetch
  only subsets matching page glyphs (latin-ext covers ₹ U+20B9).
- `@font-face` in each app's identical `globals.css`, `font-display:swap`,
  system fallbacks retained. No external font requests: capture recorded
  **zero non-localhost requests** in all three apps.
- In-browser verification (Chrome for Testing 159, local production builds):
  `document.fonts.check` true for Inter, Newsreader and ₹ in Inter;
  body `font-variant-numeric: tabular-nums`; computed family starts
  "Inter Variable". Emitted as hashed `/_next/static/media/*.woff2` per app.
- Offline: fonts are same-origin build assets (service-worker/PWA caching
  unchanged); no runtime dependency on Google Fonts or any CDN.

## ORB-026 Visual verification — done
- 25 screenshots in `docs/audit/screenshots/010-stage1/` (2.4 MB):
  Money/POS/One × desktop 1440 / tablet 834 / mobile 390 × light/dark (18),
  command palette per app per theme (6), Money desktop **before** (1).
- Before = local build of `d600e18`, the pre-Stage-1 tree (RC `5a8c0f9`
  source-identical except one added doc, per Directive 009 verification);
  after = current Stage 1 build. Same demo seed, same viewport.
- Verified in captures: navy Observatory header, per-app accent
  (emerald/amber/blue), warm-paper light / deep-navy dark, Newsreader hero
  numerals, ⌘K palette dialog opens via Ctrl-K and closes on Escape,
  theme toggle, no horizontal overflow at 390px. TEST ENVIRONMENT banner
  logic untouched (demo mode shows demo notice; banner verified on
  connected previews at RC in Directive 009).
- Vercel quota not used; all captures from local production builds.

## ORB-027 Accessibility & performance — measured
- axe-core scan, mobile 390px, both themes, all three apps (demo shells):
  after fixes, **0 serious/critical violations**; 1 moderate `region`
  (demo notice landmark) per app/theme; 40–41 passes each.
  Fixes applied from scan: palette button contrast 1.06→pass, accessible
  name includes ⌘K, app name is now `<h1>`, legacy `text-slate-500` /
  `text-amber-600` / `text-red-600` token-mapped to `--text-muted` /
  `--warn` / `--neg`.
- Contrast (computed, WCAG): light text/bg 15.05, muted/surface 6.38,
  accents 5.26–6.59, neg 6.43, warn 5.94; dark text/bg 15.59,
  muted 7.95, accents 6.80–7.62, neg 6.97; white on accent buttons
  5.34–6.70; white on TEST red 4.83. All ≥4.5:1.
- Touch targets: shell nav, icon buttons, palette and role chips raised to
  ≥44px; post-fix scan found **0 targets <44px** on mobile shells.
- Keyboard: palette Ctrl/⌘-K opens, autofocus input, Escape closes,
  focus-visible ring token; dialog component Esc + focus return (Stage 1).
- Reduced motion: `prefers-reduced-motion` CSS kills animation/transition;
  captures run with reduced-motion emulated.
- Responsive: 390px no overflow (measured); tablet/desktop captures above.
  360px not separately captured — 390px is the measured mobile width.
- Bundle (First Load JS, local prod): Money 175 kB, POS 215 kB, One 168 kB;
  shared 103 kB — unchanged from Stage 1 report (fonts are separate media
  assets, not JS). RC comparison: pre-Stage-1 Money shared 102 kB.
- FCP (local, unthrottled, indicative only): 176–976 ms across apps/themes;
  LCP entry not emitted by headless run — not claimed. Load-to-networkidle
  ≈2.0–2.3 s including demo entry in capture script.

## ORB-028 Regression evidence
- Unit: **159/159** (19 files) re-run after 010.3 changes.
- Typecheck 3/3, lint 3/3 (`--max-warnings=0`), builds 3/3.
- Standard/authenticated E2E: PR #6 CI green at head `2414c3f`
  (build/e2e/e2e-auth push+PR). 010.3 changes need a fresh CI run after
  upload — counts not claimed until then. Baseline remains e2e 56 pass /
  6 documented skips, auth 4 pass + 1 flaky POS session (009.3).
- Session-loading state (009.4): implemented in Stage 1 (`6b4d8f0` local);
  expired-session/network-failure paths not re-exercised locally in 010.3 —
  authenticated E2E in CI is the gate.
- Command palette lists only `props.views` (permission-filtered by caller);
  navigation only, no actions.
- Live 52/52: last run `mxu2a4q7` on orbis-dev at RC; no DB-affecting
  change in 010.3, not re-run.

## Task E — Money design preparation
`docs/audit/mockups/directive-010-money-mockups.html`: all 10 Money views
(Dashboard, Transactions, Accounts, Budgets, Goals, Bills & Subs, Debts,
Reports, Import/Export, Settings) + Authentication, desktop and mobile
390px frames, light/dark toggle, loading/empty/error states, fictional
data with Indian grouping. Implementation approval-gated.

## Proposed Stage 2 sequence (on approval)
1. Upload 010.3 files to PR #6, CI green, PM visual acceptance.
2. Money view migration to Observatory components (dashboard first),
   selector-preserving, screenshots per view.
3. POS, then One, same gates; live 52 after POS/One.
4. Cross-app consistency, 360px + tablet matrix, final polish.

## Limitations
- Screenshots are demo-mode shells; connected-preview TEST banner and
  authenticated flows rely on CI/preview evidence, not these captures.
- 1 moderate axe `region` finding remains (demo notice).
- FCP local-only; no throttled LCP measurement.
- Font subsets are latin + latin-ext only (₹ covered; Devanagari falls
  back to system fonts).
