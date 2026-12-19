/**
 * Directive 007B.2 Stage B closure — domain corrections:
 * (1) stock-count snapshot variance applied to current on-hand,
 * (2) uncosted pool (valued receipts never clear it; proportional
 *     depletion on out-movements; known COGS + coverage snapshots),
 * (3) recipe refund restock rejected (SQL parity), COGS preserved,
 * (4) active recipe archive guard, (5) unified wastage kinds.
 */
import { describe, it, expect } from "vitest";
import {
  createSupplier, createInventoryItem, postOpeningStock, adjustInventoryItem,
  postGoodsReceipt, reverseGoodsReceipt, postSupplierReturn,
  postInventoryValueAdjustment, consumeAtWac, postStockCount,
  startStockCount, approveStockCount, postWastage, wastageReport,
  reverseStockMovement, inventoryValuation, reconcileInventory,
  uncostedQtyMilliOf, WASTAGE_KINDS, type WastageKind,
  checkout, refundPartial, refundOrder,
  createRecipeDraft, activateRecipe, archiveRecipe, getActiveRecipe,
  theoreticalRecipeCost, estimatedRecipeMargin,
  type PosState, type PosProduct,
} from "../index";
import { emptyLedger, seedCategories, createAccountWithOpening } from "@orbis/personal";

const WS = "ws_biz";
function base() {
  let ledger = seedCategories(emptyLedger(), WS);
  ledger.workspaces = [{ id: WS, type: "business", name: "Biz", timezone: "Asia/Kolkata", archivedAt: null }];
  const acc = createAccountWithOpening(ledger, { workspaceId: WS, name: "Bank", type: "bank",
    openingPaise: 10000000, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "open" });
  ledger = acc.state;
  let pos: PosState = {
    profile: { workspaceId: WS, name: "Demo Cafe", address: "", phone: "", email: "",
      taxId: "", currency: "INR", timezone: "Asia/Kolkata", receiptFooter: "Thanks",
      invoicePrefix: "INV-", defaultTaxBps: 500 },
    categories: [], products: [], orders: [], payments: [], invoices: [],
    suppliers: [], held: [], nextInvoiceSeq: 1,
  };
  const sup = createSupplier(pos, ledger, { workspaceId: WS, name: "Supplier Co", actorId: "owner", role: "owner" });
  pos = sup.pos; ledger = sup.ledger;
  return { pos, ledger, accId: acc.account.id, supplierId: sup.supplier.id };
}
type Ctx = ReturnType<typeof base>;
function addItem(ctx: Ctx, name: string, kind: "ingredient" | "finished_good", baseUnit: "ml" | "pcs") {
  const r = createInventoryItem(ctx.pos, ctx.ledger,
    { workspaceId: WS, name, kind, baseUnit, actorId: "o", role: "owner" });
  ctx.pos = r.pos; ctx.ledger = r.ledger;
  return r.item.id;
}
function opening(ctx: Ctx, itemId: string, qtyMilli: number, valuePaise: number, key: string) {
  const r = postOpeningStock(ctx.pos, ctx.ledger, { workspaceId: WS, itemId, qtyMilli, valuePaise,
    businessDate: "2026-12-01", reason: "cutover", actorId: "o", role: "owner", idempotencyKey: key });
  ctx.pos = r.pos; ctx.ledger = r.ledger;
  return r.movement;
}
function buy(ctx: Ctx, itemId: string, purchaseQtyMilli: number, unit: string, price: number, key: string) {
  const r = postGoodsReceipt(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
    receivedOn: "2026-12-10", directPurchaseReason: "fixture",
    lines: [{ itemId, purchaseQtyMilli, purchaseUnit: unit, unitPricePaisePerPurchaseUnit: price }],
    actorId: "m", role: "manager", idempotencyKey: key });
  ctx.pos = r.pos; ctx.ledger = r.ledger;
  return r.receipt;
}
function addProduct(ctx: Ctx, p: Partial<PosProduct> & { id: string; name: string }) {
  const product: PosProduct = { workspaceId: WS, categoryId: null, sku: p.id.toUpperCase(),
    pricePaise: 1000, taxBps: 0, stockQty: null, isAvailable: true, archivedAt: null, ...p };
  ctx.pos.products.push(product);
  return product;
}
function sell(ctx: Ctx, lines: { productId: string; quantity: number }[], key: string) {
  const r = checkout(ctx.pos, ctx.ledger, { workspaceId: WS, lines, discountPaise: 0,
    orderType: "dine_in", paymentMethod: "cash", businessDate: "2026-12-13",
    actorId: "cashier1", role: "cashier", idempotencyKey: key, ledgerAccountId: ctx.accId });
  ctx.pos = r.pos; ctx.ledger = r.ledger;
  return r;
}
const item = (ctx: Ctx, id: string) => ctx.pos.inventoryItems!.find((i) => i.id === id)!;

describe("007B.2 Stage B closure", () => {
  it("(1) count: intervening receipt preserved; stale count rejected, session stays open", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    buy(ctx, milk, 10000, "l", 6500, "buy-1"); // 10L, 65000
    const started = startStockCount(ctx.pos, ctx.ledger,
      { workspaceId: WS, itemId: milk, actorId: "m", role: "manager" });
    ctx.pos = started.pos; ctx.ledger = started.ledger;
    buy(ctx, milk, 5000, "l", 6500, "buy-2"); // intervening receipt +5L
    const approved = approveStockCount(ctx.pos, ctx.ledger, { workspaceId: WS,
      countId: started.session.id, countedMilli: 9000000, businessDate: "2026-12-12",
      reason: "weekly", actorId: "m", role: "manager", idempotencyKey: "cnt-1" });
    ctx.pos = approved.pos; ctx.ledger = approved.ledger;
    // Variance vs snapshot: 9 - 10 = -1L, applied to current 15L => 14L.
    expect(approved.varianceMilli).toBe(-1000000);
    expect(approved.interveningDeltaMilli).toBe(5000000);
    expect(approved.session).toMatchObject({ resultingMilli: 14000000 });
    expect(item(ctx, milk)).toMatchObject({ onHandMilli: 14000000, valuePaise: 91000 });

    // Stale: counted 0 vs snapshot 14L, but 12L sold meanwhile (current 2L);
    // applying -14L would go negative.
    const s2 = startStockCount(ctx.pos, ctx.ledger,
      { workspaceId: WS, itemId: milk, actorId: "m", role: "manager" });
    ctx.pos = s2.pos; ctx.ledger = s2.ledger;
    const c = consumeAtWac(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
      qtyMilli: 12000000, businessDate: "2026-12-12", reason: "sold",
      actorId: "m", role: "manager", idempotencyKey: "c-stale" });
    ctx.pos = c.pos; ctx.ledger = c.ledger;
    expect(() => approveStockCount(ctx.pos, ctx.ledger, { workspaceId: WS,
      countId: s2.session.id, countedMilli: 0, businessDate: "2026-12-12",
      reason: "weekly", actorId: "m", role: "manager", idempotencyKey: "cnt-stale" }))
      .toThrow(/Stale stock count/);
    expect(ctx.pos.stockCounts!.find((x) => x.id === s2.session.id)!.status).toBe("open");
    expect(item(ctx, milk).onHandMilli).toBe(2000000); // untouched
    // Recount against the same snapshot succeeds.
    const recount = approveStockCount(ctx.pos, ctx.ledger, { workspaceId: WS,
      countId: s2.session.id, countedMilli: 13000000, businessDate: "2026-12-12",
      reason: "recount", actorId: "m", role: "manager", idempotencyKey: "cnt-recount" });
    ctx.pos = recount.pos; ctx.ledger = recount.ledger;
    expect(recount.varianceMilli).toBe(-1000000); // 13 - 14
    expect(recount.interveningDeltaMilli).toBe(-12000000);
    expect(item(ctx, milk).onHandMilli).toBe(1000000);
  });

  it("(1) one-shot postStockCount honours expectedMilliAtStart snapshot", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    buy(ctx, milk, 10000, "l", 6500, "buy-1");
    const c = consumeAtWac(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
      qtyMilli: 2000000, businessDate: "2026-12-11", reason: "sold",
      actorId: "m", role: "manager", idempotencyKey: "c-1" });
    ctx.pos = c.pos; ctx.ledger = c.ledger; // current 8L
    const r = postStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
      countedQtyMilli: 7000000, expectedMilliAtStart: 10000000,
      businessDate: "2026-12-12", reason: "count", actorId: "m", role: "manager",
      idempotencyKey: "cnt-oneshot" });
    ctx.pos = r.pos; ctx.ledger = r.ledger;
    expect(r.varianceQtyMilli).toBe(-3000000);
    expect(r.interveningDeltaMilli).toBe(-2000000);
    expect(item(ctx, milk).onHandMilli).toBe(5000000);
    expect(() => postStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
      countedQtyMilli: 0, expectedMilliAtStart: 10000000,
      businessDate: "2026-12-12", reason: "count", actorId: "m", role: "manager",
      idempotencyKey: "cnt-oneshot-stale" })).toThrow(/Stale stock count/);
    // Zero variance with intervening movement: no movement, current kept.
    const z = postStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
      countedQtyMilli: 10000000, expectedMilliAtStart: 10000000,
      businessDate: "2026-12-12", reason: "count", actorId: "m", role: "manager",
      idempotencyKey: "cnt-zero-var" });
    expect(z).toMatchObject({ movement: null, varianceQtyMilli: 0, interveningDeltaMilli: -5000000 });
    expect(item(ctx, milk).onHandMilli).toBe(5000000);
  });

  it("(2) uncosted pool: valued receipt does not clear; proportional depletion; zero-value in grows", () => {
    const ctx = base();
    const juice = addItem(ctx, "Juice", "finished_good", "pcs");
    const open = opening(ctx, juice, 10000, 0, "open-1"); // 10 @ unknown
    expect(open.uncostedQtyMilli).toBe(10000);
    expect(item(ctx, juice)).toMatchObject({ onHandMilli: 10000, valuePaise: 0,
      uncostedQtyMilli: 10000, uncosted: true });

    buy(ctx, juice, 10000, "pcs", 5000, "buy-1"); // 10 @ ₹50 valued
    expect(item(ctx, juice)).toMatchObject({ onHandMilli: 20000, valuePaise: 50000,
      uncostedQtyMilli: 10000, uncosted: true }); // pool NOT cleared
    const valuation = inventoryValuation(ctx.pos, WS, "manager");
    expect(valuation.rows[0]).toMatchObject({ knownValuePaise: 50000,
      uncostedQtyMilli: 10000, costedQtyMilli: 10000, costCoverageBps: 5000,
      avgKnownCostPaisePerCostedBaseUnit: 5000 });
    expect(valuation).toMatchObject({ totalKnownValuePaise: 50000, totalUncostedQtyMilli: 10000 });

    const c = consumeAtWac(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: juice,
      qtyMilli: 10000, businessDate: "2026-12-11", reason: "sold",
      actorId: "m", role: "manager", idempotencyKey: "c-1" });
    ctx.pos = c.pos; ctx.ledger = c.ledger;
    expect(c).toMatchObject({ knownCostPaise: 25000, uncostedQtyMilli: 5000 });
    expect(c.movement.uncostedQtyMilli).toBe(-5000);
    expect(item(ctx, juice)).toMatchObject({ onHandMilli: 10000, valuePaise: 25000,
      uncostedQtyMilli: 5000, uncosted: true });

    opening(ctx, juice, 10000, 0, "open-2"); // zero-value in grows pool
    expect(item(ctx, juice)).toMatchObject({ onHandMilli: 20000, valuePaise: 25000,
      uncostedQtyMilli: 15000 });

    // Value-only correction does not reclassify pool quantity.
    const va = postInventoryValueAdjustment(ctx.pos, ctx.ledger, { workspaceId: WS,
      itemId: juice, deltaValuePaise: 1000, businessDate: "2026-12-11",
      reason: "price variance", actorId: "m", role: "manager", idempotencyKey: "va-1" });
    ctx.pos = va.pos; ctx.ledger = va.ledger;
    expect(va.movement.uncostedQtyMilli).toBe(0);
    expect(item(ctx, juice).uncostedQtyMilli).toBe(15000);

    const all = consumeAtWac(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: juice,
      qtyMilli: 20000, businessDate: "2026-12-12", reason: "sold all",
      actorId: "m", role: "manager", idempotencyKey: "c-2" });
    ctx.pos = all.pos; ctx.ledger = all.ledger;
    expect(all).toMatchObject({ knownCostPaise: 26000, uncostedQtyMilli: 15000 });
    expect(item(ctx, juice)).toMatchObject({ onHandMilli: 0, valuePaise: 0,
      uncostedQtyMilli: 0, uncosted: false }); // flag = pool > 0
    expect(reconcileInventory(ctx.pos, WS).balanced).toBe(true);
  });

  it("(2) wastage depletes pool proportionally; reversal restores it exactly", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    opening(ctx, milk, 10000000, 0, "open-1"); // 10L uncosted
    buy(ctx, milk, 10000, "l", 6500, "buy-1"); // 10L valued, pool stays 10L
    const w = postWastage(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
      qtyMilli: 4000000, kind: "spoilage", businessDate: "2026-12-13",
      reason: "sour", actorId: "m", role: "manager", idempotencyKey: "w-1" });
    ctx.pos = w.pos; ctx.ledger = w.ledger;
    expect(w).toMatchObject({ knownCostPaise: 13000, uncostedQtyMilli: 2000000 });
    expect(item(ctx, milk).uncostedQtyMilli).toBe(8000000);
    const report = wastageReport(ctx.pos, WS, "2026-12-01", "2026-12-31");
    expect(report.rows[0]).toMatchObject({ knownCostPaise: 13000, uncostedQtyMilli: 2000000 });
    expect(report.totalUncostedQtyMilli).toBe(2000000);

    const rev = reverseStockMovement(ctx.pos, ctx.ledger, { workspaceId: WS,
      movementId: w.movement.id, businessDate: "2026-12-14", reason: "twice",
      actorId: "m", role: "manager", idempotencyKey: "wr-1" });
    ctx.pos = rev.pos; ctx.ledger = rev.ledger;
    expect(rev.movement.uncostedQtyMilli).toBe(2000000);
    expect(item(ctx, milk)).toMatchObject({ onHandMilli: 20000000,
      uncostedQtyMilli: 10000000 });
    expect(wastageReport(ctx.pos, WS, "2026-12-01", "2026-12-31").totalUncostedQtyMilli).toBe(0);
    expect(reconcileInventory(ctx.pos, WS).balanced).toBe(true);
  });

  it("(2) zero-value receipt pool removed by supplier return and receipt reversal", () => {
    const ctx = base();
    const cups = addItem(ctx, "Cups", "finished_good", "pcs");
    const free = buy(ctx, cups, 5000, "pcs", 0, "buy-free"); // 5 free samples
    expect(item(ctx, cups)).toMatchObject({ onHandMilli: 5000, valuePaise: 0,
      uncostedQtyMilli: 5000, uncosted: true });
    const ret = postSupplierReturn(ctx.pos, ctx.ledger, { workspaceId: WS,
      supplierId: ctx.supplierId, receiptId: free.id, itemId: cups, qtyMilli: 2000,
      returnedOn: "2026-12-11", reason: "wrong size", actorId: "m", role: "manager",
      idempotencyKey: "ret-1" });
    ctx.pos = ret.pos; ctx.ledger = ret.ledger;
    expect(ret.supplierReturn.inventoryValuePaise).toBe(0);
    expect(item(ctx, cups)).toMatchObject({ onHandMilli: 3000, uncostedQtyMilli: 3000 });

    const lids = addItem(ctx, "Lids", "finished_good", "pcs");
    const free2 = buy(ctx, lids, 4000, "pcs", 0, "buy-free-2");
    expect(item(ctx, lids).uncostedQtyMilli).toBe(4000);
    const rev = reverseGoodsReceipt(ctx.pos, ctx.ledger, { workspaceId: WS,
      receiptId: free2.id, businessDate: "2026-12-12", reason: "not ours",
      actorId: "m", role: "manager", idempotencyKey: "rv-1" });
    ctx.pos = rev.pos; ctx.ledger = rev.ledger;
    expect(item(ctx, lids)).toMatchObject({ onHandMilli: 0, uncostedQtyMilli: 0, uncosted: false });
    expect(reconcileInventory(ctx.pos, WS).balanced).toBe(true);
  });

  it("(2) checkout + refund snapshots: knownCogs, uncosted qty, coverage; pool restored cumulatively", () => {
    const ctx = base();
    const juiceItem = addItem(ctx, "Juice Bottle", "finished_good", "pcs");
    opening(ctx, juiceItem, 10000, 0, "open-1");
    buy(ctx, juiceItem, 10000, "pcs", 5000, "buy-1"); // pool 10 of 20
    addProduct(ctx, { id: "juice", name: "Juice", pricePaise: 8000,
      costingMode: "direct", inventoryItemId: juiceItem });
    const sale = sell(ctx, [{ productId: "juice", quantity: 4 }], "sale-1");
    const line = sale.order.items[0];
    expect(line).toMatchObject({ cogsPaise: 10000, knownCogsPaise: 10000,
      uncostedQtyMilli: 2000, costCoverageBps: 5000, uncosted: true });
    expect(line.consumptionLines![0]).toMatchObject({ knownCostPaise: 10000,
      uncostedQtyMilli: 2000, costCoverageBps: 5000 });
    expect(item(ctx, juiceItem)).toMatchObject({ onHandMilli: 16000, valuePaise: 40000,
      uncostedQtyMilli: 8000 });

    const refund = (restock: number, key: string) => {
      const r = refundPartial(ctx.pos, ctx.ledger, { orderId: sale.order.id,
        selections: [{ productId: "juice", quantity: 2, restockQuantity: restock,
          condition: "resellable" }],
        reason: "return", actorId: "m", role: "manager", businessDate: "2026-12-14",
        ledgerAccountId: ctx.accId, idempotencyKey: key });
      ctx.pos = r.pos; ctx.ledger = r.ledger;
      return r;
    };
    const r1 = refund(2, "ref-1");
    expect(r1.refund.items[0]).toMatchObject({ cogsRestoredPaise: 5000,
      uncostedRestoredQtyMilli: 1000 });
    expect(item(ctx, juiceItem)).toMatchObject({ onHandMilli: 18000, valuePaise: 45000,
      uncostedQtyMilli: 9000 });
    const r2 = refund(2, "ref-2");
    expect(r2.refund.items[0]).toMatchObject({ cogsRestoredPaise: 5000,
      uncostedRestoredQtyMilli: 1000 });
    // Fully restored to the pre-sale pool/value — cumulative exactness.
    expect(item(ctx, juiceItem)).toMatchObject({ onHandMilli: 20000, valuePaise: 50000,
      uncostedQtyMilli: 10000, uncosted: true });
    expect(reconcileInventory(ctx.pos, WS).balanced).toBe(true);
  });

  it("(2) recipe theoretical + checkout expose known cost and coverage; legacy/untracked", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    opening(ctx, milk, 10000000, 0, "open-1"); // 10L uncosted
    buy(ctx, milk, 10000, "l", 6500, "buy-1"); // 10L valued; pool 10L of 20L
    addProduct(ctx, { id: "latte", name: "Latte", pricePaise: 12000 });
    const draft = createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS,
      productId: "latte", lines: [{ itemId: milk, qtyMilli: 150000 }],
      actorId: "m", role: "manager" });
    ctx.pos = draft.pos; ctx.ledger = draft.ledger;
    const cost = theoreticalRecipeCost(ctx.pos, draft.recipe);
    expect(cost).toMatchObject({ knownCostPaise: 488, knownCostPerUnitPaise: 488,
      uncostedQtyMilli: 75000, costCoverageBps: 5000, uncosted: true });
    expect(cost.lines[0]).toMatchObject({ knownCostPaise: 488,
      uncostedQtyMilli: 75000, costCoverageBps: 5000 });
    expect(estimatedRecipeMargin(ctx.pos, draft.recipe, 12000))
      .toMatchObject({ knownCostPerUnitPaise: 488, uncostedQtyMilli: 75000, costCoverageBps: 5000 });
    const act = activateRecipe(ctx.pos, ctx.ledger,
      { workspaceId: WS, recipeId: draft.recipe.id, actorId: "m", role: "manager" });
    ctx.pos = act.pos; ctx.ledger = act.ledger;
    const sale = sell(ctx, [{ productId: "latte", quantity: 1 }], "sale-latte");
    expect(sale.order.items[0]).toMatchObject({ costingMode: "recipe",
      knownCogsPaise: 488, cogsPaise: 488, uncostedQtyMilli: 75000,
      costCoverageBps: 5000, uncosted: true });
    expect(item(ctx, milk).uncostedQtyMilli).toBe(10000000 - 75000);

    addProduct(ctx, { id: "legacy", name: "Legacy", stockQty: 5, pricePaise: 1000 });
    addProduct(ctx, { id: "service", name: "Service", stockQty: null, pricePaise: 1000 });
    const r = sell(ctx, [{ productId: "legacy", quantity: 2 },
      { productId: "service", quantity: 1 }], "sale-legacy");
    expect(r.order.items[0]).toMatchObject({ costingMode: "legacy", knownCogsPaise: 0,
      uncostedQtyMilli: 2000, costCoverageBps: 0, uncosted: true });
    expect(r.order.items[1]).toMatchObject({ costingMode: "untracked", knownCogsPaise: 0,
      uncostedQtyMilli: 0, costCoverageBps: null, uncosted: false });
  });

  it("(2) adjustment into zero stock at zero value joins pool; valued adjustment does not", () => {
    const ctx = base();
    const a = addItem(ctx, "A", "finished_good", "pcs");
    const adj = adjustInventoryItem(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: a,
      deltaQtyMilli: 3000, addedValuePaise: 0, businessDate: "2026-12-11",
      reason: "found, cost unknown", actorId: "m", role: "manager", idempotencyKey: "adj-a" });
    ctx.pos = adj.pos; ctx.ledger = adj.ledger;
    expect(item(ctx, a)).toMatchObject({ onHandMilli: 3000, uncostedQtyMilli: 3000, uncosted: true });
    const b = addItem(ctx, "B", "finished_good", "pcs");
    const adjB = adjustInventoryItem(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: b,
      deltaQtyMilli: 3000, addedValuePaise: 9000, businessDate: "2026-12-11",
      reason: "found, valued", actorId: "m", role: "manager", idempotencyKey: "adj-b" });
    ctx.pos = adjB.pos; ctx.ledger = adjB.ledger;
    expect(item(ctx, b)).toMatchObject({ onHandMilli: 3000, valuePaise: 9000,
      uncostedQtyMilli: 0, uncosted: false });
    // Legacy derivation: flagged item without a pool field reads as fully uncosted.
    expect(uncostedQtyMilliOf({ onHandMilli: 5000, valuePaise: 100, uncosted: true })).toBe(5000);
    expect(uncostedQtyMilliOf({ onHandMilli: 5000, valuePaise: 100 })).toBe(0);
  });

  it("(3) recipe refund: restock rejected incl. full-refund wrapper; COGS preserved", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    buy(ctx, milk, 10000, "l", 6500, "buy-1");
    addProduct(ctx, { id: "latte", name: "Latte", pricePaise: 12000 });
    const draft = createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS,
      productId: "latte", lines: [{ itemId: milk, qtyMilli: 150000 }],
      actorId: "m", role: "manager" });
    ctx.pos = draft.pos; ctx.ledger = draft.ledger;
    const act = activateRecipe(ctx.pos, ctx.ledger,
      { workspaceId: WS, recipeId: draft.recipe.id, actorId: "m", role: "manager" });
    ctx.pos = act.pos; ctx.ledger = act.ledger;
    const sale = sell(ctx, [{ productId: "latte", quantity: 2 }], "sale-1");
    const milkAfter = item(ctx, milk).onHandMilli;
    expect(() => refundOrder(ctx.pos, ctx.ledger, { orderId: sale.order.id,
      reason: "wrong", actorId: "m", role: "manager", businessDate: "2026-12-14",
      ledgerAccountId: ctx.accId, restock: true, idempotencyKey: "ref-restock" }))
      .toThrow(/cannot be restocked/);
    expect(ctx.pos.refunds ?? []).toHaveLength(0); // nothing posted
    const r = refundOrder(ctx.pos, ctx.ledger, { orderId: sale.order.id,
      reason: "wrong", actorId: "m", role: "manager", businessDate: "2026-12-14",
      ledgerAccountId: ctx.accId, restock: false, idempotencyKey: "ref-plain" });
    ctx.pos = r.pos; ctx.ledger = r.ledger;
    expect(r.refund.items[0]).toMatchObject({ restockedQuantity: 0, cogsRestoredPaise: 0 });
    expect(ctx.pos.orders[0].items[0].cogsPaise).toBe(1950); // 2 x 150ml @ ₹65/L
    expect(item(ctx, milk).onHandMilli).toBe(milkAfter);
    expect(ctx.pos.stockMovements!.filter((m) => m.type === "refund_restock")).toHaveLength(0);
  });

  it("(4) archive recipe: draft/superseded free; active guarded until product archived", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    buy(ctx, milk, 10000, "l", 6500, "buy-1");
    addProduct(ctx, { id: "latte", name: "Latte", pricePaise: 12000 });
    const mk = () => {
      const d = createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS,
        productId: "latte", lines: [{ itemId: milk, qtyMilli: 150000 }],
        actorId: "m", role: "manager" });
      ctx.pos = d.pos; ctx.ledger = d.ledger;
      return d.recipe.id;
    };
    const v1 = mk();
    let r = activateRecipe(ctx.pos, ctx.ledger,
      { workspaceId: WS, recipeId: v1, actorId: "m", role: "manager" });
    ctx.pos = r.pos; ctx.ledger = r.ledger;
    const vDraft = mk();
    const archDraft = archiveRecipe(ctx.pos, ctx.ledger,
      { workspaceId: WS, recipeId: vDraft, actorId: "m", role: "manager" });
    ctx.pos = archDraft.pos; ctx.ledger = archDraft.ledger;
    expect(archDraft.recipe.status).toBe("archived"); // draft: always allowed

    const v2 = mk();
    r = activateRecipe(ctx.pos, ctx.ledger,
      { workspaceId: WS, recipeId: v2, actorId: "m", role: "manager" });
    ctx.pos = r.pos; ctx.ledger = r.ledger; // v1 superseded
    const archSup = archiveRecipe(ctx.pos, ctx.ledger,
      { workspaceId: WS, recipeId: v1, actorId: "m", role: "manager" });
    ctx.pos = archSup.pos; ctx.ledger = archSup.ledger;
    expect(archSup.recipe.status).toBe("archived"); // superseded: always allowed

    expect(getActiveRecipe(ctx.pos, WS, "latte")!.id).toBe(v2);
    expect(() => archiveRecipe(ctx.pos, ctx.ledger,
      { workspaceId: WS, recipeId: v2, actorId: "m", role: "manager" }))
      .toThrow(/archive the product first/); // active + sellable recipe product
    ctx.pos.products.find((p) => p.id === "latte")!.archivedAt = new Date().toISOString();
    const archActive = archiveRecipe(ctx.pos, ctx.ledger,
      { workspaceId: WS, recipeId: v2, actorId: "m", role: "manager" });
    ctx.pos = archActive.pos; ctx.ledger = archActive.ledger;
    expect(archActive.recipe.status).toBe("archived");

    // Active recipe of a product no longer recipe-costed is archivable.
    addProduct(ctx, { id: "mocha", name: "Mocha", pricePaise: 12000 });
    const d = createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS,
      productId: "mocha", lines: [{ itemId: milk, qtyMilli: 100000 }],
      actorId: "m", role: "manager" });
    ctx.pos = d.pos; ctx.ledger = d.ledger;
    const a = activateRecipe(ctx.pos, ctx.ledger,
      { workspaceId: WS, recipeId: d.recipe.id, actorId: "m", role: "manager" });
    ctx.pos = a.pos; ctx.ledger = a.ledger;
    ctx.pos.products.find((p) => p.id === "mocha")!.costingMode = "untracked";
    const arch2 = archiveRecipe(ctx.pos, ctx.ledger,
      { workspaceId: WS, recipeId: d.recipe.id, actorId: "m", role: "manager" });
    expect(arch2.recipe.status).toBe("archived");
  });

  it("(5) wastage kinds are the unified superset", () => {
    expect(WASTAGE_KINDS).toEqual(["spoilage", "expired", "damaged", "preparation_loss",
      "spillage", "staff_meal", "comp", "other"]);
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    buy(ctx, milk, 10000, "l", 6500, "buy-1");
    for (const [i, kind] of WASTAGE_KINDS.entries()) {
      const w = postWastage(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
        qtyMilli: 100000, kind, businessDate: "2026-12-13", reason: kind,
        actorId: "m", role: "manager", idempotencyKey: `w-${i}` });
      ctx.pos = w.pos; ctx.ledger = w.ledger;
      expect(w.movement.sourceType).toBe(`wastage:${kind}`);
    }
    const report = wastageReport(ctx.pos, WS, "2026-12-01", "2026-12-31");
    expect(report.rows.map((r) => r.kind).sort()).toEqual([...WASTAGE_KINDS].sort());
    expect(() => postWastage(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
      qtyMilli: 1000, kind: "damage" as WastageKind, businessDate: "2026-12-13",
      reason: "old sql kind", actorId: "m", role: "manager", idempotencyKey: "w-bad" }))
      .toThrow(/Invalid wastage kind/);
  });
});
