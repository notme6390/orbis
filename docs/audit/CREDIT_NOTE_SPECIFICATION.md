# ORBIS — Credit Note Specification (Directive 006)

**Status: implemented 2026-12-18** on `feature/pos-partial-refunds`.
**GST/statutory compliance is NOT claimed.** Applicable GST credit-note
requirements (format, mandatory fields, time limits, return reporting) have
not been verified against official sources; do that with an accountant /
official GST guidance before any real-world use. This document describes
arithmetic and record-keeping only.

## Numbering
- One credit note per finalized refund, issued atomically with the refund.
- Format `CN-000001`, `CN-000002`, … (series `CN`, zero-padded to 6).
- Workspace-specific sequence (`pos_credit_note_sequences`), gapless under
  the sequence row lock; concurrent refunds serialize on the order row and
  the sequence row.
- Configurable accounting period: `period_key` (e.g. `FY2026-27`) starts a
  fresh series per period; default `''` never resets. Series/period are RPC
  parameters (`p_series`, `p_period_key`); the POS UI uses the default.

## Contents (snapshot, immutable)
Business name/address/phone/email/tax ID (owner-supplied only, never
invented), credit-note number, original invoice number, refund date,
refunded products with quantities, per-line discount portion and tax
adjustment, subtotal/discount/tax/total refund, settlement method
(recorded only — no payment processing is implied), refund reason, and the
authorized employee ID. The snapshot is stored in `credit_notes.snapshot`
and never edited; finalized refund records reject UPDATE/DELETE by trigger.

## Output
- In-page credit-note view per refund (Orders → Refunds history).
- Print / Save as PDF via browser print (same route as invoices).
- Downloadable standalone HTML credit note.
- No PDF-generation library; direct thermal-printer output remains
  unverified (existing limitation).

## Limitations
- No GST compliance claim (above). Tax adjustment is the arithmetic portion
  of the original invoice tax allocated to refunded units.
- Credit notes cannot be voided/reversed in this milestone; corrections
  would be a new record in a future directive.
- Customer name/address/GSTIN are not captured (POS orders do not store
  customer identity).
