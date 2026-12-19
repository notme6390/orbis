# Playwright Coverage Matrix (Directive 007a reliability slice)

Suite: `playwright.config.ts` + `e2e/` (`money.spec.ts`, `pos.spec.ts`,
`one.spec.ts`, `auth.spec.ts`, `fixtures/`). Run instructions and env
contract: `e2e/README.md`, `e2e/fixtures/env.ts`.

## How it runs

- `@playwright/test` **1.66.1** (exact pin) in root `devDependencies`;
  scripts `test:e2e`, `test:e2e:{money,pos,one,auth,mobile,ui,report,
  install,typecheck}`.
- Default target is **demo mode**: Playwright starts the three dev servers
  (Money 3001, POS 3002, One 3003) with Supabase env vars blanked, so the
  suite is runnable with no Supabase project and only fictional seed data.
  Setup projects enter the demo workspace and persist `storageState` to
  git-ignored `e2e/.auth/<app>.json`; every test gets an isolated copy.
- Supabase/preview mode is env-gated (`E2E_SUPABASE_MODE=1`,
  `E2E_{MONEY,POS,ONE}_URL`, `E2E_EMAIL`/`E2E_PASSWORD` for a fictional test
  account). Auth specs **skip** unless those are set.
- Projects: `setup-{money,pos,one}`, `money`, `pos`, `one`,
  `{money,pos,one}-mobile` (Pixel 7 viewport, `@smoke` subset), `auth`
  (unauthenticated). 56 listed tests = 3 setup + 18 Money + 14 POS + 9 One
  + 3 mobile smoke + 9 auth (6 of which skip without Supabase env).
- Selectors are role/label/text only; **no app source was changed and no
  `data-testid` was added** for this slice.

## Run status (honest, 2026-12-18, this sandbox cell)

| Check | Result |
|---|---|
| `npm install -D @playwright/test` (registry) | ✅ installed, pinned 1.66.1 |
| `npm run test:e2e:typecheck` | ✅ pass |
| `npx playwright test --list` | ✅ 56 tests listed, all projects resolve |
| Demo servers boot + serve (manual curl, Supabase env blank) | ✅ Money/POS/One HTTP 200 with correct titles |
| `npx playwright install chromium` / `firefox` | ❌ browser download blocked in this cell (403 policy: use the image Chromium) |
| Spec execution via image Chromium (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/opt/hatch/bin/hatch-chromium-sandbox`) | ❌ that Chromium is network-isolated: `ERR_CONNECTION_REFUSED` to 127.0.0.1/localhost and `ERR_INTERNET_DISCONNECTED` externally, so no spec could load a page here |

**No spec has executed green yet.** First real run must be on a machine/CI
where `npm run test:e2e:install` can download Chromium (or a system Chromium
with loopback access is provided via `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`).
Expect possible selector fixes on that first run; assertions were written
against the current source text/labels and the fictional seed values, not
against a live run. Do not cite this suite as passing until that run exists.

Suggested CI addition (not wired in this slice — CI file untouched):

```yaml
- run: npx playwright install --with-deps chromium
- run: npm run test:e2e
- uses: actions/upload-artifact@v4
  if: failure()
  with: { name: playwright-report, path: playwright-report/ }
```

## Coverage vs `docs/audit/E2E_TEST_PLAN.md`

Legend: ✅ demo-mode spec · 🔐 env-gated Supabase spec (skips by default) ·
⬜ not covered by this suite.

### Money (`e2e/money.spec.ts`, 18 tests)

| Plan item | Status | Where |
|---|---|---|
| Dashboard metrics, seed, demo labelling, page errors | ✅ | `@smoke` |
| Income / expense / transfer posting + search | ✅ | core |
| Persistence after reload | ✅ | expense test |
| Refund (partial, prompt) + reversal preserves history | ✅ | core |
| Accounts create; budgets set; goal + contribution; recurring create; debt create | ✅ | core |
| Reports render; settings category add | ✅ | core |
| CSV export download + content; CSV import preview, dedupe, invalid row | ✅ | core |
| Invalid/zero/negative/3-decimal amounts rejected | ✅ | failure |
| Same-account transfer rejected | ✅ | failure |
| Duplicate submit posts once (double-click) | ✅ | failure |
| Prompt cancel (refund/reverse) is a no-op | ✅ | failure |
| Duplicate category rejected; search empty state | ✅ | failure |
| Offline banner; corrupted localStorage → seed fallback; 404 | ✅ | failure |
| Sign-out clears demo profile; dark-mode persistence | ✅ | failure |
| Register/login/reset, session persistence (real auth) | 🔐 | `auth.spec.ts` |
| EMI payment split, mark recurring paid, account archive, budget over-limit state | ⬜ | — |
| CSV formula-injection cell check, JSON export content | ⬜ | — |
| Multi-tab sync, reload mid-operation, expired session | ⬜ | — |

### POS (`e2e/pos.spec.ts`, 14 tests)

| Plan item | Status | Where |
|---|---|---|
| Checkout seed, empty cart, low-stock dashboard | ✅ | `@smoke` |
| Cash checkout: discount, exclusive tax, change, invoice INV-0001, order persists after reload | ✅ | core |
| UPI (recorded) checkout + tracked-stock decrement | ✅ | core |
| Hold / resume / clear cart | ✅ | core |
| Partial refund → credit note CN-000001, no restock by default; final refund restocks resellable, CN-000002, REFUNDED | ✅ | core |
| Add product/category/supplier; business expense; profile save | ✅ | core |
| Reports (tax/refund summaries, GST-not-claimed) + orders CSV export | ✅ | core |
| Insufficient tendered rejected, cart retained, no order | ✅ | failure |
| Discount > subtotal / negative rejected | ✅ | failure |
| Oversell tracked stock rejected | ✅ | failure |
| Double-click Complete sale → exactly one order | ✅ | failure |
| Product search empty state | ✅ | failure |
| Cashier role: nav limits, no refund button, 10% discount cap | ✅ | failure |
| Offline banner; corrupted storage recovery; 404; sign-out | ✅ | failure |
| Staff roles beyond demo owner/cashier switch; inventory adjust prompts | ⬜ | — |
| Concurrent checkout (two contexts), invoice PDF/print layout | ⬜ | — |
| Real-auth checkout/refund against Supabase RPCs | 🔐/⬜ | auth sign-in only; POS flows not yet run in Supabase mode |

### One (`e2e/one.spec.ts`, 9 tests)

| Plan item | Status | Where |
|---|---|---|
| Consolidated overview, both workspaces, elimination note | ✅ | `@smoke` |
| Owner draw posts both sides; reconciliation elimination + link integrity | ✅ | core |
| Owner contribution = capital introduced | ✅ | core |
| Owner-transfer reversal preserves original | ✅ | core |
| Unified history filter/search/export CSV (both workspaces) | ✅ | core |
| Staff view hides personal/consolidated/owner-transfer surfaces | ✅ | core |
| Invalid/zero/negative transfer amounts rejected | ✅ | failure |
| Double-submit draw posts once | ✅ | failure |
| Offline banner; corrupted storage recovery; 404; sign-out | ✅ | failure |
| Workspace creation/switching, URL/workspace-id manipulation | ⬜ | no such UI in demo; RLS/API-level, not browser |
| Staff export contains zero personal rows (Supabase mode) | 🔐/⬜ | not yet spec'd |

### Shared / auth (`e2e/auth.spec.ts`, 9 tests)

| Plan item | Status | Where |
|---|---|---|
| Demo gate labelling, no password field, never-ask-OTP text, demo persistence, sign-out | ✅ ×3 apps | demo gate |
| Supabase sign-in + session persistence + sign-out | 🔐 ×3 apps | skips without env |
| Wrong password rejected | 🔐 | `E2E_AUTH_FAILURE=1` |
| Password reset request | 🔐 | `E2E_ALLOW_RESET=1` |
| Register fictional account | 🔐 | `E2E_ALLOW_REGISTER=1` |
| Mobile viewport smoke (all apps) | ✅ | `*-mobile` projects |
| Keyboard: nav focus + Enter activation | ✅ partial | Money `@smoke` |
| Full keyboard/a11y audit, expired session, DB-error states, cache isolation | ⬜ | — |

## Known limits of this slice

- Demo-mode specs verify UI behaviour against fictional seed/localStorage.
  They do **not** verify PostgreSQL rows, RLS, RPC idempotency, or
  cross-device behaviour; the Supabase acceptance suite remains the source
  for those, and the 🔐 specs only cover authentication so far.
- Prompt-driven flows (Money refund/reverse/contribution, POS hold) are
  tested via native-dialog handling; if those become in-page forms, update
  the specs in the same change.
- Thermal printing, PWA install, offline writes and GST compliance remain
  unproven and are not claimed by this suite.
