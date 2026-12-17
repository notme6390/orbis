import { describe, it, expect } from "vitest";
import {
  checkout, adjustInventory, postOwnerTransfer, type PosState, type PosProduct,
} from "../index";
import {
  emptyLedger, seedCategories, createAccountWithOpening, type LedgerState,
} from "@orbis/personal";

const WS = "ws_business";
function fixture(stock: number | null = 5) {
  let ledger = seedCategories(emptyLedger(), WS);
  const acc = createAccountWithOpening(ledger, {
    workspaceId: WS, name: "Business Cash", type: "cash", openingPaise: 0,
    openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "biz-open",
  });
  ledger = acc.state;
  const product: PosProduct = {
    id: "prod1", workspaceId: WS, categoryId: null, name: "Meal", sku: "M1",
    pricePaise: 35000, taxBps: 500, stockQty: stock, isAvailable: true, archivedAt: null,
  };
  const pos: PosState = {
    profile: {
      workspaceId: WS, name: "Demo Café", address: "", phone: "", email: "", taxId: "",
      currency: "INR", timezone: "Asia/Kolkata", receiptFooter: "", invoicePrefix: "INV-",
      defaultTaxBps: 500,
    },
    categories: [], products: [product], orders: [], payments: [], invoices: [],
    suppliers: [], held: [], nextInvoiceSeq: 1, inventoryAdjustments: [],
  };
  return { pos, ledger, bizAccId: acc.account.id };
}

describe("Decision 06.3 atomic inventory adjustments", () => {
  it("adjusts with audit + idempotency; rejects cashier/negative/untracked-delta", () => {
    const { pos, ledger } = fixture(5);
    const input = {
      workspaceId: WS, productId: "prod1", deltaQty: 10, reason: "Delivery",
      actorId: "owner", role: "manager" as const, idempotencyKey: "adj-1",
    };
    const r = adjustInventory(pos, ledger, input);
    expect(r.pos.products[0].stockQty).toBe(15);
    expect(r.ledger.audit.some((a) => a.action === "pos.inventory_adjusted")).toBe(true);
    const replay = adjustInventory(r.pos, r.ledger, input);
    expect(replay.duplicate).toBe(true);
    expect(replay.pos.products[0].stockQty).toBe(15);
    expect(() => adjustInventory(r.pos, r.ledger, { ...input, deltaQty: 3 })).toThrow(/different payload/);
    expect(() => adjustInventory(pos, ledger, { ...input, role: "cashier", idempotencyKey: "adj-2" })).toThrow(/Cashiers/);
    expect(() => adjustInventory(pos, ledger, { ...input, deltaQty: -6, idempotencyKey: "adj-3" })).toThrow(/negative/);
    expect(() => adjustInventory(pos, ledger, { ...input, deltaQty: 1.5, idempotencyKey: "adj-4" })).toThrow(/non-zero integer/);
    const untracked = fixture(null);
    expect(() => adjustInventory(untracked.pos, untracked.ledger, { ...input, idempotencyKey: "adj-5" })).toThrow(/untracked/);
    const started = adjustInventory(untracked.pos, untracked.ledger, {
      workspaceId: WS, productId: "prod1", resultingQty: 20, reason: "First count",
      actorId: "owner", role: "owner", idempotencyKey: "adj-6",
    });
    expect(started.pos.products[0].stockQty).toBe(20);
  });
});

describe("Decision 06.1/06.6 archived workspace + legacy order replay", () => {
  it("checkout rejects archived workspace", () => {
    const { pos, ledger, bizAccId } = fixture(5);
    const archived: LedgerState = {
      ...ledger,
      workspaces: [{ id: WS, type: "business", name: "Café", timezone: "Asia/Kolkata", archivedAt: "2026-12-10T00:00:00Z" }],
    };
    expect(() => checkout(pos, archived, {
      workspaceId: WS, lines: [{ productId: "prod1", quantity: 1 }], discountPaise: 0,
      orderType: "takeaway", paymentMethod: "upi", businessDate: "2026-12-15",
      actorId: "owner", role: "owner", idempotencyKey: "arch-ck", ledgerAccountId: bizAccId,
    })).toThrow(/archived and read-only/);
  });

  it("legacy order key: exact replay duplicates, changed lines throw", () => {
    const { pos, ledger, bizAccId } = fixture(10);
    const input = {
      workspaceId: WS, lines: [{ productId: "prod1", quantity: 1 }], discountPaise: 0,
      orderType: "takeaway" as const, paymentMethod: "upi" as const,
      businessDate: "2026-12-15", actorId: "owner", role: "owner" as const,
      idempotencyKey: "legacy-ck", ledgerAccountId: bizAccId,
    };
    const r = checkout(pos, ledger, input);
    const legacyPos: PosState = JSON.parse(JSON.stringify(r.pos));
    delete legacyPos.orders[0].payloadHash;
    expect(checkout(legacyPos, r.ledger, input).duplicate).toBe(true);
    expect(() => checkout(legacyPos, r.ledger, {
      ...input, lines: [{ productId: "prod1", quantity: 2 }],
    })).toThrow(/different payload/);
  });
});

describe("Decision 04 owner-only transfers", () => {
  it("admin/manager/cashier actorRole is rejected in the domain", () => {
    let ledger = seedCategories(emptyLedger(), "ws_biz");
    ledger = seedCategories(ledger, "ws_per");
    const biz = createAccountWithOpening(ledger, {
      workspaceId: "ws_biz", name: "Biz", type: "bank", openingPaise: 5000000,
      openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "b-open",
    });
    ledger = biz.state;
    const per = createAccountWithOpening(ledger, {
      workspaceId: "ws_per", name: "Per", type: "bank", openingPaise: 0,
      openingOn: "2026-12-01", actorId: "owner", idempotencyKey: "p-open",
    });
    ledger = per.state;
    const base = {
      kind: "draw" as const, businessWorkspaceId: "ws_biz", personalWorkspaceId: "ws_per",
      businessAccountId: biz.account.id, personalAccountId: per.account.id,
      amountPaise: 100000, occurredOn: "2026-12-12", actorId: "someone",
      idempotencyKey: "draw-role",
    };
    for (const role of ["admin", "manager", "cashier"] as const) {
      expect(() => postOwnerTransfer(ledger, [], { ...base, actorRole: role })).toThrow(/owner-only/);
    }
    expect(postOwnerTransfer(ledger, [], { ...base, actorRole: "owner" }).duplicate).toBe(false);
  });
});
