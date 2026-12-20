# Directive 010.25 — Stage 6 Mobile Usability, Accessibility, Runtime Reliability

Local implementation on Stage 5 `bc50404` (remote head `4666695`, PR #9).
No financial/schema/migration/RLS/authz/label changes; Stage 7 not begun.
Rectangular Observatory design preserved.

## Audit findings (static, source-verified)
- `globals.css` ×3 and `shell.tsx` ×3 byte-identical before and after.
- Gaps found: no skip link; notices/controls outside landmarks (axe
  `region` moderate); Dialog + ⌘K palette had Esc/initial-focus but no
  Tab trap or focus return (palette); inline underline buttons <44px;
  14px mobile inputs (iOS focus zoom); SPA view change left focus on
  nav button (SR context not announced); palette could exceed small
  viewport height.

## Fixes (presentation only)
- Skip-to-main-content link (first Tab stop, inside banner landmark),
  `main#main-content` focus target; view change focuses main + scrolls top.
- Environment/controls/notices wrapped in labelled region landmark —
  addresses the moderate `region` finding by construction (axe re-scan
  pending CI/browser, not claimed).
- Focus trap (Tab/Shift+Tab wrap) in shared `Dialog` and ⌘K palette,
  Esc closes, focus returns to opener; Dialog `aria-labelledby`,
  `max-h-[90dvh]`; palette `max-h-[80dvh]` scrollable.
- Global `button{min-height:44px}`, `summary` 44px; mobile inputs 16px;
  `overflow-x:clip` page guard; forced-colors borders/focus.
- Auth: `sessionFailureMessage()` extracted to `@orbis/ui` — anonymous
  silent, expired/network explicit (Stage 5 message preserved, no auth
  rule change); auth message `aria-live="polite"`.
- More-menu button `type="button"` + explicit aria-label.

## Tests added
- Unit +2 (`nextFocusIndex`, `sessionFailureMessage`): **164/164**.
- E2E +2 in `e2e/money.spec.ts` (desktop project): overflow ≤1px at
  360/390/834 + all visible buttons ≥44px at 390; skip link first Tab,
  landmarks, palette trap/Esc/focus-return. CI authoritative (sandbox
  has no Chromium; Playwright download blocked — not run locally).

## Verification (actual, local)
- Unit 164/164 (21 files), typecheck 3/3, lint 3/3, e2e typecheck pass,
  all three prod builds pass (shared First Load 103 kB unchanged).

## Honest limitations / deferred
- Axe re-scan, touch-emulated interaction, corrected POS ORB-038/039 +
  One ORB-050–054 screenshots, Money before-RC, archive upload, preview
  SHA: blocked in sandbox (no Chromium), deferred — not fabricated.
  Existing archive: stage1 25, stage2 12+30, stage3 26+12, stage4 25 PNGs.
- POS auth flake: not claimed resolved; no timeout/retry increase.
  Expired/network covered at unit level for message classification;
  connected runtime evidence awaits CI auth job + live acceptance.
- Automated checks alone do not establish WCAG 2.2 AA; manual
  screen-reader testing not performed in sandbox.
- E2E/auth/live 52 await CI after upload (baselines: e2e 56/6,
  auth 4+1 flaky+4 skip, audit 0, live 52/52 `mxumc47b`).

## Parent next step (browser)
Create `feature/010-mobile-accessibility` from Stage 5 head `4666695`,
upload granting every file: `packages/ui/src/index.tsx`,
`packages/ui/src/__tests__/design-system.test.ts`,
`apps/{money,pos,one}/src/lib/shell.tsx`,
`apps/{money,pos,one}/src/app/globals.css`, `e2e/money.spec.ts`,
this report — dependent PR into `feature/010-cross-app-consistency`,
fresh CI exact counts + live 52. Stop at Stage 6 PM gate.
