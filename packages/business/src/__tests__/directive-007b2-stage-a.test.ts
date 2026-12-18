import { describe, it, expect } from "vitest";
import {
  createSupplier, createInventoryItem, addUnitConversion, convertToBaseMilli,
  postOpeningStock, adjustInventoryItem, postStockCount, consumeAtWac, wacCostPaise,
  createPurchaseOrder, setPurchaseOrderStatus, postGoodsReceipt, reverseGoodsReceipt,
  postSupplierReturn, postSupplierPayment, reverseSupplierPayment,
  supplierOutstandingPaise, supplierAgeing, receiptOpenPaise,
  inventoryValuation, lowStockReport, reconcileInventory,
  postInventoryValueAdjustment, consolidatedExternalFlows,
  type PosState,
} from "../index";
import {
  emptyLedger, seedCategories, createAccountWithOpening, accountBalance, monthlyFlows,
  categorySpending,
} from "@orbis/personal";

const WS = "ws_biz";
function fixture() {
  let ledger = seedCategories(emptyLedger(), WS);
  ledger.workspaces = [{ id: WS, type: "business", name: "Biz", timezone: "Asia/Kolkata", archivedAt: null }];
  const acc = createAccountWithOpening(ledger, { workspaceId: WS, name: "Bank", type: "bank",
    openingPaise: 1000000, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "open" });
  ledger = acc.state;
  let pos: PosState = {
    profile: { workspaceId: WS, name: "Demo Cafe", address: "", phone: "", email: "",
      taxId: "", currency: "INR", timezone: "Asia/Kolkata", receiptFooter: "Thanks",
      invoicePrefix: "INV-", defaultTaxBps: 500 },
    categories: [], products: [], orders: [], payments: [], invoices: [],
    suppliers: [], held: [], nextInvoiceSeq: 1,
  };
  const sup = createSupplier(pos, ledger, { workspaceId: WS, name: "Dairy Co", actorId: "owner", role: "owner" });
  pos = sup.pos; ledger = sup.ledger;
  pos.suppliers[0].paymentTermsDays = 15;
  const milk = createInventoryItem(pos, ledger, { workspaceId: WS, name: "Milk", kind: "ingredient",
    baseUnit: "ml", reorderLevelMilli: 2000000, parLevelMilli: 20000000, actorId: "owner", role: "manager" });
  pos = milk.pos; ledger = milk.ledger;
  return { pos, ledger, accId: acc.account.id, supplierId: sup.supplier.id, milkId: milk.item.id };
}
const L = (n: number) => n * 1000; // litres purchase-qty milli

describe("007B.2 Stage A fixtures", () => {
  it("Fixture 1 (Stage A legs): 20L @Rs65 receipt+pay, no expense, WAC consumption", () => {
    let { pos, ledger, accId, supplierId, milkId } = fixture();
    const r = postGoodsReceipt(pos, ledger, { workspaceId: WS, supplierId, receivedOn: "2026-12-10",
      supplierInvoiceRef: "BILL-1", directPurchaseReason: "market purchase",
      lines: [{ itemId: milkId, purchaseQtyMilli: L(20), purchaseUnit: "l", unitPricePaisePerPurchaseUnit: 6500 }],
      actorId: "mgr", role: "manager", idempotencyKey: "gr1" });
    pos = r.pos; ledger = r.ledger;
    expect(r.receipt.totalPayablePaise).toBe(130000);
    expect(pos.inventoryItems![0].onHandMilli).toBe(20000000);
    expect(pos.inventoryItems![0].valuePaise).toBe(130000);
    expect(supplierOutstandingPaise(pos, WS, supplierId)).toBe(130000);
    expect(r.receipt.dueOn).toBe("2026-12-25"); // terms snapshot 15d
    const pay = postSupplierPayment(pos, ledger, { workspaceId: WS, supplierId, paidOn: "2026-12-12",
      amountPaise: 130000, method: "bank", accountId: accId, actorId: "owner", role: "owner", idempotencyKey: "pay1" });
    pos = pay.pos; ledger = pay.ledger;
    expect(supplierOutstandingPaise(pos, WS, supplierId)).toBe(0);
    expect(accountBalance(ledger, accId)).toBe(1000000 - 130000);
    // External outflow exactly once; never an operating-expense category.
    expect(monthlyFlows(ledger, WS, "2026-12").expensePaise).toBe(130000);
    expect(categorySpending(ledger, WS, "2026-12")).toEqual([]);
    expect(ledger.transactions.filter((t) => t.type === "business_expense")).toEqual([]);
    // 10 cappuccinos milk leg: 1500ml at WAC = Rs97.50 (Stage B wires checkout).
    const c = consumeAtWac(pos, ledger, { workspaceId: WS, itemId: milkId, qtyMilli: 1500000,
      businessDate: "2026-12-13", reason: "fixture consumption", actorId: "mgr", role: "manager", idempotencyKey: "c1" });
    pos = c.pos; ledger = c.ledger;
    expect(c.costPaise).toBe(9750);
    const w = consumeAtWac(pos, ledger, { workspaceId: WS, itemId: milkId, qtyMilli: 500000,
      businessDate: "2026-12-13", reason: "wastage-equivalent WAC proof (Stage B records wastage)",
      actorId: "mgr", role: "manager", idempotencyKey: "c2" });
    pos = w.pos;
    expect(w.costPaise).toBe(3250);
    expect(pos.inventoryItems![0].onHandMilli).toBe(18000000);
    expect(pos.inventoryItems![0].valuePaise).toBe(117000);
    expect(reconcileInventory(pos, WS).balanced).toBe(true);
  });

  it("Fixture 2: weighted-average 60/70 -> 65, consume, +80 -> 68.75", () => {
    let { pos, ledger, supplierId, milkId } = fixture();
    const buy = (litres: number, price: number, key: string) => {
      const r = postGoodsReceipt(pos, ledger, { workspaceId: WS, supplierId, receivedOn: "2026-12-10",
        directPurchaseReason: "fixture", lines: [{ itemId: milkId, purchaseQtyMilli: L(litres),
          purchaseUnit: "l", unitPricePaisePerPurchaseUnit: price }],
        actorId: "mgr", role: "manager", idempotencyKey: key });
      pos = r.pos; ledger = r.ledger;
    };
    buy(10, 6000, "b1"); buy(10, 7000, "b2");
    expect(pos.inventoryItems![0].valuePaise).toBe(130000);
    expect(wacCostPaise(pos.inventoryItems![0], 1000000)).toBe(6500);
    const c = consumeAtWac(pos, ledger, { workspaceId: WS, itemId: milkId, qtyMilli: 5000000,
      businessDate: "2026-12-11", reason: "fixture", actorId: "mgr", role: "manager", idempotencyKey: "fc" });
    pos = c.pos; ledger = c.ledger;
    expect(pos.inventoryItems![0].onHandMilli).toBe(15000000);
    expect(pos.inventoryItems![0].valuePaise).toBe(97500);
    buy(5, 8000, "b3");
    expect(pos.inventoryItems![0].onHandMilli).toBe(20000000);
    expect(pos.inventoryItems![0].valuePaise).toBe(137500);
    expect(wacCostPaise(pos.inventoryItems![0], 1000000)).toBe(6875);
    expect(reconcileInventory(pos, WS).balanced).toBe(true);
  });

  it("final consumption removes residual value exactly; negative stock rejected", () => {
    let { pos, ledger, milkId } = fixture();
    const o = postOpeningStock(pos, ledger, { workspaceId: WS, itemId: milkId, qtyMilli: 3000,
      valuePaise: 100, businessDate: "2026-12-01", reason: "cutover count", actorId: "owner",
      role: "owner", idempotencyKey: "op1" });
    pos = o.pos; ledger = o.ledger;
    let total = 0;
    for (let i = 0; i < 3; i++) {
      const c = consumeAtWac(pos, ledger, { workspaceId: WS, itemId: milkId, qtyMilli: 1000,
        businessDate: "2026-12-02", reason: "x", actorId: "m", role: "manager", idempotencyKey: `fc${i}` });
      pos = c.pos; ledger = c.ledger; total += c.costPaise;
    }
    expect(total).toBe(100);
    expect(pos.inventoryItems![0]).toMatchObject({ onHandMilli: 0, valuePaise: 0 });
    expect(() => consumeAtWac(pos, ledger, { workspaceId: WS, itemId: milkId, qtyMilli: 1000,
      businessDate: "2026-12-02", reason: "x", actorId: "m", role: "manager", idempotencyKey: "fc9" }))
      .toThrow(/negative inventory|Insufficient/);
  });

  it("units: exact rational, dimension rejection, fractional pieces", () => {
    let { pos, ledger, milkId } = fixture();
    const milk = pos.inventoryItems![0];
    expect(convertToBaseMilli(milk, L(2), "l")).toBe(2000000);
    expect(() => convertToBaseMilli(milk, 1000, "kg")).toThrow(/incompatible/);
    expect(() => convertToBaseMilli(milk, 1000, "crate")).toThrow(/item-specific/);
    const cups = createInventoryItem(pos, ledger, { workspaceId: WS, name: "Cups", kind: "packaging",
      baseUnit: "pcs", actorId: "o", role: "owner",
      conversions: [{ unitLabel: "crate-24", dimension: "count", numerator: 24, denominator: 1 }] });
    pos = cups.pos; ledger = cups.ledger;
    expect(convertToBaseMilli(cups.item, 2000, "crate-24")).toBe(48000);
    expect(() => convertToBaseMilli(cups.item, 500, "pcs")).toThrow(/Fractional pieces/);
    expect(milkId).toBeTruthy();
  });

  it("PO lifecycle: commitment only, partial receipt, over-receipt blocked/override", () => {
    let { pos, ledger, supplierId, milkId } = fixture();
    const po = createPurchaseOrder(pos, ledger, { workspaceId: WS, supplierId, orderedOn: "2026-12-09",
      lines: [{ itemId: milkId, purchaseQtyMilli: L(100), purchaseUnit: "l", unitPricePaisePerPurchaseUnit: 6500 }],
      actorId: "mgr", role: "manager", idempotencyKey: "po1" });
    pos = po.pos; ledger = po.ledger;
    expect(po.order.poNumber).toBe("PO-000001");
    expect(supplierOutstandingPaise(pos, WS, supplierId)).toBe(0); // commitment, no payable
    expect(pos.inventoryItems![0].onHandMilli).toBe(0);
    // draft cannot receive
    expect(() => postGoodsReceipt(pos, ledger, { workspaceId: WS, supplierId, purchaseOrderId: po.order.id,
      receivedOn: "2026-12-10", lines: [{ itemId: milkId, purchaseQtyMilli: L(60), purchaseUnit: "l",
        unitPricePaisePerPurchaseUnit: 6500 }], actorId: "m", role: "manager", idempotencyKey: "gr-po0" }))
      .toThrow(/draft/);
    const sent = setPurchaseOrderStatus(pos, ledger, { workspaceId: WS, orderId: po.order.id,
      status: "sent", actorId: "mgr", role: "manager" });
    pos = sent.pos; ledger = sent.ledger;
    const r1 = postGoodsReceipt(pos, ledger, { workspaceId: WS, supplierId, purchaseOrderId: po.order.id,
      receivedOn: "2026-12-10", lines: [{ itemId: milkId, purchaseQtyMilli: L(60), purchaseUnit: "l",
        unitPricePaisePerPurchaseUnit: 6500 }], actorId: "m", role: "manager", idempotencyKey: "gr-po1" });
    pos = r1.pos; ledger = r1.ledger;
    expect(pos.purchaseOrders![0].status).toBe("partially_received");
    expect(() => postGoodsReceipt(pos, ledger, { workspaceId: WS, supplierId, purchaseOrderId: po.order.id,
      receivedOn: "2026-12-11", lines: [{ itemId: milkId, purchaseQtyMilli: L(50), purchaseUnit: "l",
        unitPricePaisePerPurchaseUnit: 6500 }], actorId: "m", role: "manager", idempotencyKey: "gr-po2" }))
      .toThrow(/Over-receipt/);
    const r2 = postGoodsReceipt(pos, ledger, { workspaceId: WS, supplierId, purchaseOrderId: po.order.id,
      receivedOn: "2026-12-11", overReceiptOverrideReason: "supplier sent extra, accepted",
      lines: [{ itemId: milkId, purchaseQtyMilli: L(50), purchaseUnit: "l", unitPricePaisePerPurchaseUnit: 6500 }],
      actorId: "m", role: "manager", idempotencyKey: "gr-po3" });
    pos = r2.pos;
    expect(pos.purchaseOrders![0].status).toBe("received");
    expect(pos.inventoryItems![0].onHandMilli).toBe(110000000);
  });

  it("discount+delivery allocation, tax treatment, free sample reason", () => {
    let { pos, ledger, supplierId, milkId } = fixture();
    const beans = createInventoryItem(pos, ledger, { workspaceId: WS, name: "Beans", kind: "ingredient",
      baseUnit: "g", actorId: "o", role: "owner" });
    pos = beans.pos; ledger = beans.ledger;
    const r = postGoodsReceipt(pos, ledger, { workspaceId: WS, supplierId, receivedOn: "2026-12-10",
      directPurchaseReason: "fixture", discountPaise: 1000, deliveryChargePaise: 501,
      lines: [
        { itemId: milkId, purchaseQtyMilli: L(10), purchaseUnit: "l", unitPricePaisePerPurchaseUnit: 6000, taxBps: 500 },
        { itemId: beans.item.id, purchaseQtyMilli: 5000, purchaseUnit: "kg", unitPricePaisePerPurchaseUnit: 40000, taxBps: 500 },
      ], actorId: "m", role: "manager", idempotencyKey: "gr-alloc" });
    pos = r.pos; ledger = r.ledger;
    // goods 60000+200000=260000; discount/delivery allocated exactly
    expect(r.receipt.items.reduce((s, i) => s + i.discountAllocatedPaise, 0)).toBe(1000);
    expect(r.receipt.items.reduce((s, i) => s + i.deliveryAllocatedPaise, 0)).toBe(501);
    expect(r.receipt.totalPayablePaise).toBe(260000 - 1000 + 501 + r.receipt.taxPaise);
    expect(pos.inventoryItems!.reduce((s, i) => s + i.valuePaise, 0)).toBe(r.receipt.totalPayablePaise);
    expect(() => postGoodsReceipt(pos, ledger, { workspaceId: WS, supplierId, receivedOn: "2026-12-10",
      lines: [{ itemId: milkId, purchaseQtyMilli: L(1), purchaseUnit: "l", unitPricePaisePerPurchaseUnit: 0 }],
      actorId: "m", role: "manager", idempotencyKey: "gr-free" })).toThrow(/reason/);
  });

  it("payments: FIFO, overpayment owner-advance gate, reversal, ageing", () => {
    let { pos, ledger, accId, supplierId, milkId } = fixture();
    const buy = (amt: number, date: string, key: string) => {
      const r = postGoodsReceipt(pos, ledger, { workspaceId: WS, supplierId, receivedOn: date,
        directPurchaseReason: "x", lines: [{ itemId: milkId, purchaseQtyMilli: L(10),
          purchaseUnit: "l", unitPricePaisePerPurchaseUnit: amt }],
        actorId: "m", role: "manager", idempotencyKey: key });
      pos = r.pos; ledger = r.ledger; return r.receipt;
    };
    const r1 = buy(6000, "2026-11-01", "a1"); // due 2026-11-16
    buy(7000, "2026-12-10", "a2");
    const pay = postSupplierPayment(pos, ledger, { workspaceId: WS, supplierId, paidOn: "2026-12-15",
      amountPaise: 60000, method: "upi", accountId: accId, actorId: "o", role: "owner", idempotencyKey: "p1" });
    pos = pay.pos; ledger = pay.ledger;
    expect(pay.payment.allocations).toEqual([{ receiptId: r1.id, amountPaise: 60000 }]);
    expect(receiptOpenPaise(pos, pos.goodsReceipts![0])).toBe(0);
    expect(() => postSupplierPayment(pos, ledger, { workspaceId: WS, supplierId, paidOn: "2026-12-15",
      amountPaise: 999999, method: "upi", accountId: accId, actorId: "m", role: "manager", idempotencyKey: "p2" }))
      .toThrow(/advance/);
    const adv = postSupplierPayment(pos, ledger, { workspaceId: WS, supplierId, paidOn: "2026-12-15",
      amountPaise: 80000, method: "upi", accountId: accId, advanceApprovedByOwner: true,
      actorId: "o", role: "owner", idempotencyKey: "p3" });
    pos = adv.pos; ledger = adv.ledger;
    expect(supplierOutstandingPaise(pos, WS, supplierId)).toBe(-10000);
    expect(supplierAgeing(pos, WS, supplierId, "2026-12-15").advancePaise).toBe(10000);
    const rev = reverseSupplierPayment(pos, ledger, { workspaceId: WS, paymentId: adv.payment.id,
      businessDate: "2026-12-16", reason: "wrong amount", actorId: "o", role: "owner", idempotencyKey: "pr1" });
    pos = rev.pos; ledger = rev.ledger;
    expect(supplierOutstandingPaise(pos, WS, supplierId)).toBe(70000);
    expect(() => reverseSupplierPayment(pos, ledger, { workspaceId: WS, paymentId: adv.payment.id,
      businessDate: "2026-12-16", reason: "again", actorId: "o", role: "owner", idempotencyKey: "pr2" }))
      .toThrow(/already reversed/);
    // One consolidated: supplier cash out counted once, owner transfers absent.
    const flows = consolidatedExternalFlows(ledger, WS, "ws_per", "2026-12");
    expect(flows.expensePaise).toBe(60000); // 60000 + 80000 - 80000 reversal
  });

  it("receipt reversal + supplier return at original cost; idempotency", () => {
    let { pos, ledger, supplierId, milkId } = fixture();
    const r = postGoodsReceipt(pos, ledger, { workspaceId: WS, supplierId, receivedOn: "2026-12-10",
      directPurchaseReason: "x", lines: [{ itemId: milkId, purchaseQtyMilli: L(10),
        purchaseUnit: "l", unitPricePaisePerPurchaseUnit: 6000 }],
      actorId: "m", role: "manager", idempotencyKey: "rr1" });
    pos = r.pos; ledger = r.ledger;
    const dup = postGoodsReceipt(pos, ledger, { workspaceId: WS, supplierId, receivedOn: "2026-12-10",
      directPurchaseReason: "x", lines: [{ itemId: milkId, purchaseQtyMilli: L(10),
        purchaseUnit: "l", unitPricePaisePerPurchaseUnit: 6000 }],
      actorId: "m", role: "manager", idempotencyKey: "rr1" });
    expect(dup.duplicate).toBe(true);
    expect(dup.pos.inventoryItems![0].onHandMilli).toBe(10000000);
    const ret = postSupplierReturn(pos, ledger, { workspaceId: WS, supplierId, receiptId: r.receipt.id,
      itemId: milkId, qtyMilli: 2000000, returnedOn: "2026-12-11", reason: "damaged",
      actorId: "m", role: "manager", idempotencyKey: "sret1" });
    pos = ret.pos; ledger = ret.ledger;
    expect(ret.supplierReturn.valuePaise).toBe(12000);
    expect(supplierOutstandingPaise(pos, WS, supplierId)).toBe(48000);
    // Remaining stock 8L value 48000 < original 60000: reversal must reject, not go negative.
    expect(() => reverseGoodsReceipt(pos, ledger, { workspaceId: WS, receiptId: r.receipt.id,
      businessDate: "2026-12-12", reason: "wrong supplier", actorId: "m", role: "manager", idempotencyKey: "rrv1" }))
      .toThrow(/Negative inventory/);
  });

  it("adjustments, count variance, value adjustment, low stock, cashier denied", () => {
    let { pos, ledger, milkId } = fixture();
    const o = postOpeningStock(pos, ledger, { workspaceId: WS, itemId: milkId, qtyMilli: 1000000,
      valuePaise: 6500, businessDate: "2026-12-01", reason: "cutover", actorId: "o", role: "owner", idempotencyKey: "o1" });
    pos = o.pos; ledger = o.ledger;
    expect(lowStockReport(pos, WS, "manager")).toHaveLength(1);
    const cnt = postStockCount(pos, ledger, { workspaceId: WS, itemId: milkId, countedQtyMilli: 900000,
      businessDate: "2026-12-05", reason: "weekly count", actorId: "m", role: "manager", idempotencyKey: "cnt1" });
    pos = cnt.pos; ledger = cnt.ledger;
    expect(cnt.varianceQtyMilli).toBe(-100000);
    expect(pos.inventoryItems![0].valuePaise).toBe(5850);
    const va = postInventoryValueAdjustment(pos, ledger, { workspaceId: WS, itemId: milkId,
      deltaValuePaise: 150, businessDate: "2026-12-06", reason: "price variance",
      actorId: "m", role: "manager", idempotencyKey: "va1" });
    pos = va.pos; ledger = va.ledger;
    expect(inventoryValuation(pos, WS, "admin").totalValuePaise).toBe(6000);
    expect(() => inventoryValuation(pos, WS, "cashier")).toThrow(/Cashiers/);
    expect(() => adjustInventoryItem(pos, ledger, { workspaceId: WS, itemId: milkId, deltaQtyMilli: -1,
      businessDate: "2026-12-06", reason: "x", actorId: "c", role: "cashier", idempotencyKey: "adj-c" }))
      .toThrow(/Cashiers/);
    expect(reconcileInventory(pos, WS).balanced).toBe(true);
    expect(addUnitConversion).toBeTruthy();
  });
});
