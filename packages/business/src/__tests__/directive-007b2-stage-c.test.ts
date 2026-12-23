import { describe, it, expect } from "vitest";
import {
  createSupplier, createInventoryItem, postOpeningStock, postGoodsReceipt,
  postSupplierPayment, createRecipeDraft, activateRecipe, checkout, refundPartial,
  postWastage, startStockCount, recordStockCountObservation, approveStockCount,
  profitabilityReport, profitabilityCsv, inventoryAnalytics, managementPnl,
  supplierAgeingCsv, periodRange, createPurchaseOrder, setPurchaseOrderStatus,
  type PosState, type PosProduct,
} from "../index";
import { emptyLedger, seedCategories, createAccountWithOpening, postTransaction, dateInTimezone } from "@orbis/personal";

const WS = "ws_biz";
function base() {
  let ledger = seedCategories(emptyLedger(), WS);
  ledger.workspaces = [{ id: WS, type: "business", name: "Biz", timezone: "Asia/Kolkata", archivedAt: null }];
  const acc = createAccountWithOpening(ledger, { workspaceId: WS, name: "Bank", type: "bank",
    openingPaise: 10000000, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "open" });
  ledger = acc.state;
  let pos: PosState = { profile: { workspaceId: WS, name: "Demo Cafe", address: "", phone: "", email: "",
      taxId: "", currency: "INR", timezone: "Asia/Kolkata", receiptFooter: "Thanks",
      invoicePrefix: "INV-", defaultTaxBps: 0 },
    categories: [{ id: "cat1", workspaceId: WS, name: "Coffee", archivedAt: null }],
    products: [], orders: [], payments: [], invoices: [], suppliers: [], held: [], nextInvoiceSeq: 1 };
  const sup = createSupplier(pos, ledger, { workspaceId: WS, name: "Supplier Co", actorId: "owner", role: "owner" });
  pos = sup.pos; ledger = sup.ledger;
  return { pos, ledger, accId: acc.account.id, supplierId: sup.supplier.id };
}
type Ctx = ReturnType<typeof base>;
function addItem(ctx: Ctx, name: string, kind: "ingredient" | "finished_good" | "packaging", baseUnit: "g" | "ml" | "pcs") {
  const r = createInventoryItem(ctx.pos, ctx.ledger, { workspaceId: WS, name, kind, baseUnit, actorId: "o", role: "owner" });
  ctx.pos = r.pos; ctx.ledger = r.ledger; return r.item.id;
}
function buy(ctx: Ctx, itemId: string, qtyMilli: number, unit: string, price: number, key: string, date = "2026-12-10") {
  const r = postGoodsReceipt(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
    receivedOn: date, directPurchaseReason: "fixture",
    lines: [{ itemId, purchaseQtyMilli: qtyMilli, purchaseUnit: unit, unitPricePaisePerPurchaseUnit: price }],
    actorId: "m", role: "manager", idempotencyKey: key });
  ctx.pos = r.pos; ctx.ledger = r.ledger; return r.receipt;
}
function addProduct(ctx: Ctx, p: Partial<PosProduct> & { id: string; name: string }) {
  const product: PosProduct = { workspaceId: WS, categoryId: "cat1", sku: p.id.toUpperCase(),
    pricePaise: 10000, taxBps: 0, stockQty: null, isAvailable: true, archivedAt: null, ...p };
  ctx.pos.products.push(product); return product;
}
function sell(ctx: Ctx, lines: { productId: string; quantity: number }[], key: string,
  opts: { discountPaise?: number; date?: string } = {}) {
  const r = checkout(ctx.pos, ctx.ledger, { workspaceId: WS, lines,
    discountPaise: opts.discountPaise ?? 0, orderType: "dine_in", paymentMethod: "cash",
    businessDate: opts.date ?? "2026-12-13", actorId: "c1", role: "manager",
    idempotencyKey: key, ledgerAccountId: ctx.accId });
  ctx.pos = r.pos; ctx.ledger = r.ledger; return r;
}
const report = (ctx: Ctx, from = "2026-12-01", to = "2026-12-31", role: "owner" | "manager" | "cashier" = "manager") =>
  profitabilityReport(ctx.pos, { workspaceId: WS, fromDate: from, toDate: to, role });

/** ₹1,500 revenue / ₹217.50 COGS fixture: 10 cappuccinos ₹150, milk 150ml@65/L + other ₹12. */
function cafe1500() {
  const ctx = base();
  const milk = addItem(ctx, "Milk", "ingredient", "ml");
  const other = addItem(ctx, "Other", "ingredient", "g");
  buy(ctx, milk, 20000, "l", 6500, "buy-milk"); // 20L ₹1,300
  buy(ctx, other, 10000, "kg", 12000, "buy-other"); // 10kg, ₹12 per 100g... price per kg ₹120 => 100g=₹12
  addProduct(ctx, { id: "cap", name: "Cappuccino", pricePaise: 15000 });
  const d = createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, productId: "cap",
    lines: [{ itemId: milk, qtyMilli: 150000 }, { itemId: other, qtyMilli: 100000 }],
    actorId: "m", role: "manager" });
  ctx.pos = d.pos; ctx.ledger = d.ledger;
  const a = activateRecipe(ctx.pos, ctx.ledger, { workspaceId: WS, recipeId: d.recipe.id, actorId: "m", role: "manager" });
  ctx.pos = a.pos; ctx.ledger = a.ledger;
  return { ctx, milk, other };
}

describe("007B.2 Stage C profitability", () => {
  it("fixture ₹1500/₹217.50, wastage separate, supplier payment not opex, One P&L", () => {
    const { ctx, milk } = cafe1500();
    sell(ctx, [{ productId: "cap", quantity: 10 }], "s1");
    const r = report(ctx);
    expect(r.total).toMatchObject({ totalNetRevenuePaise: 150000, fullyCostedNetRevenuePaise: 150000,
      knownCogsPaise: 21750, fullyCostedGrossProfitPaise: 128250, fullyCostedGrossMarginBps: 8550,
      completeness: "complete", revenueWeightedCoverageBps: 10000, saleLineCoverageBps: 10000 });
    const w = postWastage(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk, qtyMilli: 500000,
      kind: "spoilage", businessDate: "2026-12-14", reason: "spoiled", actorId: "m", role: "manager", idempotencyKey: "w1" });
    ctx.pos = w.pos; ctx.ledger = w.ledger;
    expect(w.costPaise).toBe(3250);
    const pay = postSupplierPayment(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
      paidOn: "2026-12-15", amountPaise: 130000, method: "bank", accountId: ctx.accId,
      actorId: "o", role: "owner", idempotencyKey: "pay1" });
    ctx.pos = pay.pos; ctx.ledger = pay.ledger;
    const pnl = managementPnl(ctx.pos, ctx.ledger, { businessWorkspaceId: WS,
      fromDate: "2026-12-01", toDate: "2026-12-31", role: "owner" });
    expect(pnl).toMatchObject({ netRevenuePaise: 150000, knownCogsPaise: 21750,
      grossProfitFullyCostedPaise: 128250, wastageKnownCostPaise: 3250, operatingExpensesPaise: 0 });
    expect(pnl.cashFlow.supplierPaymentsPaise).toBe(130000);
    expect(pnl.netOperatingProfitFullyCostedBasisPaise).toBe(128250 - 3250);
    expect(() => managementPnl(ctx.pos, ctx.ledger, { businessWorkspaceId: WS,
      fromDate: "2026-12-01", toDate: "2026-12-31", role: "manager" })).toThrow(/owner only/);
    expect(() => report(ctx, "2026-12-01", "2026-12-31", "cashier")).toThrow(/Cashiers/);
  });

  it("mixed fully/uncosted: profit only on fully-costed population", () => {
    const { ctx } = cafe1500();
    addProduct(ctx, { id: "mystery", name: "Mystery", pricePaise: 10000, costingMode: "untracked" });
    sell(ctx, [{ productId: "cap", quantity: 10 }, { productId: "mystery", quantity: 5 }], "s-mix");
    const r = report(ctx);
    expect(r.total.totalNetRevenuePaise).toBe(200000);
    expect(r.total.fullyCostedNetRevenuePaise).toBe(150000);
    expect(r.total.uncostedNetRevenuePaise).toBe(50000);
    expect(r.total.fullyCostedGrossProfitPaise).toBe(128250); // NOT 200000-21750
    expect(r.total.completeness).toBe("incomplete");
    expect(r.total.revenueWeightedCoverageBps).toBe(7500);
    expect(r.total.saleLineCoverageBps).toBe(5000);
    expect(r.warnings.join(" ")).toMatch(/Incomplete cost coverage/);
    const csv = profitabilityCsv(r, "manager");
    expect(csv).toContain("Mystery");
    expect(csv).toContain("128250");
    expect(() => profitabilityCsv(r, "cashier")).toThrow(/Cashiers/);
  });

  it("partially uncosted recipe + free product", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    const o = postOpeningStock(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk, qtyMilli: 1000000,
      valuePaise: 0, businessDate: "2026-12-01", reason: "legacy", actorId: "o", role: "owner", idempotencyKey: "op" });
    ctx.pos = o.pos; ctx.ledger = o.ledger;
    buy(ctx, milk, 1000, "l", 6500, "buy1"); // pool dilutes, not cleared
    addProduct(ctx, { id: "cap", name: "Cap", pricePaise: 15000 });
    const d = createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, productId: "cap",
      lines: [{ itemId: milk, qtyMilli: 150000 }], actorId: "m", role: "manager" });
    ctx.pos = d.pos; ctx.ledger = d.ledger;
    const a = activateRecipe(ctx.pos, ctx.ledger, { workspaceId: WS, recipeId: d.recipe.id, actorId: "m", role: "manager" });
    ctx.pos = a.pos; ctx.ledger = a.ledger;
    sell(ctx, [{ productId: "cap", quantity: 2 }], "s-part");
    sell(ctx, [{ productId: "cap", quantity: 1 }], "s-free", { discountPaise: 15000 });
    const r = report(ctx);
    expect(r.total.partiallyCostedNetRevenuePaise).toBe(30000);
    expect(r.total.fullyCostedNetRevenuePaise).toBe(0);
    expect(r.total.fullyCostedGrossMarginBps).toBeNull();
    expect(r.total.saleLines).toBe(2); // free line counted in line coverage
  });

  it("cross-period refund + refund-only period N/A margin", () => {
    const { ctx } = cafe1500();
    const sale = sell(ctx, [{ productId: "cap", quantity: 10 }], "s-x", { date: "2026-12-20" });
    const refund = refundPartial(ctx.pos, ctx.ledger, { orderId: sale.order.id,
      selections: [{ productId: "cap", quantity: 2 }], reason: "cold", actorId: "m", role: "manager",
      businessDate: "2027-01-05", ledgerAccountId: ctx.accId, idempotencyKey: "rf-x" });
    ctx.pos = refund.pos; ctx.ledger = refund.ledger;
    const dec = report(ctx, "2026-12-01", "2026-12-31");
    expect(dec.total.totalNetRevenuePaise).toBe(150000);
    const jan = report(ctx, "2027-01-01", "2027-01-31");
    expect(jan.total.totalNetRevenuePaise).toBe(-30000);
    expect(jan.total.fullyCostedGrossMarginBps).toBeNull();
    expect(jan.total.knownCogsPaise).toBe(0); // recipe COGS not reversed
  });

  it("historical COGS immutable after price change; turnover N/A uncosted", () => {
    const { ctx, milk } = cafe1500();
    sell(ctx, [{ productId: "cap", quantity: 10 }], "s-hist");
    buy(ctx, milk, 20000, "l", 20000, "buy-expensive");
    expect(report(ctx).total.knownCogsPaise).toBe(21750);
    const an = inventoryAnalytics(ctx.pos, { workspaceId: WS, fromDate: "2026-12-01", toDate: "2026-12-31", role: "manager" });
    // Directive 008 ORB-024: no pre-period movement history => turnover
    // N/A (opening valuation unknown, not assumed zero).
    expect(an.turnover).toBeNull();
    expect(an.turnoverBasis).toMatch(/opening valuation unknown/);
    expect(an.valuation.totalKnownValuePaise).toBeGreaterThan(0);
  });

  it("period presets + timezone boundary", () => {
    expect(periodRange("monthly", "2026-12-19")).toEqual({ fromDate: "2026-12-01", toDate: "2026-12-31" });
    expect(periodRange("weekly", "2026-12-19")).toEqual({ fromDate: "2026-12-14", toDate: "2026-12-20" });
    expect(dateInTimezone("Asia/Kolkata", new Date("2026-12-18T19:00:00Z"))).toBe("2026-12-19");
    expect(dateInTimezone("UTC", new Date("2026-12-18T19:00:00Z"))).toBe("2026-12-18");
  });

  it("stock count observation: intervening reconciled, after-observation stale", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    buy(ctx, milk, 10000, "l", 6500, "buy-c");
    const started = startStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
      actorId: "m", role: "manager", idempotencyKey: "cnt1" });
    ctx.pos = started.pos; ctx.ledger = started.ledger;
    const w = postWastage(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk, qtyMilli: 1000000,
      kind: "spillage", businessDate: "2026-12-13", reason: "spill", actorId: "m", role: "manager", idempotencyKey: "w-c" });
    ctx.pos = w.pos; ctx.ledger = w.ledger; // on hand 9L
    const obs = recordStockCountObservation(ctx.pos, ctx.ledger, { workspaceId: WS,
      countId: started.session.id, countedMilli: 8500000, observedAt: new Date(Date.now() + 1000).toISOString(),
      actorId: "m", role: "manager" });
    ctx.pos = obs.pos; ctx.ledger = obs.ledger;
    const approved = approveStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, countId: started.session.id,
      countedMilli: 8500000, businessDate: "2026-12-14", reason: "count", actorId: "m", role: "manager",
      idempotencyKey: "cnt1-a" });
    expect(approved.varianceMilli).toBe(-500000); // vs 9L at observation, not 10L at start
    ctx.pos = approved.pos; ctx.ledger = approved.ledger;
    // Stale: movement after observation
    const s2 = startStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
      actorId: "m", role: "manager", idempotencyKey: "cnt2" });
    ctx.pos = s2.pos; ctx.ledger = s2.ledger;
    const o2 = recordStockCountObservation(ctx.pos, ctx.ledger, { workspaceId: WS, countId: s2.session.id,
      countedMilli: 8500000, observedAt: new Date(Date.now() - 60000).toISOString(), actorId: "m", role: "manager" });
    ctx.pos = o2.pos; ctx.ledger = o2.ledger;
    const w2 = postWastage(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk, qtyMilli: 100000,
      kind: "spillage", businessDate: "2026-12-14", reason: "spill2", actorId: "m", role: "manager", idempotencyKey: "w-c2" });
    ctx.pos = w2.pos; ctx.ledger = w2.ledger;
    expect(() => approveStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, countId: s2.session.id,
      countedMilli: 8500000, businessDate: "2026-12-14", reason: "count", actorId: "m", role: "manager",
      idempotencyKey: "cnt2-a" })).toThrow(/Stale stock count/);
  });

  it("multi-line PO partial receipts across lines + ageing CSV", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    const beans = addItem(ctx, "Beans", "ingredient", "g");
    const po = createPurchaseOrder(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
      orderedOn: "2026-12-10", send: true, actorId: "m", role: "manager", idempotencyKey: "po-ml",
      lines: [
        { itemId: milk, purchaseQtyMilli: 20000, purchaseUnit: "l", unitPricePaisePerPurchaseUnit: 6500 },
        { itemId: beans, purchaseQtyMilli: 2000, purchaseUnit: "kg", unitPricePaisePerPurchaseUnit: 80000 },
      ] });
    ctx.pos = po.pos; ctx.ledger = po.ledger;
    const order = po.order ?? ctx.pos.purchaseOrders![0];
    const receipt = postGoodsReceipt(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
      purchaseOrderId: order.id, receivedOn: "2026-12-11", actorId: "m", role: "manager", idempotencyKey: "gr-ml",
      lines: order.items.map(i => ({ itemId: i.itemId, poItemId: i.id,
        purchaseQtyMilli: i.purchaseQtyMilli / 2, purchaseUnit: i.purchaseUnit,
        unitPricePaisePerPurchaseUnit: i.unitPricePaisePerPurchaseUnit })) });
    ctx.pos = receipt.pos; ctx.ledger = receipt.ledger;
    const updated = ctx.pos.purchaseOrders!.find(o => o.id === order.id)!;
    expect(updated.status).toBe("partially_received");
    expect(updated.items.every(i => i.receivedQtyMilli === i.orderedQtyMilli / 2)).toBe(true);
    expect(receipt.receipt.totalPayablePaise).toBe(65000 + 80000);
    // Over-receipt blocked
    expect(() => postGoodsReceipt(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
      purchaseOrderId: order.id, receivedOn: "2026-12-12", actorId: "m", role: "manager", idempotencyKey: "gr-over",
      lines: [{ itemId: milk, poItemId: order.items[0].id, purchaseQtyMilli: 11000,
        purchaseUnit: "l", unitPricePaisePerPurchaseUnit: 6500 }] })).toThrow();
    const csv = supplierAgeingCsv(ctx.pos, { workspaceId: WS, asOf: "2027-02-01", role: "manager" });
    expect(csv).toContain("Supplier Co");
    expect(csv).toContain("145000");
    void setPurchaseOrderStatus;
  });

  it("owner transfer / opex separation in P&L", () => {
    const { ctx } = cafe1500();
    sell(ctx, [{ productId: "cap", quantity: 10 }], "s-pnl");
    const cat = ctx.ledger.categories.find(c => c.workspaceId === WS && c.kind === "expense")!;
    const rent = postTransaction(ctx.ledger, { workspaceId: WS, type: "expense",
      accountId: ctx.accId, categoryId: cat.id, amountPaise: 20000, occurredOn: "2026-12-15",
      description: "rent", actorId: "o", idempotencyKey: "rent1" });
    ctx.ledger = rent.state;
    // Directive 014C: management P&L is owner-only (was owner/admin).
    const pnl = managementPnl(ctx.pos, ctx.ledger, { businessWorkspaceId: WS,
      fromDate: "2026-12-01", toDate: "2026-12-31", role: "owner" });
    expect(pnl.operatingExpensesPaise).toBe(20000);
    expect(pnl.netOperatingProfitFullyCostedBasisPaise).toBe(128250 - 20000);
  });
});
