import { describe, it, expect } from "vitest";
import {
  emptyLedger, seedCategories, createAccountWithOpening, postTransaction, postTransfer,
  reverseTransaction, accountBalance, netWorth, dashboardMetrics, refundableRemainingPaise,
  createDebtWithLiability, recordDebtPayment, categorySpending, UNCATEGORISED, type LedgerState,
} from "../index";

const WS = "ws_personal", ACTOR = "user1";
function fixture() {
  let s = seedCategories(emptyLedger(), WS);
  const foodCat = s.categories.find((c) => c.name === "Food & Dining")!.id;
  const salaryCat = s.categories.find((c) => c.name === "Salary")!.id;
  const a = createAccountWithOpening(s, { workspaceId: WS, name: "Bank", type: "bank", openingPaise: 5000000, openingOn: "2026-12-01", actorId: ACTOR, idempotencyKey: "open-a" });
  s = a.state;
  return { state: s, aId: a.account.id, foodCat, salaryCat };
}

describe("ORB-001 debt accounting", () => {
  it("pre-existing loan reduces net worth; EMI splits principal/interest exactly", () => {
    let { state, aId, foodCat } = fixture(); // bank ₹50,000
    const r = createDebtWithLiability(state, {
      workspaceId: WS, name: "Personal loan", lender: "Demo Bank", principalPaise: 16400000,
      outstandingPaise: 16400000, interestRateBps: 1100, emiPaise: 870000, dueDay: 5,
      openedOn: "2026-12-01", actorId: ACTOR, idempotencyKey: "debt-1",
    });
    state = r.state;
    expect(netWorth(state, WS)).toBe(5000000 - 16400000); // −₹1,14,000
    const pay = recordDebtPayment(state, {
      workspaceId: WS, debtId: r.debt.id, fromAccountId: aId, totalPaise: 870000,
      interestPaise: 100000, categoryId: foodCat, occurredOn: "2026-12-05",
      actorId: ACTOR, idempotencyKey: "emi-1",
    });
    state = pay.state;
    expect(accountBalance(state, aId)).toBe(5000000 - 870000); // cash −₹8,700
    expect(state.debts[0].outstandingPaise).toBe(16400000 - 770000);
    expect(dashboardMetrics(state, WS, "2026-12").expensePaise).toBe(100000); // interest only
    expect(netWorth(state, WS)).toBe(5000000 - 16400000 - 100000); // falls by interest only
    // Exact replay posts once; changed payload with same key throws (ORB-005).
    expect(recordDebtPayment(state, {
      workspaceId: WS, debtId: r.debt.id, fromAccountId: aId, totalPaise: 870000,
      interestPaise: 100000, categoryId: foodCat, occurredOn: "2026-12-05",
      actorId: ACTOR, idempotencyKey: "emi-1",
    }).duplicate).toBe(true);
    expect(() => recordDebtPayment(state, {
      workspaceId: WS, debtId: r.debt.id, fromAccountId: aId, totalPaise: 900000,
      interestPaise: 100000, categoryId: foodCat, occurredOn: "2026-12-05",
      actorId: ACTOR, idempotencyKey: "emi-1",
    })).toThrow(/different payload/);
    // Overpayment of principal is rejected, not clamped.
    expect(() => recordDebtPayment(state, {
      workspaceId: WS, debtId: r.debt.id, fromAccountId: aId, totalPaise: 99999999,
      interestPaise: 0, categoryId: null, occurredOn: "2026-12-06",
      actorId: ACTOR, idempotencyKey: "emi-over",
    })).toThrow(/exceeds outstanding/);
    // Reversing the payment restores cash, outstanding and expense.
    state = reverseTransaction(state, { workspaceId: WS, transactionId: pay.transaction.id, occurredOn: "2026-12-07", reason: "bounced", actorId: ACTOR, idempotencyKey: "rev-emi" }).state;
    expect(accountBalance(state, aId)).toBe(5000000);
    expect(state.debts[0].outstandingPaise).toBe(16400000);
    expect(dashboardMetrics(state, WS, "2026-12").expensePaise).toBe(0);
  });

  it("new borrowing: proceeds raise cash and liability equally, no income, net worth unchanged", () => {
    let { state, aId } = fixture();
    const before = netWorth(state, WS);
    const r = createDebtWithLiability(state, {
      workspaceId: WS, name: "New loan", lender: "Demo Bank", principalPaise: 10000000,
      outstandingPaise: 10000000, interestRateBps: 1000, emiPaise: 0, dueDay: 1,
      openedOn: "2026-12-02", proceedsAccountId: aId, proceedsPaise: 10000000,
      actorId: ACTOR, idempotencyKey: "debt-new",
    });
    state = r.state;
    expect(accountBalance(state, aId)).toBe(15000000);
    expect(netWorth(state, WS)).toBe(before);
    expect(dashboardMetrics(state, WS, "2026-12").incomePaise).toBe(0);
  });

  it("legacy unlinked debt still reduces net worth", () => {
    const { state } = fixture();
    const s: LedgerState = JSON.parse(JSON.stringify(state));
    s.debts.push({ id: "legacy", workspaceId: WS, name: "Old loan", lender: "X", principalPaise: 20000000, outstandingPaise: 16400000, interestRateBps: 1100, emiPaise: 870000, dueDay: 5, archivedAt: null });
    expect(netWorth(s, WS)).toBe(5000000 - 16400000);
  });
});

describe("ORB-003 refund validation", () => {
  it("cumulative partial refunds cannot exceed the original expense", () => {
    let { state, aId, foodCat } = fixture();
    const exp = postTransaction(state, { workspaceId: WS, type: "expense", accountId: aId, categoryId: foodCat, amountPaise: 200000, occurredOn: "2026-12-06", description: "Shoes", actorId: ACTOR, idempotencyKey: "exp-1" });
    state = exp.state;
    state = postTransaction(state, { workspaceId: WS, type: "refund", accountId: aId, categoryId: foodCat, amountPaise: 120000, occurredOn: "2026-12-10", description: "r1", refundOfId: exp.transaction.id, actorId: ACTOR, idempotencyKey: "ref-1" }).state;
    expect(refundableRemainingPaise(state, exp.transaction.id)).toBe(80000);
    state = postTransaction(state, { workspaceId: WS, type: "refund", accountId: aId, categoryId: foodCat, amountPaise: 80000, occurredOn: "2026-12-11", description: "r2", refundOfId: exp.transaction.id, actorId: ACTOR, idempotencyKey: "ref-2" }).state;
    expect(() => postTransaction(state, { workspaceId: WS, type: "refund", accountId: aId, categoryId: foodCat, amountPaise: 100, occurredOn: "2026-12-12", description: "r3", refundOfId: exp.transaction.id, actorId: ACTOR, idempotencyKey: "ref-3" }))
      .toThrow(/exceeds refundable/);
  });

  it("rejects missing, cross-workspace, income-linked and pre-dated refunds", () => {
    let { state, aId, foodCat, salaryCat } = fixture();
    const inc = postTransaction(state, { workspaceId: WS, type: "income", accountId: aId, categoryId: salaryCat, amountPaise: 100000, occurredOn: "2026-12-05", description: "Salary", actorId: ACTOR, idempotencyKey: "inc-1" });
    state = inc.state;
    const base = { workspaceId: WS, type: "refund" as const, accountId: aId, categoryId: foodCat, amountPaise: 1000, occurredOn: "2026-12-10", description: "r", actorId: ACTOR };
    expect(() => postTransaction(state, { ...base, refundOfId: "does-not-exist", idempotencyKey: "bad-1" })).toThrow(/not found/);
    expect(() => postTransaction(state, { ...base, refundOfId: inc.transaction.id, idempotencyKey: "bad-2" })).toThrow(/must link to an expense/);
    const exp = postTransaction(state, { workspaceId: WS, type: "expense", accountId: aId, categoryId: foodCat, amountPaise: 50000, occurredOn: "2026-12-20", description: "Late", actorId: ACTOR, idempotencyKey: "exp-late" });
    state = exp.state;
    expect(() => postTransaction(state, { ...base, refundOfId: exp.transaction.id, idempotencyKey: "bad-3" })).toThrow(/before the original/);
    expect(() => postTransaction(state, { ...base, workspaceId: "other_ws", refundOfId: exp.transaction.id, idempotencyKey: "bad-4" })).toThrow();
  });
});

describe("ORB-005 idempotency payload mismatch", () => {
  it("same key with different amount/type/operation throws; exact replay duplicates", () => {
    let { state, aId, foodCat, salaryCat } = fixture();
    const input = { workspaceId: WS, type: "income" as const, accountId: aId, categoryId: salaryCat, amountPaise: 100000, occurredOn: "2026-12-05", description: "Salary", actorId: ACTOR, idempotencyKey: "K" };
    state = postTransaction(state, input).state;
    expect(postTransaction(state, input).duplicate).toBe(true);
    expect(() => postTransaction(state, { ...input, amountPaise: 900000 })).toThrow(/different payload/);
    expect(() => postTransaction(state, { ...input, type: "expense", categoryId: foodCat })).toThrow(/different payload/);
    expect(() => postTransfer(state, { workspaceId: WS, fromAccountId: aId, toAccountId: aId, amountPaise: 1000, occurredOn: "2026-12-05", description: "t", actorId: ACTOR, idempotencyKey: "K" })).toThrow(/different payload/);
  });

  it("zero-opening account creation is idempotent and payload-checked", () => {
    const { state } = fixture();
    const input = { workspaceId: WS, name: "Cash", type: "cash" as const, openingPaise: 0, openingOn: "2026-12-01", actorId: ACTOR, idempotencyKey: "zero-1" };
    const first = createAccountWithOpening(state, input);
    const second = createAccountWithOpening(first.state, input);
    expect(second.duplicate).toBe(true);
    expect(second.account.id).toBe(first.account.id);
    expect(() => createAccountWithOpening(first.state, { ...input, name: "Bank2", openingPaise: 5000000 })).toThrow(/different payload/);
  });
});

describe("uncategorised spending", () => {
  it("shows uncategorised expense in categorySpending", () => {
    let { state, aId } = fixture();
    const r = postTransaction(state, { workspaceId: WS, type: "expense", accountId: aId,
      categoryId: null, amountPaise: 12300, occurredOn: "2026-12-10",
      description: "Misc", actorId: ACTOR, idempotencyKey: "uncat-1" });
    state = r.state;
    expect(categorySpending(state, WS, "2026-12"))
      .toContainEqual({ categoryId: UNCATEGORISED, spentPaise: 12300 });
  });
});
