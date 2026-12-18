import { describe, it, expect } from "vitest";
import {
  createSupplier, createInventoryItem, postOpeningStock, adjustInventoryItem,
  postGoodsReceipt, reverseGoodsReceipt, postSupplierReturn, postSupplierPayment,
  supplierOutstandingPaise, reconcileInventory, consumeAtWac,
  checkout, refundPartial, reverseCreditNote,
  createRecipeDraft, updateRecipeDraft, activateRecipe, archiveRecipe,
  getActiveRecipe, theoreticalRecipeCost, estimatedRecipeMargin,
  postWastage, wastageReport, startStockCount, approveStockCount,
  reverseStockMovement, migrateProductStockToInventory,
  type PosState, type PosProduct,
} from "../index";
import {
  emptyLedger, seedCategories, createAccountWithOpening,
} from "@orbis/personal";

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
function addItem(ctx: Ctx, name: string, kind: "ingredient" | "finished_good" | "packaging", baseUnit: "g" | "ml" | "pcs") {
  const r = createInventoryItem(ctx.pos, ctx.ledger, { workspaceId: WS, name, kind, baseUnit, actorId: "o", role: "owner" });
  ctx.pos = r.pos; ctx.ledger = r.ledger;
  return r.item.id;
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
function sell(ctx: Ctx, lines: { productId: string; quantity: number }[], key: string,
  opts: { role?: "owner" | "manager" | "cashier"; discountPaise?: number; date?: string } = {}) {
  const r = checkout(ctx.pos, ctx.ledger, { workspaceId: WS, lines,
    discountPaise: opts.discountPaise ?? 0, orderType: "dine_in", paymentMethod: "cash",
    businessDate: opts.date ?? "2026-12-13", actorId: "cashier1", role: opts.role ?? "cashier",
    idempotencyKey: key, ledgerAccountId: ctx.accId });
  ctx.pos = r.pos; ctx.ledger = r.ledger;
  return r;
}
const item = (ctx: Ctx, id: string) => ctx.pos.inventoryItems!.find((i) => i.id === id)!;

/** Fixture A cafe: milk 20L@₹65, beans 2kg@₹800, sugar 1kg@₹60, cups 100@₹4. */
function cafe() {
  const ctx = base();
  const milk = addItem(ctx, "Milk", "ingredient", "ml");
  const beans = addItem(ctx, "Beans", "ingredient", "g");
  const sugar = addItem(ctx, "Sugar", "ingredient", "g");
  const cups = addItem(ctx, "Cups", "packaging", "pcs");
  buy(ctx, milk, 20000, "l", 6500, "buy-milk");
  buy(ctx, beans, 2000, "kg", 80000, "buy-beans");
  buy(ctx, sugar, 1000, "kg", 6000, "buy-sugar");
  buy(ctx, cups, 100000, "pcs", 400, "buy-cups");
  addProduct(ctx, { id: "cappuccino", name: "Cappuccino", pricePaise: 12000, taxBps: 500 });
  const draft = createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, productId: "cappuccino",
    lines: [
      { itemId: milk, qtyMilli: 150000 }, // 150 ml
      { itemId: beans, qtyMilli: 18000 }, // 18 g
      { itemId: sugar, qtyMilli: 5000 }, // 5 g
      { itemId: cups, qtyMilli: 1000 }, // 1 pc
    ], actorId: "m", role: "manager" });
  ctx.pos = draft.pos; ctx.ledger = draft.ledger;
  const active = activateRecipe(ctx.pos, ctx.ledger, { workspaceId: WS, recipeId: draft.recipe.id, actorId: "m", role: "manager" });
  ctx.pos = active.pos; ctx.ledger = active.ledger;
  return { ctx, milk, beans, sugar, cups, recipeId: draft.recipe.id };
}

describe("007B.2 Stage B", () => {
  it("Fixture A: cappuccino exact COGS, remaining stock, cashier checkout, replay", () => {
    const { ctx, milk, beans, sugar, cups, recipeId } = cafe();
    const recipe = getActiveRecipe(ctx.pos, WS, "cappuccino")!;
    expect(theoreticalRecipeCost(ctx.pos, recipe).costPaise).toBe(2845);
    expect(estimatedRecipeMargin(ctx.pos, recipe, 12000))
      .toMatchObject({ costPerUnitPaise: 2845, grossProfitPaise: 9155, marginBps: 7629 });

    const r = sell(ctx, [{ productId: "cappuccino", quantity: 10 }], "sale-a");
    const line = r.order.items[0];
    expect(line.taxablePaise).toBe(120000); // revenue excl. tax
    expect(line.cogsPaise).toBe(28450);
    expect((line.taxablePaise ?? 0) - (line.cogsPaise ?? 0)).toBe(91550); // gross
    expect(line).toMatchObject({ costingMode: "recipe", recipeId, recipeVersion: 1, uncosted: false });
    expect(line.consumptionLines).toHaveLength(4);
    expect(line.consumptionLines!.reduce((s, c) => s + c.costPaise, 0)).toBe(28450);
    expect(item(ctx, milk).onHandMilli).toBe(18500000); // 18,500 ml
    expect(item(ctx, beans).onHandMilli).toBe(1820000); // 1,820 g
    expect(item(ctx, sugar).onHandMilli).toBe(950000); // 950 g
    expect(item(ctx, cups).onHandMilli).toBe(90000); // 90 pcs
    const movements = ctx.pos.stockMovements!.filter((m) => m.type === "consumption");
    expect(movements).toHaveLength(4);
    expect(movements.every((m) => m.sourceType === "pos_order" && m.sourceId === r.order.id)).toBe(true);
    expect(reconcileInventory(ctx.pos, WS).balanced).toBe(true);

    const replay = sell(ctx, [{ productId: "cappuccino", quantity: 10 }], "sale-a");
    expect(replay.duplicate).toBe(true);
    expect(item(ctx, milk).onHandMilli).toBe(18500000); // no double consumption
    expect(ctx.pos.stockMovements!.filter((m) => m.type === "consumption")).toHaveLength(4);
  });

  it("Fixture B: shared-ingredient aggregate oversell rejects atomically", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    const o = postOpeningStock(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk, qtyMilli: 250000,
      valuePaise: 1625, businessDate: "2026-12-01", reason: "cutover", actorId: "o", role: "owner", idempotencyKey: "op" });
    ctx.pos = o.pos; ctx.ledger = o.ledger;
    for (const id of ["latte", "flatwhite"]) {
      addProduct(ctx, { id, name: id, pricePaise: 10000 });
      const d = createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, productId: id,
        lines: [{ itemId: milk, qtyMilli: 150000 }], actorId: "m", role: "manager" });
      ctx.pos = d.pos; ctx.ledger = d.ledger;
      const a = activateRecipe(ctx.pos, ctx.ledger, { workspaceId: WS, recipeId: d.recipe.id, actorId: "m", role: "manager" });
      ctx.pos = a.pos; ctx.ledger = a.ledger;
    }
    const before = { orders: ctx.pos.orders.length, invoices: ctx.pos.invoices.length,
      movements: ctx.pos.stockMovements!.length, txns: ctx.ledger.transactions.length };
    // Each alone fits (150ml), together 300ml > 250ml.
    expect(() => sell(ctx, [{ productId: "latte", quantity: 1 }, { productId: "flatwhite", quantity: 1 }], "sale-b"))
      .toThrow(/Insufficient stock for Milk/);
    expect(ctx.pos.orders).toHaveLength(before.orders);
    expect(ctx.pos.invoices).toHaveLength(before.invoices);
    expect(ctx.pos.stockMovements).toHaveLength(before.movements);
    expect(ctx.ledger.transactions).toHaveLength(before.txns);
    expect(item(ctx, milk).onHandMilli).toBe(250000);
    sell(ctx, [{ productId: "latte", quantity: 1 }], "sale-b2");
    expect(item(ctx, milk).onHandMilli).toBe(100000);
  });

  it("shared demand cost allocation is exact largest-remainder", () => {
    const ctx = base();
    const syrup = addItem(ctx, "Syrup", "ingredient", "ml");
    const o = postOpeningStock(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: syrup, qtyMilli: 3000,
      valuePaise: 100, businessDate: "2026-12-01", reason: "cutover", actorId: "o", role: "owner", idempotencyKey: "op" });
    ctx.pos = o.pos; ctx.ledger = o.ledger;
    for (const id of ["x", "y"]) {
      addProduct(ctx, { id, name: id.toUpperCase() });
      const d = createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, productId: id,
        lines: [{ itemId: syrup, qtyMilli: 1000 }], actorId: "m", role: "manager" });
      ctx.pos = d.pos; ctx.ledger = d.ledger;
      const a = activateRecipe(ctx.pos, ctx.ledger, { workspaceId: WS, recipeId: d.recipe.id, actorId: "m", role: "manager" });
      ctx.pos = a.pos; ctx.ledger = a.ledger;
    }
    const r = sell(ctx, [{ productId: "x", quantity: 1 }, { productId: "y", quantity: 1 }], "sale-alloc");
    // Aggregated 2000 milli at WAC = round(100*2/3) = 67 = 34 + 33.
    expect(r.order.items.map((i) => i.cogsPaise)).toEqual([34, 33]);
    expect(item(ctx, syrup)).toMatchObject({ onHandMilli: 1000, valuePaise: 33 });
  });

  it("Fixture D: recipe versioning keeps sold snapshot; active immutable", () => {
    const { ctx, milk } = cafe();
    const first = sell(ctx, [{ productId: "cappuccino", quantity: 1 }], "sale-d1");
    expect(first.order.items[0]).toMatchObject({ recipeVersion: 1, cogsPaise: 2845 });
    const v1 = getActiveRecipe(ctx.pos, WS, "cappuccino")!;
    expect(() => updateRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, recipeId: v1.id,
      lines: [{ itemId: milk, qtyMilli: 200000 }], actorId: "m", role: "manager" })).toThrow(/immutable/);
    const draft = createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, productId: "cappuccino",
      lines: v1.lines.map((l) => ({ itemId: l.itemId, qtyMilli: l.itemId === milk ? 200000 : l.qtyMilli })),
      actorId: "m", role: "manager" });
    ctx.pos = draft.pos; ctx.ledger = draft.ledger;
    expect(draft.recipe.version).toBe(2);
    const upd = updateRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, recipeId: draft.recipe.id,
      yieldQtyMilli: 1000, actorId: "m", role: "manager" });
    ctx.pos = upd.pos; ctx.ledger = upd.ledger;
    const act = activateRecipe(ctx.pos, ctx.ledger, { workspaceId: WS, recipeId: draft.recipe.id, actorId: "m", role: "manager" });
    ctx.pos = act.pos; ctx.ledger = act.ledger;
    expect(ctx.pos.recipes!.find((r) => r.id === v1.id)!.status).toBe("superseded");
    expect(() => activateRecipe(ctx.pos, ctx.ledger, { workspaceId: WS, recipeId: v1.id, actorId: "m", role: "manager" }))
      .toThrow(/Only a draft/);
    const second = sell(ctx, [{ productId: "cappuccino", quantity: 1 }], "sale-d2");
    expect(second.order.items[0]).toMatchObject({ recipeVersion: 2, cogsPaise: 3170 }); // milk 200ml = 1300
    expect(ctx.pos.orders[0].items[0]).toMatchObject({ recipeVersion: 1, cogsPaise: 2845 });
  });

  it("recipe validation, exact-yield division, no-active-recipe, theoretical extrapolation", () => {
    const { ctx, milk, sugar } = cafe();
    expect(() => createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, productId: "cappuccino",
      lines: [{ itemId: milk, qtyMilli: 1000 }, { itemId: milk, qtyMilli: 2000 }], actorId: "m", role: "manager" }))
      .toThrow(/Duplicate ingredient/);
    expect(() => createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, productId: "cappuccino",
      lines: [{ itemId: milk, qtyMilli: 0 }], actorId: "m", role: "manager" })).toThrow(/positive integer/);
    expect(() => createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, productId: "cappuccino",
      lines: [{ itemId: milk, qtyMilli: 1000 }], yieldQtyMilli: 0, actorId: "m", role: "manager" })).toThrow(/yield/);
    expect(() => createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, productId: "cappuccino",
      lines: [{ itemId: "missing", qtyMilli: 1000 }], actorId: "m", role: "manager" })).toThrow(/not found/);
    expect(() => createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, productId: "cappuccino",
      lines: [{ itemId: milk, qtyMilli: 1000 }], actorId: "c", role: "cashier" })).toThrow(/Cashiers/);
    item(ctx, sugar).archivedAt = new Date().toISOString();
    expect(() => createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, productId: "cappuccino",
      lines: [{ itemId: sugar, qtyMilli: 1000 }], actorId: "m", role: "manager" })).toThrow(/archived/);
    item(ctx, sugar).archivedAt = null;

    // Yield 3 units, 100ml per batch: selling 1 is inexact, selling 3 exact.
    addProduct(ctx, { id: "batch", name: "Batch Brew", pricePaise: 5000 });
    const d = createRecipeDraft(ctx.pos, ctx.ledger, { workspaceId: WS, productId: "batch",
      lines: [{ itemId: milk, qtyMilli: 100000 }], yieldQtyMilli: 3000, actorId: "m", role: "manager" });
    ctx.pos = d.pos; ctx.ledger = d.ledger;
    const a = activateRecipe(ctx.pos, ctx.ledger, { workspaceId: WS, recipeId: d.recipe.id, actorId: "m", role: "manager" });
    ctx.pos = a.pos; ctx.ledger = a.ledger;
    expect(() => sell(ctx, [{ productId: "batch", quantity: 1 }], "sale-y1")).toThrow(/does not divide exactly/);
    const milkBefore = item(ctx, milk).onHandMilli;
    sell(ctx, [{ productId: "batch", quantity: 3 }], "sale-y3");
    expect(item(ctx, milk).onHandMilli).toBe(milkBefore - 100000);

    addProduct(ctx, { id: "orphan", name: "Orphan", costingMode: "recipe" });
    expect(() => sell(ctx, [{ productId: "orphan", quantity: 1 }], "sale-orphan")).toThrow(/No active recipe/);
    // Stage B closure semantics: the ACTIVE recipe of a sellable
    // recipe-mode product cannot be archived (archive product first).
    expect(() => archiveRecipe(ctx.pos, ctx.ledger, { workspaceId: WS, recipeId: d.recipe.id, actorId: "m", role: "manager" }))
      .toThrow(/archive the product first/);
    ctx.pos.products.find((x) => x.id === "batch")!.archivedAt = new Date().toISOString();
    const arch = archiveRecipe(ctx.pos, ctx.ledger, { workspaceId: WS, recipeId: d.recipe.id, actorId: "m", role: "manager" });
    ctx.pos = arch.pos; ctx.ledger = arch.ledger;
    expect(arch.recipe.status).toBe("archived");
    expect(() => sell(ctx, [{ productId: "batch", quantity: 3 }], "sale-y4")).toThrow(/not available/);

    // Theoretical cost extrapolates WAC when stock is insufficient.
    const ctx2 = base();
    const syrup = addItem(ctx2, "Syrup", "ingredient", "ml");
    const o = postOpeningStock(ctx2.pos, ctx2.ledger, { workspaceId: WS, itemId: syrup, qtyMilli: 1000,
      valuePaise: 100, businessDate: "2026-12-01", reason: "cutover", actorId: "o", role: "owner", idempotencyKey: "op" });
    ctx2.pos = o.pos; ctx2.ledger = o.ledger;
    addProduct(ctx2, { id: "p", name: "P" });
    const d2 = createRecipeDraft(ctx2.pos, ctx2.ledger, { workspaceId: WS, productId: "p",
      lines: [{ itemId: syrup, qtyMilli: 3000 }], actorId: "m", role: "manager" });
    ctx2.pos = d2.pos; ctx2.ledger = d2.ledger;
    expect(theoreticalRecipeCost(ctx2.pos, d2.recipe))
      .toMatchObject({ costPaise: 300, sufficientStock: false, uncosted: false });
  });

  it("Fixture E: wastage at WAC, no ledger txn, report separate, reversal nets", () => {
    const { ctx, milk } = cafe();
    const txnsBefore = ctx.ledger.transactions.length;
    expect(() => postWastage(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk, qtyMilli: 500000,
      kind: "spoilage", businessDate: "2026-12-13", reason: "sour", actorId: "c", role: "cashier", idempotencyKey: "w-c" }))
      .toThrow(/Cashiers/);
    const w = postWastage(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk, qtyMilli: 500000,
      kind: "spoilage", businessDate: "2026-12-13", reason: "sour milk", actorId: "m", role: "manager", idempotencyKey: "w1" });
    ctx.pos = w.pos; ctx.ledger = w.ledger;
    expect(w.costPaise).toBe(3250); // 500ml @ ₹65/L
    expect(w.movement).toMatchObject({ type: "wastage", sourceType: "wastage:spoilage" });
    expect(ctx.ledger.transactions).toHaveLength(txnsBefore);
    const report = wastageReport(ctx.pos, WS, "2026-12-01", "2026-12-31");
    expect(report.totalCostPaise).toBe(3250);
    expect(report.rows[0]).toMatchObject({ itemName: "Milk", kind: "spoilage", qtyMilli: 500000 });
    const replay = postWastage(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk, qtyMilli: 500000,
      kind: "spoilage", businessDate: "2026-12-13", reason: "sour milk", actorId: "m", role: "manager", idempotencyKey: "w1" });
    expect(replay.duplicate).toBe(true);
    expect(item(ctx, milk).onHandMilli).toBe(19500000);

    const rev = reverseStockMovement(ctx.pos, ctx.ledger, { workspaceId: WS, movementId: w.movement.id,
      businessDate: "2026-12-14", reason: "recorded twice", actorId: "m", role: "manager", idempotencyKey: "wr1" });
    ctx.pos = rev.pos; ctx.ledger = rev.ledger;
    expect(item(ctx, milk)).toMatchObject({ onHandMilli: 20000000, valuePaise: 130000 });
    expect(wastageReport(ctx.pos, WS, "2026-12-01", "2026-12-31").totalCostPaise).toBe(0);
    expect(() => reverseStockMovement(ctx.pos, ctx.ledger, { workspaceId: WS, movementId: w.movement.id,
      businessDate: "2026-12-14", reason: "again", actorId: "m", role: "manager", idempotencyKey: "wr2" }))
      .toThrow(/already reversed/);
    // Consumption cannot be reversed through this path.
    sell(ctx, [{ productId: "cappuccino", quantity: 1 }], "sale-e");
    const consumption = ctx.pos.stockMovements!.find((m) => m.type === "consumption")!;
    expect(() => reverseStockMovement(ctx.pos, ctx.ledger, { workspaceId: WS, movementId: consumption.id,
      businessDate: "2026-12-14", reason: "x", actorId: "m", role: "manager", idempotencyKey: "wr3" }))
      .toThrow(/refund\/receipt flow/);
    expect(reconcileInventory(ctx.pos, WS).balanced).toBe(true);
  });

  it("Fixture F: direct refund restock restores COGS; non-restock and recipe do not", () => {
    const ctx = base();
    const juiceItem = addItem(ctx, "Juice Bottle", "finished_good", "pcs");
    buy(ctx, juiceItem, 10000, "pcs", 5000, "buy-juice"); // 10 @ ₹50
    addProduct(ctx, { id: "juice", name: "Juice", pricePaise: 8000, costingMode: "direct", inventoryItemId: juiceItem });
    const sale = sell(ctx, [{ productId: "juice", quantity: 4 }], "sale-f");
    expect(sale.order.items[0]).toMatchObject({ costingMode: "direct", cogsPaise: 20000 });
    expect(item(ctx, juiceItem)).toMatchObject({ onHandMilli: 6000, valuePaise: 30000 });

    const refund = (qty: number, restock: number, key: string) => {
      const r = refundPartial(ctx.pos, ctx.ledger, { orderId: sale.order.id,
        selections: [{ productId: "juice", quantity: qty, restockQuantity: restock,
          condition: restock > 0 ? "resellable" : "not_returned" }],
        reason: "customer return", actorId: "m", role: "manager", businessDate: "2026-12-14",
        ledgerAccountId: ctx.accId, idempotencyKey: key });
      ctx.pos = r.pos; ctx.ledger = r.ledger;
      return r;
    };
    const r1 = refund(2, 2, "ref-f1");
    expect(r1.refund.items[0].cogsRestoredPaise).toBe(10000); // cumulative share 2/4 of 20000
    expect(r1.refund.items[0].stockMovementId).toBeTruthy();
    expect(item(ctx, juiceItem)).toMatchObject({ onHandMilli: 8000, valuePaise: 40000 });
    expect(ctx.pos.stockMovements!.filter((m) => m.type === "refund_restock")).toHaveLength(1);
    expect(ctx.pos.products[0].stockQty).toBeNull(); // legacy qty untouched
    const r2 = refund(2, 0, "ref-f2");
    expect(r2.refund.items[0].cogsRestoredPaise).toBe(0);
    expect(item(ctx, juiceItem)).toMatchObject({ onHandMilli: 8000, valuePaise: 40000 });

    // Recipe refund (Stage B closure, SQL parity): restockQuantity > 0 is
    // REJECTED for recipe costing; refunding without restock preserves
    // the original COGS and restores no ingredients.
    const c = cafe();
    const csale = sell(c.ctx, [{ productId: "cappuccino", quantity: 2 }], "sale-fr");
    const milkAfterSale = item(c.ctx, c.milk).onHandMilli;
    expect(() => refundPartial(c.ctx.pos, c.ctx.ledger, { orderId: csale.order.id,
      selections: [{ productId: "cappuccino", quantity: 1, restockQuantity: 1, condition: "resellable" }],
      reason: "wrong order", actorId: "m", role: "manager", businessDate: "2026-12-14",
      ledgerAccountId: c.ctx.accId, idempotencyKey: "ref-fr-restock" }))
      .toThrow(/cannot be restocked/);
    const cr = refundPartial(c.ctx.pos, c.ctx.ledger, { orderId: csale.order.id,
      selections: [{ productId: "cappuccino", quantity: 1, restockQuantity: 0, condition: "consumed" }],
      reason: "wrong order", actorId: "m", role: "manager", businessDate: "2026-12-14",
      ledgerAccountId: c.ctx.accId, idempotencyKey: "ref-fr" });
    c.ctx.pos = cr.pos; c.ctx.ledger = cr.ledger;
    expect(cr.refund.items[0]).toMatchObject({ restockedQuantity: 0, cogsRestoredPaise: 0, stockMovementId: null });
    expect(c.ctx.pos.orders[0].items[0].cogsPaise).toBe(5690); // COGS preserved
    expect(item(c.ctx, c.milk).onHandMilli).toBe(milkAfterSale);
    expect(c.ctx.pos.stockMovements!.filter((m) => m.type === "refund_restock")).toHaveLength(0);
  });

  it("credit-note reversal: document_only leaves inventory; payout mode removes restock", () => {
    const ctx = base();
    const juiceItem = addItem(ctx, "Juice Bottle", "finished_good", "pcs");
    buy(ctx, juiceItem, 10000, "pcs", 5000, "buy-juice");
    addProduct(ctx, { id: "juice", name: "Juice", pricePaise: 8000, costingMode: "direct", inventoryItemId: juiceItem });
    const refundOne = (saleKey: string, refKey: string) => {
      const sale = sell(ctx, [{ productId: "juice", quantity: 2 }], saleKey);
      const r = refundPartial(ctx.pos, ctx.ledger, { orderId: sale.order.id,
        selections: [{ productId: "juice", quantity: 2, restockQuantity: 2, condition: "resellable" }],
        reason: "return", actorId: "m", role: "manager", businessDate: "2026-12-14",
        ledgerAccountId: ctx.accId, idempotencyKey: refKey });
      ctx.pos = r.pos; ctx.ledger = r.ledger;
      return r.refund;
    };
    const refund1 = refundOne("sale-cn1", "ref-cn1");
    expect(item(ctx, juiceItem).onHandMilli).toBe(10000);
    const doc = reverseCreditNote(ctx.pos, ctx.ledger, { refundId: refund1.id, mode: "document_only",
      reason: "reissue", actorId: "m", role: "manager", businessDate: "2026-12-15", idempotencyKey: "cnr1" });
    ctx.pos = doc.pos; ctx.ledger = doc.ledger;
    expect(item(ctx, juiceItem)).toMatchObject({ onHandMilli: 10000, valuePaise: 50000 });

    const refund2 = refundOne("sale-cn2", "ref-cn2");
    expect(item(ctx, juiceItem).onHandMilli).toBe(10000);
    const payout = reverseCreditNote(ctx.pos, ctx.ledger, { refundId: refund2.id, mode: "payout_never_made",
      reason: "payout never made, goods not returned", actorId: "m", role: "manager",
      businessDate: "2026-12-15", idempotencyKey: "cnr2", removeRestockedStock: true });
    ctx.pos = payout.pos; ctx.ledger = payout.ledger;
    expect(payout.reversal.stockRemovedQuantity).toBe(2);
    expect(item(ctx, juiceItem)).toMatchObject({ onHandMilli: 8000, valuePaise: 40000 });
    expect(reconcileInventory(ctx.pos, WS).balanced).toBe(true);
  });

  it("Fixture G / ORB-018: cutover exactly once, archived + untracked + recipe", () => {
    const ctx = base();
    addProduct(ctx, { id: "a", name: "Tracked A", stockQty: 7 });
    addProduct(ctx, { id: "b", name: "Archived B", stockQty: 3, archivedAt: "2026-12-01T00:00:00.000Z", isAvailable: false });
    addProduct(ctx, { id: "c", name: "Untracked C", stockQty: null });
    addProduct(ctx, { id: "d", name: "Recipe D", stockQty: null, costingMode: "recipe" });
    addProduct(ctx, { id: "e", name: "Zero E", stockQty: 0 });
    const r = migrateProductStockToInventory(ctx.pos, ctx.ledger, { workspaceId: WS,
      actorId: "o", role: "owner", businessDate: "2026-12-19", idempotencyKey: "cutover-1" });
    ctx.pos = r.pos; ctx.ledger = r.ledger;
    expect(r.report.balanced).toBe(true);
    const byId = Object.fromEntries(r.report.products.map((p) => [p.productId, p]));
    expect(byId.a).toMatchObject({ beforeQty: 7, afterMilli: 7000, costingMode: "direct", skipped: false });
    expect(byId.b).toMatchObject({ beforeQty: 3, afterMilli: 3000, archived: true });
    expect(byId.c).toMatchObject({ beforeQty: null, costingMode: "untracked" });
    expect(byId.d).toMatchObject({ costingMode: "recipe", skipped: true });
    expect(byId.e).toMatchObject({ beforeQty: 0, afterMilli: 0, costingMode: "direct" });
    const prodA = ctx.pos.products.find((p) => p.id === "a")!;
    expect(prodA).toMatchObject({ stockQty: null, costingMode: "direct" });
    expect(prodA.stockMigratedAt).toBeTruthy();
    const itemA = item(ctx, prodA.inventoryItemId!);
    expect(itemA).toMatchObject({ kind: "finished_good", baseUnit: "pcs", productId: "a",
      onHandMilli: 7000, valuePaise: 0, uncosted: true });
    const opening = ctx.pos.stockMovements!.filter((m) => m.sourceType === "cutover");
    expect(opening).toHaveLength(2); // A and B; zero-qty E posts no movement
    expect(opening.every((m) => m.reason === "cutover opening (uncosted)" && m.valuePaise === 0)).toBe(true);
    expect(item(ctx, ctx.pos.products.find((p) => p.id === "b")!.inventoryItemId!).archivedAt).toBeTruthy();

    const movementsBefore = ctx.pos.stockMovements!.length;
    const rerun = migrateProductStockToInventory(ctx.pos, ctx.ledger, { workspaceId: WS,
      actorId: "o", role: "owner", businessDate: "2026-12-19", idempotencyKey: "cutover-1" });
    ctx.pos = rerun.pos; ctx.ledger = rerun.ledger;
    expect(rerun.duplicate).toBe(true);
    expect(rerun.report.products.find((p) => p.productId === "a"))
      .toMatchObject({ beforeQty: 7, afterMilli: 7000, skipped: true });
    const rerun2 = migrateProductStockToInventory(ctx.pos, ctx.ledger, { workspaceId: WS,
      actorId: "o", role: "owner", businessDate: "2026-12-20", idempotencyKey: "cutover-2" });
    ctx.pos = rerun2.pos; ctx.ledger = rerun2.ledger;
    expect(ctx.pos.stockMovements).toHaveLength(movementsBefore); // exactly once

    // Direct checkout consumes migrated stock, flagged uncosted.
    const sale = sell(ctx, [{ productId: "a", quantity: 2 }], "sale-g");
    expect(sale.order.items[0]).toMatchObject({ costingMode: "direct", cogsPaise: 0, uncosted: true });
    expect(item(ctx, prodA.inventoryItemId!).onHandMilli).toBe(5000);
    expect(reconcileInventory(ctx.pos, WS).balanced).toBe(true);
  });

  it("ORB-014: cumulative exact partial supplier returns, both legs, cap", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    // goods 99 + delivery 1 = inventory 100; tax 10 excluded from cost => payable 110.
    const r = postGoodsReceipt(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
      receivedOn: "2026-12-10", directPurchaseReason: "fixture", deliveryChargePaise: 1,
      taxTreatment: "excluded_from_cost",
      lines: [{ itemId: milk, purchaseQtyMilli: 3000, purchaseUnit: "l",
        unitPricePaisePerPurchaseUnit: 33, taxBps: 1010 }],
      actorId: "m", role: "manager", idempotencyKey: "gr-014" });
    ctx.pos = r.pos; ctx.ledger = r.ledger;
    expect(r.receipt.items[0]).toMatchObject({ inventoryValuePaise: 100, payablePaise: 110 });
    expect(() => postSupplierReturn(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
      receiptId: r.receipt.id, itemId: milk, qtyMilli: 4000000, returnedOn: "2026-12-11",
      reason: "too much", actorId: "m", role: "manager", idempotencyKey: "ret-014-x" }))
      .toThrow(/exceeds received/);
    const legs: [number, number][] = [];
    for (let i = 0; i < 3; i++) {
      const ret = postSupplierReturn(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
        receiptId: r.receipt.id, itemId: milk, qtyMilli: 1000000, returnedOn: "2026-12-11",
        reason: "damaged", actorId: "m", role: "manager", idempotencyKey: `ret-014-${i}` });
      ctx.pos = ret.pos; ctx.ledger = ret.ledger;
      legs.push([ret.supplierReturn.valuePaise, ret.supplierReturn.inventoryValuePaise!]);
    }
    expect(legs).toEqual([[37, 33], [36, 34], [37, 33]]); // cumulative round-half-up, residual last
    expect(supplierOutstandingPaise(ctx.pos, WS, ctx.supplierId)).toBe(0);
    expect(item(ctx, milk)).toMatchObject({ onHandMilli: 0, valuePaise: 0 });
    expect(() => postSupplierReturn(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
      receiptId: r.receipt.id, itemId: milk, qtyMilli: 1, returnedOn: "2026-12-11",
      reason: "one more", actorId: "m", role: "manager", idempotencyKey: "ret-014-4" }))
      .toThrow(/exceeds received/);
  });

  it("ORB-015: receipt reversal blocked after consumption; controlled correction variance", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    const receipt = buy(ctx, milk, 10000, "l", 6000, "gr-015"); // 10L, 60000
    const c = consumeAtWac(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk, qtyMilli: 4000000,
      businessDate: "2026-12-11", reason: "sold", actorId: "m", role: "manager", idempotencyKey: "c-015" });
    ctx.pos = c.pos; ctx.ledger = c.ledger;
    expect(() => reverseGoodsReceipt(ctx.pos, ctx.ledger, { workspaceId: WS, receiptId: receipt.id,
      businessDate: "2026-12-12", reason: "wrong supplier", actorId: "m", role: "manager", idempotencyKey: "rv-015" }))
      .toThrow(/partially consumed/);
    expect(() => reverseGoodsReceipt(ctx.pos, ctx.ledger, { workspaceId: WS, receiptId: receipt.id,
      businessDate: "2026-12-12", reason: "wrong supplier", actorId: "c", role: "cashier",
      idempotencyKey: "rv-015c", controlledCorrection: true })).toThrow(/Cashiers/);
    const rev = reverseGoodsReceipt(ctx.pos, ctx.ledger, { workspaceId: WS, receiptId: receipt.id,
      businessDate: "2026-12-12", reason: "wrong supplier", actorId: "m", role: "manager",
      idempotencyKey: "rv-015b", controlledCorrection: true });
    ctx.pos = rev.pos; ctx.ledger = rev.ledger;
    expect(rev.receipt).toMatchObject({ status: "reversed", variancePaise: 24000 }); // 4L consumed share
    expect(item(ctx, milk)).toMatchObject({ onHandMilli: 0, valuePaise: 0 });
    expect(ctx.ledger.audit.some((a) => a.detail.includes("variance 24000"))).toBe(true);
    const replay = reverseGoodsReceipt(ctx.pos, ctx.ledger, { workspaceId: WS, receiptId: receipt.id,
      businessDate: "2026-12-12", reason: "wrong supplier", actorId: "m", role: "manager",
      idempotencyKey: "rv-015b", controlledCorrection: true });
    expect(replay.duplicate).toBe(true);

    // Zero stock: variance only, no movement, no invented value.
    const ctx2 = base();
    const milk2 = addItem(ctx2, "Milk", "ingredient", "ml");
    const receipt2 = buy(ctx2, milk2, 2000, "l", 6000, "gr-015z");
    const c2 = consumeAtWac(ctx2.pos, ctx2.ledger, { workspaceId: WS, itemId: milk2, qtyMilli: 2000000,
      businessDate: "2026-12-11", reason: "sold", actorId: "m", role: "manager", idempotencyKey: "c-015z" });
    ctx2.pos = c2.pos; ctx2.ledger = c2.ledger;
    const rev2 = reverseGoodsReceipt(ctx2.pos, ctx2.ledger, { workspaceId: WS, receiptId: receipt2.id,
      businessDate: "2026-12-12", reason: "wrong supplier", actorId: "m", role: "manager",
      idempotencyKey: "rv-015z", controlledCorrection: true });
    ctx2.pos = rev2.pos; ctx2.ledger = rev2.ledger;
    expect(rev2.receipt.variancePaise).toBe(12000);
    expect(ctx2.pos.stockMovements!.filter((m) => m.type === "receipt_reversal")).toHaveLength(0);
    expect(item(ctx2, milk2)).toMatchObject({ onHandMilli: 0, valuePaise: 0 });
    expect(reconcileInventory(ctx2.pos, WS).balanced).toBe(true);
  });

  it("ORB-016: duplicate receipt/payment/adjustment/return replay posts nothing twice", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    const receipt = buy(ctx, milk, 10000, "l", 6000, "gr-016");
    const dupReceipt = postGoodsReceipt(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
      receivedOn: "2026-12-10", directPurchaseReason: "fixture",
      lines: [{ itemId: milk, purchaseQtyMilli: 10000, purchaseUnit: "l", unitPricePaisePerPurchaseUnit: 6000 }],
      actorId: "m", role: "manager", idempotencyKey: "gr-016" });
    expect(dupReceipt.duplicate).toBe(true);
    expect(item(ctx, milk).onHandMilli).toBe(10000000);

    const pay = postSupplierPayment(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
      paidOn: "2026-12-12", amountPaise: 60000, method: "bank", accountId: ctx.accId,
      actorId: "o", role: "owner", idempotencyKey: "pay-016" });
    ctx.pos = pay.pos; ctx.ledger = pay.ledger;
    const txns = ctx.ledger.transactions.length;
    const dupPay = postSupplierPayment(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
      paidOn: "2026-12-12", amountPaise: 60000, method: "bank", accountId: ctx.accId,
      actorId: "o", role: "owner", idempotencyKey: "pay-016" });
    expect(dupPay.duplicate).toBe(true);
    expect(dupPay.ledger.transactions).toHaveLength(txns);

    const adj = adjustInventoryItem(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
      deltaQtyMilli: -100000, businessDate: "2026-12-12", reason: "spill",
      actorId: "m", role: "manager", idempotencyKey: "adj-016" });
    ctx.pos = adj.pos; ctx.ledger = adj.ledger;
    const dupAdj = adjustInventoryItem(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
      deltaQtyMilli: -100000, businessDate: "2026-12-12", reason: "spill",
      actorId: "m", role: "manager", idempotencyKey: "adj-016" });
    expect(dupAdj.duplicate).toBe(true);
    expect(item(ctx, milk).onHandMilli).toBe(9900000);

    const ret = postSupplierReturn(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
      receiptId: receipt.id, itemId: milk, qtyMilli: 1000000, returnedOn: "2026-12-13",
      reason: "damaged", actorId: "m", role: "manager", idempotencyKey: "ret-016" });
    ctx.pos = ret.pos; ctx.ledger = ret.ledger;
    const movements = ctx.pos.stockMovements!.length;
    const dupRet = postSupplierReturn(ctx.pos, ctx.ledger, { workspaceId: WS, supplierId: ctx.supplierId,
      receiptId: receipt.id, itemId: milk, qtyMilli: 1000000, returnedOn: "2026-12-13",
      reason: "damaged", actorId: "m", role: "manager", idempotencyKey: "ret-016" });
    expect(dupRet.duplicate).toBe(true);
    expect(dupRet.pos.stockMovements).toHaveLength(movements);
    expect(item(ctx, milk).onHandMilli).toBe(8900000);
  });

  it("free / 100%-discount product still consumes; legacy + untracked snapshots", () => {
    const { ctx, milk } = cafe();
    const free = sell(ctx, [{ productId: "cappuccino", quantity: 2 }], "sale-free",
      { role: "manager", discountPaise: 24000 });
    expect(free.order.totalPaise).toBe(0);
    expect(free.order.items[0].cogsPaise).toBe(5690);
    expect(item(ctx, milk).onHandMilli).toBe(19700000);

    addProduct(ctx, { id: "legacy", name: "Legacy", stockQty: 5, pricePaise: 1000 });
    addProduct(ctx, { id: "service", name: "Service", stockQty: null, pricePaise: 1000 });
    const r = sell(ctx, [{ productId: "legacy", quantity: 2 }, { productId: "service", quantity: 1 }], "sale-legacy");
    expect(ctx.pos.products.find((p) => p.id === "legacy")!.stockQty).toBe(3);
    expect(r.order.items[0]).toMatchObject({ costingMode: "legacy", cogsPaise: 0, uncosted: true });
    expect(r.order.items[1]).toMatchObject({ costingMode: "untracked", cogsPaise: 0, uncosted: false });

    addProduct(ctx, { id: "nolink", name: "No Link", costingMode: "direct", inventoryItemId: null });
    expect(() => sell(ctx, [{ productId: "nolink", quantity: 1 }], "sale-nolink"))
      .toThrow(/no linked inventory item/);
  });

  it("stock count session: variance vs expected-at-start snapshot, applied to current", () => {
    const ctx = base();
    const milk = addItem(ctx, "Milk", "ingredient", "ml");
    buy(ctx, milk, 10000, "l", 6500, "gr-count"); // 10L
    expect(() => startStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
      actorId: "c", role: "cashier" })).toThrow(/Cashiers/);
    const started = startStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
      actorId: "m", role: "manager", idempotencyKey: "cnt-start" });
    ctx.pos = started.pos; ctx.ledger = started.ledger;
    expect(started.session.expectedMilliAtStart).toBe(10000000);
    expect(() => startStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk,
      actorId: "m", role: "manager" })).toThrow(/already open/);
    // Stage B closure semantics: counted 7L against the 10L snapshot at
    // count start = -3L variance. The 2L sold between start and approval
    // is the intervening delta (preserved, not shrinkage): applying -3L
    // to current 8L leaves 5L.
    const c = consumeAtWac(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: milk, qtyMilli: 2000000,
      businessDate: "2026-12-11", reason: "sold", actorId: "m", role: "manager", idempotencyKey: "c-count" });
    ctx.pos = c.pos; ctx.ledger = c.ledger;
    const approved = approveStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, countId: started.session.id,
      countedMilli: 7000000, businessDate: "2026-12-12", reason: "weekly count",
      actorId: "m", role: "manager", idempotencyKey: "cnt-approve" });
    ctx.pos = approved.pos; ctx.ledger = approved.ledger;
    expect(approved.varianceMilli).toBe(-3000000); // 7 counted - 10 expected at start
    expect(approved.interveningDeltaMilli).toBe(-2000000);
    expect(approved.session).toMatchObject({ interveningDeltaMilli: -2000000, resultingMilli: 5000000 });
    expect(approved.movement).toMatchObject({ type: "count_variance", qtyMilli: -3000000, valuePaise: -19500 });
    expect(item(ctx, milk)).toMatchObject({ onHandMilli: 5000000, valuePaise: 32500 });
    const replay = approveStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, countId: started.session.id,
      countedMilli: 7000000, businessDate: "2026-12-12", reason: "weekly count",
      actorId: "m", role: "manager", idempotencyKey: "cnt-approve" });
    expect(replay.duplicate).toBe(true);
    expect(item(ctx, milk).onHandMilli).toBe(5000000);

    // Counting into zero stock needs an explicit added value.
    const sugar = addItem(ctx, "Sugar", "ingredient", "g");
    const s2 = startStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, itemId: sugar, actorId: "m", role: "manager" });
    ctx.pos = s2.pos; ctx.ledger = s2.ledger;
    expect(() => approveStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, countId: s2.session.id,
      countedMilli: 500000, businessDate: "2026-12-12", reason: "found stock",
      actorId: "m", role: "manager", idempotencyKey: "cnt-zero" })).toThrow(/addedValuePaise/);
    const a2 = approveStockCount(ctx.pos, ctx.ledger, { workspaceId: WS, countId: s2.session.id,
      countedMilli: 500000, addedValuePaise: 3000, businessDate: "2026-12-12", reason: "found stock",
      actorId: "m", role: "manager", idempotencyKey: "cnt-zero" });
    ctx.pos = a2.pos; ctx.ledger = a2.ledger;
    expect(item(ctx, sugar)).toMatchObject({ onHandMilli: 500000, valuePaise: 3000 });
    expect(reconcileInventory(ctx.pos, WS).balanced).toBe(true);
  });
});
