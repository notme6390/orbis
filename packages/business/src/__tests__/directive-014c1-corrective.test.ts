import { describe, it, expect } from "vitest";
import {
  businessDateAt, canChangeBusinessDaySettings, checkout, createCustomer,
  lastBusinessDatesEnding, pruneHeldOrders, sanitizeCustomerSnapshot,
  sanitizeOrdersForRole, visibleHeldOrders,
  type HeldOrder, type PosOrder, type PosState, type Role,
} from "../index";
import { emptyLedger, seedCategories, createAccountWithOpening } from "@orbis/personal";

const WS = "ws_biz";
const held = (patch: Partial<HeldOrder>): HeldOrder => ({
  id: "h1", label: "Table 4", lines: [{ productId: "p1", quantity: 1 }],
  orderType: "dine_in", createdAt: "2026-12-21T10:00:00Z",
  createdBy: "cashier-a", workspaceId: WS, businessDate: "2026-12-21", ...patch,
});
const scope = (patch: Partial<Parameters<typeof pruneHeldOrders>[2]> = {}) => ({
  workspaceId: WS, role: "cashier" as Role, actorId: "cashier-a",
  businessDate: "2026-12-21", ...patch,
});

describe("ORB-104 business date (timezone + cutoff + midnight)", () => {
  it("timezone date differs from UTC date near midnight", () => {
    // 18:31Z = 00:01 IST next day; 18:29Z = 23:59 IST same day.
    expect(businessDateAt("Asia/Kolkata", "00:00", new Date("2026-12-21T18:29:00Z")))
      .toBe("2026-12-21");
    expect(businessDateAt("Asia/Kolkata", "00:00", new Date("2026-12-21T18:31:00Z")))
      .toBe("2026-12-22");
    expect(businessDateAt("UTC", "00:00", new Date("2026-12-21T18:31:00Z")))
      .toBe("2026-12-21");
  });
  it("cutoff keeps early-morning sales on the previous business day", () => {
    // 00:01 IST with 04:00 cutoff -> previous business day.
    expect(businessDateAt("Asia/Kolkata", "04:00", new Date("2026-12-21T18:31:00Z")))
      .toBe("2026-12-21");
    // 04:00 IST exactly -> new business day.
    expect(businessDateAt("Asia/Kolkata", "04:00", new Date("2026-12-21T22:30:00Z")))
      .toBe("2026-12-22");
    expect(businessDateAt("Asia/Kolkata", null, new Date("2026-12-21T18:31:00Z")))
      .toBe("2026-12-22");
  });
  it("invalid timezone falls back to Asia/Kolkata like the RPC", () => {
    expect(businessDateAt("Not/AZone", "00:00", new Date("2026-12-21T18:31:00Z")))
      .toBe("2026-12-22");
  });
  it("last business dates end on the server business date", () => {
    expect(lastBusinessDatesEnding("2026-01-02", 3))
      .toEqual(["2025-12-31", "2026-01-01", "2026-01-02"]);
  });
});

describe("ORB-110 owner-only business-day settings (presentation)", () => {
  it("only owner may change timezone/cutoff", () => {
    const roles: Role[] = ["owner", "admin", "manager", "cashier"];
    expect(roles.map(canChangeBusinessDaySettings))
      .toEqual([true, false, false, false]);
  });
});

describe("ORB-106 customer snapshot sanitization", () => {
  const full = { name: "Asha Rao", phone: "+91 98765 43210", email: "asha@example.in" };
  it("cashier snapshot is name + masked phone, no email", () => {
    expect(sanitizeCustomerSnapshot(full, "cashier"))
      .toEqual({ name: "Asha Rao", phone: "••••••10", email: "" });
  });
  it("manager/owner historical snapshot preserved; null stays null", () => {
    expect(sanitizeCustomerSnapshot(full, "manager")).toEqual(full);
    expect(sanitizeCustomerSnapshot(full, "owner")).toEqual(full);
    expect(sanitizeCustomerSnapshot(null, "cashier")).toBeNull();
  });
  it("sanitizeOrdersForRole does not mutate the stored orders", () => {
    const order = { id: "o1", customerSnapshot: full } as PosOrder;
    const [sanitized] = sanitizeOrdersForRole([order], "cashier");
    expect(sanitized.customerSnapshot?.email).toBe("");
    expect(order.customerSnapshot?.email).toBe("asha@example.in");
  });
});

describe("held/state clearing on scope change and day rollover", () => {
  const mine = held({});
  const theirs = held({ id: "h2", createdBy: "cashier-b" });
  const legacy = held({ id: "h3", createdBy: undefined, workspaceId: undefined,
    businessDate: undefined });
  it("cashier sees only own current-day held; legacy is manager-only", () => {
    expect(visibleHeldOrders([mine, theirs, legacy], scope()).map((h) => h.id))
      .toEqual(["h1"]);
    expect(visibleHeldOrders([mine, theirs, legacy],
      scope({ role: "manager", actorId: "mgr" })).map((h) => h.id))
      .toEqual(["h1", "h2", "h3"]);
  });
  it("user/workspace/role change (incl. removal/demotion) clears held", () => {
    expect(pruneHeldOrders([mine], scope(), scope({ actorId: "cashier-b" }))).toEqual([]);
    expect(pruneHeldOrders([mine], scope(), scope({ workspaceId: "ws_other" }))).toEqual([]);
    expect(pruneHeldOrders([mine], scope(), scope({ role: "manager" }))).toEqual([]);
    expect(pruneHeldOrders([mine],
      scope({ role: "manager", actorId: "mgr" }),
      scope({ role: "cashier", actorId: "mgr" }))).toEqual([]);
  });
  it("day rollover clears cashier held, keeps manager held", () => {
    expect(pruneHeldOrders([mine], scope(), scope({ businessDate: "2026-12-22" })))
      .toEqual([]);
    const mgrHeld = held({ createdBy: "mgr" });
    expect(pruneHeldOrders([mgrHeld],
      scope({ role: "manager", actorId: "mgr" }),
      scope({ role: "manager", actorId: "mgr", businessDate: "2026-12-22" })))
      .toEqual([mgrHeld]);
  });
});

describe("ORB-105/106 domain checkout replay + cashier snapshot", () => {
  function fixture() {
    let ledger = seedCategories(emptyLedger(), WS);
    const acc = createAccountWithOpening(ledger, {
      workspaceId: WS, name: "Till", type: "cash", openingPaise: 0,
      openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "open-014c1",
    });
    ledger = acc.state;
    const pos: PosState = {
      profile: { workspaceId: WS, name: "Cafe", address: "", phone: "", email: "",
        taxId: "", currency: "INR", timezone: "Asia/Kolkata", receiptFooter: "",
        invoicePrefix: "INV-", defaultTaxBps: 0 },
      categories: [], orders: [], payments: [], invoices: [], suppliers: [],
      held: [], nextInvoiceSeq: 1, inventoryAdjustments: [],
      products: [{ id: "p1", workspaceId: WS, categoryId: null, name: "Coffee",
        sku: "", pricePaise: 5000, taxBps: 0, stockQty: 5, isAvailable: true,
        archivedAt: null }],
      customers: [{ id: "c1", workspaceId: WS, name: "Asha Rao",
        phone: "+91 98765 43210", email: "asha@example.in", notes: "oat",
        archivedAt: null, anonymizedAt: null,
        createdAt: "2026-12-01", updatedAt: "2026-12-01" }],
    };
    return { pos, ledger, accountId: acc.account.id };
  }
  const input = (accountId: string) => ({
    workspaceId: WS, lines: [{ productId: "p1", quantity: 1 }], discountPaise: 0,
    orderType: "takeaway" as const, paymentMethod: "cash" as const,
    tenderedPaise: 5000, businessDate: "2026-12-21", actorId: "cashier-a",
    role: "cashier" as Role, idempotencyKey: "ck-014c1",
    ledgerAccountId: accountId, customerId: "c1",
  });

  it("cashier checkout stores masked snapshot; valid retry duplicates nothing", () => {
    const { pos, ledger, accountId } = fixture();
    const r = checkout(pos, ledger, input(accountId));
    expect(r.order.customerSnapshot)
      .toEqual({ name: "Asha Rao", phone: "••••••10", email: "" });
    const replay = checkout(r.pos, r.ledger, input(accountId));
    expect(replay.duplicate).toBe(true);
    expect(replay.pos.orders).toHaveLength(1);
    expect(replay.pos.products[0].stockQty).toBe(4);
  });
  it("other-cashier and previous-day replay denied generically", () => {
    const { pos, ledger, accountId } = fixture();
    const r = checkout(pos, ledger, input(accountId));
    expect(() => checkout(r.pos, r.ledger,
      { ...input(accountId), actorId: "cashier-b" }))
      .toThrow(/could not be completed with this idempotency key/);
    expect(() => checkout(r.pos, r.ledger,
      { ...input(accountId), businessDate: "2026-12-22" }))
      .toThrow(/could not be completed with this idempotency key/);
    // No payload-match signal for the unauthorized caller.
    expect(() => checkout(r.pos, r.ledger,
      { ...input(accountId), actorId: "cashier-b",
        lines: [{ productId: "p1", quantity: 2 }], tenderedPaise: 10000 }))
      .toThrow(/could not be completed with this idempotency key/);
  });
  it("manager replay allowed; authorized different payload rejected", () => {
    const { pos, ledger, accountId } = fixture();
    const r = checkout(pos, ledger, input(accountId));
    expect(checkout(r.pos, r.ledger,
      { ...input(accountId), actorId: "mgr", role: "manager" }).duplicate).toBe(true);
    expect(() => checkout(r.pos, r.ledger,
      { ...input(accountId), lines: [{ productId: "p1", quantity: 2 }],
        tenderedPaise: 10000 }))
      .toThrow(/different payload/);
  });
  it("cashier-created customer minimised to name + phone", () => {
    const { pos, ledger } = fixture();
    const r = createCustomer(pos, ledger, { workspaceId: WS, name: "Walk In",
      phone: "9000000001", email: "walk@example.com", notes: "note",
      actorId: "cashier-a", role: "cashier" });
    expect(r.customer.email).toBe("");
    expect(r.customer.notes).toBe("");
    const m = createCustomer(pos, ledger, { workspaceId: WS, name: "Mgr Cust",
      phone: "9000000002", email: "mgr@example.com", notes: "note",
      actorId: "mgr", role: "manager" });
    expect(m.customer.email).toBe("mgr@example.com");
  });
});
