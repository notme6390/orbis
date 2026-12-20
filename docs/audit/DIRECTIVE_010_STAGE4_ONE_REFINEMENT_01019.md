# Directive 010.19 — Stage 4 One Visual Refinement (ORB-050–054)

Date: 19 December 2026. Baseline: Stage 4 local `a0817a5` (remote Stage 3 head
`46d35bb`, PR #7). No financial/schema/RLS/authz/label/test-weakening changes;
Stage 5 not begun. Money/POS screens untouched (shared `globals.css` ×3
byte-identical, md5 `f3b6bb8c…`).

## Refinements

- **ORB-050 Compact mobile controls:** view title 26→22px on mobile, hint
  desktop-only, month picker narrower (44px targets kept), workspace chips +
  acting-role controls in one compact horizontally-scrollable row. Mandatory
  TEST/demo/offline notices (shell) untouched — financial hero sits higher.
- **ORB-051 Workspace hierarchy:** Personal (emerald ●) / Business (amber ◆)
  identity band above workspace summaries; overview hero split retained;
  recent-activity amounts now signed per account entry.
- **ORB-052 Mobile reconciliation:** all 8 columns preserved, horizontal
  scroll with pinned (sticky) Workspace column, scroll hint on mobile,
  focusable scroll region with aria-label, `✓ balanced` / `⚠ check` stamps
  (text, not colour-only), compact mobile cell padding.
- **ORB-053 Draws vs contributions:** overview elimination strip (posted
  draws/contributions totals from existing groups, "Owner transfers ≠ income"),
  transfer form direction banner (drawings Business→Personal vs capital
  introduced Personal→Business, recolours by kind), history stamps
  `draw · drawings` / `contribution · capital` with direction. Consolidated
  calculations unchanged.
- **ORB-054 Unified history:** ◆ Business / ● Personal source chips + left
  rule in workspace colour, readable type stamps (`owner draw out`, …),
  `owner transfer · eliminated` tag, signed amounts stacked per account,
  green/red with sign (never colour-only), tabular alignment.

## Workflow evidence (actual)

New regression test `packages/business/src/__tests__/orb050-054-one-workflows.test.ts`
(fictional, normal workflows): opening Business ₹1,00,000 / Personal ₹25,000,
external receipts ₹50,000, household out ₹3,000 → completed draw ₹30,000
(drawings; Business ₹1,20,000 / Personal ₹52,000) → completed contribution
₹10,000 (capital introduced; Business ₹1,30,000 / Personal ₹42,000).
Consolidated cash and external in/out identical before/after transfers (no
double-counting). Reconciliation after both: both workspaces balanced,
owner net −₹20,000 / +₹20,000 cancelling to ₹0 consolidated, each group has
exactly two headers. Cashier posting/replaying an owner transfer throws
owner-only. Incomplete-cost/N/A P&L presentation unchanged from Stage 4
(management P&L card, N/A never ₹0); cashier workspace hiding covered by
existing e2e (`one.spec.ts` staff test) + live 52/52 cashier denials
(`mxugk90g`).

## Verification (actual)

- Unit **162/162** (161 + 1 workflow test), 21 files.
- Typecheck 3/3, lint 3/3, e2e typecheck pass.
- One prod build pass, First Load **173 kB** (Stage 4: 172 kB).
- E2E/auth/live 52 not run in sandbox — CI after upload authoritative
  (baselines e2e 56/6, auth exact counts at `46d35bb`, live 52/52 `mxugk90g`).
- **Screenshots not recaptured:** sandbox Chromium launch blocked
  ("Hatch WebGL domain policy is required") — not inferred. Stage 4's 25
  screenshots remain the visual baseline; refined views need recapture in CI/
  browser session. Axe not re-claimed (Stage 4: 0 serious/critical).

## Parent next step (browser)

Create `feature/010-one-premium-ui` from Stage 3 head `46d35bb`, upload
granting every file: `apps/one/src/components/App.tsx`,
`apps/{money,pos,one}/src/app/globals.css`,
`apps/{money,pos,one}/src/lib/shell.tsx` (Stage 4 set),
`packages/business/src/__tests__/orb050-054-one-workflows.test.ts`,
Stage 4 + 010.19 reports, 25 PNGs in
`docs/audit/screenshots/010-stage4-one/` — open dependent PR into
`feature/010-pos-premium-ui`, verify exact CI counts, fresh live 52, and
recapture refined One screenshots. Stop at Stage 4 PM acceptance gate.
