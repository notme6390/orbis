# Directive 010.8 — Stage 2 Money Visual Review Closure

Baseline: Stage 2 local commit `92a82ee` on Stage 1 `f87954a`. PR #6 remote head
remains `2414c3f` (Stage 1); 010.3 + Stage 2 + 010.8 files are local and still
need upload to `feature/010-premium-ui` for fresh CI. No POS/One screen redesign,
no financial/schema/RLS/authz/label changes, no test weakening.

## 1. All remaining Money views — screenshots (30)

`docs/audit/screenshots/010-stage2-money-all/` + gallery
`docs/audit/DIRECTIVE_010_STAGE2_MONEY_GALLERY.html`:

- All 10 views (Dashboard, Transactions, Accounts, Budgets, Goals, Bills & Subs,
  Debts, Reports, Import / Export, Settings) at 1440 light and 390 light (20).
- Auth at 1440 + 390 light (2). Dashboard/Transactions/Goals dark at 1440 + 390 (6).
- Mobile More-menu open and dashboard scrolled-to-bottom (2).
- Local production build, fictional demo seed. The "You are offline" strip is the
  sandbox capture environment (static-file capture), not app behaviour online.

## 2. Mobile vertical space (notices retained, full text)

- Header: tagline hidden <lg, padding tightened (≈60px → 50px).
- Eyebrow/control bar: compact (py-0), sticky offset corrected to 50px.
- Demo/offline notices: 11px snug, full wording unchanged, still always visible.
- View header: 26px title mobile, hint 13px; month picker moved into the header
  row (no separate full-width strip; "Reporting month" note ≥md, aria-label kept).
- Hero: p-4 / 40px numeral mobile; savings rate stacks with top rule.
- Result (390×844 screenshot): income/expense stat cards now visible in the
  first screen; previously the hero bottom filled it.

## 3. Dashboard charts (supported data only)

- Spending by category: sorted descending, share % of the same month's recorded
  category spending appended (`₹15,000 · 62%`), track background, value labels
  end-anchored (fixed right-edge clipping found in first capture).
- Monthly cash flow: real month names (Jul…Dec) instead of `07`…`12`; BarChart
  now diverges negative values from a zero axis instead of drawing them as
  positive-length bars. Data tables + aria-labels retained. No fabricated history:
  zero months remain ₹0.

## 4. Authentication composition

- Desktop: two-panel rectangular card — Observatory brand panel (orbit motif,
  factual trust points: user-recorded balances, reversal corrections, no bank
  credentials) + form panel. Mobile: form only, compact.
- Dark navy inputs (was cream-on-dark), accent eyebrow, ruled security footer.
- No protected navigation/data before authorization; TEST banner slot retained
  above the card; labels/buttons unchanged (`Your name (demo profile)`,
  `Enter demo workspace`, Sign in/Create account/Forgot password).
- Shared shell, so POS/One auth gets the same composition (no screen redesign).

## 5. Transaction form & ledger hierarchy

- Amount field: Newsreader 20px semibold (the figure being recorded leads).
- Ledger: "Entries" header with entry count + filter month, ruled separator.
- Signed, colour-coded amounts (+ income/refund green, − expense red, transfer/
  opening neutral) in ledger and dashboard recent list; right-aligned tabular.
- All labels, prompts, idempotency, refund/reverse behaviour untouched.

## 6. Rectangular consistency

- Grep: no `rounded-full/xl/2xl/lg` in Money or `@orbis/ui` source (only the
  globals.css remap guard). Radii remain tokens: nav 0 / badge 2 / control 4 /
  dialog 6. Circular logo + hero orbit rings preserved per 010.6.

## 7. Bottom navigation obscuring check (measured, 390×844)

- Nav height 56px, targets 78×55px each (≥44px). Safe-area inset padding added.
- Scrolled to bottom: last card button and footer text fully above the nav
  (screenshot `money-dashboard-bottom-390-light.png`); main bottom padding
  `5.5rem + safe-area`, footer `pb-24`.
- More menu: expanded grid now has accent top border + shadow (temporary menu
  overlay, closes on select/Esc — verified in capture script).

## 8. Accessibility / responsive / performance / regression (actual)

- axe-core (mobile 390, light + dark, Dashboard + Transactions): **0 serious /
  critical**; 1 moderate `region` (2 nodes, demo/offline notices — known from
  Stage 1, documented, not hidden). No WCAG compliance claim.
- Horizontal overflow: **0px** at 360/390/834/1440 × Dashboard/Transactions/
  Reports/Settings (16/16).
- Unit **160/160** (19 files); typecheck 3/3; lint 3/3 (`max-warnings=0`);
  builds Money/POS/One pass; e2e typecheck pass.
- Money First Load **178 kB** (unchanged from Stage 2; shared 103 kB).
  FCP 232ms local static capture — indicative only, LCP not claimed.
- E2E/auth/live not run in sandbox (no localhost in capture browser; CI after
  upload is authoritative). Baselines: e2e 56 pass/6 skip, auth 4 pass/1 flaky/
  4 skip, live 52/52 `mxu2a4q7`. No selector/label changes in 010.8.

## 9. Stage 1 clearance / PR / CI status (honest)

- Stage 1 PR #6 head `2414c3f`: CI green (build/e2e/e2e-auth, push + PR) as
  reported at upload; Vercel preview blocked by daily quota then.
- 010.3 (`f87954a`), Stage 2 (`92a82ee`) and 010.8 changes are **local only** —
  exact E2E counts and fresh CI require uploading the full file set to
  `feature/010-premium-ui`. Parent/browser step; file list in handoff.
- Live 52/52 last run `mxu2a4q7` on orbis-dev; no DB-affecting change since.

## Remaining limitations

- Fresh CI + preview screenshots pending upload (Vercel quota permitting).
- Moderate axe `region` finding on notices remains (landmark structure).
- LCP/full WCAG not measured/claimed. POS/One redesign not begun (Stage 3/4).
