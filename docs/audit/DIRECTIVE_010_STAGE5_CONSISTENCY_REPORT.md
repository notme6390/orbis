# Directive 010.23 — Stage 5 Cross-App Consistency (local)

Baseline: Stage 4 remote `fda613c` / PR #8; local `8b3ac11`. Dependent PR to target `feature/010-one-premium-ui` from new `feature/010-cross-app-consistency` (parent/browser step).

## Audit findings (actual)
- `globals.css` ×3 and `shell.tsx` ×3 byte-identical (md5-verified) — tokens, radius 0/2/4/6, sidebar/bottom-nav/More, ⌘K palette, theme, TEST/demo notices already shared. Accents retained: Money emerald, POS amber, One blue.
- No pill/large radii in app/ui source. Legacy `text-slate-500`/`text-red-600` are token-mapped in shared CSS (`--text-muted`/`--neg`), so dark themes stay correct.
- Duplication found: identical error/notice banner markup in all 3 App.tsx files.
- Auth: session-check skeleton prevents sign-in flash/protected content; but network failure in `getUser()` was silently swallowed (`.catch(() => undefined)`), landing on sign-in with no explanation — a plausible contributor to POS auth flake confusion (not proven root cause).

## Changes (presentation only)
- `NoticeBanner` extracted to `@orbis/ui` (error=role alert, notice=role status, same classes); all 3 apps use it. No label/role/text change.
- AuthGate (identical shell ×3): expired/network session-verification failure now shows explicit message on sign-in form; anonymous (AuthSessionMissingError) stays silent. No auth/authz rule change.
- No financial/schema/RLS/permission/label/test changes. Print/invoice untouched.

## E2E helper review
`navTo`: bounded `toPass` 10s, re-click only until aria-current moves (assertion unchanged), normal click first (1.5s), keyboard focus+Enter only when Next dev overlay intercepts bottom-left mobile item. Does not conceal touch defects in app code — overlay is dev tooling, not shipped UI; button activation + aria-current still exercised. Remaining flake: POS auth sign-in (passed retry in #404/#405); skips 6+4 documented. Flake NOT claimed resolved.

## Verification (actual)
- Unit **162/162** (21 files), typecheck 3/3, lint 3/3.
- E2E/auth/live not run in sandbox — CI + fresh live 52 after upload authoritative (baselines e2e 56/6, auth 4+1 flaky+4 skip, audit 0, live 52/52 `mxul8ihc`).

## Deferred / limitations
- Corrected POS ORB-038/039 + One ORB-050–054 screenshots, Money before-RC styled comparison, screenshot archive upload, preview SHA verification: not done here (sandbox Chromium blocked; upload grants/Vercel quota are parent/browser steps). Existing local screenshot sets from Stages 1–4 remain.
- Expired/network runtime tests: code path added; dedicated runtime evidence requires connected CI/browser — not fabricated.
- Responsive 360–1440/light-dark: unchanged layouts, prior stage evidence stands; fresh matrix Stage 6.

## Upload set (grant every file)
`packages/ui/src/index.tsx`, `apps/{money,pos,one}/src/components/App.tsx`, `apps/{money,pos,one}/src/lib/shell.tsx`, this report. Branch `feature/010-cross-app-consistency` from `fda613c`, PR into `feature/010-one-premium-ui`, fresh CI + live 52. No merge. Stop at Stage 5 PM gate.
