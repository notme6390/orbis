# ORBIS — Deployment Guide

**Status: nothing has been deployed.** No Supabase project has been provisioned, no
GitHub repository pushed, no Vercel project created, no domain bought, no money spent.
This guide describes the intended path; every step that creates cloud resources,
spends money, or publishes anything requires Suhail's explicit approval first.
Free-tier terms below are **assumptions to re-verify against current official
Supabase/Vercel terms at deployment time** — pausing rules, project limits, and
commercial-use restrictions change.

## Target topology

- **One dedicated ORBIS Supabase project** (ADR-006): Postgres + Auth + RLS, shared by
  all three apps. Completely separate from Zylocart's project/resources.
- **Three Vercel projects** (one per app: `apps/money`, `apps/pos`, `apps/one`) from the
  single monorepo, each with its own root directory. Independent builds/deployments.
- Environments: local (Supabase CLI local stack) → preview → production. Preview and
  production must not share a database with real data.
- Demo/local mode (ADR-005) needs no cloud resources and must be explicitly selected;
  it must never be the silent fallback in production.

## Prerequisites (owner actions)

1. Suhail approves creating the ORBIS Supabase project (account owner creates it, as
   with Zylocart) and chooses region (Mumbai/`ap-south-1` is the natural choice for
   India latency — confirm availability at creation).
2. Suhail approves GitHub repository creation/visibility and Vercel project creation.
3. Install Supabase CLI locally for migration testing (`supabase start`, `db reset`) —
   not installed in the current authoring environment, which is why migrations are
   presently unexecuted.

## Database setup

```bash
# Local first — always. From repo root:
supabase start
supabase db reset        # applies supabase/migrations/* in order, then seed.sql
# Create the three acceptance auth users, fill UUIDs into the test file, then:
psql "$LOCAL_DB_URL" -f supabase/tests/acceptance.sql
```

- Migrations are append-only once applied to any shared environment; fix forward.
- `seed.sql` is fictional demo data only, no-ops unless the demo auth users exist,
  and must never run against production.
- Applying to a hosted project: `supabase link --project-ref <ref>` then
  `supabase db push` — only after local reset + acceptance tests pass, and only with approval.
- Auth settings to review at provisioning: email confirmation on, password policy,
  rate limits, redirect URLs per app domain, MFA availability. The signup trigger
  (`handle_new_user`) creates profile + personal workspace automatically.

## Environment variables

Per app (Vercel project settings + local `.env.local`; commit only `.env.example`
with no values):

| Variable | Where | Notes |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | browser + server | project URL; public by design |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | browser + server | anon/publishable key; safe only because RLS is deny-by-default |
| `SUPABASE_SERVICE_ROLE_KEY` | **server only, if ever needed** | bypasses RLS; MVP flows avoid it entirely; never prefix `NEXT_PUBLIC_`, never commit |
| `NEXT_PUBLIC_ORBIS_MODE` | browser + server | `supabase` or `demo` (explicit; ADR-005) |
| `NEXT_PUBLIC_ORBIS_POS_URL` / `..._MONEY_URL` / `..._ONE_URL` | browser | cross-app deep links (ADR-010) |

Exact variable names must match what the app code actually reads — reconcile this table
with `packages/db` during audit; do not invent variables the code ignores.

## Vercel setup (per app)

1. Import the monorepo; set Root Directory to `apps/money` (resp. `pos`, `one`).
2. Framework preset Next.js; install/build commands from the workspace root so
   `packages/*` resolve (verify against the actual `package.json` scripts at audit).
3. Set the env vars above per environment (preview vs production Supabase projects
   or, at minimum, preview must not point at production data).
4. Deploy preview → run smoke checks (auth, workspace isolation with two users,
   checkout fixture) → only then production, with Suhail's approval.
5. Sessions do not carry across different domains: each app signs in separately
   unless apps later share subdomains of one parent domain.

## Free-tier caveats (re-verify before relying on any of these)

- Supabase free projects have historically paused after inactivity and limited
  project count/database size; a paused production database is an outage.
- Vercel Hobby has historically restricted commercial use; a real café deployment
  may require a paid plan. Portfolio/demo use is the free-tier assumption.
- No paid subscriptions, domains, or public deployment without Suhail's approval —
  this is a standing project rule, not just a budget preference.

## Pre-launch checklist (before real users / real business data)

- [ ] Migrations applied cleanly from scratch locally; `acceptance.sql` passes
- [ ] RLS matrix tested with owner/cashier/manager/admin/outsider/anon identities
- [ ] Concurrency tests: duplicate idempotency keys, simultaneous checkouts, stock
- [ ] CSV export formula-injection test; export audit-logging in place
- [ ] Backup + restore actually tested; retention/account-deletion policy documented
- [ ] GST/invoicing requirements verified from official sources before real billing
- [ ] Thermal receipt layouts tested on actual 58/80 mm hardware before claiming support
- [ ] Free-tier terms re-verified; paid-plan decision made explicitly if commercial
- [ ] Secrets scan clean; service-role key absent from browser bundles and repo
