# Orbis One — ORBIS

Unified business+personal: consolidated cash and external flows with owner-transfer elimination, owner draws/contributions (sole-proprietor classification), unified history/export, reconciliation + link-integrity checks, staff privacy (cashier sees business only). Billing stays in Orbis POS (deep-link model).

## Run
From the monorepo root: `npm install`, then `npm run dev:one` → http://localhost:3003
Production: `npm run build -w @orbis/one-app` then `npm run start -w @orbis/one-app`.

Demo mode (default, no env vars): fictional labelled seed data in browser localStorage.
Supabase mode: copy `.env.example` to `.env.local` with the shared ORBIS Supabase
project URL + anon key; apply `../../supabase/migrations` first. See `../../docs/DEPLOYMENT.md`
and `../../docs/PROJECT_STATUS.md` (live Supabase testing is still an audit item).
