# ORBIS — Master Plan & Headquarters Context

**Brand:** ORBIS · **Tagline:** Your Financial Universe.
**Founder / product owner:** Suhail PM
**Project manager / technical reviewer:** ChatGPT
**Development engineer / implementation assistant:** Muse AI / Aika
**Established:** 15 December 2026

## Vision
Build a modern, secure, scalable and interconnected ecosystem of financial and business management applications that solves real-world problems and has long-term commercial potential.

## Objectives
- Build three professional software products.
- Strengthen GitHub portfolio and résumé.
- Improve software engineering and cybersecurity knowledge.
- Develop applications usable by real users.
- Maintain complete ownership and accessibility of source code, subject to applicable platform terms.
- Minimize dependency on proprietary application builders.
- Establish a foundation for future commercial development.

## Products (build order)
1. **Orbis Money** — personal finance: income/expense tracking, accounts, transactions, transfers, monthly budgets, savings goals, debt management, recurring expenses, analytics, import/export, installable PWA.
2. **Orbis POS** — café/small business: POS billing, invoices, orders, menu/product management, inventory, suppliers, business expenses, financial reporting, employee roles/permissions, thermal receipt printing, offline billing/sync where reliably supported.
3. **Orbis One** — flagship unified platform: unified auth, separate business/personal workspaces, business↔personal transfers/contributions, consolidated reporting, shared financial intelligence, secure workspace switching, multiple businesses, advanced analytics, strict separation of private financial information. Do not begin integration until shared modules are stable.

## Development environment
- Muse Mode B — Standalone Codebase Development exclusively.
- No final products as private Muse Spaces or proprietary Base44 apps.
- Apps must function independently of Muse, accessible via standard browsers.
- ORBIS is separate from Zylocart: do not modify/overwrite/reuse Zylocart production resources. Dedicated ORBIS resources only.
- No paid subscriptions, domain purchases, public deployment, or production infrastructure changes without Suhail's approval.

## Stack (proposed, confirmed by Suhail 2026-12-15)
Next.js, React, TypeScript, Tailwind CSS, PostgreSQL, Supabase Auth, Supabase Row Level Security, Supabase Storage where required, PWA architecture, IndexedDB for appropriate offline functionality, Git/GitHub, GitHub Actions, Vercel deployment, automated unit/integration/e2e testing. Select compatible, supported dependency versions; document technical decisions.

## Architecture
One shared monorepo, three independently deployable apps:
- apps/money, apps/pos, apps/one
- packages/ui, packages/auth, packages/database, packages/finance, packages/business, packages/validation, packages/config
- supabase/, docs/, tests/

Each product: independent identity, deployment, installation experience, portfolio demonstration. Avoid unnecessary duplication; design shared modules/database boundaries so one app's changes don't break another. Avoid simultaneous conflicting modifications to shared files or migrations from multiple conversations.

## Conversation organization
- Main chat = ORBIS Headquarters: coordination, architecture, shared standards, brand, progress, dependencies, cross-project compatibility, security, risk, release/integration/deployment planning.
- Separate development conversations: ORBIS — Orbis Money Development; ORBIS — Orbis POS Development; ORBIS — Orbis One Development. Each receives its own master development prompt.
- Separate conversations do not automatically share complete context. GitHub repository + documented project files are the authoritative source of truth.

## Engineering principles
Real working software, not visual prototypes. No fabricated functionality/analytics, no non-functional buttons, no hardcoded production financial data, no floating-point money (integer paise / fixed precision), prevent duplicate transactions, database consistency, strict user/workspace isolation, secure development, env vars for secrets, never expose production credentials, professional consistent UI/UX, responsive mobile/tablet/desktop, accessibility, test critical financial workflows, comprehensive documentation, preserve Git history, avoid unnecessary paid dependencies, fictional data for development/demos.

## Branding
Premium modern fintech/SaaS, minimal professional interfaces, midnight navy + emerald primary, neutral backgrounds, consistent typography, light/dark themes, shared UI components, responsive layouts, professional charts, distinct product icons within parent brand.

## Documentation to maintain
README.md, docs/ORBIS_MASTER_PLAN.md, docs/ARCHITECTURE.md, docs/PROJECT_STATUS.md, docs/DECISION_LOG.md, docs/SECURITY.md, docs/DATABASE_SCHEMA.md, docs/INTEGRATION_PLAN.md, docs/BRAND_GUIDELINES.md, docs/ROADMAP.md, docs/CHANGELOG.md. Read relevant shared docs before significant architectural changes; update on milestones/decisions; record actual test results, known issues, outstanding tasks.

## Progress reporting (per milestone)
Product, phase, completed features, files created/modified, Git branch/commit, tests executed with actual results, known issues, security considerations, shared dependencies affected, next recommended action, decisions requiring approval. Distinguish planned from implemented/tested.

## Status
Master context established 2026-12-15. Full application development NOT started in Headquarters. Awaiting individual product development instructions in respective conversations, starting with Orbis Money.
