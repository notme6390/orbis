# ORBIS — Partial POS Refunds Plan (Decision 03)

**Status: IMPLEMENTED 2026-12-18 (PM Directive 006)** on branch
`feature/pos-partial-refunds`: domain logic + unit tests, migration
`20261218000100_pos_partial_refunds.sql` (`pos_refunds`, `pos_refund_items`,
`credit_notes`, `pos_credit_note_sequences`, `pos_refund_partial` RPC,
`pos_refund_order` wrapper with no-restock default), POS refund workflow UI,
credit-note view/print/download, refund/tax reporting. Results:
[PARTIAL_REFUNDS_TEST_RESULTS.md](PARTIAL_REFUNDS_TEST_RESULTS.md);
credit notes: [CREDIT_NOTE_SPECIFICATION.md](CREDIT_NOTE_SPECIFICATION.md).
Migration not yet applied to orbis-dev; live acceptance + preview E2E
pending approval. **GST compliance is not claimed**; tax handling is
arithmetic allocation, not statutory advice. The original design below is
preserved for history.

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

## Detailed implementation plan (2026-12-17, Directive 005 final validation prep)
Gate: full-order in-page refund retest passes on deployed preview (Dec 18).
No code until gate + PM go-ahead. Estimated slices, each independently tested:

1. **Migration `pos_partial_refunds`** (fix-forward, immutable history):
   `pos_refunds`, `pos_refund_items`, `pos_credit_note_sequences`;
   composite FKs (workspace_id, order_id), RLS owner/admin/manager read,
   cashier no read of refund ledger amounts beyond own orders (Decision 04);
   indexes on (workspace_id, order_id), (refund_id); grants authenticated
   SELECT only — writes via RPC.
2. **RPC `pos_refund_partial(p_order_id, p_items jsonb[{order_item_id,qty,restock,condition}], p_reason, p_account_id, p_payment_method, p_idempotency_key)`**:
   security definer, search_path='', role check owner/admin/manager,
   archived-workspace reject, FOR UPDATE order+items+prior refunds,
   cumulative qty/total caps, largest-remainder discount allocation,
   tax from snapshots, final-remainder exactness, credit-note number under
   sequence lock, ledger `sale_refund` entry refund-date, stock only
   resellable-confirmed lines (default no restock), audit record,
   idempotency registry + payload hash (replay same, mismatch error).
   Keep `pos_refund_order` as wrapper/full-qty path for compatibility.
3. **Domain package**: pure allocation/cap functions + unit tests
   (partial+remainder=total paise-exact, discount/tax remainder, caps).
4. **UI**: Orders → Refund opens line picker (qty steppers capped at
   remaining, restock toggle default OFF + condition select, reason
   required, settlement default original method/account, summary
   subtotal/discount/tax/total), in-page confirm (no window.prompt),
   credit-note view/print, refund history per invoice, error banner
   scroll-into-view. Cashier sees no Refund button; RPC still denies.
5. **Reporting**: daily sales gross/refunds/net by refund date;
   consolidated external flows; invoice shows refunded-to-date + remaining.
6. **Tests**: unit allocation; live acceptance additions — partial,
   remainder, over-cap, concurrent partials (exactly cap), duplicate
   idempotency replay, cashier JWT denial, manager allowed, non-restock,
   credit-note gapless concurrency, reversal; E2E preview flow + screenshots.
7. **Rollout**: migration to orbis-dev → acceptance → preview → PM review;
   production/merge only on approval. GST credit-note compliance NOT claimed.
Open PM decisions: credit-note series format, refund window limit (if any),
cashier-initiated request flow (excluded unless approved).
