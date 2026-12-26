import { describe, expect, it } from "vitest";
import {
  accountBalance, assertAccountMutable, createAccountWithOpening, createDebtWithLiability,
  createRecurringItem, emptyFIState, emptyLedger, fiCreateObligation, fiRecordSettlement,
  fiReverseSettlement, isFIManagedTransaction, monthlyFlows, netWorth, postTransaction,
  postTransfer, recordDebtPayment, reverseTransaction, type FIState, type LedgerState,
} from "../index";

// 028E.4B FI-07/08/09: PM-reproduced sequences against production handlers.
// Against 028E.4A these generic mutations succeeded and desynchronized
// ledger vs FI outstanding (cash 45k/liability 30k/FI 20k; liability 25k vs
// FI 30k; fee reversal invented 100 outstanding). Now they must throw /
// restore exactly, with ledger == FI outstanding throughout.
const WS = "ws"; const ON = "2026-12-26"; const MONTH = "2026-12";
function opening(cashPaise = 1500000) {
  let ledger: LedgerState = emptyLedger();
  ledger.workspaces = [{ id: WS, type: "personal", name: "Personal", timezone: "Asia/Kolkata", archivedAt: null }];
  const cash = createAccountWithOpening(ledger, { workspaceId: WS, name: "Cash", type: "cash", openingPaise: cashPaise, openingOn: ON, actorId: "u", idempotencyKey: "open-cash" });
  ledger = cash.state;
  const fi: FIState = emptyFIState(); fi.contacts.push({ id: "asha", name: "Asha" }, { id: "rohan", name: "Rohan" });
  return { ledger, fi, cashId: cash.account.id };
}
const borrow = (s: ReturnType<typeof opening>, extra: object = {}) =>
  fiCreateObligation(s.ledger, s.fi, { workspaceId: WS, contactId: "asha", direction: "payable", principalPaise: 3000000, cashAccountId: s.cashId, occurredOn: ON, actorId: "u", idempotencyKey: "borrow-1", ...extra });

describe("028E.4B reconciliation hardening", () => {
  it("FI-07: generic reversal of FI settlement blocked; FI reversal restores and reconciles", () => {
    const s = opening(); const b = borrow(s);
    const p = fiRecordSettlement(b.ledger, b.fi, { workspaceId: WS, obligationId: b.obligation.id, cashAccountId: s.cashId, principalPaise: 1000000, interestPaise: 0, feePaise: 0, occurredOn: ON, actorId: "u", idempotencyKey: "repay-1" });
    const cpId = b.obligation.balanceAccountId!;
    expect(accountBalance(p.ledger, s.cashId)).toBe(3500000);
    expect(-accountBalance(p.ledger, cpId)).toBe(p.fi.obligations[0].outstandingPaise); // 20k == 20k
    const settleTxn = p.ledger.transactions.find((t) => t.id === p.settlement.transactionId)!;
    expect(isFIManagedTransaction(p.ledger, settleTxn)).toBe(true);
    expect(() => reverseTransaction(p.ledger, { workspaceId: WS, transactionId: settleTxn.id, occurredOn: ON, reason: "generic", actorId: "u", idempotencyKey: "generic-rev" })).toThrow(/People ledger/);
    // Obligation-opening FI transaction also protected; ordinary txn still reverses.
    const openTxn = b.ledger.transactions.find((t) => t.idempotencyKey.startsWith("fi-obligation:"))!;
    expect(() => reverseTransaction(b.ledger, { workspaceId: WS, transactionId: openTxn.id, occurredOn: ON, reason: "x", actorId: "u", idempotencyKey: "generic-rev-2" })).toThrow(/People ledger/);
    const exp = postTransaction(p.ledger, { workspaceId: WS, type: "expense", accountId: s.cashId, categoryId: null, amountPaise: 10000, occurredOn: ON, description: "Tea", actorId: "u", idempotencyKey: "tea" });
    const revOrd = reverseTransaction(exp.state, { workspaceId: WS, transactionId: exp.transaction.id, occurredOn: ON, reason: "wrong", actorId: "u", idempotencyKey: "rev-tea" });
    expect(accountBalance(revOrd.state, s.cashId)).toBe(3500000);
    const rev = fiReverseSettlement(p.ledger, p.fi, { workspaceId: WS, settlementId: p.settlement.id, occurredOn: ON, actorId: "u", idempotencyKey: "fi-rev-1" });
    expect(accountBalance(rev.ledger, s.cashId)).toBe(4500000);
    expect(-accountBalance(rev.ledger, cpId)).toBe(3000000);
    expect(rev.fi.obligations[0].outstandingPaise).toBe(3000000);
    expect(netWorth(rev.ledger, WS)).toBe(1500000);
  });

  it("FI-08: counterparty protected from transfer/income/expense/debt/recurring/archive paths; reporting intact", () => {
    const s = opening(); const b = borrow(s); const cpId = b.obligation.balanceAccountId!;
    expect(() => postTransfer(b.ledger, { workspaceId: WS, fromAccountId: s.cashId, toAccountId: cpId, amountPaise: 500000, occurredOn: ON, description: "sneak", actorId: "u", idempotencyKey: "t-cp" })).toThrow(/counterparty/);
    expect(() => postTransfer(b.ledger, { workspaceId: WS, fromAccountId: cpId, toAccountId: s.cashId, amountPaise: 1, occurredOn: ON, description: "sneak", actorId: "u", idempotencyKey: "t-cp2" })).toThrow(/counterparty/);
    for (const type of ["income", "expense"] as const)
      expect(() => postTransaction(b.ledger, { workspaceId: WS, type, accountId: cpId, categoryId: null, amountPaise: 100, occurredOn: ON, description: "x", actorId: "u", idempotencyKey: `p-${type}` })).toThrow(/counterparty/);
    expect(() => assertAccountMutable(b.ledger, WS, cpId)).toThrow(/counterparty/);
    expect(assertAccountMutable(b.ledger, WS, s.cashId).id).toBe(s.cashId);
    expect(() => createRecurringItem(b.ledger, { workspaceId: WS, name: "X", kind: "bill", amountPaise: 100, categoryId: null, accountId: cpId, frequency: "monthly", nextDueOn: ON, actorId: "u" })).toThrow(/counterparty/);
    expect(() => createDebtWithLiability(b.ledger, { workspaceId: WS, name: "L", lender: "B", principalPaise: 1000, outstandingPaise: 1000, interestRateBps: 0, emiPaise: 0, dueDay: 5, openedOn: ON, proceedsAccountId: cpId, proceedsPaise: 1000, actorId: "u", idempotencyKey: "debt-cp" })).toThrow(/counterparty|active asset/);
    // Debt payment from counterparty / into a debt linked to counterparty
    const withDebt = createDebtWithLiability(b.ledger, { workspaceId: WS, name: "Loan", lender: "Bank", principalPaise: 100000, outstandingPaise: 100000, interestRateBps: 0, emiPaise: 0, dueDay: 5, openedOn: ON, actorId: "u", idempotencyKey: "debt-1" });
    expect(() => recordDebtPayment(withDebt.state, { workspaceId: WS, debtId: withDebt.debt.id, fromAccountId: cpId, totalPaise: 1000, interestPaise: 0, categoryId: null, occurredOn: ON, actorId: "u", idempotencyKey: "pay-cp" })).toThrow(/counterparty|active asset/);
    // Receivable counterparty equally protected; net worth still includes both.
    const lend = fiCreateObligation(s.ledger, s.fi, { workspaceId: WS, contactId: "rohan", direction: "receivable", principalPaise: 800000, cashAccountId: s.cashId, occurredOn: ON, actorId: "u", idempotencyKey: "lend-1" });
    const recvId = lend.obligation.balanceAccountId!;
    expect(accountBalance(lend.ledger, recvId)).toBe(800000);
    expect(() => postTransfer(lend.ledger, { workspaceId: WS, fromAccountId: s.cashId, toAccountId: recvId, amountPaise: 1, occurredOn: ON, description: "x", actorId: "u", idempotencyKey: "t-recv" })).toThrow(/counterparty/);
    expect(netWorth(lend.ledger, WS)).toBe(1500000);
    expect(-accountBalance(b.ledger, cpId)).toBe(b.fi.obligations[0].outstandingPaise);
  });

  it("FI-09: additional fee-only settlement reversal restores exact pre-settlement state", () => {
    const s = opening(); const b = borrow(s); // recorded fee 0
    const fee = fiRecordSettlement(b.ledger, b.fi, { workspaceId: WS, obligationId: b.obligation.id, cashAccountId: s.cashId, principalPaise: 0, interestPaise: 0, feePaise: 10000, occurredOn: ON, actorId: "u", idempotencyKey: "fee-add" });
    expect(fee.settlement.feeDeductedPaise).toBe(0);
    expect(fee.fi.obligations[0].feePaise).toBe(0);
    expect(accountBalance(fee.ledger, s.cashId)).toBe(4490000);
    expect(monthlyFlows(fee.ledger, WS, MONTH).expensePaise).toBe(10000);
    const rev = fiReverseSettlement(fee.ledger, fee.fi, { workspaceId: WS, settlementId: fee.settlement.id, occurredOn: ON, actorId: "u", idempotencyKey: "fee-rev" });
    expect(rev.fi.obligations[0]).toMatchObject({ outstandingPaise: 3000000, interestPaise: 0, feePaise: 0, status: "active" });
    expect(accountBalance(rev.ledger, s.cashId)).toBe(4500000);
    expect(monthlyFlows(rev.ledger, WS, MONTH)).toEqual({ incomePaise: 0, expensePaise: 0 });
  });

  it("FI-09 matrix: recorded/partial/additional interest+fee, mixed and complete settlements reverse exactly", () => {
    const cases = [
      { recordedI: 50000, recordedF: 10000, payI: 50000, payF: 10000, payP: 0 },
      { recordedI: 50000, recordedF: 10000, payI: 20000, payF: 4000, payP: 100000 },
      { recordedI: 20000, recordedF: 5000, payI: 30000, payF: 9000, payP: 0 }, // additional beyond recorded
      { recordedI: 0, recordedF: 0, payI: 7000, payF: 0, payP: 0 }, // interest-only additional
      { recordedI: 10000, recordedF: 10000, payI: 10000, payF: 10000, payP: 3000000 }, // complete
    ];
    cases.forEach((c, i) => {
      const s = opening();
      const b = fiCreateObligation(s.ledger, s.fi, { workspaceId: WS, contactId: "asha", direction: "payable", principalPaise: 3000000, interestPaise: c.recordedI, feePaise: c.recordedF, cashAccountId: s.cashId, occurredOn: ON, actorId: "u", idempotencyKey: `b-${i}` });
      const pre = { cash: accountBalance(b.ledger, s.cashId), ob: { ...b.fi.obligations[0] }, flows: monthlyFlows(b.ledger, WS, MONTH) };
      const pay = fiRecordSettlement(b.ledger, b.fi, { workspaceId: WS, obligationId: b.obligation.id, cashAccountId: s.cashId, principalPaise: c.payP, interestPaise: c.payI, feePaise: c.payF, occurredOn: ON, actorId: "u", idempotencyKey: `pay-${i}` });
      expect(pay.fi.obligations[0].interestPaise).toBe(c.recordedI - Math.min(c.payI, c.recordedI));
      expect(pay.fi.obligations[0].feePaise).toBe(c.recordedF - Math.min(c.payF, c.recordedF));
      const rev = fiReverseSettlement(pay.ledger, pay.fi, { workspaceId: WS, settlementId: pay.settlement.id, occurredOn: ON, actorId: "u", idempotencyKey: `rev-${i}` });
      expect(accountBalance(rev.ledger, s.cashId)).toBe(pre.cash);
      expect(rev.fi.obligations[0]).toMatchObject({ outstandingPaise: pre.ob.outstandingPaise, interestPaise: pre.ob.interestPaise, feePaise: pre.ob.feePaise, status: "active" });
      expect(monthlyFlows(rev.ledger, WS, MONTH)).toEqual(pre.flows);
      expect(-accountBalance(rev.ledger, b.obligation.balanceAccountId!)).toBe(rev.fi.obligations[0].outstandingPaise);
    });
  });
});
