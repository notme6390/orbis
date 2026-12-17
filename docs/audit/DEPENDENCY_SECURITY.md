# ORBIS — Dependency Security

## Status: vulnerability scan UNVERIFIED
`npm audit` could not run in the build environment (registry audit endpoint
policy-blocked, 403). Per Decision 08, **blocked ≠ pass**. No vulnerability
claim is made until the audit actually executes (CI or local).

## npm audit attempt results
<!-- PARENT AGENT TO FILL: date, command, environment, verbatim outcome.
     Do not mark as pass unless the audit completed. -->
### Attempt 2026-12-16 (preparation phase, re-run)

- Command: `npm audit --json` in `~/workspace/orbis` (branch `audit-fixes`)
- Result: **BLOCKED — not a pass.** Exit 1.
  `403 Forbidden - POST https://registry.npmjs.org/-/npm/v1/security/audits/quick - policy_denied`
  (`x-hatch-policy: zz_managed_internal_spaces_package_registries`).
- This is an environment policy block on the audit endpoint, not a clean
  scan. Vulnerability status of transitive dependencies remains
  **UNVERIFIED** until run in GitHub Actions or on Suhail's machine:
  `npm audit` (and `npm audit --omit=dev` for production-only view).

### Advisory review by version (2026-12-16)

- **Next.js ^15.5.31**: current patched Maintenance-LTS release. The
  15 Dec 2026 Next.js security release fixed eight advisories (six high,
  two medium) in 15.5.31 / 16.5.2, including the React2Shell line
  (CVE-2025-66478, fixed earlier at 15.5.7). No published advisory against
  15.5.31 as of 16 Dec 2026 per Next.js release coverage. This does **not**
  make the application "secure" overall (Decision 08).
- **React / react-dom 19.1.1**: pinned to match the Next 15.5.31 bundle
  (19.1.10 broke the build with a version mismatch during audit phase).
  React2Shell's fixed React versions were 19.0.1 / 19.1.2 / 19.2.1 for the
  react-server-dom packages; Next.js ships its own bundled RSC runtime, and
  Vercel's deployment block cleared at next 15.5.31. **Action:** re-check
  React patch compatibility when Next next updates; do not unpin blindly.
- **@supabase/supabase-js 2.57.4 / @supabase/ssr 0.7.0**: outdated vs latest
  (2.120.1 / 0.12.7 per `npm outdated` 2026-12-16). No specific advisory
  verified in this pass — **unverified**, upgrade + regression-test before
  production, ideally alongside ORB-004 DB validation.
- **lucide-react 0.544.0** (latest 1.93.0), **eslint 9.36.0**,
  **typescript 5.9.3**, **vitest 3.2.4**, **tailwind/autoprefixer set**:
  outdated; dev-tooling risk is lower but still unverified without audit.
- **PDF**: no PDF library — browser print-to-PDF only. **PWA**: no PWA
  library — hand-written `sw.js` + manifest per app; service worker caches
  shell only, never API/Supabase/financial data (reviewed Decision 06.12).
- Transitive tree: **not scanned** (audit blocked). Unresolved/unknown
  severity until a real scan runs. Add `npm audit` to CI when the branch is
  pushed (Decision 07/08) and record the outcome here.


## Known facts
- Next.js was upgraded 15.5.4 → **^15.5.31** after Vercel blocked deployment
  for CVE-2025-66478; redeployments verified Ready/HTTP 200 (2026-12-16).
  `eslint-config-next` aligned to ^15.5.31. React pinned **19.1.1** to match
  Next 15.5.31's bundled react-dom (19.1.10 caused version-mismatch build
  failure; RSC fix ships in patched Next).
- `npm outdated` (audit report): only non-urgent majors/minors behind
  (Supabase JS, ESLint, types); no forced upgrades made.
- GitHub Actions CI status unverified (could not be read via connector).

## Direct dependencies (verified read-only from package.json files, 2026-12-16)
All three apps (`apps/money|pos|one`) share the same set:
| Package | Version |
|---|---|
| next | ^15.5.31 |
| react / react-dom | 19.1.1 |
| @supabase/ssr | 0.7.0 |
| @supabase/supabase-js | 2.57.4 |
| lucide-react | 0.544.0 |
| typescript (dev) | 5.9.3 |
| eslint / eslint-config-next (dev) | 9.36.0 / ^15.5.31 |
| tailwindcss / postcss / autoprefixer (dev) | 3.4.17 / 8.5.6 / 10.4.21 |

Root: typescript 5.9.3, **vitest 3.2.4**, @types/node 22.18.6.
Internal packages: `@orbis/money|personal|business|ui|db` 0.1.0
(`packages/db` depends on @supabase/ssr 0.7.0 + supabase-js 2.57.4).

**No PDF library and no PWA library** — verified: PDF is browser
print-to-PDF; PWA is a hand-written `public/sw.js` service worker +
`manifest.webmanifest` + `icon.svg` per app. No other runtime dependencies.

## PM Directive 004 update (2026-12-17)

### React / Next advisory research (sources)
- Next.js **15.5.31** (installed, Maintenance LTS) is the 15 Dec 2026
  security release fixing eight advisories (six high, two medium); no
  published advisory against 15.5.31 found as of 17 Dec 2026.
  Sources: https://kyconnects.com/blog/nextjs-vulnerabilities-2026-react2shell-image-optimization ,
  https://appinspected.com/guides/nextjs-react2shell-check ,
  https://dev.to/eric_culus/nextjs-1652-and-15531-the-december-fixes-and-auth-in-middleware-4d4d
- React2Shell CVE-2025-55182 (CVSS 10.0) affected the
  **react-server-dom-*** packages at 19.0/19.1.0/19.1.1/19.2.0, first fixed
  19.0.1/19.1.2/19.2.1; later RSC DoS advisories fixed at React 19.1.10 /
  Next 15.5.28+. Next.js bundles its own RSC runtime — updating `next`
  brings the fix; this repo has **no react-server-dom-* packages** in
  package-lock (verified grep count 0), and next 15.5.31 > 15.5.28.
  Sources: https://vercel.com/changelog/cve-2025-55182 ,
  https://www.sentilio.io/vulnerabilities/react-server-components-dos-cve-2026-23864 ,
  https://tipstosecure.com/cve-watch-cve-2025-55182-react-server-components/
- Installed react/react-dom **19.1.1** are the client packages matching
  Next 15.5.31's bundled react-dom 19.1.1 (`npm ls` verified).

### React upgrade test (2026-12-17, actual)
- Tried react/react-dom **19.1.10** and **19.1.2** in all three apps
  (Next peer allows ^19.0.0): unit tests 44/44, typecheck and lint pass,
  but **build FAILS** both times prerendering /404//500:
  `TypeError: Cannot read properties of null (reading 'useContext')` —
  Next's bundled React mismatch. Upgrade **reverted**; `npm ci` restored
  19.1.1 and build passes again. Conclusion: keep pin until a Next release
  bundles a newer React; the RSC fix is already in next 15.5.31, so this
  is not an open React2Shell exposure. Re-check on every Next update.

### npm audit via CI
`.github/workflows/ci.yml` now runs `npm audit` (full report in logs) and
`npm audit --audit-level=high` (CI fails on high/critical; low/moderate
visible but non-blocking). Local audit remains policy-blocked (403, not a
pass) until the first CI run on audit-fixes-full records a real result.

### CI audit findings fixed (2026-12-17)
CI `npm audit` reported 5 vulnerabilities (2 moderate, 1 high, 2 critical),
including postcss high (XSS via unescaped `</style>`, CVE-2026-41305, fixed
8.5.10; later source-map advisories fixed through 8.5.23) and tinypool
critical prototype-pollution gadgets (CVE-2026-104848/104849, fixed
2.1.1/2.1.2) via vitest. Local `npm audit`/`npm audit fix` remain
policy-blocked (403), so targeted updates were applied via the registry:
- vitest 3.2.4 → **5.1.2** (removes tinypool and old @vitest/mocker/vite
  chain entirely; vite now 8.4.4). Tinypool no longer in the tree.
- postcss direct 8.5.6 → **8.5.35** in all three apps.
- npm `overrides: { next: { postcss: 8.5.35 } }` lifts Next 15.5.31's
  bundled postcss 8.4.31; `npm ls postcss` shows only 8.5.35 deduped.
  Next/React pin unchanged (next 15.5.31, react/react-dom 19.1.1).
Verification after `npm ci`: tests **44/44**, typecheck pass, lint pass,
build pass ×3. CI re-run must confirm audit count drops to 0 (or report
any remainder) — local audit endpoint is blocked, so this is not claimed
as a local audit pass.
