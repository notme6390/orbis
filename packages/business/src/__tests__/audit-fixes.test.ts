import { describe, it, expect } from "vitest";
import { computeCheckout, checkout, refundOrder, dailySales, postOwnerTransfer, type PosState, type PosProduct } from "../index";
import {
  emptyLedger, seedCategories, createAccountWithOpening, accountBalance, monthlyFlows,
} from "@orbis/personal";

const WS = "ws_business";
function fixture(stock = 5) {
  let ledger = seedCategories(emptyLedger(), WS);
  const acc = createAccountWithOpening(ledger, { workspaceId: WS, name: "Business Cash", type: "cash", openingPaise: 0, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "biz-open" });
  ledger = acc.state;
  const product: PosProduct = { id: "prod1", workspaceId: WS, categoryId: "cat1", name: "Meal", sku: "M1", pricePaise: 35000, taxBps: 500, stockQty: stock, isAvailable: true, archivedAt: null };
  const pos: PosState = {
    profile: { workspaceId: WS, name: "Demo Café", address: "", phone: "", email: "", taxId: "", currency: "INR", timezone: "Asia/Kolkata", receiptFooter: "", invoicePrefix: "INV-", defaultTaxBps: 500 },
    categories: [], products: [product], orders: [], payments: [], invoices: [],
    suppliers: [], held: [], nextInvoiceSeq: 1,
  };
  return { pos, ledger, bizAccId: acc.account.id, product };
}
const baseInput = (bizAccId: string) => ({
  workspaceId: WS, discountPaise: 0, orderType: "takeaway" as const,
  paymentMethod: "upi" as const, businessDate: "2026-12-15", actorId: "owner",
  role: "owner" as const, ledgerAccountId: bizAccId,
});

describe("ORB-002 duplicate cart lines", () => {
  it("aggregates duplicates before stock validation: 3+3 against stock 5 is rejected, stock unchanged", () => {
    const { pos, ledger, bizAccId } = fixture(5);
    expect(() => checkout(pos, ledger, {
      ...baseInput(bizAccId), lines: [{ productId: "prod1", quantity: 3 }, { productId: "prod1", quantity: 3 }],
      idempotencyKey: "dup-stock",
    })).toThrow(/Insufficient stock/);
    expect(pos.products[0].stockQty).toBe(5);
  });

  it("duplicate 1+1 totals equal merged quantity-2 totals including tax rounding", () => {
    const { pos } = fixture(10);
    pos.products[0].pricePaise = 101; pos.products[0].taxBps = 5000;
    const dup = computeCheckout(pos.products, [{ productId: "prod1", quantity: 1 }, { productId: "prod1", quantity: 1 }], 0);
    const merged = computeCheckout(pos.products, [{ productId: "prod1", quantity: 2 }], 0);
    expect(dup.items).toHaveLength(1);
    expect(dup.totalPaise).toBe(merged.totalPaise);
    expect(dup.taxPaise).toBe(101);
  });
});

describe("ORB-006 exact allocation and bounds", () => {
  it("allocation is exact and deterministic on remainder ties", () => {
    const mk = (id: string, price: number): PosProduct => ({
      id, workspaceId: WS, categoryId: null, name: id, sku: id, pricePaise: price,
      taxBps: 0, stockQty: null, isAvailable: true, archivedAt: null,
    });
    const products = [mk("a", 4), mk("b", 52), mk("c", 8), mk("d", 56)];
    const totals = computeCheckout(products, products.map((p) => ({ productId: p.id, quantity: 1 })), 5);
    const alloc = totals.items.map((i) => i.discountAllocatedPaise);
    expect(alloc.reduce((x, y) => x + y, 0)).toBe(5);
    // Exact shares: 20/120, 260/120, 40/120, 280/120 -> floors 0,2,0,2, remainders 20,20,40,40 (twelfths: tie c/d, larger line d first, then c)
    expect(alloc).toEqual([0, 2, 0, 3]); // one remainder paise; tie c/d broken to larger line d
  });

  it("rejects fractional/NaN discount, negative price, tax over 100%, unsafe totals", () => {
    const { pos, ledger, bizAccId } = fixture(10);
    expect(() => computeCheckout(pos.products, [{ productId: "prod1", quantity: 1 }], 101.5)).toThrow();
    expect(() => computeCheckout(pos.products, [{ productId: "prod1", quantity: 1 }], Number.NaN)).toThrow();
    const neg = [{ ...pos.products[0], pricePaise: -100 }];
    expect(() => computeCheckout(neg, [{ productId: "prod1", quantity: 1 }], 0)).toThrow(/negative price/);
    const tax = [{ ...pos.products[0], taxBps: 20000 }];
    expect(() => computeCheckout(tax, [{ productId: "prod1", quantity: 1 }], 0)).toThrow(/tax rate/);
    const huge = [{ ...pos.products[0], pricePaise: Number.MAX_SAFE_INTEGER }];
    expect(() => computeCheckout(huge, [{ productId: "prod1", quantity: 2 }], 0)).toThrow(/safe integer/);
    expect(() => checkout(pos, ledger, {
      ...baseInput(bizAccId), lines: [{ productId: "prod1", quantity: 1 }],
      paymentMethod: "cash", tenderedPaise: Number.NaN, idempotencyKey: "nan-tender",
    })).toThrow();
  });

  it("cashier 10% cap is exact: 1p discount on 5p subtotal is over the cap", () => {
    const { pos, ledger, bizAccId } = fixture(10);
    pos.products[0].pricePaise = 5; pos.products[0].taxBps = 0;
    expect(() => checkout(pos, ledger, {
      ...baseInput(bizAccId), role: "cashier", lines: [{ productId: "prod1", quantity: 1 }],
      discountPaise: 1, idempotencyKey: "cap-1",
    })).toThrow(/10%/);
  });
});

describe("ORB-005 checkout / owner-transfer idempotency", () => {
  it("same checkout key with different lines throws; exact replay duplicates", () => {
    const { pos, ledger, bizAccId } = fixture(10);
    const input = { ...baseInput(bizAccId), lines: [{ productId: "prod1", quantity: 1 }], idempotencyKey: "ck-K" };
    const r = checkout(pos, ledger, input);
    expect(checkout(r.pos, r.ledger, input).duplicate).toBe(true);
    expect(() => checkout(r.pos, r.ledger, { ...input, lines: [{ productId: "prod1", quantity: 2 }] }))
      .toThrow(/different payload/);
  });

  it("owner transfer same key different amount throws", () => {
    let ledger = seedCategories(emptyLedger(), "ws_biz");
    ledger = seedCategories(ledger, "ws_per");
    const biz = createAccountWithOpening(ledger, { workspaceId: "ws_biz", name: "Biz", type: "bank", openingPaise: 5000000, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "b-open" });
    ledger = biz.state;
    const per = createAccountWithOpening(ledger, { workspaceId: "ws_per", name: "Per", type: "bank", openingPaise: 0, openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "p-open" });
    ledger = per.state;
    const input = {
      kind: "draw" as const, businessWorkspaceId: "ws_biz", personalWorkspaceId: "ws_per",
      businessAccountId: biz.account.id, personalAccountId: per.account.id,
      amountPaise: 100000, occurredOn: "2026-12-12", actorId: "owner", idempotencyKey: "draw-K",
    };
    const r = postOwnerTransfer(ledger, [], input);
    expect(postOwnerTransfer(r.ledger, r.groups, input).duplicate).toBe(true);
    expect(() => postOwnerTransfer(r.ledger, r.groups, { ...input, amountPaise: 200000 }))
      .toThrow(/different payload/);
  });
});

describe("ORB-007 sales/refund reporting dates", () => {
  it("cross-month refund: sale day gross preserved, refund day negative, ledger reconciles", () => {
    const { pos, ledger, bizAccId } = fixture(10);
    const r = checkout(pos, ledger, {
      ...baseInput(bizAccId), lines: [{ productId: "prod1", quantity: 1 }],
      discountPaise: 2000, idempotencyKey: "sale-dec",
    });
    expect(r.order.totalPaise).toBe(34650);
    const refunded = refundOrder(r.pos, r.ledger, {
      orderId: r.order.id, reason: "Wrong order", actorId: "owner", role: "owner",
      businessDate: "2027-01-02", ledgerAccountId: bizAccId,
    });
    const dec = dailySales(refunded.pos, WS, "2026-12-15");
    const jan = dailySales(refunded.pos, WS, "2027-01-02");
    expect(dec.grossPaise).toBe(34650);
    expect(dec.netPaise).toBe(34650);
    expect(jan.grossPaise).toBe(0);
    expect(jan.refundsPaise).toBe(34650);
    expect(jan.netPaise).toBe(-34650);
    expect(monthlyFlows(refunded.ledger, WS, "2026-12").incomePaise).toBe(34650);
    expect(monthlyFlows(refunded.ledger, WS, "2027-01").incomePaise).toBe(-34650);
    expect(accountBalance(refunded.ledger, bizAccId)).toBe(0);
    expect(refunded.pos.orders[0].businessDate).toBe("2026-12-15");
    expect(refunded.pos.orders[0].refundBusinessDate).toBe("2027-01-02");
  });
});
