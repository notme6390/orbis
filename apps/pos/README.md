# Orbis POS — ORBIS

Café/small-business POS: searchable checkout, tax-exclusive pricing, cashier discount cap, atomic idempotent checkout with serialized immutable invoices, 58/80mm + A4 browser print, products/stock/suppliers, held orders, refunds (owner), business expenses, daily sales/reports, owner/cashier roles.

## Run
From the monorepo root: `npm install`, then `npm run dev:pos` → http://localhost:3002
Production: `npm run build -w @orbis/pos-app` then `npm run start -w @orbis/pos-app`.

Demo mode (default, no env vars): fictional labelled seed data in browser localStorage.
Supabase mode: copy `.env.example` to `.env.local` with the shared ORBIS Supabase
project URL + anon key; apply `../../supabase/migrations` first. See `../../docs/DEPLOYMENT.md`
and `../../docs/PROJECT_STATUS.md` (live Supabase testing is still an audit item).
