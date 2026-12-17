# ORBIS — Partial POS Refunds Plan (Decision 03)

**Status: design only. Implementation deferred** until DB validation
(Decision 02) passes for the current full-order refund (`pos_refund_order` in
unapplied migration `20261216000100_audit_fixes.sql`). Approved by PM for the
next milestone after that validation. **GST compliance is not claimed** by
this design; tax handling below is arithmetic allocation, not statutory advice.

## Current state
Full-order refund only: restocks, marks payment refunded, credits invoice,
posts `sale_refund` ledger entry on the refund business date (original sale
stays posted — gross on sale date, negative on refund date, per ORB-007).
Owner/admin/manager only; cashier cannot authorize (Decision 04).

## Proposed model
- **`pos_refunds`** header: id, workspace_id, order_id (composite FK
  same-workspace), refund business date, reason (mandatory), authorized_by,
  status (posted/reversed), total/tax/discount refunded paise, payment method
  + settlement account, ledger_transaction_id, idempotency key + payload hash,
  credit-note number (see below), created_at.
- **`pos_refund_items`** lines: refund_id, order_item_id, quantity refunded,
  unit price snapshot, discount allocated, tax allocated, line total,
  `restock` boolean + condition (resellable / damaged / not returned).
- **Credit notes:** serialized per business profile like invoices (own
  sequence table/series, server-controlled, gapless under lock), referencing
  original invoice number. Numbering format is a PM/Suhail decision; no GST
  credit-note compliance claimed.
- Ledger: one `sale_refund` transaction per refund header on refund date,
  linked to the original sale; reversal of a refund posts the opposite entry
  with mandatory reason (reversal-only corrections, ADR-004).

## Rules
- **Cumulative limits:** per order item, Σ refunded quantity ≤ sold quantity;
  per order, Σ refunded total ≤ order total. Enforced under `FOR UPDATE` lock
  on order + items (serializes concurrent partial refunds); exactly one
  posting per idempotency key.
- **Tax/discount allocation:** refund line amounts derive from the original
  line snapshots; order-level discount allocated proportionally with exact
  largest-remainder (same `allocateProportional` rule as checkout), tax
  recomputed per refunded line at the original snapshotted rate; cumulative
  allocated discount/tax across partial refunds must never exceed the
  original line's — final partial refund takes the exact remainder so totals
  reconcile to the paise.
- **Stock restoration only if resellable:** restock quantity added back only
  for lines marked resellable; damaged/not-returned lines refund money without
  restock, with condition recorded for audit.
- **Authorization:** owner/admin/manager may authorize; **cashier cannot**
  (may initiate a request UI-side only if later approved — not in this plan).
  Refund destination account may differ from original settlement (recorded).
- **Reporting:** refunds count negative on refund date (daily sales
  gross/refunds/net; consolidated flows likewise); original day never restated.
- Idempotency, audit record, and workspace-type checks mirror `pos_checkout`.

## Acceptance tests (when implemented)
Partial then remainder refund reconciles exactly; over-quantity/over-total
denied; concurrent partials serialize under cap; non-resellable line refunds
without restock; cashier denied at RPC level (real JWT); credit-note numbers
gapless under concurrency; reversal restores stock/cap/ledger.

## PM Directive 003 defaults (2026-12-17)
- Default: NO restocking. Resellable return requires explicit confirmation.
- Record refund settlement destination; prefer original payment method.
- Recording only — never imply actual payment processing.
- Owner/admin/manager authorize; cashier denied. Concurrent over-refund prevented.
- Implementation gated on Phase E core UI workflows passing.
