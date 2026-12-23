import { describe, it, expect } from "vitest";
import {
  posViewIdsForRole, posSessionScopeAction, isSessionExpiredError,
  shouldRefreshPosOnViewEntry, POS_VIEW_REFRESH_MIN_INTERVAL_MS,
  customerLookupQueryAllowed, CUSTOMER_LOOKUP_MAX_QUERY_LENGTH,
  pruneHeldOrders, visibleHeldOrders, customerLookupForRole,
  type PosSessionScope,
} from "../authorization";
import type { HeldOrder, PosCustomer } from "../index";

/**
 * Directive 015 workstream D: ORB-088 shell-first policy, ORB-111
 * active-session clearing decisions, ORB-112 lookup request bounds.
 * Pure client policy only — server enforcement is migration-owned and
 * covered by supabase/tests/directive-014c-local.mjs (not re-run here).
 */

const ALL_VIEWS = ["dashboard", "checkout", "orders", "products",
  "customers", "suppliers", "inventory", "expenses", "reports", "settings"];

describe("ORB-088 permission-filtered shell views", () => {
  it("cashier shell nav is exactly the five permitted views", () => {
    expect(posViewIdsForRole("cashier", ALL_VIEWS)).toEqual(
      ["dashboard", "checkout", "orders", "products", "customers"]);
  });
  it("manager/admin/owner shell nav keeps every view, order preserved", () => {
    for (const role of ["manager", "admin", "owner"] as const) {
      expect(posViewIdsForRole(role, ALL_VIEWS)).toEqual(ALL_VIEWS);
    }
  });
  it("unknown/future views are never exposed to a cashier by default", () => {
    expect(posViewIdsForRole("cashier", [...ALL_VIEWS, "payroll"]))
      .not.toContain("payroll");
  });
});

describe("ORB-111 active-session scope decisions", () => {
  const scope: PosSessionScope =
    { userId: "u1", workspaceId: "w1", role: "manager" };
  it("identical revalidated scope keeps state (no redundant reload)", () => {
    expect(posSessionScopeAction(scope, { ...scope })).toBe("keep");
  });
  it("demotion manager->cashier clears and reloads", () => {
    expect(posSessionScopeAction(scope, { ...scope, role: "cashier" }))
      .toBe("clear-and-reload");
  });
  it("promotion cashier->manager also clears (no stale narrow/broad mix)", () => {
    expect(posSessionScopeAction({ ...scope, role: "cashier" }, scope))
      .toBe("clear-and-reload");
  });
  it("removal / expired session (no membership) clears and reloads", () => {
    expect(posSessionScopeAction(scope, null)).toBe("clear-and-reload");
  });
  it("workspace switch and account switch clear and reload", () => {
    expect(posSessionScopeAction(scope, { ...scope, workspaceId: "w2" }))
      .toBe("clear-and-reload");
    expect(posSessionScopeAction(scope, { ...scope, userId: "u2" }))
      .toBe("clear-and-reload");
  });
  it("no previous scope never keeps", () => {
    expect(posSessionScopeAction(null, scope)).toBe("clear-and-reload");
    expect(posSessionScopeAction(null, null)).toBe("clear-and-reload");
  });
  it("held orders clear on demotion/removal scope change, keep on same scope", () => {
    const held = [{
      id: "h1", workspaceId: "w1", createdBy: "u1",
      businessDate: "2026-12-22", lines: [], heldAt: "2026-12-22T10:00:00Z",
    }] as unknown as HeldOrder[];
    const prev = { workspaceId: "w1", role: "manager" as const,
      actorId: "u1", businessDate: "2026-12-22" };
    expect(pruneHeldOrders(held, prev, { ...prev })).toHaveLength(1);
    expect(pruneHeldOrders(held, prev, { ...prev, role: "cashier" }))
      .toHaveLength(0);
    expect(pruneHeldOrders(held, prev, { ...prev, workspaceId: "w2" }))
      .toHaveLength(0);
    expect(visibleHeldOrders(held,
      { ...prev, role: "cashier", actorId: "u2" })).toHaveLength(0);
  });
});

describe("ORB-111 session-expiry error classification", () => {
  it("expired/invalid JWT and 401 are session expiry", () => {
    expect(isSessionExpiredError({ status: 401 })).toBe(true);
    expect(isSessionExpiredError({ code: "PGRST301" })).toBe(true);
    expect(isSessionExpiredError(
      { message: "invalid JWT: token is expired" })).toBe(true);
    expect(isSessionExpiredError({ message: "Unauthorized" })).toBe(true);
  });
  it("transient failures are not session expiry (keep current screen)", () => {
    expect(isSessionExpiredError({ message: "Failed to fetch" })).toBe(false);
    expect(isSessionExpiredError({ status: 500, message: "boom" })).toBe(false);
    expect(isSessionExpiredError(null)).toBe(false);
    expect(isSessionExpiredError(undefined)).toBe(false);
  });
});

describe("ORB-088 view-entry refresh guard (redundant reloads)", () => {
  it("never refreshes while a load is in flight", () => {
    expect(shouldRefreshPosOnViewEntry(
      { lastLoadedAtMs: null, nowMs: 0, loadInFlight: true })).toBe(false);
    expect(shouldRefreshPosOnViewEntry(
      { lastLoadedAtMs: 0, nowMs: 999_999, loadInFlight: true })).toBe(false);
  });
  it("refreshes when nothing has loaded yet and nothing is in flight", () => {
    expect(shouldRefreshPosOnViewEntry(
      { lastLoadedAtMs: null, nowMs: 0, loadInFlight: false })).toBe(true);
  });
  it("skips the duplicate full reload right after a successful load", () => {
    const t = 1_000_000;
    expect(shouldRefreshPosOnViewEntry(
      { lastLoadedAtMs: t, nowMs: t + 1, loadInFlight: false })).toBe(false);
    expect(shouldRefreshPosOnViewEntry({
      lastLoadedAtMs: t,
      nowMs: t + POS_VIEW_REFRESH_MIN_INTERVAL_MS - 1,
      loadInFlight: false,
    })).toBe(false);
  });
  it("refreshes again once the loaded data is stale", () => {
    const t = 1_000_000;
    expect(shouldRefreshPosOnViewEntry({
      lastLoadedAtMs: t, nowMs: t + POS_VIEW_REFRESH_MIN_INTERVAL_MS,
      loadInFlight: false,
    })).toBe(true);
  });
});

describe("ORB-112 customer lookup request bounds (client policy)", () => {
  it("requires 3..64 trimmed characters", () => {
    expect(customerLookupQueryAllowed("")).toBe(false);
    expect(customerLookupQueryAllowed("ab")).toBe(false);
    expect(customerLookupQueryAllowed("  abc  ")).toBe(true);
    expect(customerLookupQueryAllowed(
      "x".repeat(CUSTOMER_LOOKUP_MAX_QUERY_LENGTH))).toBe(true);
    expect(customerLookupQueryAllowed(
      "x".repeat(CUSTOMER_LOOKUP_MAX_QUERY_LENGTH + 1))).toBe(false);
  });
  it("cashier lookup stays bounded/masked with no bulk list", () => {
    const customers = Array.from({ length: 25 }, (_, i) => ({
      id: `c${i}`, workspaceId: "w1", name: `Test Customer ${i}`,
      phone: `+91 98765 432${String(i).padStart(2, "0")}`,
      email: `c${i}@example.in`, notes: "private", archivedAt: null,
      anonymizedAt: null, createdAt: "", updatedAt: "",
    })) as unknown as PosCustomer[];
    expect(customerLookupForRole(customers,
      { workspaceId: "w1", role: "cashier", query: "" })).toEqual([]);
    const rows = customerLookupForRole(customers,
      { workspaceId: "w1", role: "cashier", query: "Test" });
    expect(rows).toHaveLength(10);
    expect(rows.every((r) => r.email === ""
      && r.phone.startsWith("••••••") && !r.phone.includes("98765"))).toBe(true);
  });
});
