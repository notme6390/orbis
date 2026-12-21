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
RC 2354762 (audit-fixes-full); workflow commit ab924c2; live 52/52 run mxvgvwwj, Actions https://github.com/notme6390/orbis/actions/runs/50591395102; PR #1 open/unmerged; unit 164/164; e2e 58 passed/12 env skips; auth 10 passed/1 flaky/4 skipped at 8997e30 (POS timing, no session loss observed); axe 45 scans 0 confirmed violations; Lighthouse Money 96/POS 95/One 96, 2 valid of 3 attempts each (run2 NO_FCP), LCP ~2.71-2.86s demo-entry, above 2.5s objective; audit 0 vulnerabilities at Stage7 head.
Main unchanged; audit-fixes-full workflow head ab924c2 = RC 2354762 + workflow only.
