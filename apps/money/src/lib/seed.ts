import {
  emptyLedger, seedCategories, createAccountWithOpening, postTransaction, postTransfer,
  currentMonthIST, nextMonth, uid, createDebtWithLiability, type LedgerState,
} from "@orbis/personal";

export const WORKSPACE_ID = "ws_personal_demo";

/** Fictional demo seed — labelled in UI. Dates relative to the current IST month. */
export function demoSeed(): LedgerState {
  const month = currentMonthIST();
  const d = (day: number) => `${month}-${String(Math.min(day, 28)).padStart(2, "0")}`;
  let s = seedCategories(emptyLedger(), WORKSPACE_ID);
  s.workspaces = [{ id: WORKSPACE_ID, type: "personal", name: "Personal (demo)", timezone: "Asia/Kolkata", archivedAt: null }];
  const cat = (name: string) => s.categories.find((c) => c.name === name)!.id;
  const bank = createAccountWithOpening(s, { workspaceId: WORKSPACE_ID, name: "Demo Bank Account", type: "bank", openingPaise: 4200000, openingOn: d(1), actorId: "demo-user", idempotencyKey: "seed-bank" });
  s = bank.state;
  const cash = createAccountWithOpening(s, { workspaceId: WORKSPACE_ID, name: "Cash Wallet", type: "cash", openingPaise: 350000, openingOn: d(1), actorId: "demo-user", idempotencyKey: "seed-cash" });
  s = cash.state;
  const card = createAccountWithOpening(s, { workspaceId: WORKSPACE_ID, name: "Demo Credit Card", type: "credit_card", openingPaise: 625000, openingOn: d(1), actorId: "demo-user", idempotencyKey: "seed-card", creditLimitPaise: 10000000, dueDay: 15 });
  s = card.state;
  const post = (type: "income" | "expense", accountId: string, category: string, rupees: number, day: number, desc: string, key: string) => {
    s = postTransaction(s, { workspaceId: WORKSPACE_ID, type, accountId, categoryId: cat(category), amountPaise: rupees * 100, occurredOn: d(day), description: desc, actorId: "demo-user", idempotencyKey: key }).state;
  };
  post("income", bank.account.id, "Salary", 65000, 2, "Demo salary (fictional)", "seed-salary");
  post("expense", bank.account.id, "Housing & Rent", 15000, 3, "Demo rent", "seed-rent");
  post("expense", cash.account.id, "Food & Dining", 2450, 5, "Demo groceries", "seed-food");
  post("expense", bank.account.id, "Utilities", 1899, 6, "Demo electricity + internet", "seed-util");
  post("expense", card.account.id, "Shopping", 3999, 7, "Demo card purchase", "seed-shop");
  post("expense", cash.account.id, "Transport", 850, 8, "Demo fuel", "seed-fuel");
  s = postTransfer(s, { workspaceId: WORKSPACE_ID, fromAccountId: bank.account.id, toAccountId: cash.account.id, amountPaise: 500000, occurredOn: d(4), description: "ATM withdrawal (recorded)", actorId: "demo-user", idempotencyKey: "seed-transfer" }).state;
  s.budgets.push(
    { id: uid("bud"), workspaceId: WORKSPACE_ID, categoryId: cat("Food & Dining"), month, limitPaise: 800000 },
    { id: uid("bud"), workspaceId: WORKSPACE_ID, categoryId: cat("Shopping"), month, limitPaise: 500000 },
    { id: uid("bud"), workspaceId: WORKSPACE_ID, categoryId: cat("Transport"), month, limitPaise: 300000 },
  );
  const goalId = uid("goal");
  s.goals.push({ id: goalId, workspaceId: WORKSPACE_ID, name: "Emergency Fund (demo)", targetPaise: 20000000, deadline: `${Number(month.slice(0, 4)) + 1}-${month.slice(5)}-01`, archivedAt: null });
  s.goalContributions.push({ id: uid("gc"), goalId, workspaceId: WORKSPACE_ID, amountPaise: 4500000, occurredOn: d(2), note: "Demo contribution (earmark, not an expense)" });
  // ORB-127: rent is already paid on day 3 (seed-rent expense), so the
  // next due date is next month — not day 3 again, which read as overdue.
  s.recurring.push(
    { id: uid("rec"), workspaceId: WORKSPACE_ID, name: "Demo streaming subscription", kind: "subscription", amountPaise: 49900, categoryId: cat("Subscriptions"), accountId: card.account.id, frequency: "monthly", nextDueOn: d(20), lastPaidOn: null, archivedAt: null },
    { id: uid("rec"), workspaceId: WORKSPACE_ID, name: "Demo rent", kind: "bill", amountPaise: 1500000, categoryId: cat("Housing & Rent"), accountId: bank.account.id, frequency: "monthly", nextDueOn: `${nextMonth(month)}-03`, lastPaidOn: d(3), archivedAt: null },
  );
  s = createDebtWithLiability(s, { workspaceId: WORKSPACE_ID, name: "Demo personal loan", lender: "Demo Bank", principalPaise: 20000000, outstandingPaise: 16400000, interestRateBps: 1100, emiPaise: 870000, dueDay: 5, openedOn: d(1), actorId: "demo-user", idempotencyKey: "seed-debt" }).state;
  return s;
}
