/**
 * Directive 014C — authorization presentation/scoping helpers (ORB-085/095).
 *
 * These pure helpers are the single client-side policy source for POS/One
 * presentation and loader scoping. They are NOT a substitute for RLS/RPC
 * enforcement in Supabase mode (migration-owned); they ensure the client
 * never asks for, derives, or renders data outside the role's scope even
 * when a broader dataset is already in memory (demo mode, stale state).
 *
 * Policy (PM decisions for 014C):
 * - Cashier: own orders on the current business day only ("My sales
 *   today"); no store aggregates, AOV, payment-method breakdown,
 *   balances, P&L, profitability, or CSV exports. Low-stock status
 *   without exact quantities. Product admin controls hidden. Customer
 *   lookup is minimum/masked (name + masked phone, no email/notes,
 *   no history/totals, no bulk list).
 * - Manager/admin: operational access retained, including profitability
 *   and supplier ageing (and their CSVs), but business balances and
 *   management P&L are owner-only.
 * - Owner: full access.
 */
import type { Paise } from "@orbis/money";
import type { HeldOrder, PosCustomer, PosOrder, PosState, Role } from "./index";

export const isCashierRole = (role: Role): boolean => role === "cashier";
/** Business account balances / cash+bank totals: owner only (014C). */
export const canViewBusinessBalances = (role: Role): boolean => role === "owner";
/** Management P&L (net operating profit etc.): owner only (014C). */
export const canViewManagementPnl = (role: Role): boolean => role === "owner";
/** Profitability + supplier ageing stay manager+ (014C retains them). */
export const canViewProfitability = (role: Role): boolean => role !== "cashier";
export const canViewSupplierAgeing = (role: Role): boolean => role !== "cashier";
/** No CSV exports for cashiers at all (014C decision: none, not own-only). */
export const canExportCsv = (role: Role): boolean => role !== "cashier";
/** Product create/edit/archive/price/stock controls: manager+ only. */
export const canAdministerProducts = (role: Role): boolean => role !== "cashier";
/**
 * Workspace timezone + business-day cutoff define every cashier's scope
 * boundary, so changing them is owner-only (ORB-110). Admins keep other
 * profile/workspace administration. Enforced in the database by trigger;
 * this helper only drives presentation.
 */
export const canChangeBusinessDaySettings = (role: Role): boolean => role === "owner";

export function assertCanExportCsv(role: Role): void {
  if (!canExportCsv(role)) throw new Error("Cashiers cannot export CSV data");
}

/**
 * Orders visible to a role. Cashier: only orders they created
 * (`createdBy === actorId`) on the current business day, in this
 * workspace. Everyone else: all workspace orders.
 */
export function scopeOrdersForRole(
  orders: readonly PosOrder[],
  input: { workspaceId: string; role: Role; actorId: string; businessDate: string },
): PosOrder[] {
  return orders.filter((o) => o.workspaceId === input.workspaceId
    && (input.role !== "cashier"
      || (o.createdBy === input.actorId && o.businessDate === input.businessDate)));
}

export interface CashierOwnSalesToday {
  businessDate: string;
  orderCount: number;
  /** Sum of the cashier's own order totals today. Deliberately no AOV,
   *  payment-method split, tax/discount/refund aggregates. */
  totalPaise: Paise;
}

/** "My sales today": the cashier's own current-business-day sales only. */
export function cashierOwnSalesToday(
  pos: PosState,
  input: { workspaceId: string; actorId: string; businessDate: string },
): CashierOwnSalesToday {
  const own = scopeOrdersForRole(pos.orders, { ...input, role: "cashier" });
  return {
    businessDate: input.businessDate,
    orderCount: own.length,
    totalPaise: own.reduce((s, o) => s + o.totalPaise, 0),
  };
}

export type StockStatus = "untracked" | "out_of_stock" | "low_stock" | "in_stock";
export const LOW_STOCK_THRESHOLD = 5;

export function stockStatus(stockQty: number | null): StockStatus {
  if (stockQty === null) return "untracked";
  if (stockQty <= 0) return "out_of_stock";
  if (stockQty <= LOW_STOCK_THRESHOLD) return "low_stock";
  return "in_stock";
}

/**
 * Stock label for presentation. Cashiers see status only, never the
 * exact quantity; manager+ keep the exact count.
 */
export function stockLabelForRole(stockQty: number | null, role: Role): string {
  if (role !== "cashier") return stockQty === null ? "untracked" : String(stockQty);
  switch (stockStatus(stockQty)) {
    case "untracked": return "Untracked";
    case "out_of_stock": return "Out of stock";
    case "low_stock": return "Low stock";
    default: return "In stock";
  }
}

/**
 * Mask all but the last 2 digits, matching the database
 * mask_customer_phone() used by lookup/attach snapshots (ORB-106):
 * "+91 98765 43210" -> "••••••10".
 */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length <= 2) return "••••";
  return `••••••${digits.slice(-2)}`;
}

/** Mask an email local part: "asha@example.in" -> "a•••@example.in". */
export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return email ? "•••" : "";
  return `${email[0]}•••${email.slice(at)}`;
}

export interface CustomerLookupRow {
  id: string; name: string;
  /** Masked for cashier, full for manager+. */
  phone: string;
  /** Empty for cashier (minimum fields); full for manager+. */
  email: string;
}

/** Minimum/masked customer presentation per role (014C). */
export function customerForRole(customer: PosCustomer, role: Role): CustomerLookupRow {
  if (role === "cashier") {
    return { id: customer.id, name: customer.name, phone: maskPhone(customer.phone), email: "" };
  }
  return { id: customer.id, name: customer.name, phone: customer.phone, email: customer.email };
}

/**
 * Cashier customer lookup is search-first, never a bulk list: a query of
 * at least 3 characters is required (matching pos_customer_lookup) and results are capped. Manager+
 * keep the full list. Matching itself uses the underlying records
 * (name/phone/email) so a cashier can find a customer by the phone
 * number they were just given, while only masked data is presented.
 */
export const CASHIER_CUSTOMER_LOOKUP_MIN_QUERY = 3;
export const CASHIER_CUSTOMER_LOOKUP_MAX_RESULTS = 10;
/** Bounded request shape (ORB-112): over-long lookup queries are rejected
 *  client-side before any request. This is a request-shape bound, not
 *  rate limiting — the server RPC bounds results (<=10, masked) but has
 *  no per-actor request-rate limit; that needs a future migration or
 *  gateway control and is not claimed here. */
export const CUSTOMER_LOOKUP_MAX_QUERY_LENGTH = 64;

export function customerLookupQueryAllowed(query: string): boolean {
  const q = query.trim();
  return q.length >= CASHIER_CUSTOMER_LOOKUP_MIN_QUERY
    && q.length <= CUSTOMER_LOOKUP_MAX_QUERY_LENGTH;
}

export function customerLookupForRole(
  customers: readonly PosCustomer[],
  input: { workspaceId: string; role: Role; query: string },
): CustomerLookupRow[] {
  const q = input.query.trim().toLowerCase();
  if (input.role === "cashier" && q.length < CASHIER_CUSTOMER_LOOKUP_MIN_QUERY) return [];
  const matches = customers.filter((c) => c.workspaceId === input.workspaceId && !c.archivedAt
    && (!q || c.name.toLowerCase().includes(q) || c.phone.includes(q)
      || c.email.toLowerCase().includes(q)))
    .sort((a, b) => a.name.localeCompare(b.name));
  const capped = input.role === "cashier"
    ? matches.slice(0, CASHIER_CUSTOMER_LOOKUP_MAX_RESULTS) : matches;
  return capped.map((c) => customerForRole(c, input.role));
}

/** Stock-status label when the server already computed the status
 *  (pos_catalogue RPC, ORB-103): no quantity ever reaches the client. */
export function stockStatusLabel(status: StockStatus): string {
  switch (status) {
    case "untracked": return "Untracked";
    case "out_of_stock": return "Out of stock";
    case "low_stock": return "Low stock";
    default: return "In stock";
  }
}

/**
 * Current business date for an instant: workspace timezone wall time minus
 * the business-day cutoff, exactly as pos_current_business_date() computes
 * it on the server (ORB-104). The client normally asks the server RPC;
 * this is the documented fallback for a pre-migration-17 database (and
 * demo mode), where enforcement is absent and the device clock is used.
 * Invalid timezone falls back to Asia/Kolkata, mirroring the RPC.
 */
export function businessDateAt(
  timezone: string, cutoff: string | null | undefined, at: Date = new Date(),
): string {
  const partsIn = (tz: string) => new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(at);
  let parts: Intl.DateTimeFormatPart[];
  try { parts = partsIn(timezone || "Asia/Kolkata"); }
  catch { parts = partsIn("Asia/Kolkata"); }
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec((cutoff ?? "").trim());
  const cutoffSeconds = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0) : 0;
  // Wall-clock arithmetic in UTC space: subtracting the cutoff from the
  // timezone-local timestamp, as the SQL `(now() at time zone tz) - cutoff`.
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"),
    get("hour") % 24, get("minute"), get("second")) - cutoffSeconds * 1000;
  return new Date(wall).toISOString().slice(0, 10);
}

/** Last `count` business dates ending on `businessDate`, oldest first. */
export function lastBusinessDatesEnding(businessDate: string, count: number): string[] {
  if (!Number.isSafeInteger(count) || count <= 0) throw new Error("count must be a positive integer");
  const [y, m, d] = businessDate.split("-").map(Number);
  return Array.from({ length: count }, (_, i) =>
    new Date(Date.UTC(y, m - 1, d - (count - 1 - i))).toISOString().slice(0, 10));
}

export interface CustomerSnapshot { name: string; phone: string; email: string }

/**
 * Customer snapshot as a role may read it (ORB-106). Cashier: name +
 * masked phone, no email — even when a manager attached the customer and
 * the stored snapshot is full. Manager/owner historical snapshots are
 * preserved unchanged. The database enforces the same rule in
 * pos_orders_for_caller; this guards client state/cache/demo rendering.
 */
export function sanitizeCustomerSnapshot(
  snapshot: CustomerSnapshot | null | undefined, role: Role,
): CustomerSnapshot | null {
  if (!snapshot) return null;
  if (role !== "cashier") return { ...snapshot };
  return { name: snapshot.name ?? "", phone: maskPhone(snapshot.phone ?? ""), email: "" };
}

/** Orders with snapshots sanitized for the role (new objects; input kept). */
export function sanitizeOrdersForRole(orders: readonly PosOrder[], role: Role): PosOrder[] {
  if (role !== "cashier") return [...orders];
  return orders.map((o) => ({ ...o, customerSnapshot: sanitizeCustomerSnapshot(o.customerSnapshot, role) }));
}

export interface HeldScope {
  workspaceId: string; role: Role; actorId: string; businessDate: string;
}

/**
 * Held orders visible to a scope. Cashier: only their own held orders
 * from the current business day in this workspace (legacy held orders
 * with no creator/date/workspace are manager-only). Manager+: workspace
 * held orders. Held lines carry product ids/quantities only — never
 * customer contact data.
 */
export function visibleHeldOrders(held: readonly HeldOrder[], scope: HeldScope): HeldOrder[] {
  return held.filter((h) => {
    if (h.workspaceId && h.workspaceId !== scope.workspaceId) return false;
    if (scope.role !== "cashier") return true;
    return h.createdBy === scope.actorId && h.businessDate === scope.businessDate;
  });
}

/**
 * Held orders to KEEP after a scope/day change (state clearing):
 * - user, workspace or role change (incl. removal/demotion): clear all
 *   in-memory held orders; the new scope reloads its own.
 * - same scope, business-day rollover: cashier held orders from the
 *   previous day are cleared; manager+ held orders are kept (their
 *   order scope is not day-limited).
 */
export function pruneHeldOrders(
  held: readonly HeldOrder[],
  prev: HeldScope | null, next: HeldScope,
): HeldOrder[] {
  if (!prev) return visibleHeldOrders(held, next);
  if (prev.actorId !== next.actorId || prev.workspaceId !== next.workspaceId
      || prev.role !== next.role) return [];
  if (prev.businessDate !== next.businessDate && next.role === "cashier") {
    return held.filter((h) => h.createdBy === next.actorId
      && h.businessDate === next.businessDate
      && (!h.workspaceId || h.workspaceId === next.workspaceId));
  }
  return [...held];
}

/**
 * Directive 015 workstream D (ORB-088/111) — POS shell/session helpers.
 *
 * ORB-088 root cause (014 Phase A + code): the permission-filtered nav
 * rendered only after session validation, workspace/membership lookup,
 * the business-date RPC and the full multi-wave table load all finished,
 * so the slowest table query gated "Main nav visible" in auth e2e.
 * The shell may render as soon as session + membership (role) are known;
 * view data loads behind a per-view skeleton. These helpers are the pure
 * policy for that split; RLS/RPCs remain the enforcement.
 */

/** Views a cashier may ever see in nav (014C); manager+ see all views. */
export const CASHIER_POS_VIEW_IDS = [
  "dashboard", "checkout", "orders", "products", "customers",
] as const;

export function posViewIdsForRole(
  role: Role, allViewIds: readonly string[],
): string[] {
  if (role !== "cashier") return [...allViewIds];
  return allViewIds.filter((id) =>
    (CASHIER_POS_VIEW_IDS as readonly string[]).includes(id));
}

export interface PosSessionScope {
  userId: string; workspaceId: string; role: Role;
}

/**
 * Active-session scope decision (ORB-111). A revalidated membership that
 * is missing (removal / expired session / no business workspace) or that
 * differs in user, workspace or role (demotion, promotion, workspace
 * switch, account switch in another tab) must clear the previous
 * scope's rendered data before anything for the new scope is shown.
 * An identical scope keeps state (no redundant full reload).
 */
export function posSessionScopeAction(
  prev: PosSessionScope | null, next: PosSessionScope | null,
): "keep" | "clear-and-reload" {
  if (!prev) return "clear-and-reload";
  if (!next) return "clear-and-reload";
  return prev.userId === next.userId
    && prev.workspaceId === next.workspaceId
    && prev.role === next.role
    ? "keep" : "clear-and-reload";
}

/** True for errors that mean the session itself is no longer valid
 *  (expired/invalid JWT, 401), as opposed to a transient network or
 *  server failure where keeping the current screen is safer. */
export function isSessionExpiredError(error: unknown): boolean {
  const e = error as { code?: unknown; status?: unknown; message?: unknown } | null;
  if (!e) return false;
  if (e.status === 401 || e.code === "PGRST301" || e.code === 401) return true;
  const msg = typeof e.message === "string" ? e.message : "";
  return /jwt.*(expired|invalid)|token.*expired|invalid.*token|unauthorized/i.test(msg);
}

/**
 * View-entry refresh guard (ORB-088 redundant reloads): entering
 * Orders/Reports/Dashboard used to trigger a full multi-table reload
 * even immediately after the initial load or a mutation reload, and
 * concurrent reloads raced. Refresh on view entry only when no load is
 * in flight and the last successful load is older than this interval.
 * Mutations, scope changes, day rollover and explicit Retry always
 * reload regardless of this guard.
 */
export const POS_VIEW_REFRESH_MIN_INTERVAL_MS = 15_000;

/**
 * Directive 015.1 PM decision: a signed-in user with no required
 * workspace membership (removed staff, or never provisioned) gets an
 * access-revoked / no-workspace experience. A business workspace is
 * NEVER auto-created on session load; creation is an explicit user
 * action only, so membership removal cannot silently provision a new
 * empty business the user then owns.
 */
export function workspaceAccessState(
  hasRequiredMembership: boolean,
): "ready" | "no-workspace" {
  return hasRequiredMembership ? "ready" : "no-workspace";
}
export const NO_WORKSPACE_MESSAGE =
  "Access revoked or no workspace: this account is not a member of a workspace for this app. If your access was removed, contact the workspace owner. No new workspace has been created for you.";

export function shouldRefreshPosOnViewEntry(input: {
  lastLoadedAtMs: number | null; nowMs: number; loadInFlight: boolean;
}): boolean {
  if (input.loadInFlight) return false;
  if (input.lastLoadedAtMs === null) return true;
  return input.nowMs - input.lastLoadedAtMs >= POS_VIEW_REFRESH_MIN_INTERVAL_MS;
}
