# Testing Evidence (historical detail)

Kept out of the README so the public introduction stays readable. Counts are
as reported at each gate; a blocked or skipped check is recorded as such, never
as a pass.

- Unit tests: 164/164 at the premium-UI stage head.
- Live acceptance: 52/52 with genuine JWTs and fictional data on each of two
  dedicated test projects, including reporting-parity, ageing, refund-COGS and
  turnover checks; schemas definition-identical except whitespace in one
  function body. This was incremental migration verification (migrations 7–16
  applied to a project already at 1–6), not a clean 1–16 install from an empty
  database, which remains unproven.
- E2E (demo): 58 passed / 12 environment skips at the cited head; authenticated
  E2E: 10 passed / 1 flaky (POS sign-in timing; retry passed, no session loss
  observed) / 4 skipped.
- Accessibility: 45 axe scans, 0 confirmed violations in the browser
  verification run; 66 screenshots captured (16 curated for this portfolio).
- Lighthouse: Money 96 / POS 95 / One 96, 2 valid of 3 attempts each; LCP
  ~2.71–2.86 s on demo entry, above the 2.5 s objective — recorded, not hidden.
- Dependency audit: 0 vulnerabilities at the Stage 7 head (gate fails on
  high/critical).
- Still open: physical-device PWA behaviour, thermal printing, GST/statutory
  compliance, commercial hosting, offline writes, backup/account-deletion.
