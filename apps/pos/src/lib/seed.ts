import {
  createInventoryItem, postOpeningStock, createRecipeDraft, activateRecipe,
  type PosState, type Role,
} from "@orbis/business";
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
  let pos: PosState = {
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
  // Stage B demo: Fixture-A ingredients (opening stock at known cost, no
  // payable) + an active Cappuccino recipe, so theoretical cost/margin,
  // checkout consumption and wastage are visible immediately. Tracked
  // products (sandwich/burger/…) stay on legacy stockQty so the ORB-018
  // cutover remains demo-able from the Inventory tab.
  const seedItem = (name: string, kind: "ingredient" | "packaging",
    baseUnit: "g" | "ml" | "pcs", qtyMilli: number, valuePaise: number) => {
    const created = createInventoryItem(pos, ledger, { workspaceId: BIZ_WS, name,
      kind, baseUnit, actorId: "demo-owner", role: "owner" });
    pos = created.pos; ledger = created.ledger;
    const opened = postOpeningStock(pos, ledger, { workspaceId: BIZ_WS,
      itemId: created.item.id, qtyMilli, valuePaise, businessDate: "2026-12-01",
      reason: "demo opening stock (fictional)", actorId: "demo-owner",
      role: "owner", idempotencyKey: `pos-seed-open-${name}` });
    pos = opened.pos; ledger = opened.ledger;
    return created.item.id;
  };
  const milk = seedItem("Milk", "ingredient", "ml", 25_000_000, 162500); // 25 L @ ₹65
  const beans = seedItem("Coffee Beans", "ingredient", "g", 2_000_000, 160000); // 2 kg @ ₹800
  const sugar = seedItem("Sugar", "ingredient", "g", 1_000_000, 6000); // 1 kg @ ₹60
  const cups = seedItem("Cups", "packaging", "pcs", 100_000, 40000); // 100 @ ₹4
  const cappuccino = pos.products.find((x) => x.name === "Cappuccino")!;
  const draft = createRecipeDraft(pos, ledger, { workspaceId: BIZ_WS,
    productId: cappuccino.id, actorId: "demo-owner", role: "owner",
    lines: [
      { itemId: milk, qtyMilli: 150_000 }, { itemId: beans, qtyMilli: 18_000 },
      { itemId: sugar, qtyMilli: 5_000 }, { itemId: cups, qtyMilli: 1_000 },
    ] });
  pos = draft.pos; ledger = draft.ledger;
  const active = activateRecipe(pos, ledger, { workspaceId: BIZ_WS,
    recipeId: draft.recipe.id, actorId: "demo-owner", role: "owner" });
  pos = active.pos; ledger = active.ledger;
  return { pos, ledger, role: "owner" };
}
export const settlementAccounts = (s: PosAppState) =>
  s.ledger.accounts.filter((a) => a.workspaceId === BIZ_WS && !a.archivedAt);
