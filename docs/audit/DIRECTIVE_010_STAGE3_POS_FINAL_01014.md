# Directive 010.14 — POS Final Workflow Refinement (ORB-038–041)

## Corrections
- **ORB-038 persistent payable at 1024×768:** cart rail is now a fixed-height
  flex column (`height:calc(100vh-96px)` ≥1024px); cart lines + checkout form
  scroll in `.cart-scroll`, and `.cart-footer` (subtotal/discount/tax/Total
  payable + Complete sale/Hold/Clear) is a non-scrolling pinned footer —
  always in viewport with a populated cart, no longer dependent on sticky
  positioning inside a scrolling rail. Mobile cart bar unchanged.
- **ORB-039 stale refund form:** root cause — `Orders` local state
  (`refundingId`/draft/reversal) survived the demo owner→cashier switch
  because the component stayed mounted. Fixes (UI only, no permission-rule or
  backend change): Orders remounts on role change (`key={state.role}`),
  an effect clears refund/reversal state when role becomes cashier, refund and
  reversal forms render only for non-cashiers, and submit handlers no-op for
  cashiers. Domain denial verified in the new workflow test (cashier
  `refundPartial` throws); connected mode already enforces via RPC/RLS and
  role comes from membership (no demo switch).
- **ORB-040 compact mobile header/demo controls:** header padding/title
  reduced on mobile, sticky control bar offset adjusted (42px), demo role bar
  is a single compact scrollable row with explanatory text hidden <sm.
  Mandatory TEST/demo/offline notices and role controls retained; 44px targets kept.
- **ORB-041 inventory/procurement navigation:** sticky section sub-nav
  (Items/Recipes/Wastage/Stock count/Procurement/Valuation, 44px links) with
  anchored section headings.

Shared `globals.css` ×3 and `shell.tsx` ×3 remain byte-identical.

## Completed-operation evidence
New regression test `packages/business/src/__tests__/orb038-041-workflows.test.ts`
runs the full chain through normal workflows (fictional data):
PO-000001 created → sent → goods receipt (10L milk @₹65) → recipe v1 activated
(150ml milk + 1 cup) → cashier sale 4×Cappuccino → invoice INV-0001,
total 50400 paise (₹504 incl. 5% tax), recipe consumption 2 lines, milk
9.4L → cashier refund denied → manager partial refund 1 unit → credit note
12600 paise (₹126), order partially_refunded → wastage 0.5L recorded
(milk 8.9L) → stock count 8.9L approved, inventory reconciliation balanced.
Rendered-invoice / populated-checkout / refund-panel / cashier screenshots from
010.13 remain in `screenshots/010-stage3-pos-populated/`. Fresh browser
screenshots were not captured this pass: sandbox Chromium is unavailable and
the Playwright browser download is blocked — stated, not inferred.

## Verification (actual)
Unit **161/161** (160 baseline + 1 workflow test), typecheck 3/3, lint 3/3,
POS prod build pass, First Load **219 kB** unchanged. E2E/auth/live 52 not run
in sandbox — CI after upload authoritative (baselines e2e 56/6, auth 5 clean
#362, live 52/52 `mxu2a4q7`). Axe not re-claimed. No financial/schema/RLS/
authz/label/test-weakening changes; Stage 4 One not begun.

## Parent next step (browser)
Upload to `feature/010-pos-premium-ui` (dependency PR #6 / Stage 2 head
`d434226`), granting every file: `apps/pos/src/components/App.tsx`,
`apps/{money,pos,one}/src/app/globals.css`, `apps/{money,pos,one}/src/lib/shell.tsx`,
`packages/business/src/__tests__/orb038-041-workflows.test.ts`, Stage 3 +
010.13 + this report, 26 + 12 PNGs. Verify exact CI counts; recapture
1024×768 populated checkout + cashier-switch screenshots in CI/preview.
Stop at Stage 3 PM review gate.
