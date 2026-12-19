# ORBIS POS — Offline Architecture (Directive 007B.1, Phase 6)

**Date:** 18 December 2026 · **Status:** design only — no implementation,
no production enablement, no offline refunds
**Branch context:** `feature/007b-business-operations`
**Supersedes / expands:** `DIRECTIVE_007B_DESIGN.md` §4 (offline POS queue
sketch). Gap references: `DIRECTIVE_007_GAP_ANALYSIS.md` 1.7 / 3.18.

> This document designs offline **checkout capture and sync** for Orbis POS
> in Supabase mode. It does not authorise building, merging, deploying, or
> enabling it for real/commercial use. Production enablement stays gated on
> the P0 items in the gap analysis (production environment, hosting terms,
> backup/restore, GST verification) plus explicit PM/owner approval of this
> design. Demo/local mode is out of scope except where noted (§13).

---

## 1. Grounding — what exists today

Briefly, so the design reuses proven mechanisms instead of inventing new ones:

- **Online-first shell only.** `apps/pos/public/sw.js` precaches `/`,
  `/manifest.webmanifest`, `/icon.svg`; navigations are network-first with
  shell fallback; any request with an `Authorization` header, any non-GET,
  any cross-origin or Supabase/API path bypasses the worker and is never
  stored. `KNOWN_LIMITATIONS.md`: "no offline checkout/writes (online-first
  PWA shell only)". There is no IndexedDB queue today.
- **Checkout is one server RPC.** `pos_checkout(workspace, items[{product_id,
  quantity}], discount_paise, order_type, payment_method, tendered_paise,
  settlement_account_id, idempotency_key)` (`20261217000100`, fix-forward of
  `20261215000300` / `20261216000100`). The client sends **no prices**; the
  RPC re-reads `pos_products.price_paise` / `tax_rate_basis_points`, merges
  duplicate lines, allocates discount by largest remainder, computes
  tax-exclusive per-line tax round-half-up, checks the cashier discount cap
  (`business_profiles.cashier_discount_cap_basis_points`), locks product rows
  `FOR UPDATE`, rejects overselling when `stock_quantity` is tracked
  (NULL = untracked), decrements stock, posts the `sale` ledger transaction
  + entry, writes `pos_orders` / `pos_order_items` (full snapshots) /
  `pos_payments`, allocates the invoice number, writes the immutable invoice
  snapshot and an `audit_records` row — all in one transaction.
- **Idempotency already exists.** `unique (workspace_id, idempotency_key)` on
  `pos_orders`, an advisory transaction lock on
  `(workspace_id, idempotency_key)`, and a canonical `payload_hash` (md5 over
  aggregated lines + discount/method/order type/tendered/settlement account).
  Same key + same payload returns the original order/invoice with
  `idempotent_replay: true`; same key + different payload raises. This is
  the exactly-once foundation offline sync builds on — it must not be
  bypassed or duplicated client-side.
- **Invoice numbers are server-allocated and gapless.**
  `pos_invoice_sequences` row locked `FOR UPDATE` inside checkout;
  `unique (workspace_id, series, period_key, sequence_value)` and
  `unique (workspace_id, invoice_number)` on `pos_invoices`; a rolled-back
  checkout consumes no number. Series/period are server-controlled
  (`INV` / `''`); the RPC rejects client attempts to set them.
- **Security boundary is workspace membership + RLS** (`docs/SECURITY.md`):
  deny-by-default, ledger/POS financial tables have no client write policies,
  writes go through `SECURITY DEFINER` RPCs that re-check `auth.uid()` role
  (checkout: owner/admin/manager/cashier), cashier cannot see expenses/audit
  or any personal-workspace data. Money is integer paise; business date is
  derived server-side from workspace timezone (default `Asia/Kolkata`) minus
  `business_day_cutoff`.
- **Refunds are online, manager-authorised, snapshot-based** (Directive 006:
  `pos_refund_partial` / `pos_refund_order`, credit notes, default
  no-restock / resellable-only restock). They depend on current remaining
  refundable quantity/amount, so they are explicitly excluded offline (§2).

Design consequence: offline mode is a **durable client outbox in front of the
existing `pos_checkout` RPC**, not a second checkout engine, not client-side
invoice numbering, and not a local ledger. The server remains the only
source of truth for price, tax, stock, discount cap, business date, invoice
number, and ledger posting.

## 2. Scope and non-goals

**In scope (v1, if approved):**

1. Capture a completed checkout intent while offline (or while a submit's
   outcome is unknown) and persist it durably on the device.
2. Show it immediately as **pending sync** with a provisional local
   reference, clearly not an invoice.
3. Sync automatically when connectivity and a valid session return, exactly
   once, in capture order per device/workspace.
4. Surface conflicts (price/stock/availability/permission/session) for human
   resolution instead of silently changing the sale.
5. Survive reload, browser restart, tab close, and app update without losing
   or duplicating a captured sale.

**Explicit non-goals:**

- **No offline refunds, credit notes, or credit-note reversals.** Refund
  eligibility depends on server-side remaining quantity/amount and manager
  authorisation; an offline refund could double-refund or exceed caps.
  Offline UI must disable refund actions with an explanatory message, never
  queue them. (This narrows the `DIRECTIVE_007B_DESIGN.md` §4 sketch, which
  mentioned "checkout/refund intents"; Phase 6 scope overrides that.)
- No offline product/price/stock edits, expenses, supplier/purchase flows,
  staff/invite changes, workspace/profile changes, or owner transfers.
  Catalogue is read-only offline (last-synced snapshot, §5.3).
- No offline held-order sync across devices; held orders stay a local,
  clearly-labelled convenience (existing behaviour) and are not sales.
- No split payments, variants/modifiers, or payment-gateway verification —
  payment remains *recorded* (`cash`/`upi`/`card` + tendered/change +
  optional reference note), never processed or verified, online or offline.
- **No production enablement** by this design: no flag flip, no real data,
  no commercial use until §14 gates pass and approval is recorded.
- No Money/One offline writes. This is POS checkout only (gap 1.7 priority
  P1 POS / P3 Money/One).

## 3. Principles

1. **Capture ≠ posting.** Offline capture records that goods/payment changed
   hands at the counter; only server acceptance creates an order, invoice,
   stock decrement, and ledger entry. UI copy must never blur this.
2. **Exactly-once effect, at-least-once delivery.** Retries are expected;
   the existing idempotency key + payload hash makes replay safe. The client
   never generates a new key for the same intent.
3. **Never silently reprice, restock, or drop.** Any server/client divergence
   becomes a visible held/conflict state with the amounts the customer
   actually paid preserved for review (§9).
4. **Fail closed on identity.** No valid session for the same user +
   workspace ⇒ no sync, no cross-user visibility (§10–§12).
5. **Minimise local financial data.** Store only what sync and honest pending
   display require; no tokens, card data, or unrelated workspace data in
   IndexedDB (§12). Service-worker cache rules are unchanged: shell only,
   never financial payloads.
6. **One writer per outbox.** Multi-tab/device safety by construction, not
   by hoping tabs agree (§11).

## 4. End-to-end flow

```
Counter (online or offline)
  cart → tender → "Complete sale"
        │
        ▼
  1. Mint idempotency_key (UUID) + provisional_ref, freeze intent payload
  2. Write intent to IndexedDB outbox in ONE transaction (state=queued)
     ── only after this commit may UI show "Sale recorded — pending sync"
  3. Print/show provisional receipt (NOT a tax invoice, §6)
        │
        ▼  sync engine (online + valid session + leader tab)
  4. POST pos_checkout with the frozen payload + same idempotency_key
        ├─ success / idempotent_replay → state=synced, store invoice_number,
        │                                order_id; provisional ref now maps to it
        ├─ transient failure (network/5xx/timeout, outcome unknown)
        │                             → state=queued, backoff, retry same key
        ├─ deterministic rejection (price/stock/permission/validation)
        │                             → state=needs_review (§9), stop auto-retry
        └─ auth failure (expired/revoked) → state=blocked_auth (§10),
                                          pause queue, prompt re-login
```

Key ordering rule: **persist before acknowledge.** The success/pending UI,
provisional receipt, and cart clear happen only after the IndexedDB
transaction commits. If the write fails (quota, private-mode restrictions,
corruption), the sale is *not* recorded: keep the cart intact, show a
blocking error, and do not accept the next customer as if it saved. The same
path is used online: write intent → attempt sync immediately → synced. That
gives one code path for online, flaky, and offline checkout, and closes the
"request timed out — did it post?" hole: the answer is always recoverable by
replaying the same key.

Held orders and carts are separate from the outbox and must never be
auto-converted into sales on reconnect.

## 5. IndexedDB design

### 5.1 Database and stores

One database per origin, e.g. `orbis-pos-offline`, versioned with explicit
migrations (never delete-and-recreate on upgrade; §13). Proposed stores:

| Store | Key | Contents |
|---|---|---|
| `outbox` | `intent_id` (UUID) | One row per checkout intent (below). Indexes: `[workspace_id, user_id, state, seq]`, `idempotency_key` (unique), `provisional_ref` (unique). |
| `catalogue_snapshot` | `[workspace_id, product_id]` | Last server-confirmed product fields needed to bill offline: name, SKU, `price_paise`, `tax_rate_basis_points`, `stock_quantity` (advisory), `is_available`, `archived_at`, plus `snapshot_at` + catalogue version/etag if available. |
| `workspace_context` | `[workspace_id, user_id]` | Non-secret context to render offline: workspace name, role at last sync, business profile receipt fields, settlement accounts (id + label), discount cap, timezone/cutoff, `context_at`. No tokens. |
| `sync_meta` | `key` | Device id, per-workspace sequence counter, last successful sync time, schema version, leader lease (§11). |

No store for refunds, expenses, customers' personal data beyond what a
checkout intent already carries, ledger rows, or other workspaces' financial
history. Order history offline, if shown at all, is limited to this device's
own pending/recently-synced intents; full history requires connectivity.

### 5.2 Outbox intent record

```text
intent_id            UUID, client-generated, primary key
idempotency_key      UUID, minted once at capture, immutable thereafter
provisional_ref      e.g. OFF-<device-short>-<seq>  (§6), immutable
device_id            stable per browser profile (random UUID, not hardware id)
seq                  monotonic per (workspace_id, user_id, device_id)
workspace_id, user_id  owner of the intent; sync only under this identity
actor_role_at_capture  role as last confirmed (informational; server re-checks)
captured_at          device clock ISO timestamp (untrusted, display/audit only)
business_date_hint   device-derived date for display only; server decides (§8)
payload              frozen pos_checkout arguments:
                       items[{product_id, quantity}], discount_paise,
                       order_type, payment_method, tendered_paise,
                       settlement_account_id
expected             what the customer was charged, from the catalogue
                       snapshot: per-line name/unit_price/tax_bps/qty,
                       subtotal/discount/tax/total/change paise
catalogue_snapshot_at  age of prices used
state                queued | syncing | synced | needs_review | blocked_auth
                       | voided_local (§9.4)
attempts, last_attempt_at, next_retry_at, last_error {code, message, at}
server_result        on sync: {order_id, invoice_id, invoice_number,
                       total_paise, change_paise, idempotent_replay, synced_at}
conflict             on needs_review: server error + expected-vs-current diff
                       if the server can supply it (§9.2)
schema_version       intent payload version for forward migration
```

Rules:

- `payload` and `expected` are **immutable** after capture. Editing a queued
  sale is forbidden; correction paths are void-before-sync (§9.4) or, after
  sync, the existing online refund flow. Any mutation would break the
  payload-hash contract and the "what the customer paid" record.
- Quantities are positive integers, duplicate product lines aggregated at
  capture (mirroring RPC canonicalisation) so `expected` totals match what
  the server will compute from the same catalogue.
- `expected` totals are computed with the same domain rules as
  `packages/business` `computeCheckout` (largest-remainder discount,
  tax-exclusive round-half-up) from snapshot prices. They are a *claim to be
  verified by the server*, never sent as authoritative prices — the RPC
  still accepts no price fields.
- Retention: `synced` intents keep only the mapping
  (`provisional_ref → invoice_number/order_id`, total, timestamps) for a
  bounded window (proposal: 30 days or last 500 per workspace, PM to
  confirm) then are pruned; the server record is the history. `queued` /
  `needs_review` / `blocked_auth` intents are **never auto-pruned**.

### 5.3 Catalogue snapshot freshness

- Refreshed on every successful online load/sync; `snapshot_at` shown in UI
  ("Prices as of 14:32"). Offline billing uses the snapshot; staleness does
  not block capture by itself, but age beyond a PM-set threshold (proposal:
  start of a new business day, or 24h) requires manager acknowledgement to
  keep billing offline, recorded on the intent.
- Snapshot stock is advisory only: decrement it locally for display
  ("≈3 left, pending sync") including quantities already queued on this
  device, but never treat it as authoritative — other devices/online sales
  move real stock. Selling beyond snapshot stock offline: allowed with a
  warning or blocked? PM decision (§15); default proposal is warn-and-allow
  for tracked items only with manager role, because the goods may physically
  be present while the count is stale — the conflict then surfaces at sync
  (§9) rather than turning a customer away. Cashier: block beyond snapshot
  stock unless PM decides otherwise.
- Archived/unavailable products in the snapshot cannot be added offline.
  Products created on another device while offline simply don't exist
  locally until next sync; no offline product creation.

## 6. Provisional references and receipts

- Format proposal: `OFF-` + 4-char device short code + `-` + zero-padded
  per-device sequence, e.g. `OFF-K7Q2-000123`. Unique per device; combined
  with workspace it is unambiguous for support. It is **not** an invoice
  number, must never match the `INV-######` pattern, and must never be
  entered into invoice-number fields, reports, or GST records.
- Provisional receipt (print/PDF/screen) must state, prominently:
  "PROVISIONAL — PENDING SYNC — NOT A TAX INVOICE", the provisional ref,
  date/time of capture, lines/totals as charged, payment method/tendered/
  change, and "Final invoice number will be issued on sync; quote this
  reference for queries." No tax identifier presentation that implies a
  statutory invoice; GST compliance is not claimed anywhere in ORBIS today
  and offline mode must not imply it.
- After sync, reprint shows the real `invoice_number` (server snapshot) and
  may show "Originally recorded offline as OFF-…" for traceability. The
  mapping is stored on the intent and, proposal, sent to the server as
  metadata (§8.2) so support can trace either reference.
- If sync lands in `needs_review`, the provisional receipt remains the
  customer's evidence of what they paid; staff must not issue a second
  receipt with different totals without the §9 resolution flow.

## 7. Idempotency and exactly-once sync

- One intent ⇒ one `idempotency_key` for life, across retries, reloads,
  re-logins (same user), and app updates. Regenerating a key for a captured
  sale is a defect: it can double-post stock, ledger, and invoice sequence.
- Sync calls the existing `pos_checkout` unchanged for the happy path.
  Replay after a lost response returns `idempotent_replay: true` with the
  original invoice — treated as success, not an error, and not a second
  sale. Payload-hash mismatch on the same key means client corruption or a
  bug: move to `needs_review`, never retry with altered payload, alert in UI.
- Ordering: sync strictly in `seq` order per (workspace, user, device).
  A `needs_review` intent does not block later intents forever — proposal:
  pause the queue at the first deterministic failure for manager attention,
  with an explicit "continue syncing later sales" action that records who
  skipped it; skipped intents stay visible until resolved. (Strict
  head-of-line blocking would let one bad sale freeze a day's takings;
  silent skipping would hide it. PM to confirm, §15.)
- Concurrency with online checkouts/other devices is already handled
  server-side (product row locks, sequence lock, advisory idempotency lock);
  offline sync is just another checkout arriving late. No client-side
  locking of server resources, no reservation of invoice numbers or stock
  while offline.
- Clock skew: `captured_at` is never trusted for posting. Server
  `business_date` derivation (timezone − cutoff at sync time) decides the
  reporting period — see §8.3 for the late-sync date problem this creates
  and the proposed handling.

## 8. Server-side changes required (design, not built)

The happy path needs no server change. The following are proposed,
each requiring its own migration/RPC review and acceptance tests:

### 8.1 Expected-total verification (conflict detection)

Today `pos_checkout` silently posts at *current* DB prices. For an offline
sale captured hours earlier at snapshot prices, that would silently reprice
a completed counter transaction — forbidden by §3.3. Proposal: optional
parameters `p_expected_total_paise` (+ optionally per-line expected unit
price/tax) used **only as a guard**: if server-computed totals differ, the
RPC raises a structured `OFFLINE_PRICE_CHANGED` error (with current totals
in the error detail) and posts nothing. Online checkout omits the guard
(current behaviour). The guard values are included in the payload hash so a
replay with different expectations is detected. Alternatives (accept server
price and adjust cash; post at captured price via price override) are PM
decisions with accounting/GST implications — §9.2, §15. Default design:
guard-and-hold.

Similarly, insufficient stock at sync already raises; the client maps it to
`needs_review` (§9). Whether to allow manager-approved negative-stock
posting for goods already handed over is a PM decision, not a client
workaround; default is no silent oversell.

### 8.2 Provenance metadata

Proposal: nullable `pos_orders.client_ref` (provisional ref),
`captured_at_client`, `device_id`, `synced_at` (server `now()`), populated
only via new optional RPC params, shown in order detail/audit. This makes
offline-origin sales auditable and supportable without affecting numbering,
totals, or RLS. Audit record `pos.checkout` gains `offline: true` +
provisional ref. No client write policies are added; RPC-only as today.

### 8.3 Business date for late sync

A sale captured 23:50 but synced next morning currently posts to the sync
day's `business_date`, distorting daily sales/tax reports (cf. ORB-007
period attribution). Options for PM decision (§15):

- **A. Server date wins** (no change): simple, tamper-proof, but late sync
  moves revenue across days; reports must footnote pending-sync sales.
- **B. Captured date honoured within a window:** RPC accepts
  `p_captured_business_date`, validates it is not in the future and not
  older than N days (proposal N=2) and not in a closed period (no period
  close exists today), posts `occurred_on`/`business_date` to it, records
  both dates. Risk: device clock manipulation backdating revenue — mitigated
  by window + audit + manager visibility, not eliminated.
- **C. Manager-confirmed date on conflict:** sync posts to server date;
  backdating only via a separate audited correction flow.

Design recommendation: **B with a short window** if daily-report accuracy
matters operationally, else A for v1 with explicit reporting caveats. Either
way the provisional receipt date and the posted business date may differ and
UI must say so when they do. Do not let the client send an arbitrary
`occurred_on` without the window/role checks.

### 8.4 What must not change

Invoice allocation stays server-side, gapless, at sync time (offline sales
receive numbers in sync order, not capture order across devices — receipts
and reports must not promise otherwise). Stock decrement, ledger posting,
discount-cap enforcement, and role checks stay inside the RPC. No
service-role key in the client, no direct table writes, no weakening of RLS
for sync convenience.

## 9. Pending, sync, and conflict states

### 9.1 State machine

```text
queued ──attempt──▶ syncing ──success/replay──▶ synced (terminal)
  ▲                    │
  │                    ├─ transient ──▶ queued (backoff)
  │                    ├─ deterministic rejection ──▶ needs_review
  │                    └─ auth failure ──▶ blocked_auth ──re-login same
  │                                            user──▶ queued
  └─ app restart while syncing: reset to queued (outcome unknown;
     replay with same key resolves it safely)
needs_review ──manager resolution──▶ queued (approved retry, §9.3)
             └─manager void────────▶ voided_local (terminal, §9.4)
queued ──void before first sync attempt, manager──▶ voided_local
```

`syncing` is a lease, not a fact: if the tab dies mid-request the intent
returns to `queued` on next launch and replays idempotently. No intent may
remain `syncing` across sessions.

### 9.2 Conflict taxonomy

| Conflict | Detection | Default handling |
|---|---|---|
| Price/tax changed since snapshot | §8.1 guard mismatch | `needs_review`; show expected vs current per line; never auto-reprice |
| Product archived/unavailable/deleted | RPC unavailable error | `needs_review`; goods already sold — manager resolution (§9.3) |
| Insufficient tracked stock | RPC stock error | `needs_review`; show snapshot vs server stock if available |
| Discount now exceeds cashier cap / role changed | RPC cap/role error | `needs_review`; manager may approve re-submit under manager identity only if policy allows (§10) — otherwise void + manual correction |
| Settlement account archived/wrong workspace | RPC validation | `needs_review`; manager picks a valid account — this changes payload, so §9.3 re-keying rule applies |
| Workspace archived / membership revoked | RPC/RLS denial | `blocked_auth`-like hold; do not retry; owner intervention; data retained (§12) |
| Payload-hash mismatch on replay | RPC idempotency error | `needs_review`, engineering/support issue; never mutate payload to force it through |
| Duplicate already posted (replay) | `idempotent_replay: true` | `synced`; not a conflict |

### 9.3 Resolution actions (manager+ only, audited locally and, on posting, server-side)

1. **Accept current server terms and re-submit** (e.g. price rose but
   business absorbs/adjusts with customer): because payload/expectations
   change, this creates a **superseding intent** with a new idempotency key
   linked to the original (`supersedes_intent_id`), and the original becomes
   `voided_local` with reason. Reusing the old key with a new payload would
   trip payload-hash protection — by design. The cash difference (refund to
   customer / additional collection / write-off) is recorded as a note and,
   where money moves, through existing online flows — never by editing the
   captured totals.
2. **Retry unchanged** (e.g. stock replenished, product un-archived):
   same intent, same key, back to `queued`.
3. **Void locally** (§9.4) when the sale should not post (duplicate capture,
   customer returned goods before sync, test entry): reason mandatory.
4. **Escalate/leave pending**: remains counted in pending totals and
   end-of-day checklist until resolved; ageing badges (e.g. >24h) escalate
   visibility. There is no auto-expire of a captured sale.

Cashiers can view pending/conflict status for their own captures but cannot
resolve conflicts, void, or skip queue items. Resolution UI shows expected
totals, server-current totals, difference, payment already taken, and the
provisional ref — the manager decides with the customer's payment in view.

### 9.4 Void-before-sync

Voiding is local-only (nothing reached the server, or server confirmed no
posting for that key) and therefore creates no ledger/invoice/stock effect.
It requires manager+ role, a reason, and retains a tombstone record
(provisional ref, totals, voided by/at/reason) for the retention window so
provisional-ref sequence gaps are explainable. If there is any doubt whether
a sync attempt posted (e.g. void requested while `syncing`), void is blocked
until a replay attempt resolves the outcome. A synced sale can never be
"voided" locally — online refund flow only.

### 9.5 Pending visibility in reporting

- Dashboard/orders show a persistent pending-sync banner: count, total
  paise pending, oldest capture age, conflict count. Pending sales are
  **excluded** from server-report totals (they have not posted) but shown as
  a separate "pending sync (this device)" line so the till can be reconciled:
  `server sales + pending − conflicts/voids ≈ cash/card/UPI taken`.
- End-of-day / shift-close checklist (if/when built) must warn on non-zero
  queued/needs_review/blocked_auth. No silent day close over unsynced sales.
- Other devices cannot see this device's pending sales (they are local);
  multi-device totals are therefore "synced sales + this device pending"
  and must be labelled as such.

## 10. Expired sessions and identity

- Capture requires a previously authenticated session for that workspace on
  that device (catalogue/context snapshot exists) — there is no anonymous
  offline billing. If the access token expires while offline, capture may
  continue under the last-confirmed identity only within a PM-set grace
  (proposal: until end of business day / 12h from last successful auth,
  whichever sooner); beyond that, billing locks with "Reconnect to verify
  your session" rather than accumulating unattributable sales. PM decision
  (§15) — longer grace trades continuity against revoked-user risk.
- Sync requires a fresh valid session **for the same `user_id`** that
  captured the intent. Supabase refresh-token flow runs first on reconnect;
  if refresh succeeds silently, sync proceeds. If the user must re-login:
  queue pauses in `blocked_auth`, intents are preserved, and sync resumes
  automatically after the same user signs in. Tokens themselves are managed
  by the Supabase client as today and are never copied into the outbox.
- If a **different user** signs in on the device, the previous user's queue
  is invisible and unsyncable by them (§11 isolation); UI shows only "N
  pending sales from another sign-in on this device — ask them or a manager
  to sign in to sync" without amounts/product details if the new user lacks
  the role to see them. Manager-assisted sync under a different identity is
  **not** v1: posting under the wrong `created_by` corrupts accountability.
  (If operations demand it, design a server-side "submitted by / captured
  by" split first — §15.)
- Role revocation/demotion while offline takes effect at sync: RPC role and
  discount-cap checks are authoritative. A now-cashier's over-cap offline
  discount, or a removed member's sales, land in `needs_review` /
  blocked hold for owner handling — never force-posted, never deleted.
- Password change / session revocation on another device behaves as expired
  session above. No offline PIN unlock is designed here; shared-device PIN
  switching remains a separate design (noted in `SECURITY.md`).

## 11. Multi-tab and multi-device

**Multi-tab (same browser profile):**

- IndexedDB is shared across tabs; the outbox is the coordination point.
  Capture writes are single transactions; `seq` allocation happens inside
  the same transaction as the intent insert (read-increment counter in
  `sync_meta`) so two tabs cannot mint the same provisional ref.
- Exactly one **sync leader** tab runs the sync engine: Web Locks API
  (`navigator.locks`) where available, with a `sync_meta` lease +
  heartbeat fallback. Non-leader tabs observe state changes via
  `BroadcastChannel` (+ `storage` event fallback) and re-render pending
  counts. Even if leadership fails and two tabs sync concurrently, server
  idempotency prevents double-posting; the loser records the replay result.
  Leadership is an efficiency/UX mechanism, not a correctness crutch.
- Cart state remains per-tab; completing a sale in one tab must not clear
  another tab's cart. Pending banner is consistent across tabs.

**Multi-device (same workspace):**

- Each device has its own outbox, device id, provisional-ref namespace, and
  catalogue snapshot. No device-to-device sync, no shared queue.
- Server serialises the consequences: stock, invoice sequence, and ledger
  order reflect sync arrival order. Two devices can both capture the last
  tracked unit offline; first sync wins, second gets a stock conflict
  (§9). This is inherent to offline selling and must be in staff guidance,
  not hidden.
- A lost/stolen/broken device with unsynced intents is a data-loss and
  security event (§12, §13): pending sales on it cannot be recovered from
  the server because they never reached it. Mitigations are operational
  (sync whenever possible, pending-count visibility, device custody) plus
  the provisional receipts customers hold. Design must state this plainly;
  do not promise cloud backup of the outbox in v1. (Encrypted outbox backup
  is a possible later phase needing its own threat model.)

**Workspace/user isolation on device:** every store row is keyed by
`workspace_id` + `user_id`; queries always filter by current identity;
switching workspace/user swaps the visible queue and catalogue. There is no
cross-workspace pending total shown to a cashier. Demo-mode localStorage
data never mixes with the Supabase-mode outbox (separate storage, §13).

## 12. Logout, local data protection, and privacy

- **Logout with pending sales is blocked by default** with a clear choice:
  "Sync now" (if online), "Stay signed in", or manager-approved
  "Sign out anyway — N sales totalling ₹X will remain pending on this
  device and can only sync when you sign back in." Silent logout that
  strands sales, and logout that deletes the queue, are both forbidden.
- On logout, catalogue/context snapshots for that user/workspace are cleared
  (re-downloaded next login); the outbox is retained but sealed to its
  owner identity (§10–§11). Full device wipe ("remove all ORBIS data from
  this device", manager/owner only, typed confirmation, blocked while
  unsynced intents exist unless owner accepts loss in writing in the UI
  audit note) deletes IndexedDB + caches + demo data.
- **At-rest protection, honestly scoped:** IndexedDB is origin-isolated but
  not encrypted by the platform; anyone with the unlocked device/browser
  profile can read it with devtools. V1 stores minimal data (§5), no tokens,
  no card/UPI credentials (never collected anywhere in ORBIS), customer
  identifiers only if already part of checkout (none required today).
  Application-level encryption with a device key in non-extractable
  WebCrypto storage is a possible hardening phase, but key loss = queue
  loss, and it does not protect against a signed-in session — PM decision
  (§15), not a v1 promise. Operational controls carry the weight: device
  lock screen, individual cashier accounts (no shared owner login, per
  `SECURITY.md`), prompt sync, wipe on staff exit.
- Service worker remains shell-only; sync requests bypass cache exactly as
  today. No financial payloads in Cache Storage, localStorage, logs, error
  reporting, or analytics. Error telemetry (if added) sends error codes and
  intent ids, never line items/amounts/customer data.
- Browser storage eviction: request persistent storage
  (`navigator.storage.persist()`) on first offline enablement and surface
  if denied; monitor quota and warn before it threatens capture. Private/
  incognito mode: detect non-persistent storage and disable offline capture
  with an explanation rather than pretending durability.

## 13. Recovery and failure handling

| Failure | Behaviour |
|---|---|
| Reload / tab close / browser restart with queued intents | Queue reloaded from IndexedDB; `syncing` → `queued`; sync resumes when online + authed + leader |
| Crash after server posted but before client recorded result | Replay same key → `idempotent_replay` → `synced` with original invoice; no duplicate |
| Crash before IndexedDB commit at capture | Sale not acknowledged; cart retained where possible; staff re-complete; no partial intent (single transaction) |
| IndexedDB corruption / version error | Stop capture, preserve raw DB for support export (manager-gated), show recovery screen; never silently reset a DB that may hold unsynced sales. Corrupted *demo* localStorage fallback-to-seed behaviour must not be copied here |
| App update / schema migration | Versioned IDB migrations transform intents forward; old queued intents remain syncable; migration tested with seeded queued/conflict intents before release. Service-worker update must not strand a queue (shell swap only) |
| Quota exceeded | Block new capture with explicit error before accepting payment where possible; prompt sync/prune synced history; never drop queued intents to make room |
| Device clock changed | Capture timestamps may be wrong; posting unaffected (§7–§8.3); flag intents captured "in the future" in review UI |
| Server 5xx / timeout / DNS / captive portal | Transient: backoff retry (§14 retry policy); captive-portal HTML responses are not success — validate RPC JSON shape before marking synced |
| Partial queue sync then offline again | Synced stay synced; remainder stay queued in order; banner counts update; no rollback |

Support recovery tooling (design): manager-gated "Pending sales" screen with
per-intent detail, retry, resolution actions (§9.3), and an export of
pending intents (JSON) for support — export contains financial data, so it
is role-gated, warned, and audit-noted locally. Importing an export on
another device is **not** v1 (identity/key duplication risks).

Demo mode: unchanged localStorage behaviour, no outbox, no provisional refs
presented as a feature. If demo later demonstrates offline UI, it must be
labelled fictional and must not share storage or code paths that could leak
into Supabase mode.

## 14. Retry policy and sync triggers

- Triggers: `online` event, app foreground/visibility return, successful
  (re)authentication, manual "Sync now", and a periodic timer while pending
  (proposal: 60s) — all funnelled through the leader tab (§11).
- Backoff: exponential with jitter per intent (proposal: 5s → 15s → 60s →
  5min cap), reset on connectivity regain or manual sync. Deterministic
  rejections and auth blocks do not auto-retry (§9–§10).
- One in-flight RPC per intent; sequential per queue (§7). No bulk/batch
  endpoint in v1 — per-sale RPC preserves existing atomicity, numbering,
  and error isolation. Revisit only with measured queue depths.
- `navigator.onLine` is a hint, not truth: a failed RPC is the authority.
  Conversely, do not wait for an `online` event if a manual sync succeeds.
- Background Sync API / push-triggered sync: not required for v1 (browser
  support is uneven, notably iOS); foreground sync + banner is the contract.
  PWA installability itself remains untested on real devices (gap 1.7) and
  is a prerequisite test, not an assumption.

## 15. Decisions needed from PM / owner before build

1. Price-change policy: guard-and-hold (recommended) vs post-at-captured
   price vs accept-server-price — with GST/accounting input.
2. Stock policy: block vs warn-and-allow beyond snapshot stock, by role;
   manager negative-stock posting at sync, yes/no.
3. Business-date policy: §8.3 A / B (window length) / C.
4. Session grace for offline capture (§10) and manager-assisted sync under
   another identity, yes/no.
5. Queue blocking: pause-on-conflict with manager skip (recommended) vs
   strict head-of-line vs auto-continue.
6. Catalogue staleness threshold and manager acknowledgement (§5.3).
7. Retention windows for synced mappings and void tombstones (§5.2, §9.4).
8. Local encryption phase, persistent-storage requirement, and shared-device
   operational policy (§12).
9. Provisional receipt wording/format and whether provisional sales may be
   handed over for UPI/card-recorded payments offline (payment cannot be
   verified offline — fraud/failed-payment risk acceptance).
10. Enablement scope: which workspaces/devices first, feature-flag owner,
    and rollback = disable capture (existing queue must still sync).

## 16. Acceptance criteria (for a future build; none claimed now)

- Airplane-mode checkout → provisional receipt → reconnect → exactly one
  order/invoice/ledger posting/stock decrement; replay and double-tap safe.
- Kill tab mid-sync, reload, restart browser: no loss, no duplicate.
- Price change, stock exhaustion, product archival, role/discount-cap
  change while offline: each lands in `needs_review` with correct diff;
  resolution paths (§9.3) tested incl. superseding-intent re-keying.
- Expired session, revoked membership, different-user sign-in, logout with
  pending: §10/§12 behaviours verified; no cross-user/workspace leakage in
  UI, storage queries, or exports.
- Two tabs capturing/syncing concurrently; two devices selling last unit:
  one posts, one conflicts; provisional refs unique; invoice numbers
  gapless and server-ordered.
- Refund actions unavailable offline and never queued; synced sale refunds
  only via existing online flow.
- Storage: quota/private-mode/eviction-denied paths fail loudly, never
  silently; IDB migration with pre-seeded queue passes.
- Real-device PWA install + offline relaunch on Android and iOS; thermal
  provisional + final receipt printing on hardware (still outstanding
  generally, gap 3.17).
- Live acceptance with genuine JWTs per role on a test project; RLS/role
  matrix unchanged; no production enablement without §2 gates + approval.

## 17. Effort and sequencing (estimate only)

Gap analysis rates offline POS **L** (1–3 weeks, single engineer incl.
tests/docs). Suggested slices if approved: (1) outbox + capture + pending UI
+ sync happy path; (2) server guard/provenance/date migration + conflict
resolution UI; (3) multi-tab leadership, logout/session hardening, recovery
tooling; (4) device/PWA/hardware verification + live acceptance. Slices 1–3
are not independently enableable for real sales; enablement only after §16.

---

*Design only. No code, migration, flag, or deployment is authorised by this
document. Offline refunds remain out of scope; production enablement remains
gated.*
