import type { OwnerTransferGroup, Role } from "@orbis/business";
import { postOwnerTransfer } from "@orbis/business";
import {
  emptyLedger, seedCategories, createAccountWithOpening, postTransaction,
  currentMonthIST, type LedgerState,
} from "@orbis/personal";

export const BIZ_WS = "ws_business_demo";
export const PER_WS = "ws_personal_demo";
export interface OneAppState {
  ledger: LedgerState; groups: OwnerTransferGroup[];
  role: Role; businessName: string;
}

/** Fictional demo: business + personal workspaces of one sole proprietor. */
export function demoSeed(): OneAppState {
  const month = currentMonthIST();
  const d = (day: number) => `${month}-${String(Math.min(day, 28)).padStart(2, "0")}`;
  let ledger = seedCategories(emptyLedger(), BIZ_WS);
  ledger = seedCategories(ledger, PER_WS);
  ledger.workspaces = [
    { id: BIZ_WS, type: "business", name: "Demo Café (fictional)", timezone: "Asia/Kolkata", archivedAt: null },
    { id: PER_WS, type: "personal", name: "Personal (demo)", timezone: "Asia/Kolkata", archivedAt: null },
  ];
  const cat = (ws: string, name: string) => ledger.categories.find((c) => c.workspaceId === ws && c.name === name)!.id;
  const biz = createAccountWithOpening(ledger, { workspaceId: BIZ_WS, name: "Business Bank", type: "bank", openingPaise: 6700000, openingOn: d(1), actorId: "demo-owner", idempotencyKey: "one-biz-open" });
  ledger = biz.state;
  const bizCash = createAccountWithOpening(ledger, { workspaceId: BIZ_WS, name: "Business Cash", type: "cash", openingPaise: 2500000, openingOn: d(1), actorId: "demo-owner", idempotencyKey: "one-bizcash-open" });
  ledger = bizCash.state;
  const per = createAccountWithOpening(ledger, { workspaceId: PER_WS, name: "Personal Bank", type: "bank", openingPaise: 2500000, openingOn: d(1), actorId: "demo-owner", idempotencyKey: "one-per-open" });
  ledger = per.state;
  const post = (ws: string, type: "income" | "expense", accountId: string, category: string, rupees: number, day: number, desc: string, key: string) => {
    ledger = postTransaction(ledger, { workspaceId: ws, type, accountId, categoryId: cat(ws, category), amountPaise: rupees * 100, occurredOn: d(day), description: desc, actorId: "demo-owner", idempotencyKey: key }).state;
  };
  post(BIZ_WS, "income", biz.account.id, "Other Income", 96000, 6, "Demo café sales receipts (fictional)", "one-biz-sales");
  post(BIZ_WS, "expense", biz.account.id, "Housing & Rent", 22000, 3, "Demo shop rent", "one-biz-rent");
  post(BIZ_WS, "expense", bizCash.account.id, "Food & Dining", 18400, 7, "Demo supplies", "one-biz-supplies");
  post(PER_WS, "expense", per.account.id, "Food & Dining", 6200, 8, "Demo household groceries", "one-per-food");
  post(PER_WS, "expense", per.account.id, "Utilities", 2100, 9, "Demo home utilities", "one-per-util");
  const r = postOwnerTransfer(ledger, [], {
    kind: "draw", businessWorkspaceId: BIZ_WS, personalWorkspaceId: PER_WS,
    businessAccountId: biz.account.id, personalAccountId: per.account.id,
    amountPaise: 3000000, occurredOn: d(10), actorId: "demo-owner", idempotencyKey: "one-draw-seed",
  });
  return { ledger: r.ledger, groups: r.groups, role: "owner", businessName: "Demo Café (fictional)" };
}
