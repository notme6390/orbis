import { describe, it, expect } from "vitest";
import {
  canAdministerProducts, canExportCsv, canViewBusinessBalances,
  canViewManagementPnl, canViewProfitability, canViewSupplierAgeing,
  cashierOwnSalesToday, customerForRole, customerLookupForRole,
  exportCustomersCsv, customerHistory, maskEmail, maskPhone,
  scopeOrdersForRole, stockLabelForRole, stockStatus,
  profitabilityReport, profitabilityCsv, supplierAgeingCsv, managementPnl,
  type PosCustomer, type PosOrder, type PosState, type Role,
} from "../index";
import { emptyLedger, seedCategories } from "@orbis/personal";

const WS = "ws_biz";
const TODAY = "2026-12-21";

const order = (patch: Partial<PosOrder>): PosOrder => ({
  id: "o1", workspaceId: WS, status: "completed", orderType: "takeaway",
  items: [], subtotalPaise: 10000, discountPaise: 0, taxablePaise: 10000,
  taxPaise: 500, totalPaise: 10500, idempotencyKey: "k1",
  createdBy: "cashier-a", businessDate: TODAY, createdAt: `${TODAY}T10:00:00Z`,
  refundReason: null, ...patch,
});

const customer = (patch: Partial<PosCustomer>): PosCustomer => ({
  id: "c1", workspaceId: WS, name: "Asha Rao", phone: "+91 98765 43210",
  email: "asha@example.in", notes: "prefers oat milk", archivedAt: null,
  anonymizedAt: null, createdAt: "2026-12-01", updatedAt: "2026-12-01", ...patch,
});

const posWith = (orders: PosOrder[], customers: PosCustomer[] = []): PosState => ({
  profile: { workspaceId: WS, name: "Demo Cafe", address: "", phone: "", email: "",
    taxId: "", currency: "INR", timezone: "Asia/Kolkata", receiptFooter: "",
    invoicePrefix: "INV-", defaultTaxBps: 500 },
  categories: [], products: [], orders, payments: [], invoices: [],
  suppliers: [], held: [], nextInvoiceSeq: 1, refunds: [], creditNotes: [],
  nextCreditNoteSeq: 1, inventoryAdjustments: [], customers, refundReversals: [],
});

describe("014C role matrix", () => {
  const roles: Role[] = ["owner", "admin", "manager", "cashier"];
  it("balances and management P&L are owner-only", () => {
    expect(roles.map(canViewBusinessBalances)).toEqual([true, false, false, false]);
    expect(roles.map(canViewManagementPnl)).toEqual([true, false, false, false]);
  });
  it("profitability and supplier ageing remain manager+", () => {
    expect(roles.map(canViewProfitability)).toEqual([true, true, true, false]);
    expect(roles.map(canViewSupplierAgeing)).toEqual([true, true, true, false]);
  });
  it("no CSV export or product administration for cashier", () => {
    expect(roles.map(canExportCsv)).toEqual([true, true, true, false]);
    expect(roles.map(canAdministerProducts)).toEqual([true, true, true, false]);
  });
});

describe("014C cashier own-current-day order scope", () => {
  const orders = [
    order({ id: "own-today", totalPaise: 10500 }),
    order({ id: "own-today-2", totalPaise: 21000 }),
    order({ id: "other-cashier", createdBy: "cashier-b", totalPaise: 99900 }),
    order({ id: "own-yesterday", businessDate: "2026-12-20", totalPaise: 88800 }),
    order({ id: "other-workspace", workspaceId: "ws_other", totalPaise: 77700 }),
  ];
  it("cashier sees only own orders from the current business day", () => {
    const scoped = scopeOrdersForRole(orders,
      { workspaceId: WS, role: "cashier", actorId: "cashier-a", businessDate: TODAY });
    expect(scoped.map((o) => o.id)).toEqual(["own-today", "own-today-2"]);
  });
  it("manager/admin/owner keep all workspace orders", () => {
    for (const role of ["owner", "admin", "manager"] as Role[]) {
      const scoped = scopeOrdersForRole(orders,
        { workspaceId: WS, role, actorId: "anyone", businessDate: TODAY });
      expect(scoped).toHaveLength(4);
    }
  });
  it("My sales today totals own sales only, with no aggregate breakdown fields", () => {
    const mine = cashierOwnSalesToday(posWith(orders),
      { workspaceId: WS, actorId: "cashier-a", businessDate: TODAY });
    expect(mine).toEqual({ businessDate: TODAY, orderCount: 2, totalPaise: 31500 });
    // No AOV / payment-method / tax / discount / refund aggregates leak.
    expect(Object.keys(mine).sort()).toEqual(["businessDate", "orderCount", "totalPaise"]);
  });
  it("a cashier with no sales today sees zero, not store totals", () => {
    const mine = cashierOwnSalesToday(posWith(orders),
      { workspaceId: WS, actorId: "cashier-new", businessDate: TODAY });
    expect(mine.orderCount).toBe(0);
    expect(mine.totalPaise).toBe(0);
  });
});

describe("014C low-stock status without exact quantity for cashier", () => {
  it("status thresholds", () => {
    expect(stockStatus(null)).toBe("untracked");
    expect(stockStatus(0)).toBe("out_of_stock");
    expect(stockStatus(3)).toBe("low_stock");
    expect(stockStatus(24)).toBe("in_stock");
  });
  it("cashier labels never contain the quantity", () => {
    for (const qty of [0, 1, 3, 5, 24, 100]) {
      expect(stockLabelForRole(qty, "cashier")).not.toContain(String(qty));
    }
    expect(stockLabelForRole(3, "cashier")).toBe("Low stock");
    expect(stockLabelForRole(0, "cashier")).toBe("Out of stock");
    expect(stockLabelForRole(null, "cashier")).toBe("Untracked");
  });
  it("manager+ keep exact quantities", () => {
    expect(stockLabelForRole(3, "manager")).toBe("3");
    expect(stockLabelForRole(null, "owner")).toBe("untracked");
  });
});

describe("014C customer minimum/masked lookup", () => {
  it("masking keeps only last 2 phone digits / first email letter", () => {
    expect(maskPhone("+91 98765 43210")).toBe("••••••10");
    expect(maskPhone("123")).toBe("••••••23");
    expect(maskPhone("12")).toBe("••••");
    expect(maskPhone("")).toBe("");
    expect(maskEmail("asha@example.in")).toBe("a•••@example.in");
  });
  it("cashier row is name + masked phone, no email", () => {
    expect(customerForRole(customer({}), "cashier"))
      .toEqual({ id: "c1", name: "Asha Rao", phone: "••••••10", email: "" });
    expect(customerForRole(customer({}), "manager").email).toBe("asha@example.in");
  });
  it("cashier lookup is search-first (no bulk list) and capped", () => {
    const many = Array.from({ length: 15 }, (_, i) =>
      customer({ id: `c${i}`, name: `Asha ${i}`, phone: `90000000${String(i).padStart(2, "0")}` }));
    expect(customerLookupForRole(many, { workspaceId: WS, role: "cashier", query: "" })).toEqual([]);
    expect(customerLookupForRole(many, { workspaceId: WS, role: "cashier", query: "a" })).toEqual([]);
    const found = customerLookupForRole(many, { workspaceId: WS, role: "cashier", query: "asha" });
    expect(found).toHaveLength(10);
    expect(found[0].email).toBe("");
    expect(found[0].phone).not.toContain("9000000000");
    // Manager+ keep the full, unmasked list.
    const full = customerLookupForRole(many, { workspaceId: WS, role: "manager", query: "" });
    expect(full).toHaveLength(15);
    expect(full[0].email).toBe("asha@example.in");
  });
  it("cashier can still find by the full phone they were given", () => {
    const found = customerLookupForRole([customer({})],
      { workspaceId: WS, role: "cashier", query: "98765" });
    expect(found).toHaveLength(1);
    expect(found[0].phone).toBe("••••••10");
  });
  it("cashier customer CSV and history are denied at the domain layer", () => {
    const pos = posWith([], [customer({})]);
    expect(() => exportCustomersCsv(pos, WS, "cashier")).toThrow(/Cashiers cannot export/);
    expect(exportCustomersCsv(pos, WS, "manager")).toContain("Asha Rao");
    expect(() => customerHistory(pos, WS, "c1", "cashier")).toThrow(/Cashiers cannot view/);
  });
});

describe("014C manager/admin retain profitability + ageing, lose P&L", () => {
  const pos = posWith([]);
  const ledger = seedCategories(emptyLedger(), WS);
  ledger.workspaces = [{ id: WS, type: "business", name: "Biz", timezone: "Asia/Kolkata", archivedAt: null }];
  it("profitability report + CSV allowed for admin/manager, denied for cashier", () => {
    for (const role of ["admin", "manager"] as Role[]) {
      const report = profitabilityReport(pos,
        { workspaceId: WS, fromDate: "2026-12-01", toDate: "2026-12-31", role });
      expect(profitabilityCsv(report, role)).toContain("TOTAL");
      expect(supplierAgeingCsv(pos, { workspaceId: WS, asOf: TODAY, role }))
        .toContain("supplier,receipt_id");
    }
    expect(() => profitabilityReport(pos,
      { workspaceId: WS, fromDate: "2026-12-01", toDate: "2026-12-31", role: "cashier" }))
      .toThrow(/Cashiers/);
    expect(() => supplierAgeingCsv(pos, { workspaceId: WS, asOf: TODAY, role: "cashier" }))
      .toThrow();
  });
  it("management P&L denied for admin/manager/cashier, allowed for owner", () => {
    for (const role of ["admin", "manager", "cashier"] as Role[]) {
      expect(() => managementPnl(pos, ledger,
        { businessWorkspaceId: WS, fromDate: "2026-12-01", toDate: "2026-12-31", role }))
        .toThrow(/owner only/);
    }
    expect(managementPnl(pos, ledger,
      { businessWorkspaceId: WS, fromDate: "2026-12-01", toDate: "2026-12-31", role: "owner" })
      .netRevenuePaise).toBe(0);
  });
});
