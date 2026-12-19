# Directive 010.13 — Stage 3 POS Visual Refinement

- Counter 1024×768: compact product tiles (88px) in 1024–1279 range, cart rail sticky with independently scrollable cart lines (`.cart-lines`, max-height 38vh) and persistent payable footer (`.cart-footer`, sticky bottom, accent rule) containing totals + Complete sale/Hold/Clear — payable total and checkout action stay visible while cart details scroll.
- Mobile: tiles 84px, notices/demo role controls retained, tables horizontally scrollable (`table{display:block;overflow-x:auto}` <1024px).
- Inventory/procurement hierarchy: `.section-head` amber left rule on Inventory/Recipes/Wastage/Stock count/Procurement/Stock valuation headings.
- Shared identical `globals.css` ×3; no financial/schema/RLS/authz/label changes.

## Populated evidence (fictional demo, normal workflows)
12 screenshots in `screenshots/010-stage3-pos-populated/`: populated checkout 1024×768 (4 items) + 390, completed sale/invoice (INV-0001 ₹672), orders populated, partial-refund panel (paid/refunded/remaining, per-line qty/restock/condition), cashier-restricted workspace, inventory/recipes, procurement/PO scroll, wastage/stock-count scroll, profitability + incomplete-cost scroll, suppliers/PO. Overflow-X = 0 on all captures. Credit-note issuance not captured (refund panel shown; issuance covered by live 52/52 + unit). Offline strip is sandbox capture artifact.

## Verification
Unit 160/160, typecheck 3/3, lint 3/3, POS build pass First Load 219 kB unchanged. E2E/auth/live not run in sandbox — CI after upload authoritative (baselines e2e 56/6, auth 5 clean #362, live 52/52 mxu2a4q7). Axe not re-claimed.

## Parent next step
Upload to `feature/010-pos-premium-ui` (dependency PR #6): `apps/pos/src/components/App.tsx`, `apps/{money,pos,one}/src/app/globals.css`, this report + Stage 3 report, 26 + 12 PNGs. Verify CI. Stop at Stage 3 PM acceptance gate; One not begun.
