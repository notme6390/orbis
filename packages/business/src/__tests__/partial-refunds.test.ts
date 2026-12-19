import { describe, it, expect } from "vitest";
import {
  checkout, refundPartial, refundOrder, computePartialRefund, remainingRefundable,
  dailySales, posSalesReport, posTaxSummary, refundReportEntries,
  type PosState, type PosProduct,
} from "../index";
import {
  emptyLedger, seedCategories, createAccountWithOpening,
  accountBalance, monthlyFlows, type LedgerState,
} from "@orbis/personal";

const WS = "ws_biz";
function fixture(products: PosProduct[]) {
  let ledger = seedCategories(emptyLedger(), WS);
  ledger.workspaces = [{ id: WS, type: "business", name: "Biz", timezone: "Asia/Kolkata", archivedAt: null }];
  const acc = createAccountWithOpening(ledger, { workspaceId: WS, name: "Cash", type: "cash",
    openingPaise: 0, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "open" });
  ledger = acc.state;
  const pos: PosState = {
    profile: { workspaceId: WS, name: "Demo Café", address: "Addr", phone: "", email: "", taxId: "",
      currency: "INR", timezone: "Asia/Kolkata", receiptFooter: "Thanks", invoicePrefix: "INV-", defaultTaxBps: 500 },
    categories: [], products, orders: [], payments: [], invoices: [],
    suppliers: [], held: [], nextInvoiceSeq: 1, refunds: [], creditNotes: [], nextCreditNoteSeq: 1,
    inventoryAdjustments: [],
  };
  return { pos, ledger, accId: acc.account.id };
}
const prod = (id: string, pricePaise: number, taxBps = 500, stockQty: number | null = 100): PosProduct => ({
  id, workspaceId: WS, categoryId: null, name: id, sku: id, pricePaise, taxBps,
  stockQty, isAvailable: true, archivedAt: null,
});
function sell(pos: PosState, ledger: LedgerState, accId: string,
  lines: { productId: string; quantity: number }[], discountPaise = 0, key = "ck1", date = "2026-12-15") {
  return checkout(pos, ledger, { workspaceId: WS, lines, discountPaise, orderType: "takeaway",
    paymentMethod: "cash", tenderedPaise: null, businessDate: date, actorId: "owner",
    role: "owner", idempotencyKey: key, ledgerAccountId: accId });
}
const refund = (pos: PosState, ledger: LedgerState, accId: string, orderId: string,
  selections: Parameters<typeof refundPartial>[2]["selections"], key: string,
  extra: Partial<Parameters<typeof refundPartial>[2]> = {}) =>
  refundPartial(pos, ledger, { orderId, selections, reason: "Customer return",
    actorId: "mgr1", role: "manager", businessDate: "2026-12-16",
    ledgerAccountId: accId, idempotencyKey: key, ...extra });

describe("Directive 006 Test A: 4 × ₹100 + 5% tax, partials 1/2/1", () => {
  it("₹105 + ₹210 + ₹105 = ₹420, then additional refund rejected", () => {
    const { pos, ledger, accId } = fixture([prod("p1", 10000)]);
    const s = sell(pos, ledger, accId, [{ productId: "p1", quantity: 4 }]);
    expect(s.order.totalPaise).toBe(42000);
    let r = refund(s.pos, s.ledger, accId, s.order.id, [{ productId: "p1", quantity: 1 }], "r1");
    expect(r.refund.totalPaise).toBe(10500);
    expect(r.refund.remainingAfterPaise).toBe(31500);
    expect(r.creditNote.creditNoteNumber).toBe("CN-000001");
    expect(r.pos.orders[0].status).toBe("partially_refunded");
    expect(r.pos.invoices[0].status).toBe("partially_credited");
    // original invoice snapshot untouched
    expect(r.pos.invoices[0].snapshot.totalPaise).toBe(42000);
    r = refund(r.pos, r.ledger, accId, s.order.id, [{ productId: "p1", quantity: 2 }], "r2");
    expect(r.refund.totalPaise).toBe(21000);
    expect(r.refund.remainingAfterPaise).toBe(10500);
    expect(r.creditNote.creditNoteNumber).toBe("CN-000002");
    r = refund(r.pos, r.ledger, accId, s.order.id, [{ productId: "p1", quantity: 1 }], "r3");
    expect(r.refund.totalPaise).toBe(10500);
    expect(r.refund.remainingAfterPaise).toBe(0);
    expect(r.pos.orders[0].status).toBe("refunded");
    expect(r.pos.invoices[0].status).toBe("credited");
    expect(accountBalance(r.ledger, accId)).toBe(0);
    expect(() => refund(r.pos, r.ledger, accId, s.order.id,
      [{ productId: "p1", quantity: 1 }], "r4")).toThrow(/already refunded/);
  });
});

describe("Directive 006 Test B: ₹500 − ₹50 discount + 5% tax = ₹472.50", () => {
  it("combined partial refunds equal exactly ₹472.50", () => {
    const { pos, ledger, accId } = fixture([prod("p1", 12500)]);
    const s = sell(pos, ledger, accId, [{ productId: "p1", quantity: 4 }], 5000);
    expect(s.order.subtotalPaise).toBe(50000);
    expect(s.order.discountPaise).toBe(5000);
    expect(s.order.taxPaise).toBe(2250);
    expect(s.order.totalPaise).toBe(47250);
    let r = refund(s.pos, s.ledger, accId, s.order.id, [{ productId: "p1", quantity: 1 }], "b1");
    const first = r.refund;
    expect(first.subtotalPaise).toBe(12500);
    expect(first.discountPaise).toBe(1250);
    expect(first.taxPaise).toBe(563); // 2250/4 = 562.5 → round half-up cumulative
    expect(first.totalPaise).toBe(12500 - 1250 + 563);
    r = refund(r.pos, r.ledger, accId, s.order.id, [{ productId: "p1", quantity: 3 }], "b2");
    expect(first.totalPaise + r.refund.totalPaise).toBe(47250);
    expect(first.discountPaise + r.refund.discountPaise).toBe(5000);
    expect(first.taxPaise + r.refund.taxPaise).toBe(2250);
    expect(accountBalance(r.ledger, accId)).toBe(0);
  });
});

describe("Directive 006 Tests D/E: idempotency", () => {
  it("exact replay returns existing refund, no extra posting; different payload rejected", () => {
    const { pos, ledger, accId } = fixture([prod("p1", 10000, 500, 10)]);
    const s = sell(pos, ledger, accId, [{ productId: "p1", quantity: 2 }]);
    const r1 = refund(s.pos, s.ledger, accId, s.order.id,
      [{ productId: "p1", quantity: 1, restockQuantity: 1, condition: "resellable" }], "dup");
    expect(r1.pos.products[0].stockQty).toBe(9); // 10−2 sold +1 restocked
    const bal = accountBalance(r1.ledger, accId);
    const auditCount = r1.ledger.audit.length;
    const r2 = refund(r1.pos, r1.ledger, accId, s.order.id,
      [{ productId: "p1", quantity: 1, restockQuantity: 1, condition: "resellable" }], "dup");
    expect(r2.duplicate).toBe(true);
    expect(r2.refund.id).toBe(r1.refund.id);
    expect(r2.pos.products[0].stockQty).toBe(9);
    expect(accountBalance(r2.ledger, accId)).toBe(bal);
    expect(r2.ledger.audit.length).toBe(auditCount);
    expect(r2.pos.refunds).toHaveLength(1);
    expect(() => refund(r1.pos, r1.ledger, accId, s.order.id,
      [{ productId: "p1", quantity: 2 }], "dup")).toThrow(/different payload/);
  });
});

describe("Directive 006 inventory policy", () => {
  it("default no restock; consumed/damaged never restock; resellable restocks with movement record", () => {
    const { pos, ledger, accId } = fixture([prod("p1", 10000, 0, 10)]);
    const s = sell(pos, ledger, accId, [{ productId: "p1", quantity: 4 }]);
    expect(s.pos.products[0].stockQty).toBe(6);
    let r = refund(s.pos, s.ledger, accId, s.order.id, [{ productId: "p1", quantity: 1 }], "i1");
    expect(r.pos.products[0].stockQty).toBe(6); // default: no restock
    r = refund(r.pos, r.ledger, accId, s.order.id,
      [{ productId: "p1", quantity: 1, condition: "consumed" }], "i2");
    expect(r.pos.products[0].stockQty).toBe(6);
    expect(() => refund(r.pos, r.ledger, accId, s.order.id,
      [{ productId: "p1", quantity: 1, restockQuantity: 1, condition: "damaged" }], "i3"))
      .toThrow(/resellable/);
    r = refund(r.pos, r.ledger, accId, s.order.id,
      [{ productId: "p1", quantity: 2, restockQuantity: 1, condition: "resellable" }], "i4");
    expect(r.pos.products[0].stockQty).toBe(7);
    expect(r.refund.items[0].restockedQuantity).toBe(1);
    expect(r.refund.items[0].inventoryAdjustmentId).toBeTruthy();
    expect(r.pos.inventoryAdjustments).toHaveLength(1);
    expect(r.pos.inventoryAdjustments![0].deltaQty).toBe(1);
  });
  it("full refund also defaults to no restock; explicit restock restores", () => {
    const { pos, ledger, accId } = fixture([prod("p1", 10000, 0, 10)]);
    const s = sell(pos, ledger, accId, [{ productId: "p1", quantity: 2 }]);
    const r = refundOrder(s.pos, s.ledger, { orderId: s.order.id, reason: "x", actorId: "owner",
      role: "owner", businessDate: "2026-12-16", ledgerAccountId: accId });
    expect(r.pos.products[0].stockQty).toBe(8);
    const s2 = sell(pos, ledger, accId, [{ productId: "p1", quantity: 2 }], 0, "ck2");
    const r2 = refundOrder(s2.pos, s2.ledger, { orderId: s2.order.id, reason: "x", actorId: "owner",
      role: "owner", businessDate: "2026-12-16", ledgerAccountId: accId, restock: true });
    expect(r2.pos.products[0].stockQty).toBe(10);
  });
});

describe("Directive 006 mixed tax, multiple items, fractional paise", () => {
  it("multi-item mixed-rate partials reconcile to the paise", () => {
    // 3 × ₹33.33 @5% and 3 × ₹10.01 @12%, discount ₹7.77 (fractional allocation)
    const { pos, ledger, accId } = fixture([prod("a", 3333, 500), prod("b", 1001, 1200)]);
    const s = sell(pos, ledger, accId,
      [{ productId: "a", quantity: 3 }, { productId: "b", quantity: 3 }], 777);
    let r = refund(s.pos, s.ledger, accId, s.order.id,
      [{ productId: "a", quantity: 1 }, { productId: "b", quantity: 2 }], "m1");
    const firstTotal = r.refund.totalPaise;
    expect(firstTotal).toBeGreaterThan(0);
    expect(firstTotal).toBeLessThan(s.order.totalPaise);
    r = refund(r.pos, r.ledger, accId, s.order.id,
      [{ productId: "a", quantity: 2 }, { productId: "b", quantity: 1 }], "m2");
    expect(firstTotal + r.refund.totalPaise).toBe(s.order.totalPaise);
    expect(r.refund.remainingAfterPaise).toBe(0);
    expect(accountBalance(r.ledger, accId)).toBe(0);
    const taxRefunded = (r.pos.refunds ?? []).reduce((x, y) => x + y.taxPaise, 0);
    const discRefunded = (r.pos.refunds ?? []).reduce((x, y) => x + y.discountPaise, 0);
    expect(taxRefunded).toBe(s.order.taxPaise);
    expect(discRefunded).toBe(777);
  });
  it("one-paise line split across quantities never goes negative and sums exact", () => {
    const { pos, ledger, accId } = fixture([prod("p1", 1, 0, null)]);
    const s = sell(pos, ledger, accId, [{ productId: "p1", quantity: 3 }]);
    expect(s.order.totalPaise).toBe(3);
    let cur = { pos: s.pos, ledger: s.ledger };
    let sum = 0;
    for (let i = 0; i < 3; i++) {
      const r = refund(cur.pos, cur.ledger, accId, s.order.id, [{ productId: "p1", quantity: 1 }], `f${i}`);
      expect(r.refund.totalPaise).toBe(1);
      sum += r.refund.totalPaise; cur = r;
    }
    expect(sum).toBe(3);
  });
  it("over-quantity, zero quantity, foreign item, cashier, missing reason rejected", () => {
    const { pos, ledger, accId } = fixture([prod("p1", 10000), prod("p2", 10000)]);
    const s = sell(pos, ledger, accId, [{ productId: "p1", quantity: 2 }]);
    expect(() => refund(s.pos, s.ledger, accId, s.order.id, [{ productId: "p1", quantity: 3 }], "x1"))
      .toThrow(/only 2 refundable/);
    expect(() => refund(s.pos, s.ledger, accId, s.order.id, [{ productId: "p1", quantity: 0 }], "x2"))
      .toThrow(/positive integer/);
    expect(() => refund(s.pos, s.ledger, accId, s.order.id, [{ productId: "p2", quantity: 1 }], "x3"))
      .toThrow(/does not belong/);
    expect(() => refund(s.pos, s.ledger, accId, s.order.id, [{ productId: "p1", quantity: 1 }], "x4",
      { role: "cashier" })).toThrow(/Cashiers cannot refund/);
    expect(() => refund(s.pos, s.ledger, accId, s.order.id, [{ productId: "p1", quantity: 1 }], "x5",
      { reason: "  " })).toThrow(/reason is required/);
    // duplicate selections aggregate before cap check
    expect(() => refund(s.pos, s.ledger, accId, s.order.id,
      [{ productId: "p1", quantity: 2 }, { productId: "p1", quantity: 1 }], "x6"))
      .toThrow(/only 2 refundable/);
  });
});

describe("Directive 006 reporting & One consolidation", () => {
  it("daily/monthly/tax reports: gross on sale date, refunds negative on refund date", () => {
    const { pos, ledger, accId } = fixture([prod("p1", 10000)]);
    const s = sell(pos, ledger, accId, [{ productId: "p1", quantity: 4 }], 0, "ck1", "2026-12-15");
    const r = refund(s.pos, s.ledger, accId, s.order.id, [{ productId: "p1", quantity: 1 }], "rep1");
    const saleDay = dailySales(r.pos, WS, "2026-12-15");
    expect(saleDay.grossPaise).toBe(42000); expect(saleDay.refundsPaise).toBe(0);
    expect(saleDay.netPaise).toBe(42000); expect(saleDay.taxPaise).toBe(2000);
    const refundDay = dailySales(r.pos, WS, "2026-12-16");
    expect(refundDay.grossPaise).toBe(0); expect(refundDay.refundsPaise).toBe(10500);
    expect(refundDay.netPaise).toBe(-10500); expect(refundDay.taxPaise).toBe(-500);
    expect(refundDay.byMethod.cash).toBe(-10500);
    const month = posSalesReport(r.pos, WS, "2026-12-01", "2026-12-31");
    expect(month.netPaise).toBe(31500); expect(month.refundCount).toBe(1);
    const tax = posTaxSummary(r.pos, WS, "2026-12-01", "2026-12-31");
    expect(tax).toEqual([{ taxBps: 500, grossTaxPaise: 2000, refundTaxPaise: 500, netTaxPaise: 1500 }]);
    // Orbis One monthly flows: sale 42000 − refund 10500 counted once
    expect(monthlyFlows(r.ledger, WS, "2026-12").incomePaise).toBe(31500);
    // remaining helper for UI
    const rem = remainingRefundable(r.pos, r.pos.orders[0]);
    expect(rem.remainingPaise).toBe(31500);
    expect(rem.perItem[0].remainingQuantity).toBe(3);
  });
  it("archived workspace rejects refunds", () => {
    const { pos, ledger, accId } = fixture([prod("p1", 10000)]);
    const s = sell(pos, ledger, accId, [{ productId: "p1", quantity: 1 }]);
    const archived: LedgerState = JSON.parse(JSON.stringify(s.ledger));
    archived.workspaces = [{ id: WS, type: "business", name: "Biz", timezone: "Asia/Kolkata",
      archivedAt: "2026-12-16T00:00:00Z" }];
    expect(() => refund(s.pos, archived, accId, s.order.id, [{ productId: "p1", quantity: 1 }], "arc1"))
      .toThrow(/archived/);
  });
  it("computePartialRefund preview matches posted refund", () => {
    const { pos, ledger, accId } = fixture([prod("p1", 3333, 500)]);
    const s = sell(pos, ledger, accId, [{ productId: "p1", quantity: 3 }], 100);
    const calc = computePartialRefund(s.order, [], [{ productId: "p1", quantity: 1 }]);
    const r = refund(s.pos, s.ledger, accId, s.order.id, [{ productId: "p1", quantity: 1 }], "pv1");
    expect(r.refund.totalPaise).toBe(calc.totalPaise);
    expect(r.refund.taxPaise).toBe(calc.taxPaise);
    expect(r.refund.discountPaise).toBe(calc.discountPaise);
  });
});

describe("E2E fix: refund report count/list match incl. legacy refunds", () => {
  it("legacy full refund + partial refund: entries = count, sum = refundsPaise", () => {
    const { pos, ledger, accId } = fixture([prod("p1", 10000)]);
    const s1 = sell(pos, ledger, accId, [{ productId: "p1", quantity: 1 }], 0, "ck-legacy");
    const s2 = sell(s1.pos, s1.ledger, accId, [{ productId: "p1", quantity: 2 }], 0, "ck-partial");
    // Simulate pre-Directive-006 full refund: order row only, no refund record.
    const legacyPos: PosState = JSON.parse(JSON.stringify(s2.pos));
    const legacyOrder = legacyPos.orders.find((o) => o.id === s1.order.id)!;
    legacyOrder.status = "refunded"; legacyOrder.refundedPaise = legacyOrder.totalPaise;
    legacyOrder.refundBusinessDate = "2026-12-16"; legacyOrder.refundReason = "Legacy return";
    const r = refund(legacyPos, s2.ledger, accId, s2.order.id,
      [{ productId: "p1", quantity: 1 }], "r-partial");
    const report = posSalesReport(r.pos, WS, "2026-12-01", "2026-12-31");
    const entries = refundReportEntries(r.pos, WS, "2026-12-01", "2026-12-31");
    expect(report.refundCount).toBe(2);
    expect(entries).toHaveLength(report.refundCount);
    expect(entries.reduce((sum, e) => sum + e.totalPaise, 0)).toBe(report.refundsPaise);
    expect(entries.filter((e) => e.legacy)).toHaveLength(1);
    expect(entries.find((e) => e.legacy)?.invoiceNumber).toBeTruthy();
    expect(entries.find((e) => !e.legacy)?.creditNoteNumber).toBeTruthy();
  });
});
