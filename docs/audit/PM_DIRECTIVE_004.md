# PM Directive 004 — local P1 status (2026-12-17)

## React/Next (P1)
See DEPENDENCY_SECURITY.md Directive 004 section. next 15.5.31 patched,
no react-server-dom packages present, React 19.1.2/19.1.10 upgrades tested
and reverted (build useContext failure); pin retained with rationale.

## npm audit (P1)
CI workflow updated: full `npm audit` report + fail on high/critical.
Awaiting first CI run on audit-fixes-full (workflow file needs upload by
parent). Local audit still blocked 403 — not a pass.

## Fresh-install vs upgrade (P1)
No Docker/Postgres/psql in this environment (verified: only sqlite3), so a
local disposable DB cannot run here. Static equivalence: orbis-dev itself
WAS a fresh empty project; migrations 1-6 applied sequentially in order
(upgrade path = fresh path, same files, checksums in PM_DIRECTIVE_003.md /
below). Inventory: 24 tables (8+5+9+1+1 create-table), RLS on all 24,
43 policies live, 30 functions live. Remaining true comparison: schema
dump diff between (a) orbis-dev and (b) a second disposable project with
all 6 migrations applied in one session, comparing constraints, indexes,
triggers, functions, grants, policies via pg_catalog queries, then
acceptance-live re-run. Plan needing Suhail approval: create second FREE
Supabase project `orbis-fresh-check` (Mumbai, fictional only), apply
migrations 1-6 via same copy/paste flow, run catalog-diff queries on both,
delete/pause project after. No provisioning done. orbis-dev preserved.

Migration SHA-256 (2026-12-17):
- 20261215000100_core.sql 824df9ee9cdcd334d9314479109d03271a05950811841faf43a76cf3862ee421
- 20261215000200_personal.sql 74b5b8cb4f26abb1094ea010dca87780df360eec71d79286b15ffb5a98cb03a7
- 20261215000300_pos.sql fdeb73711e8628ea297e720c66efccf015818ec02a72565e3c2c0b57dd23fb6b
- 20261215000400_one.sql 9b80890c429aa2eeb8b7e7e2521c14373c23a4b63cbf25747e0fbc5559411d97
- 20261216000100_audit_fixes.sql 8cd358d29b002183d488f44bfa29e2d2ab91ce64c4039e6fe9dd4596d11c4524
- 20261217000100_pos_checkout_safeupdate.sql 4c8ea180b8d02ce8b3c30b53af9492463551dec58c23bac60fcff0de8513b9ca
