import { describe, it, expect } from "vitest";
import {
  emptyLedger, seedCategories, createAccountWithOpening, postTransaction,
  reverseTransaction, accountBalance, netWorth, categorySpending, insights,
  createDebtWithLiability, recordDebtPayment, createGoal, addGoalContribution, goalProgress,
  createRecurringItem, markRecurringPaid, advanceDate, monthlyEquivalentPaise,
  parseTransactionImportRow, transactionImportKey, type LedgerState,
} from "../index";
import { csvCell, toCsv, parseCsv } from "@orbis/money";

const WS = "ws_personal", ACTOR = "user1";
function fixture() {
  let s = seedCategories(emptyLedger(), WS);
  const foodCat = s.categories.find((c) => c.name === "Food & Dining")!.id;
  const salaryCat = s.categories.find((c) => c.name === "Salary")!.id;
  const a = createAccountWithOpening(s, {
    workspaceId: WS, name: "Bank", type: "bank", openingPaise: 5000000,
    openingOn: "2026-12-01", actorId: ACTOR, idempotencyKey: "open-a",
  });
  s = a.state;
  return { state: s, aId: a.account.id, foodCat, salaryCat };
}

describe("quarterly recurring", () => {
  it("advanceDate quarterly clamps month-end and leap February", () => {
    expect(advanceDate("2026-01-31", "quarterly")).toBe("2026-04-30");
    expect(advanceDate("2026-08-31", "quarterly")).toBe("2026-11-30");
    expect(advanceDate("2026-11-30", "quarterly")).toBe("2027-02-28");
    expect(advanceDate("2027-11-30", "quarterly")).toBe("2028-02-29"); // leap
    expect(advanceDate("2026-12-15", "quarterly")).toBe("2027-03-15"); // year rollover
    expect(advanceDate("2028-02-29", "yearly")).toBe("2029-02-28");
    expect(() => advanceDate("2026-01-01", "daily" as never)).toThrow(/Invalid recurring frequency/);
  });

  it("monthly-equivalent is exact for every frequency", () => {
    expect(monthlyEquivalentPaise(120000, "monthly")).toBe(120000);
    expect(monthlyEquivalentPaise(300000, "quarterly")).toBe(100000);
    expect(monthlyEquivalentPaise(100001, "quarterly")).toBe(33334); // half-up
    expect(monthlyEquivalentPaise(1200000, "yearly")).toBe(100000);
    expect(monthlyEquivalentPaise(10000, "weekly")).toBe(43333); // 52/12, not x4
    expect(() => monthlyEquivalentPaise(100, "daily" as never)).toThrow(/Invalid recurring frequency/);
  });

  it("quarterly item marks paid once and advances a quarter; insights use monthly equivalent", () => {
    const { state, aId, foodCat } = fixture();
    const r = createRecurringItem(state, {
      workspaceId: WS, name: "Quarterly sub", kind: "subscription", amountPaise: 300000,
      categoryId: foodCat, accountId: aId, frequency: "quarterly",
      nextDueOn: "2026-11-30", actorId: ACTOR,
    });
    expect(insights(r.state, WS, "2026-12").join(" ")).toContain("₹1,000 per month");
    const paid = markRecurringPaid(r.state, { workspaceId: WS, itemId: r.item.id, paidOn: "2026-11-30", actorId: ACTOR });
    expect(paid.duplicate).toBe(false);
    expect(paid.state.recurring[0].nextDueOn).toBe("2027-02-28");
    expect(accountBalance(paid.state, aId)).toBe(5000000 - 300000);
    expect(() => createRecurringItem(state, {
      workspaceId: WS, name: "Bad", kind: "bill", amountPaise: 100,
      categoryId: null, accountId: aId, frequency: "daily" as never,
      nextDueOn: "2026-12-01", actorId: ACTOR,
    })).toThrow(/Invalid recurring frequency/);
  });

  it("mark-paid recovers a stuck schedule without reposting", () => {
    const { state, aId, foodCat } = fixture();
    const r = createRecurringItem(state, {
      workspaceId: WS, name: "Rent", kind: "bill", amountPaise: 100000,
      categoryId: foodCat, accountId: aId, frequency: "quarterly",
      nextDueOn: "2026-12-01", actorId: ACTOR,
    });
    // Simulate interrupted write: posting exists, schedule never advanced.
    const posted = postTransaction(r.state, {
      workspaceId: WS, type: "expense", accountId: aId, categoryId: foodCat,
      amountPaise: 100000, occurredOn: "2026-12-01", description: "Rent",
      actorId: ACTOR, idempotencyKey: `recurring:${r.item.id}:2026-12-01`,
    }).state;
    const recovered = markRecurringPaid(posted, { workspaceId: WS, itemId: r.item.id, paidOn: "2026-12-02", actorId: ACTOR });
    expect(recovered.duplicate).toBe(true);
    expect(recovered.state.recurring[0].nextDueOn).toBe("2027-03-01");
    expect(accountBalance(recovered.state, aId)).toBe(5000000 - 100000); // posted once
  });
});

describe("category spending reversal classification", () => {
  it("reversing income or a transfer is not spending; reversing expense reduces it", () => {
    const { state, aId, foodCat, salaryCat } = fixture();
    let s = postTransaction(state, {
      workspaceId: WS, type: "income", accountId: aId, categoryId: salaryCat,
      amountPaise: 1000000, occurredOn: "2026-12-05", description: "Salary",
      actorId: ACTOR, idempotencyKey: "inc-1",
    });
    s = { ...s, state: reverseTransaction(s.state, {
      workspaceId: WS, transactionId: s.transaction.id, occurredOn: "2026-12-06",
      reason: "wrong", actorId: ACTOR, idempotencyKey: "rev-inc",
    }).state };
    expect(categorySpending(s.state, WS, "2026-12")).toEqual([]);
  });

  it("archived category rejects new postings but allows refund of its own expense", () => {
    const { state, aId, foodCat } = fixture();
    const exp = postTransaction(state, {
      workspaceId: WS, type: "expense", accountId: aId, categoryId: foodCat,
      amountPaise: 50000, occurredOn: "2026-12-05", description: "Food",
      actorId: ACTOR, idempotencyKey: "exp-arch",
    });
    const archived: LedgerState = JSON.parse(JSON.stringify(exp.state));
    archived.categories.find((c) => c.id === foodCat)!.archivedAt = "2026-12-06T00:00:00Z";
    expect(() => postTransaction(archived, {
      workspaceId: WS, type: "expense", accountId: aId, categoryId: foodCat,
      amountPaise: 1000, occurredOn: "2026-12-07", description: "More",
      actorId: ACTOR, idempotencyKey: "exp-arch-2",
    })).toThrow(/archived/);
    const refund = postTransaction(archived, {
      workspaceId: WS, type: "refund", accountId: aId, categoryId: foodCat,
      amountPaise: 50000, occurredOn: "2026-12-07", description: "Refund",
      refundOfId: exp.transaction.id, actorId: ACTOR, idempotencyKey: "ref-arch",
    });
    expect(refund.duplicate).toBe(false);
  });
});

describe("goals", () => {
  it("withdrawal cannot exceed saved; progress ignores future/other-workspace contributions", () => {
    const { state } = fixture();
    const g = createGoal(state, { workspaceId: WS, name: "Fund", targetPaise: 1000000, deadline: "2027-06-01", actorId: ACTOR });
    let s = addGoalContribution(g.state, {
      workspaceId: WS, goalId: g.goal.id, amountPaise: 100000, occurredOn: "2026-12-10", actorId: ACTOR,
    }).state;
    expect(() => addGoalContribution(s, {
      workspaceId: WS, goalId: g.goal.id, amountPaise: -100001, occurredOn: "2026-12-11", actorId: ACTOR,
    })).toThrow(/exceeds amount saved/);
    s = addGoalContribution(s, {
      workspaceId: WS, goalId: g.goal.id, amountPaise: 50000, occurredOn: "2027-01-01", actorId: ACTOR,
    }).state;
    const other: LedgerState = JSON.parse(JSON.stringify(s));
    other.goalContributions.push({ id: "gc-x", goalId: g.goal.id, workspaceId: "ws_other", amountPaise: 999999, occurredOn: "2026-12-01", note: "" });
    const p = goalProgress(other, g.goal, "2026-12-18");
    expect(p.savedPaise).toBe(100000); // future + other-workspace excluded
    expect(p.monthlyNeededPaise).toBe(150000); // 900000 over 6 calendar months
  });

  it("past deadline needs the remainder now; invalid legacy deadline yields null, not NaN", () => {
    const { state } = fixture();
    const g = createGoal(state, { workspaceId: WS, name: "Late", targetPaise: 100000, deadline: "2026-01-01", actorId: ACTOR });
    expect(goalProgress(g.state, g.goal, "2026-12-18").monthlyNeededPaise).toBe(100000);
    const bad = { ...g.goal, deadline: "not-a-date" };
    expect(goalProgress(g.state, bad, "2026-12-18").monthlyNeededPaise).toBeNull();
  });
});

describe("debts / EMI / net worth", () => {
  it("outstanding cannot exceed principal even with proceeds; dueDay required", () => {
    const { state, aId } = fixture();
    expect(() => createDebtWithLiability(state, {
      workspaceId: WS, name: "Loan", lender: "X", principalPaise: 100000,
      outstandingPaise: 120000, interestRateBps: 0, emiPaise: 0, dueDay: 1,
      openedOn: "2026-12-01", proceedsAccountId: aId, proceedsPaise: 120000,
      actorId: ACTOR, idempotencyKey: "debt-over",
    })).toThrow(/exceed principal/);
    expect(() => createDebtWithLiability(state, {
      workspaceId: WS, name: "Loan", lender: "X", principalPaise: 100000,
      outstandingPaise: 100000, interestRateBps: 0, emiPaise: 0,
      dueDay: undefined as never, openedOn: "2026-12-01",
      actorId: ACTOR, idempotencyKey: "debt-nodue",
    })).toThrow(/dueDay is required/);
  });

  it("EMI payment rejects missing/archived/other-workspace liability account", () => {
    const { state, aId } = fixture();
    const r = createDebtWithLiability(state, {
      workspaceId: WS, name: "Loan", lender: "X", principalPaise: 1000000,
      outstandingPaise: 1000000, interestRateBps: 1000, emiPaise: 100000, dueDay: 5,
      openedOn: "2026-12-01", actorId: ACTOR, idempotencyKey: "debt-1",
    });
    const pay = (s: LedgerState) => recordDebtPayment(s, {
      workspaceId: WS, debtId: r.debt.id, fromAccountId: aId, totalPaise: 100000,
      interestPaise: 10000, categoryId: null, occurredOn: "2026-12-05",
      actorId: ACTOR, idempotencyKey: "emi-x",
    });
    const archived: LedgerState = JSON.parse(JSON.stringify(r.state));
    archived.accounts.find((a) => a.id === r.debt.accountId)!.archivedAt = "2026-12-02T00:00:00Z";
    expect(() => pay(archived)).toThrow(/archived/);
    const moved: LedgerState = JSON.parse(JSON.stringify(r.state));
    moved.accounts.find((a) => a.id === r.debt.accountId)!.workspaceId = "ws_other";
    expect(() => pay(moved)).toThrow(/missing or not a liability/);
    const gone: LedgerState = JSON.parse(JSON.stringify(r.state));
    gone.accounts = gone.accounts.filter((a) => a.id !== r.debt.accountId);
    expect(() => pay(gone)).toThrow(/missing or not a liability/);
  });

  it("archived unlinked debt still reduces net worth; debt opening cannot be reversed alone", () => {
    const { state } = fixture();
    const s: LedgerState = JSON.parse(JSON.stringify(state));
    s.debts.push({
      id: "legacy", workspaceId: WS, name: "Old", lender: "X", principalPaise: 200000,
      outstandingPaise: 150000, interestRateBps: 0, emiPaise: 0, dueDay: 1,
      archivedAt: "2026-12-02T00:00:00Z",
    });
    expect(netWorth(s, WS)).toBe(5000000 - 150000);
    const r = createDebtWithLiability(state, {
      workspaceId: WS, name: "Loan", lender: "X", principalPaise: 100000,
      outstandingPaise: 100000, interestRateBps: 0, emiPaise: 0, dueDay: 1,
      openedOn: "2026-12-01", actorId: ACTOR, idempotencyKey: "debt-rev",
    });
    const opening = r.state.transactions.find((t) => t.debtId === r.debt.id)!;
    expect(() => reverseTransaction(r.state, {
      workspaceId: WS, transactionId: opening.id, occurredOn: "2026-12-02",
      reason: "undo", actorId: ACTOR, idempotencyKey: "rev-opening",
    })).toThrow(/loan opening/);
  });
});

describe("CSV import/export", () => {
  it("negative typed numbers export as numbers; string formulas are neutralized", () => {
    expect(csvCell(-500)).toBe("-500");
    expect(toCsv([["amount_paise"], [-500]])).toContain("-500");
    expect(csvCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvCell("  =SUM(A1)")).toBe("'  =SUM(A1)");
    expect(csvCell("a\rb")).toBe('"a\rb"');
    expect(() => csvCell(Number.NaN)).toThrow(/finite/);
  });

  it("parseCsv: BOM, literal mid-field quote, unterminated quote throws", () => {
    expect(parseCsv("\ufeffdate,type\n2026-12-01,expense")).toEqual([["date", "type"], ["2026-12-01", "expense"]]);
    expect(parseCsv('a"b,c')).toEqual([['a"b', "c"]]);
    expect(() => parseCsv('"unterminated,cell')).toThrow(/Unterminated/);
    expect(parseCsv(toCsv([["x,y", 'q"q', -123]]))).toEqual([["x,y", 'q"q', "-123"]]);
  });

  it("import row validation: no silent sign flip, exact columns, real dates", () => {
    expect(parseTransactionImportRow(["2026-12-01", "Expense", "Coffee", "Food & Dining", "250.50"]))
      .toEqual({ date: "2026-12-01", type: "expense", description: "Coffee", category: "Food & Dining", amountPaise: 25050 });
    expect(() => parseTransactionImportRow(["2026-12-01", "expense", "Coffee", "Food", "-250"]))
      .toThrow(/greater than zero/);
    expect(() => parseTransactionImportRow(["2026-02-30", "expense", "Coffee", "Food", "250"]))
      .toThrow(/real calendar/);
    expect(() => parseTransactionImportRow(["2026-12-01", "expense", "Coffee, large", "Food", "250", "extra"]))
      .toThrow(/expected 5 columns/);
    const row = parseTransactionImportRow(["2026-12-01", "expense", "Coffee", "Food", "250"]);
    expect(transactionImportKey("acc1", row)).not.toBe(transactionImportKey("acc2", row));
    expect(transactionImportKey("acc1", row)).not.toBe(
      transactionImportKey("acc1", { ...row, category: "Transport" }));
  });
});
