import { describe, expect, it } from "vitest";
import {
  accountBalance, createAccountWithOpening, createDebtWithLiability, debtReconciliation,
  emptyLedger, netWorth, postTransaction, postTransfer, recordDebtPayment,
  reverseTransaction, type LedgerState,
} from "../index";

// 028F FI-32/36/37: managed legacy-debt account integrity.
const WS = "ws"; const ON = "2026-12-28";
function setup() {
  let s: LedgerState = emptyLedger();
  s.workspaces = [{ id: WS, type: "personal", name: "P", timezone: "Asia/Kolkata", archivedAt: null }];
  const cash = createAccountWithOpening(s, { workspaceId: WS, name: "Cash", type: "cash", openingPaise: 1500000, openingOn: ON, actorId: "u", idempotencyKey: "open" });
  s = cash.state;
  const bank = createAccountWithOpening(s, { workspaceId: WS, name: "Bank", type: "bank", openingPaise: 0, openingOn: ON, actorId: "u", idempotencyKey: "open-bank" });
  s = bank.state;
  const d = createDebtWithLiability(s, { workspaceId: WS, name: "Test Loan 30k", lender: "Fictional", principalPaise: 3000000, outstandingPaise: 3000000, interestRateBps: 0, emiPaise: 0, dueDay: 5, openedOn: ON, proceedsAccountId: cash.account.id, proceedsPaise: 3000000, actorId: "u", idempotencyKey: "debt" });
  return { s: d.state, cashId: cash.account.id, bankId: bank.account.id, debt: d.debt };
}
const pay = (s: LedgerState, debtId: string, from: string, total: number, interest: number, key: string) =>
  recordDebtPayment(s, { workspaceId: WS, debtId, fromAccountId: from, totalPaise: total, interestPaise: interest, categoryId: null, occurredOn: ON, actorId: "u", idempotencyKey: key });

describe("028F FI-32/37 managed debt integrity", () => {
  it("blocks ordinary transfer into and out of managed loan account with guidance", () => {
    const { s, cashId, debt } = setup();
    expect(accountBalance(s, cashId)).toBe(4500000);
    expect(() => postTransfer(s, { workspaceId: WS, fromAccountId: cashId, toAccountId: debt.accountId!, amountPaise: 1000000, occurredOn: ON, description: "repay", actorId: "u", idempotencyKey: "t1" }))
      .toThrow("This account is linked to a debt. Use Record Payment to update your outstanding balance correctly.");
    expect(() => postTransfer(s, { workspaceId: WS, fromAccountId: debt.accountId!, toAccountId: cashId, amountPaise: 1, occurredOn: ON, description: "x", actorId: "u", idempotencyKey: "t2" })).toThrow(/Record Payment/);
    expect(() => postTransaction(s, { workspaceId: WS, type: "expense", accountId: debt.accountId!, categoryId: null, amountPaise: 100, occurredOn: ON, description: "x", actorId: "u", idempotencyKey: "t3" })).toThrow(/Record Payment/);
  });
  it("unrelated ordinary transfer remains valid", () => {
    const { s, cashId, bankId } = setup();
    const r = postTransfer(s, { workspaceId: WS, fromAccountId: cashId, toAccountId: bankId, amountPaise: 500000, occurredOn: ON, description: "move", actorId: "u", idempotencyKey: "ok" });
    expect(accountBalance(r.state, bankId)).toBe(500000);
  });
  it("principal-only lifecycle reconciles, net worth constant, reversal restores", () => {
    const { s, cashId, debt } = setup();
    expect(netWorth(s, WS)).toBe(1500000);
    const p1 = pay(s, debt.id, cashId, 1000000, 0, "p1");
    expect(accountBalance(p1.state, cashId)).toBe(3500000);
    expect(p1.state.debts[0].outstandingPaise).toBe(2000000);
    expect(debtReconciliation(p1.state, p1.state.debts[0]).consistent).toBe(true);
    const dup = pay(p1.state, debt.id, cashId, 1000000, 0, "p1");
    expect(dup.duplicate).toBe(true); expect(accountBalance(dup.state, cashId)).toBe(3500000);
    const p2 = pay(p1.state, debt.id, cashId, 2000000, 0, "p2");
    expect(accountBalance(p2.state, cashId)).toBe(1500000);
    expect(p2.state.debts[0].outstandingPaise).toBe(0);
    expect(netWorth(p2.state, WS)).toBe(1500000);
    const rev = reverseTransaction(p2.state, { workspaceId: WS, transactionId: p2.transaction.id, occurredOn: ON, reason: "test", actorId: "u", idempotencyKey: "rev-p2" });
    expect(accountBalance(rev.state, cashId)).toBe(3500000);
    expect(rev.state.debts[0].outstandingPaise).toBe(2000000);
    expect(() => reverseTransaction(rev.state, { workspaceId: WS, transactionId: p2.transaction.id, occurredOn: ON, reason: "again", actorId: "u", idempotencyKey: "rev-p2b" })).toThrow();
    const p3 = pay(rev.state, debt.id, cashId, 2000000, 0, "p3");
    expect(p3.state.debts[0].outstandingPaise).toBe(0);
    expect(netWorth(p3.state, WS)).toBe(1500000);
  });
  it("principal+interest separation and overpayment rejection", () => {
    const { s, cashId, debt } = setup();
    const p = pay(s, debt.id, cashId, 1050000, 50000, "pi");
    expect(p.state.debts[0].outstandingPaise).toBe(2000000);
    expect(accountBalance(p.state, cashId)).toBe(3450000);
    expect(() => pay(p.state, debt.id, cashId, 2000001, 0, "over")).toThrow(/exceeds outstanding/);
  });
  it("FI-37 detects existing discrepancy without rewriting", () => {
    const { s, debt } = setup();
    // Simulate pre-guard inconsistency: outstanding 30k, liability balance 0.
    const broken: LedgerState = { ...s, entries: s.entries.filter((e) => e.accountId !== debt.accountId) };
    const r = debtReconciliation(broken, broken.debts[0]);
    expect(r.consistent).toBe(false);
    expect(r.outstandingPaise).toBe(3000000);
    expect(r.liabilityBalancePaise).toBe(0);
    expect(r.discrepancyPaise).toBe(3000000);
    expect(broken.debts[0].outstandingPaise).toBe(3000000);
  });
});
