import type { PosState, Role } from "@orbis/business";
import {
  emptyLedger, seedCategories, createAccountWithOpening, uid, type LedgerState,
} from "@orbis/personal";

export const BIZ_WS = "ws_business_demo";
export interface PosAppState { pos: PosState; ledger: LedgerState; role: Role; }

/** Fictional demo café — labelled in UI. */
export function demoSeed(): PosAppState {
  let ledger = seedCategories(emptyLedger(), BIZ_WS);
  ledger.workspaces = [{ id: BIZ_WS, type: "business", name: "Demo Café (fictional)", timezone: "Asia/Kolkata", archivedAt: null }];
  const cash = createAccountWithOpening(ledger, { workspaceId: BIZ_WS, name: "Business Cash", type: "cash", openingPaise: 500000, openingOn: "2026-12-01", actorId: "demo-owner", idempotencyKey: "pos-seed-cash" });
  ledger = cash.state;
  const bank = createAccountWithOpening(ledger, { workspaceId: BIZ_WS, name: "Business Bank / UPI", type: "bank", openingPaise: 12500000, openingOn: "2026-12-01", actorId: "demo-owner", idempotencyKey: "pos-seed-bank" });
  ledger = bank.state;
  const cats = [
    { id: uid("pcat"), workspaceId: BIZ_WS, name: "Coffee", archivedAt: null },
    { id: uid("pcat"), workspaceId: BIZ_WS, name: "Food", archivedAt: null },
    { id: uid("pcat"), workspaceId: BIZ_WS, name: "Bakery", archivedAt: null },
  ];
  const prod = (name: string, rupees: number, catIdx: number, stock: number | null, taxBps = 500) => ({
    id: uid("prod"), workspaceId: BIZ_WS, categoryId: cats[catIdx].id, name,
    sku: name.slice(0, 3).toUpperCase() + "-" + Math.floor(100 + Math.random() * 900),
    pricePaise: rupees * 100, taxBps, stockQty: stock, isAvailable: true, archivedAt: null,
  });
  const pos: PosState = {
    profile: {
      workspaceId: BIZ_WS, name: "Demo Café (fictional)", address: "Demo address, Kerala",
      phone: "", email: "", taxId: "", currency: "INR", timezone: "Asia/Kolkata",
      receiptFooter: "Thank you for visiting!", invoicePrefix: "INV-", defaultTaxBps: 500,
    },
    categories: cats,
    products: [
      prod("Espresso", 120, 0, null), prod("Cappuccino", 180, 0, null),
      prod("Cold Coffee", 220, 0, null), prod("Masala Chai", 60, 0, null),
      prod("Veg Sandwich", 150, 1, 24), prod("Chicken Burger", 250, 1, 18),
      prod("Pasta Alfredo", 350, 1, 12), prod("Croissant", 110, 2, 20),
      prod("Chocolate Cake Slice", 140, 2, 8), prod("Brownie", 90, 2, 3),
    ],
    orders: [], payments: [], invoices: [],
    suppliers: [{ id: uid("sup"), workspaceId: BIZ_WS, name: "Demo Dairy Supplier", phone: "",
      contactPerson: "Demo Contact", email: "", address: "", category: "dairy", notes: "",
      archivedAt: null, createdBy: "demo-owner" }],
    staffMembers: [{ userId: "demo-owner", email: "owner@demo.invalid", role: "owner", joinedAt: "2026-12-01" }],
    staffInvitations: [],
    held: [], nextInvoiceSeq: 1, inventoryAdjustments: [],
    refunds: [], creditNotes: [], nextCreditNoteSeq: 1,
  };
  return { pos, ledger, role: "owner" };
}
export const settlementAccounts = (s: PosAppState) =>
  s.ledger.accounts.filter((a) => a.workspaceId === BIZ_WS && !a.archivedAt);
