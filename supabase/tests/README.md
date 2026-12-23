# SQL test manifest (local, embedded Postgres)

All suites below run locally against PGlite (`@electric-sql/pglite`
devDependency; run `npm install` first). Fictional data only; none connect
to a Supabase project. Migration paths are resolved relative to each script
(`../migrations`), so they work on Windows, Linux and macOS from any cwd.

| Script | npm command | Scope |
| --- | --- | --- |
| `partial-refunds-local.mjs` | `npm run test:sql:partial-refunds` | Directive 006 partial refunds |
| `directive-007a-local.mjs` | `npm run test:sql:007a` | Directive 007A |
| `directive-007b-local.mjs` | `npm run test:sql:007b` | Directive 007B.1 |
| `directive-007b2-stage-a-local.mjs` | `npm run test:sql:007b2-a` | Directive 007B.2 Stage A |
| `directive-007b2-stage-b-local.mjs` | `npm run test:sql:007b2-b` | Directive 007B.2 Stage B |
| `directive-007b2-stage-b-closure-local.mjs` | `npm run test:sql:007b2-b-closure` | Directive 007B.2 Stage B closure |
| `directive-007b2-stage-c-local.mjs` | `npm run test:sql:007b2-c` | Directive 007B.2 Stage C |
| `directive-014c-local.mjs` | `npm run test:sql:014c` | Directive 014C authorization (migrations 1-17) |
| `directive-014c1-compat-local.mjs` | `npm run test:sql:014c1-compat` | Directive 014C.1 compatibility matrix |

`npm run test:sql` runs all nine in order.

Not local: `acceptance-live.mjs` / `acceptance.sql` target a connected
Supabase project and are intentionally excluded from `test:sql`.

E2E typecheck config: `e2e/tsconfig.json` (`npm run test:e2e:typecheck`).
