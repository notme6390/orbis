# ORBIS — PM Decisions (16 December 2026)

**Source:** PM Review, Approval & Next Development Directive dated
16 December 2026, Decisions 01–10, relayed by Suhail PM (founder/product
owner). This file records those decisions faithfully for the repo.

**Current state at recording:** preparation phase on local branch
`audit-fixes`. Domain tests 32/32 at audit delivery. Migration
`20261216000100_audit_fixes.sql` is **unapplied**. Nothing in this phase is
merged, pushed, deployed, or provisioned.
Live demos (demo mode, unchanged): https://orbis-money.vercel.app ·
https://orbis-pos.vercel.app · https://orbis-one-psi.vercel.app
Repo `notme6390/orbis`, default branch `main` (verified via connector
2026-12-16). **Repository visibility needs re-checking:** earlier
verification said private; a later connector search showed `private: false`.
Neither is asserted here until re-verified directly by Suhail.

PM accepted 16/16 → 32/32 tests, typecheck, lint, and production builds as
evidence of domain-level progress, subject to independent verification.
**`audit-fixes` is not approved for merging or production deployment yet.**

## Authorization status

| Action | Status |
|---|---|
| Development + isolated test-environment preparation | **Approved** |
| Merge `audit-fixes` to `main` | **NOT approved** |
| Production deployment | **NOT approved** |
| Real customer financial information | **NOT approved** |
| Paid infrastructure | Requires Suhail's explicit approval |
| Supabase provisioning (Decision 01) | PM approved; **requires Suhail's account authorization** |
| Preview deployments (Decision 09) | Only after DB acceptance passes + Suhail authorization |
| Partial POS refunds (Decision 03) | Approved for next milestone **after DB validation** |
| Touching Zylocart resources | Never — ORBIS is fully separate |

## Decision 01 — ORB-004 approved (dev/test Supabase)

Proceed with dedicated ORBIS development/test Supabase provisioning **after
Suhail authorizes account-level actions**.

- Project name: `orbis-dev`. Free tier or isolated local environment preferred.
- Suitable nearby supported database region.
- No subscriptions/costs without Suhail's approval. Verify current hosting
  limits before provisioning.
- Never reuse Zylocart infrastructure. Never connect real production
  financial data. Fictional test accounts/records only.
- Store secrets securely; never commit service-role keys or DB passwords.
- Keep the three existing public demo deployments unchanged.
- Apply all migrations chronologically, including
  `20261216000100_audit_fixes.sql`. Test fresh install **and** upgrade from
  preceding schema. Migration failure: report exact error, documented
  fix-forward correction, never silently skip statements.
- Execute the complete PostgreSQL acceptance suite.

Status: **NOT provisioned** — awaiting Suhail authorization (account,
region, free-tier limits verification).

## Decision 02 — Database acceptance testing

Execute all ORB-004 tests: authentication/signup, workspace creation,
role-based access, every RLS policy, every financial RPC, cross-user and
cross-business isolation, personal/business separation, concurrent
checkouts, overselling prevention, idempotency/duplicate requests,
concurrent refunds, invoice numbering, debt creation/repayment, transaction
reversals, owner withdrawals/contributions, ledger reconciliation, archived
workspace restrictions, app-to-database schema compatibility.

Genuine authenticated sessions/JWTs required — not service-role only.
Concurrent identical requests: exactly one financial posting + consistent
successful replay. Report actual SQL outputs.
Skeleton: [SQL_ACCEPTANCE_RESULTS.md](SQL_ACCEPTANCE_RESULTS.md) —
**NOT YET EXECUTED**.

## Decision 03 — Partial POS refunds

Approved for the next feature milestone, **after** full-order refund behavior
is validated against the database. Scope: full-order, line-item, and
partial-quantity refunds; multiple refunds per invoice; cumulative limits;
proportional discount allocation; accurate tax adjustments; original invoice
preservation; separate credit-note records/numbering; refund reason, date,
authorized employee, audit history; transactional ledger updates. Dedicated
refund/refund-item models. Stock restoration only if returned product is
reusable/resellable — never auto-restock discarded/consumed food. Prevent
duplicate/concurrent over-refunding. Cashiers must not independently
authorize refunds. No GST compliance claim without verified requirements.
Design: [PARTIAL_POS_REFUNDS_PLAN.md](PARTIAL_POS_REFUNDS_PLAN.md).
**Not implemented this phase.**

## Decision 04 — Owner financial privacy (least privilege)

- **Owner:** full authorized business access; owner withdrawals/
  contributions; business-to-personal transfers; own personal records.
- **Admin:** business administration + financial operations; **no**
  owner-draw details by default; **no** owner's personal records.
- **Manager:** products, inventory, operational expenses, sales/order
  management, authorized refunds; **no** owner-draw information, **no**
  owner's personal records, **no** unrestricted financial ledger access.
- **Cashier:** billing + operational order management, limited sales/receipt
  information; **no** independent refund authorization, owner withdrawals,
  private financial reports, or personal records.

Enforce in RLS, RPCs, API responses, exports, audit logs, and UI. Owner
transfers must not be reconstructable via reports, related records,
descriptions, or aggregates. Explicit owner-granted finance permissions may
come in a future release. Prevent privilege escalation and unauthorized
owner-role assignment.
Matrix: [RLS_PERMISSION_MATRIX.md](RLS_PERMISSION_MATRIX.md).

## Decision 05 — Debt modelling

Linked liability-account approach approved. Support existing balances, newly
borrowed funds, principal repayment, interest payments, EMI splitting,
overpayment prevention, transaction reversals, accurate net worth.

Safe versioned migration of legacy demo debts lacking `accountId`: preserve
original records, avoid double-counting, idempotent, preserve balances,
backup/export option, report records needing manual correction. Clear
loan-proceeds workflow in UI. Capitalized interest and complex restructuring
deferred until a dedicated accounting model is designed; document the
limitation ([KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md)).

## Decision 06 — Additional corrections (before production approval)

1. Archived workspaces must reject unauthorized financial writes.
2. Financial and privileged administrative changes must have appropriate
   audit records.
3. Inventory adjustments must be atomic and prevent lost updates.
4. Workspace creation must be idempotent.
5. Financial forms must reuse a stable idempotency key across retries of
   the same request.
6. Legacy financial records without fingerprints must have safe replay or
   explicit migration behavior.
7. Correct schema mismatches involving goals, recurring payments, budgets,
   and debts.
8. Verify Supabase-mode POS reporting loads all required data.
9. Reports must consistently respect configured business timezone and
   business-day boundaries.
10. Add safe multi-tab handling for browser-local demo data.
11. Review all monetary operations for overflow, invalid inputs, and
    rounding consistency.
12. Prevent sensitive financial data exposure through PWA caches or browser
    storage.

Default business timezone **Asia/Kolkata** for Indian deployments,
configurable. No silent unrelated changes.

## Decision 07 — GitHub and branch strategy

Continue on `audit-fixes`. Before pushing: verify default branch (`main`),
inspect `git status`/`git diff`, exclude unrelated files, scan for exposed
credentials, verify migration files, run complete test suite, preserve
meaningful commit history. Pushing `audit-fixes` approved in principle,
subject to Suhail authorization and a verified private repository
destination. If the connector returns 403, do not bypass access restrictions.
Provide a clean Git patch / downloadable package + exact VS Code/Git
instructions for Suhail. Pull request preferred over manual file overwrite.
**No force-push. No merge into default branch.** Check GitHub Actions
results and document actual outcomes.

## Decision 08 — Dependency security

Blocked `npm audit` is **not** a passed scan. Run vulnerability scanning in
an authorized environment, GitHub Actions, or Suhail's local machine. Review
advisories for Next.js, React, Supabase libraries, auth dependencies, PDF
generation, PWA dependencies, and other direct/transitive packages. Verify
compatible patched versions before upgrading. Document unresolved
vulnerabilities + severity. Never claim "secure" from one patched CVE.
Status: [DEPENDENCY_SECURITY.md](DEPENDENCY_SECURITY.md).

## Decision 09 — Preview deployments

After successful DB acceptance tests **and** Suhail authorization, isolated
Vercel previews for Money/POS/One connected **only** to the dedicated test
database. Verify registration/login, multi-user, persistence, workspace
switching, financial operations, staff permissions, logout/session, error
handling, mobile responsiveness, report accuracy. Preview data separate
from future production. Existing public demos unchanged.

## Decision 10 — Required deliverables

`docs/audit/PM_DECISIONS.md`, `SQL_ACCEPTANCE_RESULTS.md`,
`RLS_PERMISSION_MATRIX.md`, `FINANCIAL_RECONCILIATION.md`,
`DEPENDENCY_SECURITY.md`, `MIGRATION_VERIFICATION.md`,
`KNOWN_LIMITATIONS.md`, plus updated `docs/PROJECT_STATUS.md` and
`docs/DECISION_LOG.md`. Provide actual test counts/outputs, applied
migration versions, branch/commit identifiers, DB acceptance results,
confirmed security defects/fixes, remaining blockers, preview URLs when
authorized, real screenshots, next-milestone recommendations. **Never
fabricate** screenshots, test results, deployment status, or security
verification.

## Execution order (PM)

1. Suhail authorization for ORB-004 resources.
2. Provision isolated test environment.
3. Apply + verify migrations.
4. Acceptance + security tests.
5. Resolve confirmed P0/P1 defects.
6. Verify financial reconciliation.
7. Complete regression testing.
8. Push `audit-fixes` via authorized Git workflow.
9. Verify CI + isolated previews.
10. Submit complete verification report for PM review.
11. Partial-refund enhancements in the next controlled milestone.
