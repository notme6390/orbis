# Directive 007B.1 — Final Verification Report (2026-12-18)

Branch: `feature/007b-business-operations` (local; stacked on 007A +
ORB-008..013 commits 52ed3e2/31193ed/4a2cda5/700572f). No merge, no
production deployment, no real data, no paid services, Zylocart untouched.

## Implemented
- **Phase 1 ORB-008..013**: see ORB_008_013_REPORT.md. 009/010 fixed +
  unit-tested; credit-note reversal reconciliation verified (document_only
  settlementMethod null fix); 011 RPC parity in migration 9; 012 acceptance
  checks added; 008 auth-e2e CI job ready (needs repo secrets to execute —
  6 specs NOT yet executed, not claimed); 013 TEST banner code shipped,
  visual screenshots pending preview round.
- **Phase 2 Suppliers**: domain CRUD/archive/search/history/CSV (cashier
  denied, duplicate active name rejected, audit); Supabase `pos_suppliers`
  + RLS (owner/admin/manager only) + audit trigger + `pos_expenses.supplier_id`
  + `link_expense_supplier` RPC; POS Suppliers tab + expense supplier picker.
  No fabricated balances; PO/payables architecture in 007B.2 design.
- **Phase 3 Staff**: invitations with SHA-256 hashed single-use tokens,
  email-bound, 7-day expiry, cancel/accept/role-change/revoke, last-owner
  protection, owner never grantable, admin→manager/cashier only, audit.
  **Invitation-link workflow** (shown once); no automated email delivery.
  Settings staff directory + pending invitations UI.
- **Phase 4 Tax pricing**: per-product + business-default
  tax_inclusive/tax_exclusive, mixed cart, exact paise (BigInt half-up
  extraction, largest-remainder discount allocation), immutable snapshots
  (pricing_mode, taxable_paise), partial refunds exact via cumulative
  line-total allocation. Tests A–F pass. GST compliance NOT claimed.
- **Phase 5 Hardening**: PRIVILEGED_ACTION_AUDIT_MATRIX.md; dependency
  review (no major upgrades; CI audit gate authority); redacted structured
  error logging (`logError`) in all three apps, no external telemetry.
- **Phase 6/7B.2 design only**: OFFLINE_POS_ARCHITECTURE.md (661 lines,
  no offline refunds, no production enablement) and
  DIRECTIVE_007B2_INVENTORY_PROFITABILITY_DESIGN.md (713 lines).

## Migration
`20261218000400_directive_007b.sql` — 954 lines, fix-forward, **not applied
to orbis-dev**. Apply after migration 9 `20261218000300_orb_008_013.sql`,
each once, line-count verified, stop on error.

## Actual test results (2026-12-18, local)
- Unit: **106/106** (84 007A + 10 ORB-009/010 + 3 reversal + 9 007B).
- Typecheck/lint/build: pass, all three apps.
- Embedded-Postgres SQL verification (`supabase/tests/directive-007b-local.mjs`):
  all 10 migrations apply in order; inclusive 3×₹105@5% = ₹315/₹300/₹15,
  three ₹105 partial refunds (tax ₹5 each), mixed cart + ₹10 discount
  ₹206.41 with total=taxable+tax, supplier link + cashier denial, staff
  lifecycle (admin→admin, manager→cashier, owner→owner, wrong-email,
  reuse, cancelled, expired all denied; accept/role-change/revoke pass;
  last-owner protected; 7 audit records). Caveat: PGlite superuser —
  RLS policy enforcement not proven locally; RPC checks exercised.
- Playwright: 3 new POS specs (suppliers, staff invite, tax-inclusive)
  added, **not executed locally** (browser download blocked in sandbox);
  CI executes demo suite. Auth specs still secret-gated (ORB-008).
- Live acceptance: 007B check added to acceptance-live.mjs; **not run live**
  (migrations 9+10 pending apply).

## Remaining / blocked (parent + Suhail/PM)
1. Upload branch, PR targeting `feature/007a-reliability`, CI green check
   (incl. npm audit gate + Playwright demo suite).
2. Apply migrations 9 then 10 to orbis-dev (Suhail paste, once each),
   run live acceptance (expect 44 checks), verify RLS with real JWTs.
3. Add e2e-auth repo secrets; first ORB-008 auth run.
4. Batched previews: TEST-banner screenshots (3 apps incl. sign-in),
   ORB-012 UI-vs-DB, suppliers/staff/tax-inclusive visual + mobile.
5. PM decisions in offline + 007B.2 design docs before implementation.

## Issue register
- Staff directory shows user IDs in Supabase mode (no email join yet).
- Supplier history = recorded expenses only; balances need 007B.2.
- Direct-CRUD audit metadata is row-level, no reason; no audit export UI.
- Demo-mode audit/staff/supplier state is local and user-editable.
