import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  accountBalance, categorySpending, classifyOptionalTableResult, createAccountWithOpening,
  createDebtWithLiability, emptyFIState, emptyLedger, fiCreateObligation, fiRecordSettlement,
  fiReverseSettlement, isCounterpartyAccount, monthlyFlows, netWorth, parseSafePaiseField,
  parseSettlementEventRow, postTransaction, postTransfer, recordDebtPayment, reverseTransaction,
  totalBalance, transactionPresentation,
  type FinancialAccount, type LedgerState, type Transaction,
} from "../index";
import { calculateTrueBalance } from "../truebalance/index";

const mockState = vi.hoisted(() => ({
  client: null as unknown,
}));

vi.mock("@orbis/db", () => ({
  supabaseBrowserClient: () => mockState.client,
}));

import { loadPersonalLedger } from "../../../../apps/money/src/lib/supabase-data";

const WS = "ws", ON = "2026-12-29";
function base(cash = 1500000) {
  let s: LedgerState = emptyLedger();
  s.workspaces = [{ id: WS, type: "personal", name: "P", timezone: "Asia/Kolkata", archivedAt: null }];
  const c = createAccountWithOpening(s, { workspaceId: WS, name: "Cash", type: "cash", openingPaise: cash, openingOn: ON, actorId: "u", idempotencyKey: "open" });
  s = c.state;
  const b = createAccountWithOpening(s, { workspaceId: WS, name: "Bank", type: "bank", openingPaise: 0, openingOn: ON, actorId: "u", idempotencyKey: "bank" });
  return { s: b.state, cashId: c.account.id, bankId: b.account.id };
}
const pres = (s: LedgerState, t: Transaction) => transactionPresentation(s, t);
const safe = (cash: number, commitments: { id: string; amountPaise: number }[], out = 0) =>
  calculateTrueBalance({
    workspaceId: WS, snapshotMode: "local_fixture", workspaceType: "personal", asOf: ON, horizonEnd: "2027-01-28",
    planning: { mode: "calendar_month" },
    accounts: [{ id: "cash", workspaceId: WS, kind: "cash", grossPaise: cash, eligible: true }],
    obligations: out ? [{ id: "o1", workspaceId: WS, classification: "personal_borrowing", protectionMode: "full", outstandingPaise: out }] : [],
    reserves: [],
    commitments: commitments.map((c) => ({ ...c, workspaceId: WS, occurrenceId: c.id, label: c.id, dueOn: "2027-01-05" })),
  }).safeToSpendPaise;

function makeMockSupabase(tables: Record<string, { data: unknown[] | null; error: unknown } | (() => Promise<never>)>) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } }, error: null }) },
    from: (table: string) => {
      const handler = tables[table] ?? { data: [], error: null };
      const resolve = () => (typeof handler === "function" ? handler() : Promise.resolve(handler));
      const chain = {
        select: () => chain,
        eq: () => chain,
        order: () => chain,
        then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
          resolve().then(onFulfilled, onRejected),
      };
      return chain;
    },
  };
}

describe("028I-B FI-62 presentation", () => {
  it("EMI 1200=1000+200 shows -1200, expense 200, NW -200; principal-only -1000; interest-only -200", () => {
    let { s, cashId } = base(4500000);
    const d = createDebtWithLiability(s, { workspaceId: WS, name: "Loan", lender: "F", principalPaise: 300000, outstandingPaise: 300000, interestRateBps: 0, emiPaise: 120000, dueDay: 5, openedOn: ON, proceedsAccountId: cashId, proceedsPaise: 300000, actorId: "u", idempotencyKey: "debt" });
    s = d.state;
    const nwBefore = netWorth(s, WS);
    const pay = recordDebtPayment(s, { workspaceId: WS, debtId: d.debt.id, fromAccountId: cashId, totalPaise: 120000, interestPaise: 20000, categoryId: null, occurredOn: ON, actorId: "u", idempotencyKey: "emi" });
    s = pay.state;
    const p = pres(s, pay.transaction);
    expect(p.amountPaise).toBe(-120000);
    expect(p.breakdown).toEqual([{ label: "Principal", amountPaise: 100000 }, { label: "Interest", amountPaise: 20000 }]);
    expect(monthlyFlows(s, WS, "2026-12").expensePaise).toBe(20000);
    expect(s.debts[0].outstandingPaise).toBe(200000);
    expect(netWorth(s, WS) - nwBefore).toBe(-20000);
    // shuffled entries: same result (no order dependence)
    const shuffled = { ...s, entries: [...s.entries].reverse() };
    expect(transactionPresentation(shuffled, pay.transaction).amountPaise).toBe(-120000);
    const po = recordDebtPayment(s, { workspaceId: WS, debtId: d.debt.id, fromAccountId: cashId, totalPaise: 100000, interestPaise: 0, categoryId: null, occurredOn: ON, actorId: "u", idempotencyKey: "po" });
    expect(pres(po.state, po.transaction).amountPaise).toBe(-100000);
    const io = recordDebtPayment(po.state, { workspaceId: WS, debtId: d.debt.id, fromAccountId: cashId, totalPaise: 20000, interestPaise: 20000, categoryId: null, occurredOn: ON, actorId: "u", idempotencyKey: "io" });
    expect(pres(io.state, io.transaction).amountPaise).toBe(-20000);
    // reversal shows opposite signed cash and accurate original operation label
    const rev = reverseTransaction(io.state, { workspaceId: WS, transactionId: pay.transaction.id, occurredOn: ON, reason: "fix", actorId: "u", idempotencyKey: "rev" });
    const rp = pres(rev.state, rev.transaction);
    expect(rp.amountPaise).toBe(120000);
    expect(rp.isReversal).toBe(true);
    expect(rp.label).toBe("Reversal of debt payment");
  });

  it("FI payable -1250 and receivable +1250 with principal/interest/fee split", () => {
    const { s, cashId } = base(5000000);
    let fi = emptyFIState(); fi.contacts = [{ id: "a", name: "Asha" }, { id: "r", name: "Rohan" }];
    const borrow = fiCreateObligation(s, fi, { workspaceId: WS, contactId: "a", direction: "payable", principalPaise: 100000, interestPaise: 20000, feePaise: 5000, cashAccountId: cashId, occurredOn: ON, actorId: "u", idempotencyKey: "b1" });
    expect(pres(borrow.ledger, borrow.ledger.transactions.at(-1)!).amountPaise).toBe(100000);
    const settle = fiRecordSettlement(borrow.ledger, borrow.fi, { workspaceId: WS, obligationId: borrow.obligation.id, cashAccountId: cashId, principalPaise: 100000, interestPaise: 20000, feePaise: 5000, occurredOn: ON, actorId: "u", idempotencyKey: "s1" });
    const p = transactionPresentation(settle.ledger, settle.ledger.transactions.at(-1)!, settle.settlement);
    expect(p.amountPaise).toBe(-125000);
    expect([p.principalPaise, p.interestPaise, p.feePaise]).toEqual([100000, 20000, 5000]);
    // without settlement record, stored fee still separates
    expect(pres(settle.ledger, settle.ledger.transactions.at(-1)!).feePaise).toBe(5000);
    const lend = fiCreateObligation(settle.ledger, settle.fi, { workspaceId: WS, contactId: "r", direction: "receivable", principalPaise: 100000, interestPaise: 20000, feePaise: 5000, cashAccountId: cashId, occurredOn: ON, actorId: "u", idempotencyKey: "l1" });
    expect(pres(lend.ledger, lend.ledger.transactions.at(-1)!).amountPaise).toBe(-100000);
    const collect = fiRecordSettlement(lend.ledger, lend.fi, { workspaceId: WS, obligationId: lend.obligation.id, cashAccountId: cashId, principalPaise: 100000, interestPaise: 20000, feePaise: 5000, occurredOn: ON, actorId: "u", idempotencyKey: "c1" });
    const cp = transactionPresentation(collect.ledger, collect.ledger.transactions.at(-1)!, collect.settlement);
    expect(cp.amountPaise).toBe(125000);
    expect([cp.principalPaise, cp.interestPaise, cp.feePaise]).toEqual([100000, 20000, 5000]);
    const rev = fiReverseSettlement(collect.ledger, collect.fi, { workspaceId: WS, settlementId: collect.settlement.id, occurredOn: ON, actorId: "u", idempotencyKey: "rc1" });
    const rvp = pres(rev.ledger, rev.ledger.transactions.at(-1)!);
    expect(rvp.amountPaise).toBe(-125000);
    expect(rvp.label).toBe("Reversal of collection");
  });

  it("debt creation: no proceeds non-cash labelled; partial proceeds shows cash + debt created", () => {
    const { s, cashId } = base();
    const d = createDebtWithLiability(s, { workspaceId: WS, name: "Old", lender: "F", principalPaise: 300000, outstandingPaise: 300000, interestRateBps: 0, emiPaise: 0, dueDay: 5, openedOn: ON, actorId: "u", idempotencyKey: "old" });
    const p = pres(d.state, d.state.transactions.at(-1)!);
    expect(p.isNonCash).toBe(true); expect(p.label).toContain("no cash"); expect(p.cashMovementPaise).toBe(0);
    // historical partial-proceeds shape (proceeds 1000, outstanding 3000)
    const hist: LedgerState = { ...d.state, transactions: [...d.state.transactions], entries: [...d.state.entries] };
    const txn: Transaction = { id: "hist", workspaceId: WS, type: "transfer", categoryId: null, occurredOn: ON, description: "Loan proceeds", notes: "", status: "posted", reversalOfId: null, refundOfId: null, transferGroupId: null, idempotencyKey: "h", createdBy: "u", createdAt: ON, debtId: d.debt.id };
    hist.transactions.push(txn);
    hist.entries.push({ id: "e1", transactionId: "hist", accountId: d.debt.accountId!, amountPaise: -300000 },
      { id: "e2", transactionId: "hist", accountId: cashId, amountPaise: 100000 });
    const hp = pres(hist, txn);
    expect(hp.amountPaise).toBe(100000);
    expect(hp.breakdown).toContainEqual({ label: "Debt created", amountPaise: 300000 });
  });

  it("income/expense/refund/transfer/opening unchanged semantics; unknown never 0", () => {
    const { s, cashId, bankId } = base();
    const inc = postTransaction(s, { workspaceId: WS, type: "income", accountId: cashId, categoryId: null, amountPaise: 500001, occurredOn: ON, description: "Salary", actorId: "u", idempotencyKey: "i" });
    expect(pres(inc.state, inc.transaction).amountPaise).toBe(500001);
    const exp = postTransaction(inc.state, { workspaceId: WS, type: "expense", accountId: cashId, categoryId: null, amountPaise: 12345, occurredOn: ON, description: "Food", actorId: "u", idempotencyKey: "e" });
    expect(pres(exp.state, exp.transaction).amountPaise).toBe(-12345);
    const ref = postTransaction(exp.state, { workspaceId: WS, type: "refund", accountId: cashId, categoryId: null, amountPaise: 2345, occurredOn: ON, description: "Refund", refundOfId: exp.transaction.id, actorId: "u", idempotencyKey: "r" });
    expect(pres(ref.state, ref.transaction).amountPaise).toBe(2345);
    const tr = postTransfer(ref.state, { workspaceId: WS, fromAccountId: cashId, toAccountId: bankId, amountPaise: 99999, occurredOn: ON, description: "Move", actorId: "u", idempotencyKey: "t" });
    const tp = pres(tr.state, tr.transaction);
    expect(tp.amountPaise).toBe(99999); expect(tp.cashMovementPaise).toBe(0);
    expect(tp.fromAccountId).toBe(cashId); expect(tp.toAccountId).toBe(bankId);
    const opening = tr.state.transactions.find((t) => t.type === "opening")!;
    expect(pres(tr.state, opening).amountPaise).toBe(1500000);
    const ghost: Transaction = { ...inc.transaction, id: "ghost" };
    expect(transactionPresentation(tr.state, ghost).amountPaise).toBeNull();
    const missingAcc = { ...tr.state, accounts: tr.state.accounts.filter((a) => a.id !== cashId) };
    expect(transactionPresentation(missingAcc, inc.transaction).amountPaise).toBeNull();
    // large amount paise precision
    const big = postTransaction(tr.state, { workspaceId: WS, type: "income", accountId: cashId, categoryId: null, amountPaise: 12345678901, occurredOn: ON, description: "Big", actorId: "u", idempotencyKey: "big" });
    expect(pres(big.state, big.transaction).amountPaise).toBe(12345678901);
    expect(accountBalance(big.state, cashId)).toBeGreaterThan(12345678901);
  });

  it("Safe-to-Spend deltas: A protected principal only => -200; B full commitment protected => 0", () => {
    expect(safe(330000, [], 0) - safe(450000, [], 100000)).toBe(-20000);
    expect(safe(330000, []) - safe(450000, [{ id: "emi", amountPaise: 120000 }])).toBe(0);
  });

  it("supplement: transfer reversal magnitude (not double, not 0), FI borrow/lend reversals, reversed entry order", () => {
    const revEntries = (s: LedgerState) => ({ ...s, entries: [...s.entries].reverse() });
    const { s, cashId, bankId } = base();
    const tr = postTransfer(s, { workspaceId: WS, fromAccountId: cashId, toAccountId: bankId, amountPaise: 400000, occurredOn: ON, description: "Move", actorId: "u", idempotencyKey: "tr2" });
    const trRev = reverseTransaction(tr.state, { workspaceId: WS, transactionId: tr.transaction.id, occurredOn: ON, reason: "undo", actorId: "u", idempotencyKey: "tr2r" });
    for (const st of [trRev.state, revEntries(trRev.state)]) {
      const p = pres(st, trRev.transaction);
      expect(p.amountPaise).toBe(400000); expect(p.isReversal).toBe(true);
      expect(p.fromAccountId).toBe(bankId); expect(p.toAccountId).toBe(cashId);
      expect(pres(st, tr.transaction).amountPaise).toBe(400000);
    }
    let fi = emptyFIState(); fi.contacts = [{ id: "a", name: "A" }, { id: "r", name: "R" }];
    const borrow = fiCreateObligation(trRev.state, fi, { workspaceId: WS, contactId: "a", direction: "payable", principalPaise: 300000, cashAccountId: cashId, occurredOn: ON, actorId: "u", idempotencyKey: "fb" });
    const borrowTxn = borrow.ledger.transactions.at(-1)!;
    const repay = fiRecordSettlement(borrow.ledger, borrow.fi, { workspaceId: WS, obligationId: borrow.obligation.id, cashAccountId: cashId, principalPaise: 300000, interestPaise: 0, feePaise: 0, occurredOn: ON, actorId: "u", idempotencyKey: "fr" });
    const repayRev = fiReverseSettlement(repay.ledger, repay.fi, { workspaceId: WS, settlementId: repay.settlement.id, occurredOn: ON, actorId: "u", idempotencyKey: "frr" });
    for (const st of [repayRev.ledger, revEntries(repayRev.ledger)]) {
      expect(pres(st, borrowTxn).amountPaise).toBe(300000);
      expect(pres(st, repayRev.ledger.transactions.at(-1)!).amountPaise).toBe(300000);
      expect(pres(st, repayRev.ledger.transactions.at(-1)!).label).toBe("Reversal of repayment");
    }
    const lend = fiCreateObligation(repayRev.ledger, repayRev.fi, { workspaceId: WS, contactId: "r", direction: "receivable", principalPaise: 200000, cashAccountId: cashId, occurredOn: ON, actorId: "u", idempotencyKey: "fl" });
    const lendTxn = lend.ledger.transactions.at(-1)!;
    const collect = fiRecordSettlement(lend.ledger, lend.fi, { workspaceId: WS, obligationId: lend.obligation.id, cashAccountId: cashId, principalPaise: 200000, interestPaise: 0, feePaise: 0, occurredOn: ON, actorId: "u", idempotencyKey: "fc" });
    const collectRev = fiReverseSettlement(collect.ledger, collect.fi, { workspaceId: WS, settlementId: collect.settlement.id, occurredOn: ON, actorId: "u", idempotencyKey: "fcr" });
    for (const st of [collectRev.ledger, revEntries(collectRev.ledger)]) {
      expect(pres(st, lendTxn).amountPaise).toBe(-200000);
      expect(pres(st, collectRev.ledger.transactions.at(-1)!).amountPaise).toBe(-200000);
      expect(pres(st, collectRev.ledger.transactions.at(-1)!).label).toBe("Reversal of collection");
    }
    expect(() => reverseTransaction(borrow.ledger, { workspaceId: WS, transactionId: borrowTxn.id, occurredOn: ON, reason: "undo creation", actorId: "u", idempotencyKey: "fbc" }))
      .toThrow(/cannot be reversed generically/);
    expect(() => reverseTransaction(lend.ledger, { workspaceId: WS, transactionId: lendTxn.id, occurredOn: ON, reason: "undo creation", actorId: "u", idempotencyKey: "flc" }))
      .toThrow(/cannot be reversed generically/);
    const ghost: Transaction = { ...tr.transaction, id: "ghost2" };
    expect(transactionPresentation(tr.state, ghost).amountPaise).toBeNull();
  });
});

describe("028I-B.1 FI-63..66", () => {
  it("FI-65 classification: borrowing +10000, lending -5000, settlements signed, transfer magnitude", () => {
    const { s, cashId, bankId } = base(5000000);
    let fi = emptyFIState(); fi.contacts = [{ id: "a", name: "A" }, { id: "r", name: "R" }];
    const b = fiCreateObligation(s, fi, { workspaceId: WS, contactId: "a", direction: "payable", principalPaise: 1000000, cashAccountId: cashId, occurredOn: ON, actorId: "u", idempotencyKey: "cb" });
    const bp = pres(b.ledger, b.ledger.transactions.at(-1)!);
    expect([bp.kind, bp.amountPaise, bp.isTransfer]).toEqual(["borrowing", 1000000, false]);
    expect(monthlyFlows(b.ledger, WS, "2026-12").incomePaise).toBe(0);
    const l = fiCreateObligation(b.ledger, b.fi, { workspaceId: WS, contactId: "r", direction: "receivable", principalPaise: 500000, cashAccountId: cashId, occurredOn: ON, actorId: "u", idempotencyKey: "cl" });
    const lp = pres(l.ledger, l.ledger.transactions.at(-1)!);
    expect([lp.kind, lp.amountPaise]).toEqual(["lending", -500000]);
    const pay = fiRecordSettlement(l.ledger, l.fi, { workspaceId: WS, obligationId: b.obligation.id, cashAccountId: cashId, principalPaise: 100000, interestPaise: 20000, feePaise: 5000, occurredOn: ON, actorId: "u", idempotencyKey: "cp" });
    const pp = pres(pay.ledger, pay.ledger.transactions.at(-1)!);
    expect([pp.kind, pp.amountPaise, pp.feePaise]).toEqual(["payable_settlement", -125000, 5000]);
    const col = fiRecordSettlement(pay.ledger, pay.fi, { workspaceId: WS, obligationId: l.obligation.id, cashAccountId: cashId, principalPaise: 100000, interestPaise: 20000, feePaise: 5000, occurredOn: ON, actorId: "u", idempotencyKey: "cc" });
    const cp = pres(col.ledger, col.ledger.transactions.at(-1)!);
    expect([cp.kind, cp.amountPaise]).toEqual(["receivable_collection", 125000]);
    const sh = { ...col.ledger, entries: [...col.ledger.entries].reverse() };
    expect(pres(sh, col.ledger.transactions.at(-1)!)).toEqual(cp);
    const tr = postTransfer(col.ledger, { workspaceId: WS, fromAccountId: bankId, toAccountId: cashId, amountPaise: 500000, occurredOn: ON, description: "Move", actorId: "u", idempotencyKey: "ct" });
    const tp = pres(tr.state, tr.transaction);
    expect([tp.kind, tp.amountPaise, tp.breakdown[0].label]).toEqual(["internal_transfer", 500000, "Bank → Cash"]);
    const trr = reverseTransaction(tr.state, { workspaceId: WS, transactionId: tr.transaction.id, occurredOn: ON, reason: "undo", actorId: "u", idempotencyKey: "ctr" });
    const rp = pres(trr.state, trr.transaction);
    expect([rp.kind, rp.amountPaise, rp.breakdown[0].label]).toEqual(["internal_transfer", 500000, "Cash → Bank"]);
    const rev = fiReverseSettlement(col.ledger, col.fi, { workspaceId: WS, settlementId: col.settlement.id, occurredOn: ON, actorId: "u", idempotencyKey: "cr" });
    const rvp = transactionPresentation(rev.ledger, rev.ledger.transactions.at(-1)!, rev.reversal);
    expect(rvp.amountPaise).toBe(-125000); expect(rvp.isReversal).toBe(true);
    expect(rvp.label).toBe("Reversal of collection");
  });

  it("FI-64 historical/missing metadata: combined label, never invented zero fee; paise precision", () => {
    const { s, cashId } = base();
    const hist: LedgerState = { ...s, accounts: [...s.accounts, { id: "cp", workspaceId: WS, name: "Money to return — Old", type: "loan", kind: "liability", currency: "INR", archivedAt: null }] };
    const txn: Transaction = { id: "h1", workspaceId: WS, type: "transfer", categoryId: null, occurredOn: ON, description: "Repayment", notes: "", status: "posted", reversalOfId: null, refundOfId: null, transferGroupId: null, idempotencyKey: "h1", createdBy: "u", createdAt: ON, principalPaise: 100001, interestPaise: 25001, fiManaged: true };
    hist.transactions = [...hist.transactions, txn];
    hist.entries = [...hist.entries, { id: "x1", transactionId: "h1", accountId: cashId, amountPaise: -125002 }, { id: "x2", transactionId: "h1", accountId: "cp", amountPaise: 100001 }];
    const p = pres(hist, txn);
    expect(p.amountPaise).toBe(-125002); expect(p.kind).toBe("payable_settlement");
    expect(p.feePaise).toBeNull(); expect(p.interestAndFeesPaise).toBe(25001);
    expect(p.breakdown).toContainEqual({ label: "Interest & fees", amountPaise: 25001 });
    const inc: Transaction = { ...txn, id: "h2", principalPaise: undefined, interestPaise: undefined, fiManaged: undefined };
    const hist2 = { ...hist, transactions: [...hist.transactions, inc], entries: [...hist.entries, { id: "x3", transactionId: "h2", accountId: cashId, amountPaise: -777 }] };
    expect(pres(hist2, inc).amountPaise).toBe(-777);
  });
});

describe("028I-C FI-67 reversal classification", () => {
  it("classifies repayment/collection/borrowing/lending reversals from original operation, never reversal cash sign", () => {
    const { s, cashId } = base(5000000);
    let fi = emptyFIState(); fi.contacts = [{ id: "a", name: "Asha" }, { id: "r", name: "Rohan" }];
    const borrow = fiCreateObligation(s, fi, { workspaceId: WS, contactId: "a", direction: "payable", principalPaise: 500000, interestPaise: 20000, feePaise: 5000, cashAccountId: cashId, occurredOn: ON, actorId: "u", idempotencyKey: "b67" });
    const borrowTxn = borrow.ledger.transactions.at(-1)!;
    const repay = fiRecordSettlement(borrow.ledger, borrow.fi, { workspaceId: WS, obligationId: borrow.obligation.id, cashAccountId: cashId, principalPaise: 100000, interestPaise: 20000, feePaise: 5000, occurredOn: ON, actorId: "u", idempotencyKey: "r67" });
    const repayRev = fiReverseSettlement(repay.ledger, repay.fi, { workspaceId: WS, settlementId: repay.settlement.id, occurredOn: ON, actorId: "u", idempotencyKey: "rr67" });
    const repayRevPres = pres(repayRev.ledger, repayRev.ledger.transactions.at(-1)!);
    expect(repayRevPres.label).toBe("Reversal of repayment");
    expect(repayRevPres.label).not.toMatch(/borrowing/i);
    expect(repayRevPres.kind).toBe("reversal");
    expect(repayRevPres.amountPaise).toBe(125000);
    expect(repayRevPres.breakdown).toEqual([
      { label: "Principal", amountPaise: 100000 },
      { label: "Interest", amountPaise: 20000 },
      { label: "Fee", amountPaise: 5000 },
    ]);

    const lend = fiCreateObligation(repayRev.ledger, repayRev.fi, { workspaceId: WS, contactId: "r", direction: "receivable", principalPaise: 400000, interestPaise: 15000, feePaise: 2500, cashAccountId: cashId, occurredOn: ON, actorId: "u", idempotencyKey: "l67" });
    const lendTxn = lend.ledger.transactions.at(-1)!;
    const collect = fiRecordSettlement(lend.ledger, lend.fi, { workspaceId: WS, obligationId: lend.obligation.id, cashAccountId: cashId, principalPaise: 100000, interestPaise: 15000, feePaise: 2500, occurredOn: ON, actorId: "u", idempotencyKey: "c67" });
    const collectRev = fiReverseSettlement(collect.ledger, collect.fi, { workspaceId: WS, settlementId: collect.settlement.id, occurredOn: ON, actorId: "u", idempotencyKey: "cr67" });
    const collectRevPres = pres(collectRev.ledger, collectRev.ledger.transactions.at(-1)!);
    expect(collectRevPres.label).toBe("Reversal of collection");
    expect(collectRevPres.label).not.toMatch(/lending/i);
    expect(collectRevPres.kind).toBe("reversal");
    expect(collectRevPres.amountPaise).toBe(-117500);
    expect(collectRevPres.breakdown).toEqual([
      { label: "Principal", amountPaise: 100000 },
      { label: "Interest", amountPaise: 15000 },
      { label: "Fee", amountPaise: 2500 },
    ]);

    // Synthetic historical borrowing/lending reversals referencing original creation txns
    const withOrigRevs: LedgerState = {
      ...collectRev.ledger,
      transactions: [...collectRev.ledger.transactions],
      entries: [...collectRev.ledger.entries],
    };
    const borrowRevTxn: Transaction = { ...borrowTxn, id: "br-rev", type: "reversal", reversalOfId: borrowTxn.id, description: "Reversal: Borrowed", idempotencyKey: "fi:br-rev" };
    const lendRevTxn: Transaction = { ...lendTxn, id: "ln-rev", type: "reversal", reversalOfId: lendTxn.id, description: "Reversal: Lent", idempotencyKey: "fi:ln-rev" };
    withOrigRevs.transactions.push(borrowRevTxn, lendRevTxn);
    for (const e of collectRev.ledger.entries.filter((x) => x.transactionId === borrowTxn.id)) {
      withOrigRevs.entries.push({ ...e, id: `br-${e.id}`, transactionId: "br-rev", amountPaise: -e.amountPaise });
    }
    for (const e of collectRev.ledger.entries.filter((x) => x.transactionId === lendTxn.id)) {
      withOrigRevs.entries.push({ ...e, id: `ln-${e.id}`, transactionId: "ln-rev", amountPaise: -e.amountPaise });
    }
    expect(pres(withOrigRevs, borrowRevTxn).label).toBe("Reversal of borrowing");
    expect(pres(withOrigRevs, borrowRevTxn).amountPaise).toBe(-500000);
    expect(pres(withOrigRevs, lendRevTxn).label).toBe("Reversal of lending");
    expect(pres(withOrigRevs, lendRevTxn).amountPaise).toBe(400000);

    // Orphan FI reversal without original transaction stays honest ("Reversal")
    const orphan: Transaction = { ...repayRev.ledger.transactions.at(-1)!, id: "orphan", reversalOfId: "missing-id", settlementSplit: undefined };
    const orphanState = { ...repayRev.ledger, transactions: [...repayRev.ledger.transactions, orphan], entries: [...repayRev.ledger.entries, ...repayRev.ledger.entries.filter((e) => e.transactionId === repayRev.ledger.transactions.at(-1)!.id).map((e) => ({ ...e, id: `o-${e.id}`, transactionId: "orphan" }))] };
    expect(pres(orphanState, orphan).label).toBe("Reversal");

    // With authoritative settlement.reversalOfId on a counterparty reversal, still derives repayment/collection reversal
    expect(transactionPresentation(orphanState, orphan, { principalPaise: 100000, interestPaise: 20000, feePaise: 5000, reversalOfId: "orig-s" }).label).toBe("Reversal of repayment");
  });

  it("classifies income/expense/refund/opening reversals honestly", () => {
    const { s, cashId } = base();
    const inc = postTransaction(s, { workspaceId: WS, type: "income", accountId: cashId, categoryId: null, amountPaise: 10000, occurredOn: ON, description: "Inc", actorId: "u", idempotencyKey: "i67" });
    const incR = reverseTransaction(inc.state, { workspaceId: WS, transactionId: inc.transaction.id, occurredOn: ON, reason: "undo", actorId: "u", idempotencyKey: "ir67" });
    expect(pres(incR.state, incR.transaction).label).toBe("Reversal of income");
    const exp = postTransaction(incR.state, { workspaceId: WS, type: "expense", accountId: cashId, categoryId: null, amountPaise: 5000, occurredOn: ON, description: "Exp", actorId: "u", idempotencyKey: "e67" });
    const ref = postTransaction(exp.state, { workspaceId: WS, type: "refund", accountId: cashId, categoryId: null, amountPaise: 2000, occurredOn: ON, description: "Ref", refundOfId: exp.transaction.id, actorId: "u", idempotencyKey: "rf67" });
    const refR = reverseTransaction(ref.state, { workspaceId: WS, transactionId: ref.transaction.id, occurredOn: ON, reason: "undo", actorId: "u", idempotencyKey: "rfr67" });
    const expR = reverseTransaction(refR.state, { workspaceId: WS, transactionId: exp.transaction.id, occurredOn: ON, reason: "undo", actorId: "u", idempotencyKey: "er67" });
    expect(pres(refR.state, refR.transaction).label).toBe("Reversal of refund");
    expect(pres(expR.state, expR.transaction).label).toBe("Reversal of expense");
  });
});

describe("028I-C FI-68 connected settlement loading & calculation invariance", () => {
  beforeEach(() => { mockState.client = null; });

  it("distinguishes empty, ok, missing_schema, permission_denied, network_error and unknown_error", () => {
    expect(classifyOptionalTableResult("settlement_events", { data: [], error: null }).status).toBe("empty");
    expect(classifyOptionalTableResult("settlement_events", { data: [{ id: "1" }], error: null }).status).toBe("ok");
    expect(classifyOptionalTableResult("settlement_events", { data: null, error: { code: "42P01", message: "relation \"settlement_events\" does not exist" } }).status).toBe("missing_schema");
    expect(classifyOptionalTableResult("settlement_events", { data: null, error: { code: "PGRST205", message: "Could not find the table 'public.settlement_events' in the schema cache" } }).status).toBe("missing_schema");
    expect(classifyOptionalTableResult("settlement_events", { data: null, error: { code: "42703", message: "column fee_paise does not exist" } }).status).toBe("missing_schema");
    expect(classifyOptionalTableResult("settlement_events", { data: null, error: { code: "42501", message: "permission denied for table settlement_events" } }).status).toBe("permission_denied");
    expect(classifyOptionalTableResult("settlement_events", { data: null, error: { status: 403, message: "Forbidden" } }).status).toBe("permission_denied");
    expect(classifyOptionalTableResult("settlement_events", { data: null, error: new TypeError("Failed to fetch") }).status).toBe("network_error");
    expect(classifyOptionalTableResult("settlement_events", { data: null, error: { code: "ETIMEDOUT", message: "timeout" } }).status).toBe("network_error");
    expect(classifyOptionalTableResult("settlement_events", { data: null, error: { status: 503, message: "Service unavailable" } }).status).toBe("network_error");
    expect(classifyOptionalTableResult("settlement_events", { data: null, error: { code: "XX000", message: "internal anomaly" } }).status).toBe("unknown_error");
  });

  it("validates numeric settlement fields strictly; never turns null/missing/invalid into 0", () => {
    expect(parseSafePaiseField(0)).toBe(0);
    expect(parseSafePaiseField("5000")).toBe(5000);
    expect(parseSafePaiseField(null)).toBeNull();
    expect(parseSafePaiseField(undefined)).toBeNull();
    expect(parseSafePaiseField("")).toBeNull();
    expect(parseSafePaiseField("12.50")).toBeNull();
    expect(parseSafePaiseField(12.5)).toBeNull();
    expect(parseSafePaiseField(Number.NaN)).toBeNull();
    expect(parseSafePaiseField(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseSafePaiseField("9007199254740993")).toBeNull();
    expect(parseSafePaiseField("bad")).toBeNull();

    const parsed = parseSettlementEventRow({
      transaction_id: "tx-1", principal_paise: "100000", interest_paise: "20000", fee_paise: null, reversal_of_id: null,
    });
    expect(parsed?.invalidField).toBe(true);
    expect(parsed?.split).toEqual({ principalPaise: 100000, interestPaise: 20000, feePaise: null, reversalOfId: null });
  });

  it("loadPersonalLedger reports missing_schema, permission_denied, network_error, empty and keeps calculations invariant", async () => {
    const baseTables = {
      workspace_memberships: { data: [{ workspace_id: "w1", role: "owner", workspaces: { id: "w1", type: "personal", name: "Personal", timezone: "Asia/Kolkata", archived_at: null } }], error: null },
      financial_accounts: {
        data: [
          { id: "acc-cash", name: "Cash", account_type: "cash", kind: "asset", archived_at: null },
          { id: "acc-lookalike", name: "Money to receive — savings", account_type: "savings", kind: "asset", archived_at: null },
          { id: "acc-cp", name: "Custom Counterparty", account_type: "loan", kind: "liability", archived_at: null },
          { id: "acc-debt", name: "Home Loan", account_type: "loan", kind: "liability", archived_at: null },
          { id: "acc-recv", name: "Misc Asset", account_type: "receivable", kind: "asset", archived_at: null },
        ],
        error: null,
      },
      categories: { data: [], error: null },
      transactions: {
        data: [
          {
            id: "tx-settle", type: "debt_payment", category_id: null, occurred_on: ON, description: "Repayment", notes: "",
            status: "posted", reversal_of_id: null, related_transaction_id: null, transfer_group_id: null,
            idempotency_key: "fi:s1", created_by: "u1", created_at: ON, debt_id: null,
            principal_paise: 100000, interest_paise: 25000,
          },
        ],
        error: null,
      },
      entries: {
        data: [
          { id: "e1", transaction_id: "tx-settle", account_id: "acc-cash", amount_paise: -125000 },
          { id: "e2", transaction_id: "tx-settle", account_id: "acc-cp", amount_paise: 100000 },
        ],
        error: null,
      },
      budgets: { data: [], error: null },
      goals: { data: [], error: null },
      goal_contributions: { data: [], error: null },
      recurring_items: { data: [], error: null },
      debts: { data: [{ id: "d1", name: "Home Loan", lender: "Bank", account_id: "acc-debt", principal_paise: 100000, outstanding_paise: 100000, interest_rate_bps: 0, emi_paise: 0, due_day: 5, archived_at: null }], error: null },
    };

    // 1. Legitimate empty results + obligations OK
    mockState.client = makeMockSupabase({
      ...baseTables,
      settlement_events: { data: [], error: null },
      financial_obligations: {
        data: [
          { balance_account_id: "acc-cp", existing_debt_id: null, direction: "payable", status: "active" },
          { balance_account_id: "acc-debt", existing_debt_id: "d1", direction: "payable", status: "active" },
        ],
        error: null,
      },
    });
    const rEmpty = await loadPersonalLedger("u1");
    expect(rEmpty.metadataStatus.settlement_events.status).toBe("empty");
    expect(rEmpty.metadataStatus.financial_obligations.status).toBe("ok");
    expect(rEmpty.metadataWarnings).toEqual([]);
    expect(rEmpty.state.accounts.find((a) => a.id === "acc-cp")?.isCounterparty).toBe(true);
    expect(rEmpty.state.accounts.find((a) => a.id === "acc-lookalike")?.isCounterparty).toBe(false);
    expect(rEmpty.state.accounts.find((a) => a.id === "acc-debt")?.isCounterparty).toBe(false);
    expect(rEmpty.state.accounts.find((a) => a.id === "acc-recv")?.isCounterparty).toBe(true);

    // 2. Missing schema (pre-migration-18)
    mockState.client = makeMockSupabase({
      ...baseTables,
      settlement_events: { data: null, error: { code: "PGRST205", message: "Could not find the table 'public.settlement_events' in the schema cache" } },
      financial_obligations: { data: null, error: { code: "42P01", message: "relation \"financial_obligations\" does not exist" } },
    });
    const rMissing = await loadPersonalLedger("u1");
    expect(rMissing.metadataStatus.settlement_events.status).toBe("missing_schema");
    expect(rMissing.metadataStatus.financial_obligations.status).toBe("missing_schema");
    expect(rMissing.metadataWarnings).toHaveLength(2);
    expect(rMissing.state.accounts.find((a) => a.id === "acc-lookalike")?.isCounterparty).toBe(false);
    expect(rMissing.state.accounts.find((a) => a.id === "acc-lookalike")?.counterpartyStatus).toBe("confirmed_ordinary");
    expect(rMissing.state.accounts.find((a) => a.id === "acc-cp")?.isCounterparty).toBeUndefined();
    expect(rMissing.state.accounts.find((a) => a.id === "acc-cp")?.counterpartyStatus).toBe("unresolved");
    expect(rMissing.state.accounts.find((a) => a.id === "acc-recv")?.isCounterparty).toBe(true);

    // 3. Permission denied
    mockState.client = makeMockSupabase({
      ...baseTables,
      settlement_events: { data: null, error: { code: "42501", message: "permission denied for table settlement_events" } },
      financial_obligations: { data: null, error: { code: "42501", message: "permission denied for table financial_obligations" } },
    });
    const rDenied = await loadPersonalLedger("u1");
    expect(rDenied.metadataStatus.settlement_events.status).toBe("permission_denied");
    expect(rDenied.metadataWarnings.some((w) => w.status === "permission_denied")).toBe(true);

    // 4. Network failure throw
    mockState.client = makeMockSupabase({
      ...baseTables,
      settlement_events: () => Promise.reject(new TypeError("Failed to fetch")),
      financial_obligations: { data: [], error: null },
    });
    const rNet = await loadPersonalLedger("u1");
    expect(rNet.metadataStatus.settlement_events.status).toBe("network_error");
    expect(rNet.metadataWarnings.some((w) => w.status === "network_error")).toBe(true);

    // 5. Null/invalid fee_paise preserves honest combined presentation and NEVER alters financial totals
    mockState.client = makeMockSupabase({
      ...baseTables,
      settlement_events: {
        data: [{ transaction_id: "tx-settle", principal_paise: 100000, interest_paise: 20000, fee_paise: null, reversal_of_id: null }],
        error: null,
      },
      financial_obligations: {
        data: [{ balance_account_id: "acc-cp", existing_debt_id: null, direction: "payable", status: "active" }],
        error: null,
      },
    });
    const rNullFee = await loadPersonalLedger("u1");
    const txNullFee = rNullFee.state.transactions[0];
    expect(txNullFee.principalPaise).toBe(100000);
    expect(txNullFee.interestPaise).toBe(25000); // untouched authoritative transaction value
    const pNullFee = pres(rNullFee.state, txNullFee);
    expect(pNullFee.feePaise).toBeNull();
    expect(pNullFee.interestAndFeesPaise).toBe(25000);
    expect(pNullFee.breakdown).toEqual([
      { label: "Principal", amountPaise: 100000 },
      { label: "Interest & fees", amountPaise: 25000 },
    ]);
    expect(rNullFee.metadataWarnings.some((w) => /missing or invalid numeric/.test(w.message ?? ""))).toBe(true);
    expect(monthlyFlows(rNullFee.state, "w1", "2026-12")).toEqual(monthlyFlows(rEmpty.state, "w1", "2026-12"));
    expect(categorySpending(rNullFee.state, "w1", "2026-12")).toEqual(categorySpending(rEmpty.state, "w1", "2026-12"));
    expect(totalBalance(rNullFee.state, "w1")).toBe(totalBalance(rEmpty.state, "w1"));
    expect(netWorth(rNullFee.state, "w1")).toBe(netWorth(rEmpty.state, "w1"));

    // 6. Contradictory settlement split refuses misleading fee separation and preserves calculations
    mockState.client = makeMockSupabase({
      ...baseTables,
      settlement_events: {
        data: [{ transaction_id: "tx-settle", principal_paise: 100000, interest_paise: 10000, fee_paise: 5000, reversal_of_id: null }],
        error: null,
      },
      financial_obligations: {
        data: [{ balance_account_id: "acc-cp", existing_debt_id: null, direction: "payable", status: "active" }],
        error: null,
      },
    });
    const rMismatch = await loadPersonalLedger("u1");
    const pMismatch = pres(rMismatch.state, rMismatch.state.transactions[0]);
    expect(pMismatch.feePaise).toBeNull();
    expect(pMismatch.interestAndFeesPaise).toBe(25000);
    expect(monthlyFlows(rMismatch.state, "w1", "2026-12").expensePaise).toBe(25000);
  });
});

describe("028I-C FI-70 counterparty identification & FI-71 accessibility contract", () => {
  it("does not misclassify ordinary accounts with counterparty-like names", () => {
    const ordinarySavings: FinancialAccount = { id: "s1", workspaceId: WS, name: "Money to receive — bonus", type: "savings", kind: "asset", currency: "INR", archivedAt: null };
    const ordinaryBank: FinancialAccount = { id: "b1", workspaceId: WS, name: "Borrowing (liability)", type: "bank", kind: "asset", currency: "INR", archivedAt: null };
    const ordinaryLoanNamed: FinancialAccount = { id: "l1", workspaceId: WS, name: "Money to return — HDFC", type: "loan", kind: "liability", currency: "INR", archivedAt: null, isCounterparty: false };
    const actualReceivable = { id: "r1", workspaceId: WS, name: "Alice Account", type: "receivable", kind: "asset", currency: "INR", archivedAt: null } as unknown as FinancialAccount;
    const explicitCounterparty: FinancialAccount = { id: "cp1", workspaceId: WS, name: "Friend Ledger", type: "loan", kind: "liability", currency: "INR", archivedAt: null, isCounterparty: true };

    expect(isCounterpartyAccount(ordinarySavings)).toBe(false);
    expect(isCounterpartyAccount(ordinaryBank)).toBe(false);
    expect(isCounterpartyAccount(ordinaryLoanNamed)).toBe(false);
    expect(isCounterpartyAccount(actualReceivable)).toBe(true);
    expect(isCounterpartyAccount(explicitCounterparty)).toBe(true);

    // Transfer to a savings account named "Money to receive — bonus" stays an internal transfer
    let s: LedgerState = emptyLedger();
    s.workspaces = [{ id: WS, type: "personal", name: "P", timezone: "Asia/Kolkata", archivedAt: null }];
    s.accounts = [ordinaryBank, ordinarySavings];
    const tr = postTransfer(s, { workspaceId: WS, fromAccountId: ordinaryBank.id, toAccountId: ordinarySavings.id, amountPaise: 50000, occurredOn: ON, description: "Move", actorId: "u", idempotencyKey: "t70" });
    const p = pres(tr.state, tr.transaction);
    expect(p.kind).toBe("internal_transfer");
    expect(p.isTransfer).toBe(true);
    expect(p.amountPaise).toBe(50000);
  });

  it("App.tsx delegates isCounterparty to @orbis/personal and keeps visible/sr-only transfer signs and breakdown announcements aligned", () => {
    const appSrc = readFileSync(new URL("../../../../apps/money/src/components/App.tsx", import.meta.url), "utf8");
    expect(appSrc).toContain("const isCounterparty = (a: LedgerState[\"accounts\"][0]) => isCounterpartyAccount(a);");
    expect(appSrc).not.toMatch(/\/\^Money to \(return\|receive\) —\/\.test/);
    const txnAmountStart = appSrc.indexOf("function TxnAmount(");
    const txnAmountBlock = appSrc.slice(txnAmountStart, appSrc.indexOf("function Dashboard("));
    expect(txnAmountBlock).toContain("const formatted = formatINR(p.amountPaise, { sign: !p.isTransfer });");
    expect(txnAmountBlock).not.toContain("{ sign: true }");
    expect(txnAmountBlock).toContain("aria-hidden=\"true\" className=\"block text-xs");
    expect(txnAmountBlock).not.toContain("aria-label=");
  });
});
