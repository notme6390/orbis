# Deployment Preflight and Rollback (plan only — not executed)

## Identify versions
- Record the current `main` commit (what the public demos run today) and the
  candidate commit (PR #1 head) before any merge; both go in the release note.
- Confirm PR #1 checks are green on the exact candidate head, with no
  conflicts, and that the diff contains no secrets (credential scan).

## Preflight checks
- Demo environment: public demos stay in demo mode (no Supabase env vars), so
  merging cannot expose connected data.
- Vercel quota: confirm the free daily deployment allowance is available for
  all three apps before merging, to avoid a half-deployed set.
- Each app's root directory (`apps/money`, `apps/pos`, `apps/one`) and build
  settings unchanged.

## Post-deployment verification
- Open all three demos; confirm the redesigned interface, demo banner/data,
  and core flows (Money dashboard, POS checkout, One overview) on desktop and
  mobile widths.
- Confirm no console errors blocking first render.

## Rollback triggers
Broken build, blank/erroring demo, wrong data mode, or a core flow regression
on any of the three apps.

## Recovery
- Per app: promote the previous known-good Vercel deployment for that project.
- Code: revert the merge with a new commit (history preserved; no force push),
  then let the normal deployment pipeline redeploy.
- Database: deployment of the demos does not touch any database; connected
  test projects and their data are preserved untouched by a demo rollback.
