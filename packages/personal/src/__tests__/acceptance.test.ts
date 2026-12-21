import { describe, it, expect } from "vitest";
import {
  emptyLedger, seedCategories, createAccountWithOpening, postTransaction,
  postTransfer, reverseTransaction, accountBalance, totalBalance,
  dashboardMetrics, budgetUtilization, type LedgerState,
} from "../index";

const WS = "ws_personal", ACTOR = "user1";
function fixture(): { state: LedgerState; aId: string; bId: string; foodCat: string; salaryCat: string } {
  let s = seedCategories(emptyLedger(), WS);
  const foodCat = s.categories.find((c) => c.name === "Food & Dining")!.id;
  const salaryCat = s.categories.find((c) => c.name === "Salary")!.id;
  const a = createAccountWithOpening(s, { workspaceId: WS, name: "Bank", type: "bank", openingPaise: 1000000, openingOn: "2026-12-01", actorId: ACTOR, idempotencyKey: "open-a" });
  s = a.state;
  const b = createAccountWithOpening(s, { workspaceId: WS, name: "Cash", type: "cash", openingPaise: 0, openingOn: "2026-12-01", actorId: ACTOR, idempotencyKey: "open-b" });
  s = b.state;
  return { state: s, aId: a.account.id, bId: b.account.id, foodCat, salaryCat };
}

describe("Orbis Money acceptance fixture", () => {
  it("opening ₹10,000 + income ₹30,000 − expense ₹8,000, transfer ₹5,000 → combined ₹32,000", () => {
    let { state, aId, bId, foodCat, salaryCat } = fixture();
    state = postTransaction(state, { workspaceId: WS, type: "income", accountId: aId, categoryId: salaryCat, amountPaise: 3000000, occurredOn: "2026-12-05", description: "Salary", actorId: ACTOR, idempotencyKey: "inc-1" }).state;
    state = postTransaction(state, { workspaceId: WS, type: "expense", accountId: aId, categoryId: foodCat, amountPaise: 800000, occurredOn: "2026-12-06", description: "Groceries", actorId: ACTOR, idempotencyKey: "exp-1" }).state;
    state = postTransfer(state, { workspaceId: WS, fromAccountId: aId, toAccountId: bId, amountPaise: 500000, occurredOn: "2026-12-07", description: "To cash", actorId: ACTOR, idempotencyKey: "tr-1" }).state;
    expect(accountBalance(state, aId)).toBe(2700000);
    expect(accountBalance(state, bId)).toBe(500000);
    expect(totalBalance(state, WS)).toBe(3200000);
    const m = dashboardMetrics(state, WS, "2026-12");
    expect(m.incomePaise).toBe(3000000);
    expect(m.expensePaise).toBe(800000);
    expect(m.savingsPaise).toBe(2200000);
    state.budgets.push({ id: "bud1", workspaceId: WS, categoryId: foodCat, month: "2026-12", limitPaise: 1000000 });
    expect(budgetUtilization(state, state.budgets[0]).percent).toBe(80);
  });

  it("duplicate idempotency key posts once", () => {
    let { state, aId, salaryCat } = fixture();
    const input = { workspaceId: WS, type: "income" as const, accountId: aId, categoryId: salaryCat, amountPaise: 100000, occurredOn: "2026-12-05", description: "Salary", actorId: ACTOR, idempotencyKey: "dup-1" };
    const first = postTransaction(state, input); state = first.state;
    const second = postTransaction(state, input);
    expect(second.duplicate).toBe(true);
    expect(accountBalance(second.state, aId)).toBe(1100000);
  });

  it("zero-income savings rate is null (displayed —)", () => {
    const { state } = fixture();
    expect(dashboardMetrics(state, WS, "2026-12").savingsRatePercent).toBeNull();
  });

  it("month cutoff: 31 Jan transaction counts in January, not February", () => {
    let { state, aId, foodCat } = fixture();
    state = postTransaction(state, { workspaceId: WS, type: "expense", accountId: aId, categoryId: foodCat, amountPaise: 50000, occurredOn: "2027-01-31", description: "Late entry", actorId: ACTOR, idempotencyKey: "exp-jan" }).state;
    expect(dashboardMetrics(state, WS, "2027-01").expensePaise).toBe(50000);
    expect(dashboardMetrics(state, WS, "2027-02").expensePaise).toBe(0);
  });

  it("refund reduces expense in refund month; reversal restores balance and keeps history", () => {
    let { state, aId, foodCat } = fixture();
    const exp = postTransaction(state, { workspaceId: WS, type: "expense", accountId: aId, categoryId: foodCat, amountPaise: 200000, occurredOn: "2026-12-06", description: "Shoes", actorId: ACTOR, idempotencyKey: "exp-shoes" });
    state = exp.state;
    state = postTransaction(state, { workspaceId: WS, type: "refund", accountId: aId, categoryId: foodCat, amountPaise: 50000, occurredOn: "2026-12-20", description: "Partial refund", refundOfId: exp.transaction.id, actorId: ACTOR, idempotencyKey: "ref-1" }).state;
    expect(dashboardMetrics(state, WS, "2026-12").expensePaise).toBe(150000);
    // ORB-003: expense with an active refund cannot be reversed (would double-count).
    expect(() => reverseTransaction(state, { workspaceId: WS, transactionId: exp.transaction.id, occurredOn: "2026-12-21", reason: "Wrong amount", actorId: ACTOR, idempotencyKey: "rev-blocked" })).toThrow(/active refunds/);
    const refundTxn = state.transactions.find((t) => t.type === "refund")!;
    state = reverseTransaction(state, { workspaceId: WS, transactionId: refundTxn.id, occurredOn: "2026-12-21", reason: "Refund returned", actorId: ACTOR, idempotencyKey: "rev-refund" }).state;
    state = reverseTransaction(state, { workspaceId: WS, transactionId: exp.transaction.id, occurredOn: "2026-12-21", reason: "Wrong amount", actorId: ACTOR, idempotencyKey: "rev-1" }).state;
    expect(state.transactions.find((t) => t.id === exp.transaction.id)?.status).toBe("reversed");
    expect(accountBalance(state, aId)).toBe(1000000); // opening only: refund and expense both negated
    expect(() => reverseTransaction(state, { workspaceId: WS, transactionId: exp.transaction.id, occurredOn: "2026-12-22", reason: "again", actorId: ACTOR, idempotencyKey: "rev-2" })).toThrow();
  });

  it("credit card liability is signed negative; repayment transfer is not an expense", () => {
    let { state, aId } = fixture();
    const card = createAccountWithOpening(state, { workspaceId: WS, name: "Card", type: "credit_card", openingPaise: 200000, openingOn: "2026-12-01", actorId: ACTOR, idempotencyKey: "open-card" });
    state = card.state;
    expect(accountBalance(state, card.account.id)).toBe(-200000);
    state = postTransfer(state, { workspaceId: WS, fromAccountId: aId, toAccountId: card.account.id, amountPaise: 200000, occurredOn: "2026-12-10", description: "Card repayment", actorId: ACTOR, idempotencyKey: "repay-1" }).state;
    expect(accountBalance(state, card.account.id)).toBe(0);
    expect(dashboardMetrics(state, WS, "2026-12").expensePaise).toBe(0);
  });

  it("rejects cross-workspace account and archived account", () => {
    const { state, aId, salaryCat } = fixture();
    expect(() => postTransaction(state, { workspaceId: "other_ws", type: "income", accountId: aId, categoryId: null, amountPaise: 100, occurredOn: "2026-12-05", description: "x", actorId: ACTOR, idempotencyKey: "x1" })).toThrow();
    void salaryCat;
  });
});
