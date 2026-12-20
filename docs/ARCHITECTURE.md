# ORBIS Architecture

## Monorepo boundaries
One npm-workspaces monorepo, three independently deployable Next.js apps sharing
domain packages so money rules exist once, not three times.

| Area | Responsibility |
|---|---|
| `apps/money` | Personal accounts, transactions, budgets, goals, debts/EMI, reports |
| `apps/pos` | Café checkout, invoices, refunds/credit notes, customers, suppliers, inventory, recipes, profitability |
| `apps/one` | Consolidated personal + business view, owner-transfer elimination, reconciliation |
| `packages/money` | Integer-paise arithmetic, allocation, EMI, reporting primitives |
| `packages/personal` / `packages/business` | Personal and business domain rules |
| `packages/ui` | Shared Observatory design system components |
| `packages/db` | Supabase client creation from environment variables |
| `supabase/migrations` | PostgreSQL schema, RLS policies, RPCs (migrations 1–16) |
| `e2e` | Playwright demo and authenticated flows |

```mermaid
flowchart LR
  M[apps/money] & P[apps/pos] & O[apps/one] --> UI[packages/ui]
  M & P & O --> D[packages/money · personal · business]
  D --> DB[packages/db]
  DB --> SB[(Supabase Postgres · Auth · RLS · RPCs)]
```

## Demo and connected modes
Demo mode is the default: fictional seed data, no credentials, no network writes —
this is what the public demos run. Connected mode activates only when
`NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` are set in an
app's `.env.local` (verified in `packages/db/src/index.ts`; a
`..._PUBLISHABLE_KEY` variant is not read). Connected mode uses Supabase Auth
JWTs; every table has Row Level Security and workspace-scoped policies.

## Workspaces and memberships
Data belongs to a workspace (personal or business). Membership rows bind a user
to a workspace with a role: owner, admin, manager or cashier. Staff invitations
are hashed, single-use, email-bound and expiring. Personal workspaces are
owner-only: a POS cashier or manager can never read personal finance data, and
Orbis One consolidation is an owner view, not a sharing mechanism.

## Financial posting lifecycle
```mermaid
sequenceDiagram
  participant UI as App UI
  participant RPC as Postgres RPC
  participant DB as Ledger tables
  UI->>RPC: post with idempotency key + fingerprint
  RPC->>RPC: validate role, workspace, amounts (integer paise)
  RPC->>DB: insert immutable posting + audit row (one transaction)
  RPC-->>UI: result; replay with same key returns same result
```
Postings are immutable. Corrections are new reversal records that reference the
original; nothing is edited or deleted in place. A replayed request with the
same idempotency key and fingerprint returns the original result; the same key
with a different fingerprint is rejected.

## Checkout and inventory integration
```mermaid
flowchart TD
  A[Checkout request] --> B[Aggregate demand across lines & recipes]
  B --> C[Lock stock rows in deterministic order]
  C --> D{Enough stock?}
  D -- No --> E[Reject whole checkout atomically]
  D -- Yes --> F[Snapshot weighted-average COGS per line]
  F --> G[Post invoice, payment, stock movements, audit]
```
Recipe products consume ingredients at checkout using the active recipe
version; held orders consume nothing. Free items still consume stock. Refunds
of direct items restore stock only when explicitly marked resellable; recipe
ingredients are never restored.

## Owner-transfer elimination
Money moving between the owner's personal and business workspaces (draws and
contributions) is an internal transfer. Orbis One excludes it from external
income/expense so the combined position is not double-counted, while each
workspace still shows its own side. See `FINANCIAL_ENGINEERING.md`.

## CI verification architecture
GitHub Actions runs lint, typecheck, unit tests (Vitest), demo E2E and
authenticated E2E (Playwright, publishable/anon key only), plus a dependency
audit gate. A separate branch-scoped browser-verification workflow captures
screenshots and axe accessibility scans. Exact counts and run references live
in `TESTING_EVIDENCE.md`, not in the README.
