import { describe, it, expect } from "vitest";
import { computeCheckout, checkout, refundOrder, dailySales, postOwnerTransfer, type PosState } from "../index";
import {
  emptyLedger, seedCategories, createAccountWithOpening, postTransaction,
  accountBalance, monthlyFlows, type LedgerState,
} from "@orbis/personal";

function posFixture(): { pos: PosState; ledger: LedgerState; bizAccId: string; productId: string } {
  const WS = "ws_business";
  let ledger = seedCategories(emptyLedger(), WS);
  const acc = createAccountWithOpening(ledger, { workspaceId: WS, name: "Business Cash", type: "cash", openingPaise: 0, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "biz-open" });
  ledger = acc.state;
  const pos: PosState = {
    profile: { workspaceId: WS, name: "Demo Café", address: "Demo address", phone: "", email: "", taxId: "", currency: "INR", timezone: "Asia/Kolkata", receiptFooter: "Thank you", invoicePrefix: "INV-", defaultTaxBps: 500 },
    categories: [{ id: "cat1", workspaceId: WS, name: "Food", archivedAt: null }],
    products: [{ id: "prod1", workspaceId: WS, categoryId: "cat1", name: "Meal", sku: "M1", pricePaise: 35000, taxBps: 500, stockQty: 10, isAvailable: true, archivedAt: null }],
    orders: [], payments: [], invoices: [], suppliers: [], held: [], nextInvoiceSeq: 1,
  };
  return { pos, ledger, bizAccId: acc.account.id, productId: "prod1" };
}

describe("Orbis POS acceptance fixture", () => {
  it("₹350 − ₹20 discount + 5% tax = ₹346.50", () => {
    const { pos, productId } = posFixture();
    const totals = computeCheckout(pos.products, [{ productId, quantity: 1 }], 2000);
    expect(totals.subtotalPaise).toBe(35000);
    expect(totals.taxablePaise).toBe(33000);
    expect(totals.taxPaise).toBe(1650);
    expect(totals.totalPaise).toBe(34650);
  });

  it("checkout is atomic + idempotent, posts ledger sale, deducts stock, serializes invoice", () => {
    const { pos, ledger, bizAccId, productId } = posFixture();
    const input = {
      workspaceId: "ws_business", lines: [{ productId, quantity: 1 }], discountPaise: 2000,
      orderType: "dine_in" as const, paymentMethod: "cash" as const, tenderedPaise: 50000,
      businessDate: "2026-12-15", actorId: "cashier1", role: "cashier" as const,
      idempotencyKey: "checkout-1", ledgerAccountId: bizAccId,
    };
    const r1 = checkout(pos, ledger, input);
    expect(r1.invoice.invoiceNumber).toBe("INV-0001");
    expect(accountBalance(r1.ledger, bizAccId)).toBe(34650);
    expect(r1.pos.products[0].stockQty).toBe(9);
    expect(r1.pos.payments[0].changePaise).toBe(15350);
    const r2 = checkout(r1.pos, r1.ledger, input);
    expect(r2.duplicate).toBe(true);
    expect(r2.pos.orders).toHaveLength(1);
    expect(dailySales(r1.pos, "ws_business", "2026-12-15").grossPaise).toBe(34650);
  });

  it("blank tendered (null) cash checkout = exact total, zero change", () => {
    const { pos, ledger, bizAccId, productId } = posFixture();
    const r = checkout(pos, ledger, {
      workspaceId: "ws_business", lines: [{ productId, quantity: 1 }], discountPaise: 2000,
      orderType: "dine_in", paymentMethod: "cash", tenderedPaise: null,
      businessDate: "2026-12-15", actorId: "owner", role: "owner",
      idempotencyKey: "ck-exact", ledgerAccountId: bizAccId,
    });
    expect(r.pos.payments[0].tenderedPaise).toBe(34650);
    expect(r.pos.payments[0].changePaise).toBe(0);
  });

  it("cashier discount cap 10%; refund owner-only, no restock by default (Directive 006), ledger restored", () => {
    const { pos, ledger, bizAccId, productId } = posFixture();
    expect(() => checkout(pos, ledger, {
      workspaceId: "ws_business", lines: [{ productId, quantity: 1 }], discountPaise: 10000,
      orderType: "takeaway", paymentMethod: "upi", businessDate: "2026-12-15",
      actorId: "c1", role: "cashier", idempotencyKey: "ck-cap", ledgerAccountId: bizAccId,
    })).toThrow(/10%/);
    const r = checkout(pos, ledger, {
      workspaceId: "ws_business", lines: [{ productId, quantity: 2 }], discountPaise: 0,
      orderType: "takeaway", paymentMethod: "upi", businessDate: "2026-12-15",
      actorId: "owner", role: "owner", idempotencyKey: "ck-2", ledgerAccountId: bizAccId,
    });
    expect(() => refundOrder(r.pos, r.ledger, { orderId: r.order.id, reason: "x", actorId: "c1", role: "cashier", businessDate: "2026-12-15", ledgerAccountId: bizAccId })).toThrow();
    const refunded = refundOrder(r.pos, r.ledger, { orderId: r.order.id, reason: "Wrong order", actorId: "owner", role: "owner", businessDate: "2026-12-15", ledgerAccountId: bizAccId });
    expect(refunded.pos.products[0].stockQty).toBe(8); // Directive 006: default no restock
    expect(refunded.creditNote.creditNoteNumber).toBe("CN-000001");
    expect(accountBalance(refunded.ledger, bizAccId)).toBe(0);
    expect(refunded.pos.invoices[0].status).toBe("credited");
  });
});

describe("Orbis One acceptance fixture", () => {
  it("business ₹20,000 + personal ₹12,000 = combined ₹32,000; external ₹150,000/₹118,000 eliminates owner draw", () => {
    // Business: opening 0 + sale income 150000 − expenses 118000 − draw 12000 = 20000
    // Personal: draw in 12000 = 12000 (no external flows) → combined external = 150000/118000
    let ledger = seedCategories(emptyLedger(), "ws_biz");
    ledger = seedCategories(ledger, "ws_per");
    const biz = createAccountWithOpening(ledger, { workspaceId: "ws_biz", name: "Biz Bank", type: "bank", openingPaise: 0, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "b-open" });
    ledger = biz.state;
    const per = createAccountWithOpening(ledger, { workspaceId: "ws_per", name: "Personal Bank", type: "bank", openingPaise: 0, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "p-open" });
    ledger = per.state;
    const salary = ledger.categories.find((c) => c.workspaceId === "ws_biz" && c.name === "Salary")!;
    const food = ledger.categories.find((c) => c.workspaceId === "ws_biz" && c.name === "Food & Dining")!;
    ledger = postTransaction(ledger, { workspaceId: "ws_biz", type: "income", accountId: biz.account.id, categoryId: salary.id, amountPaise: 15000000, occurredOn: "2026-12-10", description: "Sales receipts", actorId: "owner", idempotencyKey: "b-inc" }).state;
    ledger = postTransaction(ledger, { workspaceId: "ws_biz", type: "expense", accountId: biz.account.id, categoryId: food.id, amountPaise: 11800000, occurredOn: "2026-12-11", description: "Operating expenses", actorId: "owner", idempotencyKey: "b-exp" }).state;
    const r = postOwnerTransfer(ledger, [], {
      kind: "draw", businessWorkspaceId: "ws_biz", personalWorkspaceId: "ws_per",
      businessAccountId: biz.account.id, personalAccountId: per.account.id,
      amountPaise: 1200000, occurredOn: "2026-12-12", actorId: "owner", idempotencyKey: "draw-1",
    });
    ledger = r.ledger;
    expect(accountBalance(ledger, biz.account.id)).toBe(2000000);
    expect(accountBalance(ledger, per.account.id)).toBe(1200000);
    expect(accountBalance(ledger, biz.account.id) + accountBalance(ledger, per.account.id)).toBe(3200000);
    const bizFlows = monthlyFlows(ledger, "ws_biz", "2026-12");
    const perFlows = monthlyFlows(ledger, "ws_per", "2026-12");
    expect(bizFlows.incomePaise + perFlows.incomePaise).toBe(15000000);
    expect(bizFlows.expensePaise + perFlows.expensePaise).toBe(11800000);
    // Duplicate draw posts once
    const dup = postOwnerTransfer(ledger, r.groups, {
      kind: "draw", businessWorkspaceId: "ws_biz", personalWorkspaceId: "ws_per",
      businessAccountId: biz.account.id, personalAccountId: per.account.id,
      amountPaise: 1200000, occurredOn: "2026-12-12", actorId: "owner", idempotencyKey: "draw-1",
    });
    expect(dup.duplicate).toBe(true);
  });
});
