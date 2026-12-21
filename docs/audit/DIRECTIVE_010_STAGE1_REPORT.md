# Directive 010.1 Stage 1 — Observatory Design System

Baseline RC 5a8c0f9 (local HEAD d600e18 tree). No financial/schema/RLS/authz
behaviour changed; labels preserved; TEST banner logic untouched.

## Implemented
- Semantic tokens (globals.css ×3, identical): warm paper light
  (#F7F4EE/#FFFDF8, hairline #E0D6C2), deep-navy dark (#0C1A24/#12242F),
  pos/neg/warn/info, radius, focus ring, tabular numerals globally.
- Per-app accent via body[data-app]: Money emerald #0B7A55, POS amber
  #9A5B13, One blue #1D4ED8 (dark variants lightened for contrast).
- Typography: Inter UI stack, Newsreader/Georgia display stack for hero
  numerals/headings (system fallbacks; self-hosted next/font deferred —
  no network font fetch in build), mono for IDs/stamps.
- packages/ui: Button (primary/ghost/danger/loading), Field (hint/error),
  Panel/Card, Stat (serif tabular, ▲/▼ not colour-only), StatusStamp
  (Ledger), Skeleton, EmptyState, ErrorState, Dialog (Esc/focus return),
  MoneyText/formatINR (Indian grouping, N/A never ₹0), ProgressBar,
  BarChart (accent-aware), OrbitLogo, redacted logError preserved.
- Shell ×3: navy Observatory header, accent active nav, ⌘K/Ctrl-K
  navigation-only palette (permission-filtered views list as passed in),
  theme init script in layout (no dark flash), 44px touch targets,
  reduced-motion support, print styles preserved.
- Auth-loading state (009.4, separate commit): Supabase mode shows
  "Checking session…" skeleton until getUser/onAuthStateChange resolves;
  sign-in form no longer flashes for signed-in users. Demo mode unchanged.

## Verification (actual)
- Unit: 159/159 (156 baseline + 3 design-system tests), 19 files.
- Typecheck: 3/3 apps pass. Lint: 3/3 pass (max-warnings=0).
- Build: Money/POS/One compiled, First Load JS 103 kB shared each.
- E2E/auth/live: to run in CI on upload (Playwright not in sandbox);
  no selector/label changes made.
- Screenshots: pending preview deploy (batched, quota); mockups in
  docs/audit/mockups/directive-010-concepts.html + Money screens below.

## Money mockup direction (Stage 2 prep, not implemented)
Dashboard: serif net-worth hero + orbit arc, budget rings, day-grouped
transactions; Transactions/Accounts/Budgets/Goals/Bills/Debts/Reports/
Import/Settings/Auth per proposal Phase C, desktop+mobile, light+dark.
Awaiting Stage 1 PM acceptance before Money-specific implementation.

## Limitations
Fonts are stacks not self-hosted files yet; App.tsx inline slate classes
remain in app views (Stage 2-4 migrate per app); palette is navigation
only by design.
