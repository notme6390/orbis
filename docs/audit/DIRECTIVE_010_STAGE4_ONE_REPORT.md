# Directive 010.18 — Stage 4 Orbis One Premium Redesign

Baseline: Stage 3 verified remote head `46d35bb` (PR #7). Local implementation on top of `e5bd542`.
Branch to create: `feature/010-one-premium-ui`, dependent PR targeting `feature/010-pos-premium-ui` (PR #7). Not merged.

## What changed
- One uses shared sidebar layout: desktop 264px navy sidebar with icons + royal-blue active bar, mobile rectangular bottom navigation (Consolidated Overview/Personal/Business/Owner Transfers/More), ⌘K permission-filtered palette (views already role-filtered), theme toggle, TEST/demo/offline notices preserved.
- Per-view Newsreader headers + hints for all 7 views; reporting-month panel.
- Overview hero: Combined net position (Newsreader display numeral, blue orbit arc), split Business cash (amber rule) / Personal cash (emerald rule) with per-workspace net incl. liabilities; Combined cash + external receipts/outflows/net stats (owner transfers eliminated); external-flows chart capped at readable width with data table; Management P&L with section head, tabular right-aligned figures, N/A italic + tooltip (never ₹0).
- Personal/Business summaries: workspace-toned account card (emerald/amber), serif account balances, Ledger status stamps in recent activity.
- Owner Transfers: Business ⇄ Personal direction line, prominent Newsreader amount, status stamps, serif amounts; confirmation/idempotency/atomicity untouched.
- Unified History: section head, Business/Personal chips + status stamps, right-aligned tabular entry amounts; CSV export untouched.
- Reconciliation: section heads, right-aligned tabular numerals (`recon-table`), balanced/elimination checks unchanged.
- Settings: section head; privacy copy and owner-only reseed unchanged.
- Shared identical `globals.css` ×3: One blue hero orbit, recon-table numerals. Shared identical `shell.tsx` ×3: mobile eyebrow truncates instead of pushing controls off-screen.
- No financial/schema/RLS/authz/label/test changes; Money/POS screens untouched. Cashier still sees only Business + Settings; personal/consolidated hidden.

## Verification (actual)
- Unit **161/161** (20 files), typecheck 3/3, lint 3/3, e2e typecheck pass.
- One prod build pass, First Load **172 kB** (Stage 1: 168 kB; shared 103 kB).
- **25 screenshots** in `docs/audit/screenshots/010-stage4-one/`: 7 views × 1440 + 390 light (14), overview 1440/390 dark, transfers 1440 dark, reconcile 390 dark, overview 360/834/1024 light, completed owner draw ₹1,000 (notice + history), cashier-restricted workspace, auth 1440/390. Overflow-X = 0 on all captures. Visually inspected overview 1440, overview 390 dark, transfers 390, transfer-posted, cashier. Local prod build via static-file capture; offline strip is sandbox capture artifact.
- Axe-core mobile overview light+dark: **0 serious/critical**, 1 moderate `region` (×3 nodes, known notices), 41 passes each.
- E2E/auth/live 52 not run in sandbox — CI after upload authoritative (baselines e2e 56/6, auth exact counts from Stage 3 runs, live 52/52 `mxugk90g`). LCP/WCAG not claimed.

## Parent next step (browser)
Create `feature/010-one-premium-ui` from Stage 3 head, upload granting every file: `apps/one/src/components/App.tsx`, `apps/{money,pos,one}/src/app/globals.css`, `apps/{money,pos,one}/src/lib/shell.tsx`, this report, 25 PNGs in `docs/audit/screenshots/010-stage4-one/` — open dependent PR into `feature/010-pos-premium-ui`, verify exact CI counts + fresh live 52. Stop at Stage 4 PM acceptance gate; Stage 5 not begun.
