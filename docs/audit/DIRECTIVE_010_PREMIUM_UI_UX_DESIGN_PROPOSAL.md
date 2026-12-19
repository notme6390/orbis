# ORBIS — Directive 010 Premium UI/UX Design Proposal

Date: 19 December 2026 · Baseline RC `5a8c0f9` (audit-fixes-full, PR #1 open)
Status: **Planning only. No implementation, no financial/schema/RLS change.**
Mockups: `docs/audit/mockups/directive-010-concepts.html` (static, open in browser)

## Phase A — Existing UI audit (verified from source at local HEAD)

Architecture reality that shapes the redesign: each app is a single-page
client app — one `App.tsx` (Money 926 lines, POS 2,499, One 484), a
duplicated 283-line `lib/shell.tsx` per app, identical 10-line
`globals.css`, and a 109-line shared `packages/ui` (tokens, OrbitLogo,
Card, Stat, EmptyState, ProgressBar, BarChart). Navigation is in-app
view state, not routes — so "screens" below are views; deep-linking is a
separate decision, not assumed.

### Screens / views
- **Money (10):** Dashboard, Transactions, Accounts, Budgets, Goals,
  Bills & Subs, Debts, Reports, Import/Export, Settings. Plus auth gate.
- **POS (10):** Dashboard, Checkout, Orders & Invoices, Products,
  Customers, Suppliers, Inventory, Expenses, Reports, Settings & Staff.
  Sub-surfaces inside views: refunds/credit notes, procurement/POs,
  recipes, profitability, ageing (all within Inventory/Reports/Orders).
- **One (7):** Consolidated Overview, Personal, Business, Owner
  Transfers, Unified History, Reconciliation, Settings.

### Findings
1. **Generic dashboard look** (the thing Directive 010 forbids): white
   `rounded-2xl` cards, slate text, emerald accents, identical in all
   three apps — Money/POS/One are visually indistinguishable except logo
   text. No per-product identity, no brand moment beyond the orbit mark.
2. **Design system is nominal:** 6 colour tokens, no spacing/type scale,
   no semantic tokens (surface, border, success/warning/danger), buttons
   defined as CSS classes in each app's globals.css, inputs styled
   globally. Tailwind config duplicated per app.
3. **Typography:** Inter/Plus Jakarta named but not loaded (no font
   import/next/font) — falls back to system-ui. No tabular numerals
   anywhere (`tabular-nums` count = 0 in Money/One, 2 in POS) — money
   columns don't align; this is the single biggest financial-readability
   defect.
4. **States:** EmptyState exists and is used; loading is plain centred
   text ("Loading Orbis Money…"), no skeletons; success/error are inline
   banners, no toast system, no undo affordance; dialogs are inline
   panels/prompt-replacements, no shared modal with focus trap.
5. **Accessibility:** good bones — visible focus ring, BarChart has
   aria-label + data-table fallback, progressbar roles, TEST banner
   role=note. Gaps: very few aria-labels on icon buttons (Money 2,
   POS 10, One 3 in App.tsx), colour-only pos/neg encoding in Stat,
   slate-500 small text on white is borderline contrast, touch targets
   in POS checkout not sized for counter use, no reduced-motion handling
   (also no motion at all: zero transition/animate classes).
6. **Mobile:** responsive grids exist (2→4 col stats), but nav is a
   desktop sidebar pattern; no bottom nav, POS checkout cart stacks
   below products (slow on phone/tablet at a counter).
7. **Charts:** one horizontal BarChart for everything — no trend line,
   donut, sparkline, or cash-flow view; category labels truncated at
   16 chars.
8. **Duplication:** shell.tsx ×3 identical, globals.css ×3 identical,
   tailwind config ×3 — any visual change today is made three times.

Preserve as-is: TEST ENVIRONMENT banner logic/wording, demo labelling,
all labels e2e tests depend on (renames = test updates in same PR),
print styles for invoices, redacted error logging.

## Phase B — Three distinct concepts (pick one; mockups attached)

All share: orbit-ring logo evolved (ring + satellite dot), midnight
navy + emerald heritage, tabular numerals, WCAG 2.2 AA, light+dark.

### Concept 1 — "Observatory" (recommended)
Deep-navy canvas in dark mode, warm paper-white light mode; emerald as
signal colour only (positive money, primary action), amber reserved for
attention. Serif display numerals for hero balances (Fraunces/Newsreader
style) + Inter UI text — instantly non-generic, financial-institution
feel. Cards become flat panels with hairline borders and generous
whitespace; orbit ring used as subtle background arc on dashboards and
empty states. Per-app accent: Money emerald, POS amber/coffee, One
blue — same system, recognisable siblings.
*Best for portfolio: distinctive, calm, premium; risk: serif numerals
need careful tabular figures (use font-feature tnum or a serif with
lining figures).*

### Concept 2 — "Ledger"
Editorial/accounting-book aesthetic: ruled lines, mono numerals
(IBM Plex Mono / JetBrains Mono), stamp-like status chips (PAID,
REFUNDED, SENT), dense tables as the hero, minimal cards. POS feels
like a modern till roll; Money like a beautifully typeset statement.
*Most distinctive and cheapest to make accessible; risk: density can
read "developer tool" if spacing slips; weaker emotional warmth.*

### Concept 3 — "Orbit OS"
Spatial, product-led: dark-first glass panels, gradient orbit glows,
big rounded geometry, animated ring transitions between views, command
palette (⌘K) as signature interaction, bento dashboards.
*Most impressive in screenshots/video; risk: highest build cost, glass/
gradient contrast pitfalls, closest to generic AI-SaaS look the PM
warned against — needs discipline.*

Recommendation: **Concept 1**, borrowing Concept 2's status stamps and
mono treatment for IDs/invoice numbers, and Concept 3's ⌘K palette
(POS especially). Decision needed from PM/Suhail before implementation.

### Design system (applies to chosen concept)
- Tokens: semantic colour (bg, surface, surface-2, border, text,
  text-muted, accent per app, pos/neg/warn/info), spacing 4pt scale,
  radius scale, elevation (hairline-first, shadow only for overlays),
  type scale 12/13/14/16/20/28/40 with tabular numerals for all money.
- Fonts self-hosted via next/font (no external requests): Inter +
  display serif (C1) — subset, `display: swap`.
- Components in `packages/ui`: Button (primary/ghost/danger, sizes,
  loading), Input/Select/Textarea with label+error+hint, Card/Panel,
  Stat, Table (sticky header, numeric right-align, row actions),
  Dialog (focus trap, Esc), Toast, Tabs, Chip/StatusStamp, EmptyState,
  Skeleton, ProgressRing/Bar, Chart set (Bar, Line/Area trend, Donut,
  Sparkline — all with data-table fallback like today's BarChart),
  AppShell (sidebar desktop / bottom-nav mobile), CommandPalette.
- Motion: 150–250ms ease-out, view fade/slide, number count-up on
  dashboard hero only, `prefers-reduced-motion` disables all.
- Breakpoints: 360 / 640 / 1024 / 1440; POS checkout optimised for
  1024×768 counter tablets and keyboard-first flow.
- Numeric formatting: Indian digit grouping (₹1,23,456.78) everywhere,
  consistent paise display rules, N/A states styled distinctly (never
  ₹0) — matches ORB-021/024 semantics.

## Phase C — Per-app direction
- **Money:** calm, awareness-first. Hero net-worth panel with orbit
  arc + trend sparkline; budget rings; goals as progress arcs;
  transaction list grouped by day with category glyphs; quick-add FAB
  on mobile. Colour used sparingly so red/green always means money.
- **POS:** speed-first. Checkout = product grid (large touch targets,
  category rail) + persistent cart rail (right on desktop/tablet,
  bottom sheet on phone), keyboard shortcuts (search `/`, hold, pay),
  big pay button, held-orders strip. Back-office views (inventory,
  suppliers, reports) use dense Ledger-style tables with status stamps;
  profitability keeps matched-population/N/A presentation exactly.
- **One:** executive. Consolidated hero with Personal vs Business
  split visual (two orbit arcs), workspace switcher as first-class
  control, P&L completeness indicator prominent, reconciliation as a
  checklist with clear matched/unmatched states. Strict visual
  separation: personal = emerald tint, business = amber tint, never
  blended in one number without labelling.

## Phase D — Implementation proposal (separate approval required)
- **Branch:** `feature/010-premium-ui` from RC `5a8c0f9`
  (audit-fixes-full). PR into audit-fixes-full, never main. One PR per
  stage below; shell/globals/tailwind de-duplicated into packages/ui
  in stage 1 (behaviour-identical move, verified by e2e).
- **Order:** 1) design system + shell, 2) Money, 3) POS, 4) One,
  5) cross-app consistency, 6) mobile/a11y pass, 7) performance/polish.
- **Regression:** existing unit 156 + e2e 56/6-skip + auth suite must
  stay green each stage; label/text changes update selectors in the
  same PR (exact-label lesson from PO e2e); live 52-check acceptance
  re-run after POS and One stages; no test weakening/skipping.
- **A11y/responsive:** axe checks in Playwright, keyboard-only checkout
  walkthrough, 360px + tablet screenshots per view, contrast audit of
  both themes.
- **Performance targets:** LCP < 2.0s on preview (mid Android),
  JS bundle per app not to grow >10% vs RC, fonts ≤ 2 families subset.
- **Screenshots:** before set captured from RC previews (all views,
  light/dark, desktop/mobile) before stage 1; after set same matrix
  per stage — portfolio-ready.
- **Deployment/recovery:** isolated previews only, batched to respect
  Vercel quota; rollback = revert stage PR (visual-only, no data
  migration), RC `5a8c0f9` remains recovery reference; TEST banner
  verified on every preview.

## Decisions needed
1. Concept choice (recommend 1 + borrowed elements).
2. Serif display font yes/no (C1 identity hinges on it).
3. ⌘K command palette in scope for POS stage, or later.
4. Approve implementation + branch strategy, or revise proposal.

## Restrictions honoured
No code changed for this proposal (docs + static mockup only). No
financial logic, schema, RLS, refund/inventory behaviour, test, main,
demo, or production touched. Premium UI implementation awaits PM +
Suhail approval.
