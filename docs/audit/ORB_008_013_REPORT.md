# ORB-008..013 Reliability Follow-up Report (2026-12-18)

Branch note: work started on `feature/orb-008-013`; the shared worktree was
switched to `feature/007b-business-operations` by parallel Directive 007B
work mid-task, so commits `52ed3e2`, `31193ed`, `4a2cda5` + this report sit
there. Parent should cherry-pick/branch as needed. No merge/deploy/production.

## ORB-009 Anchor drift — FIXED
`anchorDay` on recurring items (domain + `anchor_day` column, migration
`20261218000300_orb_008_013.sql`, backfill from current due day, audit
suppressed). Advance aims at anchor clamped to month-end: monthly
31 Jan→28 Feb→31 Mar; quarterly 30 Nov→28 Feb (29 leap)→30 May; yearly
29 Feb→28 Feb→29 Feb leap. Legacy items persist fallback anchor on next
advance. Already-drifted rows keep current day (original anchor unrecoverable).

## ORB-010 CSV legacy dedup — FIXED
Occurrence-aware planning across legacy key
(`import:date:type:description:amountPaise`, incl. empty↔"Imported") and new
account/category key (+`#n` occurrence keys). Identical rows in one file all
import first time; re-import skips all; later extra identical imports one.
Supabase-mode duplicate counting fixed (skipped, not counted imported).
Ambiguity: legacy keys lack account/category — matching is conservative.

## Credit-note reversal reconciliation — VERIFIED + 1 bug fixed
`document_only` stored caller settlementMethod despite no settlement; now
null (SQL parity). Per-mode tests: document_only = no cash/ledger/stock/
report change, refundable NOT restored (by design); payout_never_made =
+amount to original account/method; repayment_received = +amount to stated
account/method; both exclude refund from reports, restore refundable,
ledger balanced. Caveat: effective-basis reporting (no reversal-date
negative refund; byMethod split not repayment-aware).

## ORB-011 Owner-transfer reversal RPC parity — SQL FIXED, live pending
Previous SQL flipped draw↔contribution and returned existing group on any
key reuse. Migration 9 recreates `reverse_owner_transfer` with domain
parity: same kind/classification/direction, type='reversal' negating
headers linked to originals, payload-mismatch rejection, owner-of-both,
date guard. Acceptance check added (balances, elimination, replay,
mismatch, double/reverse-a-reversal, admin denied). **Not yet run live** —
migration 9 must be applied to orbis-dev first (Suhail paste, run once).

## ORB-012 Supabase goals/recurring/CSV/EMI — acceptance added, live pending
Checks: goals+contributions (450k saved, invalid/cross-workspace rejected),
recurring anchor live chain (31 Jan→28 Feb anchor persisted→31 Mar,
concurrent mark-paid one posting), CSV legacy/new duplicate counting
(batch 3/1, re-import 0/4), EMI from chosen account B (A untouched, split
54k/6k). UI-vs-DB visual compare still needs preview round (ORB-013).

## ORB-008 Auth e2e — CI job ready, needs secrets to execute
`e2e-auth` job: in-job fictional account provisioning via signup API,
generated creds masked, never committed, trace/screenshot/video off in
Supabase mode, scrubbed junit only, fork PRs skip, missing secrets =
green-with-notice. PM/Suhail enables via secrets
`ORBIS_E2E_SUPABASE_URL` + `ORBIS_E2E_SUPABASE_PUBLISHABLE_KEY`
(non-production, publishable only, email confirmation off). See
`ORB_008_013_AUTH_E2E.md`. Six specs not yet executed — do not claim pass.

## ORB-013 TEST banner visual — pending preview round
Code shipped in 007A; visual confirmation on 3 connected previews incl.
sign-in requires batched preview deployment (parent/browser + quota).

## Tests (actual)
- Unit: 97/97 at ORB commits (84 + 10 ORB-009/010 + 3 reversal);
  106/106 in shared tree incl. parallel 007B tests. Typecheck/lint pass.
- Acceptance: 43 check sites (37 + 5 ORB-011/012 + expanded); syntax pass,
  live run pending migration 9.
- Migration 9 SQL not executed locally (no embedded PG in env) — verify
  on apply; run once only, stop on error.
- Dependency audit: unchanged wording — CI gate authority, not "zero
  total vulnerabilities" unless full report says so.

## Next steps (parent/Suhail)
1. Upload commits, CI green check.
2. Apply migration 9 to orbis-dev (paste once), run acceptance live.
3. Add e2e-auth secrets, first auth run.
4. Batched previews: TEST banner screenshots + ORB-012 UI-vs-DB.
