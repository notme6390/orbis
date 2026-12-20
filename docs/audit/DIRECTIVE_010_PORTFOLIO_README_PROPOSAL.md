# ORBIS — Your Financial Universe (portfolio README proposal)

Three products, one monorepo: **Orbis Money** (personal finance), **Orbis POS** (café billing/inventory), **Orbis One** (unified business + personal). TypeScript/Next.js + Supabase (Postgres/Auth/RLS), PWA, integer-paise money, fictional demo data by default.

Implemented & verified: exact-money ledger, partial refunds/credit notes, WAC inventory/recipes/COGS, profitability with incomplete-cost N/A, owner transfers eliminated in consolidation, role-based access (owner/admin/manager/cashier), tenant isolation.
Verified metrics: unit 164/164, E2E 58 pass/6 skip, live acceptance 52/52 (genuine JWTs), dependency audit 0, First Load 179/220/173 kB.
Demo: orbis-money.vercel.app · orbis-pos.vercel.app · orbis-one-psi.vercel.app (demo mode, fictional data).
Limitations (honest): not production-ready; GST/thermal/commercial-hosting/backup gates open; offline writes deferred; clean-install verification pending.
Setup: `npm install && npm run dev` (demo mode); Supabase mode via env vars — see docs/.
