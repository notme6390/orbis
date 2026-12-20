# Directive 010 Stage 2 — Money Premium Redesign (Rectangular Observatory)

Date: 19 December 2026 · Baseline: Stage 1 local `f87954a` (PR #6 head `2414c3f` + 010.3)
Scope: Money application redesign + shared rectangular tokens (010.6). No POS/One screen redesign.
No financial logic, schema, migration, RLS, authorization, label or test changes.

## What changed

**Shared rectangular geometry (all three apps, tokens only)**
- Centralised radii in identical `globals.css` ×3: `--r-nav:0`, `--r-badge:2px`,
  `--r-control:4px`, `--r-dialog:6px`; `--radius:4px`. Chips/badges 2px, inputs/buttons/
  cards 4px, dialogs 6px, navigation/header/sidebar 0px. Legacy `rounded-full/xl/2xl/lg`
  utilities remapped to badge/control radii so no pill shapes remain. Circular logo and
  chart elements preserved (bar rx=2). `radius` token exported from `@orbis/ui` + unit test.

**Money shell (Stage 2A)**
- Desktop: fixed 264px navy sidebar (0px radius), icon + label nav, active item emerald
  inset bar, user footer; content topbar with current-view eyebrow, ⌘K palette, mode chip,
  theme and sign-out.
- Mobile: compact navy header + rectangular bottom navigation (Dashboard, Transactions,
  Accounts, Budgets, More). More expands a sharp grid sheet with the remaining six views;
  Esc closes. No floating pill nav. Touch targets ≥44px.
- Shell file remains byte-identical across Money/POS/One (`layout="sidebar"` opt-in for
  Money only; POS/One keep the top bar, now rectangular). Auth form 6px, demo notice 4px,
  session-checking state and TEST ENVIRONMENT banner preserved.

**Money screens (Stage 2B–H, presentation only)**
- Per-view editorial header: eyebrow, Newsreader title, one-line hint; month selector as a
  sharp ledger strip panel.
- Dashboard: navy net-worth hero (Newsreader display numeral, orbit-arc motif, total
  balance + savings rate), income/expenses/savings stat cards with accent rules, existing
  category + 6-month cash-flow charts (supported data only, data-table alternatives kept),
  budget utilization, insights, recent transactions with Ledger status stamps.
- Transactions/Accounts/Budgets/Goals/Bills/Debts/Reports/Import/Settings: section titles
  in Newsreader, ledger row hover, status stamps instead of pill chips, serif account/debt
  amounts, accent-top cards, right-aligned tabular report figures, sharp alerts/detail
  panels, skeleton loading state. All forms, labels, prompts, idempotency, refund/reversal,
  import/export and settings behaviour untouched.

## Verification (actual)

- Unit: **160/160** (159 + rectangular-radius token test), 19 files.
- Typecheck 3/3, lint 3/3 (`--max-warnings=0`), builds Money/POS/One pass.
  Money First Load JS 178 kB (Stage 1: 175 kB; +3 kB icons/hero), shared 103 kB.
- Screenshots: 12 PNGs in `docs/audit/screenshots/010-stage2-money/` — auth, dashboard
  1440 light/dark, 834, 390 light/dark, 360, transactions 1440/390-dark, accounts
  1440-dark, budgets 390, reports 1440. Captured from the local production build served
  as static files (sandbox browser cannot reach localhost; the "You are offline" strip in
  captures is that sandbox, not app behaviour). Horizontal overflow = 0 at every width.
  Nav clicks in the capture script used the same role/name selectors as e2e
  (`navigation "Main"` → exact view label, incl. mobile More sheet) and all succeeded.
- E2E/auth/live: not run in sandbox (browser cannot reach the dev server — setup fails at
  `page.goto("/")` connection, before any app code). Authoritative run is CI after upload
  to PR #6 branch; baseline to hold: e2e 56 pass/6 skip, auth 4 pass/1 flaky/4 skip,
  live 52/52 `mxu2a4q7` (no DB-affecting change).
- Accessibility: nav is real buttons with `aria-current`, More has `aria-expanded`,
  icons `aria-hidden`, focus ring 2px, reduced-motion preserved, colour never sole signal
  (▲/▼ + stamps). Full axe re-scan pending CI/preview; not claimed here.

## Upload set for PR #6 (`feature/010-premium-ui`)

`apps/{money,pos,one}/src/app/globals.css`, `apps/{money,pos,one}/src/lib/shell.tsx`,
`apps/money/src/components/App.tsx`, `packages/ui/src/index.tsx`,
`packages/ui/src/__tests__/design-system.test.ts`, this report, and
`docs/audit/screenshots/010-stage2-money/` (12 PNGs). Plus the still-pending 010.3 set
(fonts, mockups, closure addendum, stage-1 screenshots) if not yet uploaded.
Do not upload `tsconfig.tsbuildinfo` churn.

## Limitations / next gate

- Stop at Stage 2 PM review. No POS/One redesign, no main merge, no demo redeployment.
- LCP/WCAG not claimed. Bundle +3 kB on Money.
- Mobile More sheet: non-primary views need one extra tap (by design).
