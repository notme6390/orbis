# ORBIS — Directive 007B Technical Design (for PM review, not started)

**Date:** 18 December 2026 · **Status:** design only, no implementation
**Foundation:** `feature/007a-reliability` (007A: 84/84 unit, live 37/37,
migration 8 applied to orbis-dev, PR #3). PR #1/#2/#3 unmerged.

## 1. Live closure of 007A (first, gating)
- Playwright in CI (`.github/workflows/ci.yml` `e2e` job, demo mode,
  Chromium, report/trace artifacts). Acceptance: first green run with
  pass/fail/skip counts recorded; failures fixed at selector/app level,
  never by skipping/weakening. Supabase-mode auth specs stay env-gated.
- One batched preview round (Money/POS/One) with
  `NEXT_PUBLIC_ORBIS_ENVIRONMENT=test`; verify TEST ENVIRONMENT banner,
  PDF download, customer attach, credit-note reversal UI; saved
  desktop+mobile screenshots. Mobile E2E = Playwright mobile projects
  (@smoke) + manual device check by Suhail.

## 2. Suppliers in Supabase mode
- `pos_suppliers` table (workspace_id, name, contact, notes, archived),
  RLS mirroring customers (member read, manager+ write), FK from
  pos_expenses/purchase records nullable. Migration 9 fix-forward.
- UI: existing demo supplier CRUD wired to Supabase; demo parity tests.
- Acceptance: domain + PGlite + live acceptance check (isolation,
  cashier read-only), browser E2E.

## 3. Staff invite & management UI
- Invite flow: owner/admin creates invite (email, role ≤ admin, expiry,
  single-use token hashed at rest) → accept creates membership.
  RPCs `create_workspace_invite` / `accept_workspace_invite` /
  `revoke_member`; role-change owner-only for admin grant; no owner
  self-demotion leaving zero owners; escalation denial tests.
- UI in Settings & Staff; audit every invite/accept/role/revoke.
- Acceptance: live JWT tests per role incl. expired/reused token,
  cross-workspace denial; Playwright manager/cashier permission specs.

## 4. Offline POS queue (design first, build on approval)
- IndexedDB outbox: checkout/refund intents with client UUID
  idempotency keys (existing RPC idempotency), queued in order,
  exactly-once sync, server remains source of truth for price/stock.
- Conflict surfacing: stock/price changed while offline → order held
  for manager review, never silently repriced; invoice numbers only
  assigned server-side (provisional local reference until sync).
- PWA cache: app shell only, no financial payloads (existing rule).
- Acceptance: airplane-mode checkout → reconnect → single posting;
  duplicate-sync replay safe; conflict case documented + tested.

## 5. Tax-inclusive pricing (ADR-008 follow-up)
- Product flag `price_includes_tax`; checkout extracts tax component
  with exact paise allocation (cumulative round-half-up, same engine
  as refunds); invoice/PDF shows inclusive breakdown; refund math
  unchanged (snapshot-based). Fixtures: ₹105 incl. 5% → ₹100+₹5.
- Acceptance: unit fixtures, mixed inclusive/exclusive cart, live check.

## 6. Hardening
- Audit-coverage matrix (every privileged mutation → audit record test).
- Dependency upgrades: Supabase libs, React pin re-verify vs Next;
  CI audit authority, full-report vs high-gate wording preserved.
- Observability: error reporting without financial payloads/PII.
- README screenshots from real previews; docs refresh.

## Separate P0 tracks (not 007B implementation)
Production environment + hosting terms (Vercel Hobby non-commercial),
backup/restore + account deletion, GST compliance verification,
thermal printer hardware testing, `orbis-schema-test` deletion
(Suhail confirmation). No production/paid/real-data without approval.

## Sequencing & merge order (proposed)
007B branches off `feature/007a-reliability`. Merge sequence when
approved: PR #1 (audit-fixes-full→main, triggers demo redeploys —
needs explicit owner approval) → PR #2 (006→audit-fixes-full) →
PR #3 (007A→006 branch), retargeting as bases land; or squash-stack
into main in one approved step. Nothing merges without Suhail.
