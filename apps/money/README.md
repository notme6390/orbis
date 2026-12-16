# Orbis Money — ORBIS

Personal finance: accounts (cash/bank/wallet/savings/credit card), income/expenses/refunds, atomic transfers, budgets, goals, recurring bills/subscriptions, debts, reports, CSV import/export, rule-based insights, PWA shell.

## Run
From the monorepo root: `npm install`, then `npm run dev:money` → http://localhost:3001
Production: `npm run build -w @orbis/money-app` then `npm run start -w @orbis/money-app`.

Demo mode (default, no env vars): fictional labelled seed data in browser localStorage.
Supabase mode: copy `.env.example` to `.env.local` with the shared ORBIS Supabase
project URL + anon key; apply `../../supabase/migrations` first. See `../../docs/DEPLOYMENT.md`
and `../../docs/PROJECT_STATUS.md` (live Supabase testing is still an audit item).
