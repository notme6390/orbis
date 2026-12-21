# Directive 010.12 — Stage 3 POS Premium Redesign Report

Baseline: Stage 2 remote head `d434226` (PR #6). Local implementation on top of `7b861bb`.
Branch strategy: parent to create `feature/010-pos-premium-ui` from verified Stage 2 head / PR #6 dependency; no merge authorized.

## What changed (visual only)
- POS now uses shared sidebar layout: desktop 264px navy sidebar with icons + amber active bar, mobile rectangular bottom navigation (Dashboard/Checkout/Orders/Products/More), ⌘K palette (permission-filtered views), theme toggle, TEST/demo/offline notices preserved.
- Per-view Observatory headers (Newsreader title + hint) for all 10 views; dashboard navy hero with today's net sales + Open checkout.
- Checkout: rectangular product tiles (amber top rule, serif tabular price, tax + stock), search/category retained, sticky desktop cart rail, persistent mobile cart bar with visible total above bottom nav, 44px quantity controls, Total payable hierarchy. Existing confirmation/idempotency/stock/refund logic untouched.
- Rectangular sweep in POS (rounded-xl/2xl/full → 4/2px tokens); role chip amber accent; skeleton loading state.
- Shared `globals.css` ×3 (identical): `.product-tile`, `.cart-rail` only. Money/One screens untouched.

## Preservation
No financial calculation, schema, migration, RLS, authorization, refund, inventory, WAC, recipe, supplier, profitability/N/A, print/PDF, or label/selector changes. Cashier view filtering unchanged.

## Verification (actual, local)
- Unit: 160/160 (19 files). Typecheck 3/3, lint 3/3, e2e typecheck pass.
- POS production build pass: First Load 219 kB (Stage 1 POS 215 kB; +4 kB icons/headers).
- Screenshots: 26 PNGs in `docs/audit/screenshots/010-stage3-pos/` — all 10 views × 1440 + 390 light, checkout 1024×768 light+dark, dashboard 1440 dark, checkout 390 dark, 360 + 834 light. Local prod build via static-file capture; offline strip is sandbox capture artifact.
- Overflow-X = 0 measured on all 26 captures (360/390/834/1024/1440).
- Visually inspected checkout 1024 + 390: sidebar/bottom nav, tiles, cart bar correct.
- E2E/auth/live 52 not run in sandbox — CI after upload authoritative (baselines e2e 56/6, auth 5 clean #362, live 52/52 `mxu2a4q7`). Axe re-scan not claimed.

## Parent next step (browser)
Create `feature/010-pos-premium-ui`, upload granting every file: `apps/pos/src/components/App.tsx`, `apps/{money,pos,one}/src/app/globals.css`, this report, 26 PNGs. Verify CI exact counts + previews when quota permits. Stop at Stage 3 PM gate; One not begun.
