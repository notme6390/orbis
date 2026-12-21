import { describe, it, expect } from "vitest";
import {
  createSupplier, createInventoryItem, postGoodsReceipt, createPurchaseOrder,
  setPurchaseOrderStatus, checkout, refundPartial, createRecipeDraft, activateRecipe,
  getActiveRecipe, postWastage, startStockCount, approveStockCount, reconcileInventory,
  type PosState,
} from "../index";
import { emptyLedger, seedCategories, createAccountWithOpening } from "@orbis/personal";

const WS = "ws_biz";
/** Directive 010.14 completed-operation evidence chain (fictional demo data,
 *  normal workflows only): PO -> receipt -> recipe -> sale/invoice ->
 *  partial refund/credit note -> wastage -> stock count, plus ORB-039
 *  cashier refund denial at the domain layer. */
describe("010.14 POS workflow evidence", () => {
  it("runs the full chain with reconciled results", () => {
    let ledger = seedCategories(emptyLedger(), WS);
    ledger.workspaces = [{ id: WS, type: "business", name: "Biz", timezone: "Asia/Kolkata", archivedAt: null }];
    const acc = createAccountWithOpening(ledger, { workspaceId: WS, name: "Bank", type: "bank",
      openingPaise: 10000000, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "open" });
    ledger = acc.state;
    let pos: PosState = {
      profile: { workspaceId: WS, name: "Demo Cafe", address: "", phone: "", email: "",
        taxId: "", currency: "INR", timezone: "Asia/Kolkata", receiptFooter: "Thanks",
        invoicePrefix: "INV-", defaultTaxBps: 500 },
      categories: [], products: [{ workspaceId: WS, id: "cappuccino", categoryId: null, sku: "CAP",
        name: "Cappuccino", pricePaise: 12000, taxBps: 500, stockQty: null, isAvailable: true, archivedAt: null }],
      orders: [], payments: [], invoices: [], suppliers: [], held: [], nextInvoiceSeq: 1,
    };
    const sup = createSupplier(pos, ledger, { workspaceId: WS, name: "Demo Dairy", actorId: "o", role: "owner" });
    pos = sup.pos; ledger = sup.ledger;
    const mk = (name: string, kind: "ingredient" | "packaging", baseUnit: "ml" | "g" | "pcs") => {
      const r = createInventoryItem(pos, ledger, { workspaceId: WS, name, kind, baseUnit, actorId: "o", role: "owner" });
      pos = r.pos; ledger = r.ledger; return r.item.id;
    };
    const milk = mk("Milk", "ingredient", "ml");
    const cups = mk("Cups", "packaging", "pcs");
    // PO -> sent -> goods receipt
    const po = createPurchaseOrder(pos, ledger, { workspaceId: WS, supplierId: sup.supplier.id,
      orderedOn: "2026-12-09", lines: [{ itemId: milk, purchaseQtyMilli: 10000, purchaseUnit: "l",
      unitPricePaisePerPurchaseUnit: 6500 }], actorId: "m", role: "manager", idempotencyKey: "po-1" });
    pos = po.pos; ledger = po.ledger;
    expect(po.order.poNumber).toBe("PO-000001");
    const sent = setPurchaseOrderStatus(pos, ledger, { workspaceId: WS, orderId: po.order.id,
      status: "sent", actorId: "m", role: "manager" });
    pos = sent.pos; ledger = sent.ledger;
    const gr = postGoodsReceipt(pos, ledger, { workspaceId: WS, supplierId: sup.supplier.id,
      purchaseOrderId: po.order.id, receivedOn: "2026-12-10",
      lines: [{ itemId: milk, purchaseQtyMilli: 10000, purchaseUnit: "l", unitPricePaisePerPurchaseUnit: 6500 }],
      actorId: "m", role: "manager", idempotencyKey: "gr-1" });
    pos = gr.pos; ledger = gr.ledger;
    const gr2 = postGoodsReceipt(pos, ledger, { workspaceId: WS, supplierId: sup.supplier.id,
      receivedOn: "2026-12-10", directPurchaseReason: "fixture",
      lines: [{ itemId: cups, purchaseQtyMilli: 100000, purchaseUnit: "pcs", unitPricePaisePerPurchaseUnit: 400 }],
      actorId: "m", role: "manager", idempotencyKey: "gr-2" });
    pos = gr2.pos; ledger = gr2.ledger;
    // Recipe configuration + activation
    const draft = createRecipeDraft(pos, ledger, { workspaceId: WS, productId: "cappuccino",
      lines: [{ itemId: milk, qtyMilli: 150000 }, { itemId: cups, qtyMilli: 1000 }],
      actorId: "m", role: "manager" });
    pos = draft.pos; ledger = draft.ledger;
    const act = activateRecipe(pos, ledger, { workspaceId: WS, recipeId: draft.recipe.id, actorId: "m", role: "manager" });
    pos = act.pos; ledger = act.ledger;
    expect(getActiveRecipe(pos, WS, "cappuccino")?.version).toBe(1);
    // Sale -> rendered invoice snapshot + recipe consumption
    const sale = checkout(pos, ledger, { workspaceId: WS, lines: [{ productId: "cappuccino", quantity: 4 }],
      discountPaise: 0, orderType: "dine_in", paymentMethod: "cash", businessDate: "2026-12-13",
      actorId: "cashier1", role: "cashier", idempotencyKey: "sale-1", ledgerAccountId: acc.account.id });
    pos = sale.pos; ledger = sale.ledger;
    expect(sale.invoice.invoiceNumber).toBe("INV-0001");
    expect(sale.order.totalPaise).toBe(50400); // 4 x ₹120 + 5% tax
    expect(sale.order.items[0].consumptionLines).toHaveLength(2);
    const milkItem = () => pos.inventoryItems!.find((i) => i.id === milk)!;
    expect(milkItem().onHandMilli).toBe(9400000); // 10L - 4x150ml
    // ORB-039: cashier refund denied at domain layer
    expect(() => refundPartial(pos, ledger, { orderId: sale.order.id,
      selections: [{ productId: "cappuccino", quantity: 1, restockQuantity: 0, condition: "not_returned" }],
      reason: "demo", actorId: "cashier1", role: "cashier", businessDate: "2026-12-13",
      ledgerAccountId: acc.account.id, idempotencyKey: "rf-cashier" })).toThrow();
    // Partial refund (manager) -> credit note
    const rf = refundPartial(pos, ledger, { orderId: sale.order.id,
      selections: [{ productId: "cappuccino", quantity: 1, restockQuantity: 0, condition: "not_returned" }],
      reason: "Wrong item served (demo)", actorId: "m", role: "manager", businessDate: "2026-12-13",
      ledgerAccountId: acc.account.id, idempotencyKey: "rf-1" });
    pos = rf.pos; ledger = rf.ledger;
    expect(rf.creditNote.snapshot.totalPaise).toBe(12600); // ₹120 + 5% tax
    expect(pos.orders[0].status).toBe("partially_refunded");
    // Wastage recorded (separate from COGS)
    const w = postWastage(pos, ledger, { workspaceId: WS, itemId: milk, qtyMilli: 500000,
      kind: "spoilage", businessDate: "2026-12-13", reason: "sour (demo)",
      actorId: "m", role: "manager", idempotencyKey: "w-1" });
    pos = w.pos; ledger = w.ledger;
    expect(milkItem().onHandMilli).toBe(8900000);
    // Stock count + reconciliation (count 8.9L = book, zero variance)
    const started = startStockCount(pos, ledger, { workspaceId: WS, itemId: milk, actorId: "m", role: "manager" });
    pos = started.pos; ledger = started.ledger;
    const approved = approveStockCount(pos, ledger, { workspaceId: WS, countId: started.session.id,
      countedMilli: 8900000, businessDate: "2026-12-13", reason: "weekly (demo)",
      actorId: "m", role: "manager", idempotencyKey: "cnt-1" });
    pos = approved.pos; ledger = approved.ledger;
    expect(reconcileInventory(pos, WS).balanced).toBe(true);
    console.log("010.14 evidence", JSON.stringify({
      po: po.order.poNumber, invoice: sale.invoice.invoiceNumber, saleTotalPaise: sale.order.totalPaise,
      creditNoteTotalPaise: rf.creditNote.snapshot.totalPaise, milkOnHandMilli: milkItem().onHandMilli,
    }));
  });
});
