# Directive 010.32 — Runtime Reliability Closure (ORB-070/056/072/073)

Baseline PR #11 `c7d3eba`. No financial/schema/RLS/auth-policy/caching-policy
changes. Items below are implemented locally; CI rerun is the evidence —
nothing here is PASS until the branch workflows run green on the new head.

## ORB-072 Lighthouse — root cause found and fixed
`RUNS` was `${{ inputs.lighthouse_runs }}`. Under the branch-scoped **push**
trigger (010.31A) there are no workflow inputs, so `RUNS` was empty,
`seq 1 ""` produced no iterations, Lighthouse never ran, and no JSON was
produced for any app. Fix: `RUNS: "3"`, prefer the full `chrome` binary over
`headless_shell`, capture per-run stderr into the artifact, add
`--disable-gpu --disable-dev-shm-usage`, and fail the step explicitly if any
app produces no JSON (missing report = failure, not silent BLOCKED).

## ORB-073 Service worker — root cause found and fixed
Registration lived only in `Shell`, which mounts **after** demo entry /
sign-in; the verification PWA check only loaded the auth gate, so no
registration ever happened (`scope/state null`). Fix (presentation only,
same shell-only cache policy): register in `AuthGate` too (mounts on the
auth screen; re-registering in Shell is a no-op) — this also makes the apps
installable from the landing/auth screen. Harness corrected: enter demo,
bounded-wait `navigator.serviceWorker.ready`, reload and require a
controller, then offline-reload shell check. Null registration after the
wait is now FAIL, not BLOCKED. No offline writes; no financial data cached
(unchanged `sw.js`).

## ORB-070 Auth flake — narrowed, one real defect fixed
Nav (`Main`) renders only after AuthGate session check **and** the app's
remote workspace fetch (`fetchPosTables` etc.). If that fetch threw, `state`
stayed null and the app sat on "Loading…" forever — the error banner lived
inside `Shell`, unreachable behind the loading screen. A transient fetch
failure therefore presented exactly as the recurring "Main navigation not
visible" flake, unrecoverable without reload. Fix in all three apps: the
loading screen now shows the error (`role="alert"`) with a Retry button.
Slow-but-successful fetches remain possible on cold dev servers; the auth
spec now records sanitized timing annotations (goto→form, sign-in→nav,
reload→nav) per app so first-attempt durations are measurable in CI logs.
No timeout/retry inflation, no assertion weakened. Flake is **not** claimed
resolved until repeated green first attempts on the final head.

## ORB-056 Session failure/recovery — controlled tests added
In the existing e2e-auth job (fictional identities, route interception =
mocked transport, real app code), per app:
- Network failure at sign-in (token request aborted): status message shown,
  protected nav hidden; unroute → sign-in succeeds (recovery).
- Session endpoints fail on reload after sign-in (user 401 + token abort):
  app settles, never hangs on "Checking session…".
- Sign-out + browser back: protected nav stays hidden.
Note: intercepting `/auth/v1/user` on a fresh context exercises nothing —
with no stored session `getUser()` resolves locally
(`AuthSessionMissingError`). Also recorded for PM: on reload,
`onAuthStateChange` INITIAL_SESSION can set the user from the stored
session before `getUser()` verification completes; gating render on
verification would be an auth-behaviour change requiring separate approval.

## Verification status
- Local: unit 164/164, typecheck 3/3, e2e typecheck pass, script syntax ok.
- Pending CI: e2e-auth exact counts + timing annotations, verification
  workflow (SW PASS/FAIL, Lighthouse JSON + medians), standard CI.
- Physical-device PWA install: DEFERRED (manual gate).
