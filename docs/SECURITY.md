# Security

- **Authentication:** Supabase Auth (email/password) in connected mode; demo
  mode has no accounts and fictional data only. A demo role-switcher is a
  preview aid, not authorization.
- **Authorization:** roles owner / admin / manager / cashier, enforced in
  Postgres RPCs and RLS — not only in the UI. Cashiers can bill but cannot see
  costs, margins, suppliers or personal data; refunds need manager or above;
  P&L is owner/admin.
- **Workspace isolation:** every row is workspace-scoped; RLS is enabled on all
  application tables with membership-based policies. Personal workspaces are
  owner-only.
- **Financial RPC validation:** amounts are integer paise, refund caps are
  cumulative, checkout is atomic with deterministic stock locking, and
  idempotency keys with fingerprints prevent duplicate postings.
- **Secrets:** only the public anon/publishable key reaches the browser.
  Service/secret keys and database passwords are never committed, never in the
  client bundle, and CI uses repository secrets. The repository is public by
  the founder's choice and is credential-scanned before pushes.
- **Service worker:** caches the app shell/static assets only; it does not
  cache authenticated API responses or financial data.
- **Demo-mode limitations:** demo data lives in the browser, roles are
  simulated, and nothing in demo mode proves connected-mode behaviour.
- **Verification limitations:** RLS/RBAC are covered by live acceptance tests
  with genuine JWTs on fictional test projects (see `TESTING_EVIDENCE.md`).
  There has been no independent penetration test or security certification,
  and no such claim is made. Email confirmation was disabled only on the
  fictional test projects; production must not inherit that setting blindly.
