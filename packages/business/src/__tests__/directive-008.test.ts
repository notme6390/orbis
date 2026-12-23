import { describe, it, expect } from "vitest";
import {
  createSupplier, createInventoryItem, postOpeningStock, postGoodsReceipt,
  postSupplierPayment, postSupplierReturn, supplierAgeing, createRecipeDraft,
  activateRecipe, checkout, refundPartial, profitabilityReport,
  inventoryAnalytics, managementPnl, supplierAgeingReport, supplierAgeingCsv,
  type PosState, type PosProduct,
} from "../index";
import { emptyLedger, seedCategories, createAccountWithOpening } from "@orbis/personal";

const WS = "ws_biz";
function base() {
  let ledger = seedCategories(emptyLedger(), WS);
  ledger.workspaces = [{ id: WS, type: "business", name: "Biz", timezone: "Asia/Kolkata", archivedAt: null }];
  const acc = createAccountWithOpening(ledger, { workspaceId: WS, name: "Bank", type: "bank",
    openingPaise: 10000000, openingOn: "2026-11-01", actorId: "owner", idempotencyKey: "open" });
  ledger = acc.state;
  let pos: PosState = { profile: { workspaceId: WS, name: "Demo Cafe", address: "", phone: "", email: "",
      taxId: "", currency: "INR", timezone: "Asia/Kolkata", receiptFooter: "Thanks",
      invoicePrefix: "INV-", defaultTaxBps: 0 },
    categories: [{ id: "cat1", workspaceId: WS, name: "Coffee", archivedAt: null },
      { id: "cat2", workspaceId: WS, name: "Retail", archivedAt: null }],
    products: [], orders: [], payments: [], invoices: [], suppliers: [], held: [], nextInvoiceSeq: 1 };
  const sup = createSupplier(pos, ledger, { workspaceId: WS, name: "Supplier Co", actorId: "owner", role: "owner" });
  pos = sup.pos; ledger = sup.ledger;
  return { pos, ledger, accId: acc.account.id, supplierId: sup.supplier.id };
}
type Ctx = ReturnType<typeof base>;
function addItem(ctx: Ctx, name: string, kind: "ingredient" | "finished_good", baseUnit: "ml" | "pcs") {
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
function sell(ctx: Ctx, lines: { productId: string; quantity: number }[], key: string, date = "2026-12-13") {
  const r = checkout(ctx.pos, ctx.ledger, { workspaceId: WS, lines, discountPaise: 0,
    orderType: "dine_in", paymentMethod: "cash", businessDate: date, actorId: "c1",
    role: "manager", idempotencyKey: key, ledgerAccountId: ctx.accId });
  ctx.pos = r.pos; ctx.ledger = r.ledger; return r;
}
const report = (ctx: Ctx, from = "2026-12-01", to = "2026-12-31") =>
  profitabilityReport(ctx.pos, { workspaceId: WS, fromDate: from, toDate: to, role: "manager" });

/** Direct-costed juice: buy 10 pcs @ ₹33.33, sell @ ₹80. */
function juiceCtx() {
  const ctx = base();
  const item = addItem(ctx, "Juice bottle", "finished_good", "pcs");
  buy(ctx, item, 10000, "pcs", 3333, "buy-juice", "2026-11-20");
  addProduct(ctx, { id: "juice", name: "Juice", pricePaise: 8000, categoryId: "cat2",
    costingMode: "direct", inventoryItemId: item });
  return { ctx, item };
}

describe("Directive 008 ORB-020..024", () => {
  it("ORB-020 domain parity: byProduct/byCategory sums equal total", () => {
    const { ctx } = juiceCtx();
    addProduct(ctx, { id: "mystery", name: "Mystery", pricePaise: 10000, costingMode: "untracked" });
    sell(ctx, [{ productId: "juice", quantity: 3 }, { productId: "mystery", quantity: 2 }], "s-parity");
    const r = report(ctx);
    const sum = (rows: typeof r.byProduct, k: "totalNetRevenuePaise" | "knownCogsPaise") =>
      rows.reduce((s, x) => s + x[k], 0);
    expect(sum(r.byProduct, "totalNetRevenuePaise")).toBe(r.total.totalNetRevenuePaise);
    expect(sum(r.byCategory, "totalNetRevenuePaise")).toBe(r.total.totalNetRevenuePaise);
    expect(sum(r.byProduct, "knownCogsPaise")).toBe(r.total.knownCogsPaise);
    expect(r.byCategory.map(c => c.name).sort()).toEqual(["Coffee", "Retail"]);
    expect(r.byProduct.find(p => p.key === "juice")).toMatchObject({
      categoryName: "Retail", knownCogsPaise: 9999, completeness: "complete" });
  });

  it("ORB-021 incomplete P&L net operating profit is N/A (null), complete is numeric", () => {
    const { ctx } = juiceCtx();
    addProduct(ctx, { id: "mystery", name: "Mystery", pricePaise: 10000, costingMode: "untracked" });
    sell(ctx, [{ productId: "juice", quantity: 1 }, { productId: "mystery", quantity: 1 }], "s-mix");
    const pnl = managementPnl(ctx.pos, ctx.ledger, { businessWorkspaceId: WS,
      fromDate: "2026-12-01", toDate: "2026-12-31", role: "owner" });
    expect(pnl.completeness).toBe("incomplete");
    expect(pnl.netOperatingProfitFullyCostedBasisPaise).toBeNull();
    expect(pnl.netOperatingProfitBasis).toMatch(/^N\/A: incomplete cost coverage/);
    expect(pnl.grossProfitFullyCostedPaise).toBe(8000 - 3333); // own population, labelled
    expect(pnl.warnings.join(" ")).toMatch(/Net operating profit N\/A/);

    const clean = juiceCtx();
    sell(clean.ctx, [{ productId: "juice", quantity: 1 }], "s-clean");
    // Directive 014C: management P&L is owner-only (was owner/admin).
    const pnl2 = managementPnl(clean.ctx.pos, clean.ctx.ledger, { businessWorkspaceId: WS,
      fromDate: "2026-12-01", toDate: "2026-12-31", role: "owner" });
    expect(pnl2.netOperatingProfitFullyCostedBasisPaise).toBe(8000 - 3333);
  });

  it("ORB-022 ageing separation: gross buckets, advance, linked return, CSV", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    const r1 = buy(ctx, milk, 10000, "l", 6500, "age-r1", "2026-11-01"); // payable 65000
    buy(ctx, milk, 10000, "l", 6500, "age-r2", "2026-12-10"); // payable 65000
    // Linked return of 2L against r1: returned 13000 separated from payments.
    const ret = postSupplierReturn(ctx.pos, ctx.ledger, { workspaceId: WS,
      supplierId: ctx.supplierId, receiptId: r1.id, itemId: milk, qtyMilli: 2000000,
      returnedOn: "2026-12-11", reason: "sour", actorId: "m", role: "manager", idempotencyKey: "age-ret" });
    ctx.pos = ret.pos; ctx.ledger = ret.ledger;
    // Payment 70000 FIFO: r1 open 52000 allocated, r2 allocated 18000.
    const pay = postSupplierPayment(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
      paidOn: "2026-12-12", amountPaise: 70000, method: "upi", accountId: ctx.accId,
      actorId: "o", role: "owner", idempotencyKey: "age-pay" });
    ctx.pos = pay.pos; ctx.ledger = pay.ledger;
    // Owner-approved advance 10000 while r2 still open 47000.
    const adv = postSupplierPayment(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
      paidOn: "2026-12-12", amountPaise: 57000, method: "upi", accountId: ctx.accId,
      advanceApprovedByOwner: true, actorId: "o", role: "owner", idempotencyKey: "age-adv" });
    ctx.pos = adv.pos; ctx.ledger = adv.ledger; // allocates 47000, unallocated 10000

    const ageing = supplierAgeing(ctx.pos, WS, ctx.supplierId, "2026-12-15");
    expect(ageing.grossOpenPaise).toBe(0);
    expect(ageing.unallocatedAdvancePaise).toBe(10000);
    expect(ageing.advancePaise).toBe(10000); // visible even though receipts settled
    expect(ageing.outstandingPaise).toBe(-10000);
    expect(ageing.netCreditPaise).toBe(10000);

    const rep = supplierAgeingReport(ctx.pos, { workspaceId: WS, asOf: "2026-12-15", role: "manager" });
    const rec1 = rep.rows[0].receipts.find(r => r.receiptId === r1.id)!;
    expect(rec1).toMatchObject({ totalPayablePaise: 65000, paymentAllocatedPaise: 52000,
      allocatedPaise: 52000, returnedPaise: 13000, outstandingPaise: 0, bucket: "settled" });
    expect(rep.totalGrossOpenPaise - rep.totalUnallocatedAdvancePaise
      - rep.totalUnlinkedReturnsPaise).toBe(rep.totalOutstandingPaise);
    const csv = supplierAgeingCsv(ctx.pos, { workspaceId: WS, asOf: "2026-12-15", role: "manager" });
    expect(csv).toContain("payment_allocated_paise,returned_paise");
    expect(csv).toContain("65000,52000,13000,0");
  });

  it("ORB-022 advance visible while net outstanding still positive", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    buy(ctx, milk, 10000, "l", 6500, "adv-r1", "2026-12-10"); // 65000 open
    // Explicit allocation-free advance is not possible via FIFO payment;
    // unlinked return creates credit while receipt remains open.
    const ret = postSupplierReturn(ctx.pos, ctx.ledger, { workspaceId: WS,
      supplierId: ctx.supplierId, receiptId: null, itemId: milk, qtyMilli: 1000000,
      returnedOn: "2026-12-11", reason: "damaged", actorId: "m", role: "manager", idempotencyKey: "adv-ret" });
    ctx.pos = ret.pos; ctx.ledger = ret.ledger;
    const ageing = supplierAgeing(ctx.pos, WS, ctx.supplierId, "2026-12-15");
    expect(ageing.grossOpenPaise).toBe(65000);
    expect(ageing.unlinkedReturnsPaise).toBe(6500);
    expect(ageing.advancePaise).toBe(6500);
    expect(ageing.outstandingPaise).toBe(58500);
    expect(ageing.currentPaise + ageing.days1To30Paise + ageing.days31To60Paise
      + ageing.over60Paise).toBe(ageing.grossOpenPaise);
  });

  it("ORB-023 refund COGS: cumulative-exact restock shares, non-restock none", () => {
    const { ctx, item } = juiceCtx();
    const sale = sell(ctx, [{ productId: "juice", quantity: 3 }], "s-refund");
    expect(sale.order.items[0].cogsPaise).toBe(9999);
    const refund = (restock: number, key: string, date = "2026-12-14") => {
      const r = refundPartial(ctx.pos, ctx.ledger, { orderId: sale.order.id,
        selections: [{ productId: "juice", quantity: 1, restockQuantity: restock,
          condition: restock > 0 ? "resellable" : "not_returned" }],
        reason: "return", actorId: "m", role: "manager", businessDate: date,
        ledgerAccountId: ctx.accId, idempotencyKey: key });
      ctx.pos = r.pos; ctx.ledger = r.ledger; return r;
    };
    const r1 = refund(1, "rf-1");
    const r2 = refund(0, "rf-2"); // refunded, not restocked: COGS preserved
    const r3 = refund(1, "rf-3", "2027-01-05"); // cross-period restock
    expect(r1.refund.items[0].cogsRestoredPaise).toBe(3333);
    expect(r2.refund.items[0].cogsRestoredPaise).toBe(0);
    expect(r2.refund.items[0].stockMovementId).toBeNull();
    expect(r3.refund.items[0].cogsRestoredPaise).toBe(3333);
    // Cumulative restored (6666) never exceeds original COGS (9999);
    // the non-restocked unit's 3333 stays in COGS.
    const dec = report(ctx);
    expect(dec.total).toMatchObject({ qtySold: 3, qtyRefunded: 2,
      totalNetRevenuePaise: 8000, knownCogsPaise: 9999 - 3333, cogsReversedPaise: 3333 });
    const jan = report(ctx, "2027-01-01", "2027-01-31");
    expect(jan.total).toMatchObject({ totalNetRevenuePaise: -8000,
      knownCogsPaise: -3333, cogsReversedPaise: 3333 });
    const inv = ctx.pos.inventoryItems!.find(i => i.id === item)!;
    expect(inv.onHandMilli).toBe(9000); // 10 - 3 sold + 2 restocked
    expect(ctx.pos.stockMovements!.filter(m => m.type === "refund_restock")).toHaveLength(2);
  });

  it("ORB-023 recipe refund never reverses COGS in profitability", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    buy(ctx, milk, 20000, "l", 6500, "buy-milk", "2026-11-20");
    addProduct(ctx, { id: "cap", name: "Cappuccino", pricePaise: 15000 });
    const d = createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, productId: "cap",
      lines: [{ itemId: milk, qtyMilli: 150000 }], actorId: "m", role: "manager" });
    ctx.pos = d.pos; ctx.ledger = d.ledger;
    const a = activateRecipe(ctx.pos, ctx.ledger, { workspaceId: WS, recipeId: d.recipe.id, actorId: "m", role: "manager" });
    ctx.pos = a.pos; ctx.ledger = a.ledger;
    const sale = sell(ctx, [{ productId: "cap", quantity: 2 }], "s-cap");
    const r = refundPartial(ctx.pos, ctx.ledger, { orderId: sale.order.id,
      selections: [{ productId: "cap", quantity: 1, restockQuantity: 0, condition: "consumed" }],
      reason: "cold", actorId: "m", role: "manager", businessDate: "2026-12-14",
      ledgerAccountId: ctx.accId, idempotencyKey: "rf-cap" });
    ctx.pos = r.pos; ctx.ledger = r.ledger;
    expect(r.refund.items[0].cogsRestoredPaise).toBe(0);
    expect(report(ctx).total.cogsReversedPaise).toBe(0);
    expect(report(ctx).total.knownCogsPaise).toBe(1950); // 2 x 150ml @ ₹65/L
  });

  it("ORB-024 turnover: known opening numeric; uncosted/negative-COGS N/A", () => {
    const { ctx } = juiceCtx(); // bought 2026-11-20: opening history exists
    sell(ctx, [{ productId: "juice", quantity: 5 }], "s-turn");
    const an = inventoryAnalytics(ctx.pos, { workspaceId: WS,
      fromDate: "2026-12-01", toDate: "2026-12-31", role: "manager" });
    // Opening 33330, closing 16665, avg 24997.5, COGS 16665 => 0.6667
    expect(an.openingKnownValuePaise).toBe(33330);
    expect(an.closingKnownValuePaise).toBe(16665);
    expect(an.turnover).toBe(0.6667);
    expect(an.turnoverBasis).toMatch(/not annualised, 31 days/);

    // Uncosted pool at period end => N/A even with opening history.
    const ctx2 = base();
    const milk = addItem(ctx2, "Milk", "ingredient", "ml");
    buy(ctx2, milk, 10000, "l", 6500, "t-buy", "2026-11-20");
    const opening = postOpeningStock(ctx2.pos, ctx2.ledger, { workspaceId: WS, itemId: milk,
      qtyMilli: 1000000, valuePaise: 0, businessDate: "2026-12-05", reason: "legacy",
      actorId: "o", role: "owner", idempotencyKey: "t-open" });
    ctx2.pos = opening.pos; ctx2.ledger = opening.ledger;
    const an2 = inventoryAnalytics(ctx2.pos, { workspaceId: WS,
      fromDate: "2026-12-01", toDate: "2026-12-31", role: "manager" });
    expect(an2.closingUncostedQtyMilli).toBeGreaterThan(0);
    expect(an2.turnover).toBeNull();
    expect(an2.turnoverBasis).toMatch(/uncosted/);

    // Refund-restock-only period: net COGS negative => N/A.
    const { ctx: ctx3 } = juiceCtx();
    const sale = sell(ctx3, [{ productId: "juice", quantity: 1 }], "s-neg", "2026-12-13");
    const r = refundPartial(ctx3.pos, ctx3.ledger, { orderId: sale.order.id,
      selections: [{ productId: "juice", quantity: 1, restockQuantity: 1, condition: "resellable" }],
      reason: "return", actorId: "m", role: "manager", businessDate: "2027-01-05",
      ledgerAccountId: ctx3.accId, idempotencyKey: "rf-neg" });
    ctx3.pos = r.pos; ctx3.ledger = r.ledger;
    const an3 = inventoryAnalytics(ctx3.pos, { workspaceId: WS,
      fromDate: "2027-01-01", toDate: "2027-01-31", role: "manager" });
    expect(an3.knownCogsPaise).toBe(-3333);
    expect(an3.turnover).toBeNull();
    expect(an3.turnoverBasis).toMatch(/negative/);
  });
});
