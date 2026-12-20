# ORBIS
## One Financial Universe
**Personal Finance · Café Management · Consolidated Financial Insights**

ORBIS is a full-stack financial management suite that connects personal finance and small-business operations through three integrated web applications.

It helps individuals track their finances, café owners manage billing and inventory, and business owners understand their combined financial position while keeping personal and business records separate.

Built with TypeScript, Next.js and PostgreSQL, ORBIS demonstrates multi-tenant architecture, financial transaction integrity, role-based access control and automated testing.

Designed and coordinated by Suhail PM — MCA Student. AI-assisted development disclosed below. Fictional demo data only; not commercial production software. Note: public demos do not yet contain the redesigned interface (pending deployment approval).

![TypeScript](https://img.shields.io/badge/TypeScript-5-blue) ![Next.js](https://img.shields.io/badge/Next.js-15-black) ![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Supabase-green)

## Applications
| App | Purpose | Demo |
|---|---|---|
| Orbis Money (emerald) | Accounts, income/expenses, budgets, goals, debts/EMI, reports, CSV/JSON | https://orbis-money.vercel.app |
| Orbis POS (amber) | Café checkout, invoices, partial refunds/credit notes, inventory/recipes/WAC, suppliers/procurement, profitability | https://orbis-pos.vercel.app |
| Orbis One (blue) | Consolidated personal+business, owner draws/contributions eliminated, reconciliation | https://orbis-one-psi.vercel.app |

Public demos use fictional data stored locally in your browser. No real banking or payment processing is provided.

## Screenshots
![Money dashboard](assets/screenshots/money/dashboard-1440-light.png)
![POS checkout](assets/screenshots/pos/checkout-populated-counter-1024x768-light.png)
![One overview](assets/screenshots/one/consolidated-overview-1440-light.png)
Full curated set in `assets/screenshots/` (16 PNGs, source 14cb0a1 verification, fictional data, light+dark/mobile included).

### Mobile

| Orbis Money | Orbis POS | Orbis One |
|---|---|---|
| ![Money mobile](assets/screenshots/money/dashboard-390-dark.png) | ![POS mobile](assets/screenshots/pos/checkout-390-light.png) | ![One mobile](assets/screenshots/one/consolidated-overview-390-dark.png) |

<details><summary>More Orbis Money screenshots</summary>

![Money transactions](assets/screenshots/money/transactions-1440-light.png)
![Money budgets](assets/screenshots/money/budgets-1440-light.png)
![Money reports](assets/screenshots/money/reports-1440-light.png)

</details>

<details><summary>More Orbis POS screenshots</summary>

![POS dashboard](assets/screenshots/pos/dashboard-1440-light.png)
![POS inventory](assets/screenshots/pos/inventory-1440-light.png)
![POS orders and invoices](assets/screenshots/pos/orders-invoices-1440-light.png)

</details>

<details><summary>More Orbis One screenshots</summary>

![One business](assets/screenshots/one/business-1440-light.png)
![One personal](assets/screenshots/one/personal-1440-light.png)
![One owner transfers](assets/screenshots/one/owner-transfers-1440-light.png)
![One reconciliation](assets/screenshots/one/reconciliation-1440-light.png)

</details>

## Problem
Personal finance and small café operations are usually separate, causing double-counted owner transfers, unclear stock cost, and unreconciled cash. ORBIS models them as linked workspaces with exact money and auditable corrections.

## Architecture
```mermaid
flowchart LR
 Money[apps/money] & POS[apps/pos] & One[apps/one] --> UI[packages/ui]
 Money & POS & One --> Core[packages/money personal business db]
 Core --> SB[(Supabase Postgres/Auth/RLS)]
```
Next.js/React/TypeScript/Tailwind monorepo (npm workspaces), Supabase, Playwright/Vitest, GitHub Actions, Vercel demos, PWA shell.

## Financial correctness
Integer paise, deterministic allocation, atomic RPCs, idempotency, immutable invoices/credit notes, partial refunds, WAC, recipe consumption, owner-transfer elimination, unknown cost = N/A never ₹0. Management reporting, not statutory/GST-certified accounting. See `docs/FINANCIAL_ENGINEERING.md`.

## Security
Supabase Auth, RLS on all tables, workspace isolation, RBAC (owner/admin/manager/cashier), owner-only transfers/personal privacy, secrets in CI only, demo role-switch is NOT authorization. No penetration-test/certification claim. See `docs/SECURITY.md`.

## Testing
unit 164/164; e2e 58 passed/12 env skips; auth 10 passed/1 flaky/4 skipped at 8997e30 (POS timing, no session loss observed); axe 45 scans 0 confirmed violations; Lighthouse Money 96/POS 95/One 96, 2 valid of 3 attempts each (run2 NO_FCP), LCP ~2.71-2.86s demo-entry, above 2.5s objective; audit 0 vulnerabilities at Stage7 head.
No 100% coverage / full WCAG / zero-defect claim.

## Local setup
Node >=20. `npm ci` then `npm run dev:money` / `dev:pos` / `dev:one` (demo mode, no credentials). `npm test`, `npm run typecheck`, `npm run lint`, `npm run build`, `npm run test:e2e` (install: `npm run test:e2e:install`).
Optional Supabase: copy `.env.example` values (`NEXT_PUBLIC_SUPABASE_URL` + `NEXT_PUBLIC_SUPABASE_ANON_KEY` — verified in `packages/db/src/index.ts`; PUBLISHABLE_KEY variant is NOT read by app code. Put in each app's `.env.local`), apply `supabase/migrations/` 1-16 in order to your own dev project. Never commit secrets.

## Repository
`apps/{money,pos,one}`, `packages/{money,personal,business,ui,db}`, `supabase/`, `e2e/`, `docs/`.

## Limitations
POS auth CI timing flake; expired/network evidence partial; physical PWA/thermal untested; clean empty-DB 1-16 install unproven; backup/account-deletion/GST/commercial hosting gates open; offline writes not implemented.

## Roadmap
Close beta gates, physical-device testing, backup/restore, then commercial-hosting decision.

## AI disclosure
Conception, requirements, design decisions and review: Suhail PM with PM review. Implementation, tests and documentation were AI-assisted (Aika/Muse) under scoped directives; Suhail did not personally write all code. Human review/learning throughout.

## Author / License
Suhail PM — MCA Student. License: not yet selected (founder decision); no license granted by this proposal.


## Engineering highlights
| Challenge | Solution |
|---|---|
| Rounding | Integer paise, deterministic allocation |
| Duplicates | Idempotency keys + fingerprint |
| Atomic checkout | Single RPC, stock locks, oversell rejection |
| Refund limits | Cumulative caps, immutable credit notes |
| Inventory costing | Weighted-average, recipe consumption, N/A unknown |
| Personal privacy | RLS + owner-only, cashier denied |
| Transfer elimination | Owner draws/contributions excluded from external flows |
| Reversals | Immutable correction records |
| Regression | 164 unit + Playwright + 52 live acceptance |

Detailed evidence: [`docs/TESTING_EVIDENCE.md`](docs/TESTING_EVIDENCE.md).
