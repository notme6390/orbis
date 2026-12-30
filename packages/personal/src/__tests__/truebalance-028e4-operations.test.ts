import { describe, expect, it } from "vitest";
import {
  accountBalance, calculateTrueBalance, createAccountWithOpening, emptyFIState, emptyLedger,
  fiAllocateCoverage, fiCreateCommitment, fiCreateObligation, fiCreatePromise, fiCreateReserve, fiReleaseReserve,
  fiRecordSettlement, fiReverseSettlement, monthlyFlows, netWorth,
  type FIState, type LedgerState,
} from "../index";

// 028E.4 mandatory operational regression: real domain operations mutate the
// actual ledger (transactions/entries/accounts); Safe-to-Spend is then
// recomputed with the production engine from resulting balances.
const WS = "ws"; const MONTH = "2026-12"; const ON = "2026-12-26";
function opening(cashPaise: number): { ledger: LedgerState; fi: FIState; cashId: string; bankId: string } {
  let ledger = emptyLedger();
  ledger.workspaces = [{ id: WS, type: "personal", name: "Personal", timezone: "Asia/Kolkata", archivedAt: null }];
  const cash = createAccountWithOpening(ledger, { workspaceId: WS, name: "Cash", type: "cash", openingPaise: cashPaise, openingOn: ON, actorId: "u", idempotencyKey: "open-cash" });
  ledger = cash.state;
  const bank = createAccountWithOpening(ledger, { workspaceId: WS, name: "Bank", type: "bank", openingPaise: 0, openingOn: ON, actorId: "u", idempotencyKey: "open-bank" });
  ledger = bank.state;
  const fi = emptyFIState();
  fi.contacts.push({ id: "asha", name: "Asha" }, { id: "rohan", name: "Rohan" });
  return { ledger, fi, cashId: cash.account.id, bankId: bank.account.id };
}
function safe(ledger: LedgerState, fi: FIState): number {
  const counterparty = new Set(fi.obligations.map((o) => o.balanceAccountId));
  return calculateTrueBalance({
    workspaceId: WS, snapshotMode: "local_fixture", workspaceType: "personal",
    asOf: ON, horizonEnd: "2027-01-25", planning: { mode: "calendar_month" },
    accounts: ledger.accounts.filter((a) => a.workspaceId === WS && !a.archivedAt).map((a) => ({
      id: a.id, workspaceId: WS,
      kind: (a.type === "credit_card" ? "credit_card" : a.type === "loan" ? "loan" : a.type === "cash" ? "cash" : a.type === "wallet" ? "wallet" : "bank") as "cash" | "bank" | "wallet" | "credit_card" | "loan",
      grossPaise: accountBalance(ledger, a.id),
      eligible: a.kind === "asset" && a.type !== "credit_card" && !counterparty.has(a.id),
    })),
    obligations: fi.obligations.filter((o) => o.direction === "payable" && o.status === "active").map((o) => ({
      id: o.id, workspaceId: WS, classification: "personal_borrowing" as const, protectionMode: "full" as const,
      outstandingPaise: o.outstandingPaise, interestPayablePaise: o.interestPaise + o.feePaise,
    })),
    reserves: fi.reserves.map((r) => ({ id: r.id, workspaceId: WS, amountPaise: r.amountPaise, status: r.status, purpose: "emergency" as const, obligationId: r.obligationId })),
    commitments: fi.commitments.map((c) => ({ id: c.id, occurrenceId: c.id, workspaceId: WS, amountPaise: c.amountPaise, dueOn: c.dueOn, coveredByReserveId: c.coveredByReserveId, coveredPaise: c.coveredPaise || undefined })),
  }).safeToSpendPaise;
}
const borrow = (s: ReturnType<typeof opening>, key = "borrow-1", accountId?: string) =>
  fiCreateObligation(s.ledger, s.fi, { workspaceId: WS, contactId: "asha", direction: "payable", principalPaise: 3000000, cashAccountId: accountId ?? s.cashId, occurredOn: ON, actorId: "u", idempotencyKey: key });

describe("028E.4 FI ledger operations", () => {
  it("mandatory table: borrow, partial, complete, reverse final repayment", () => {
    const s = opening(1500000);
    expect([accountBalance(s.ledger, s.cashId), safe(s.ledger, s.fi)]).toEqual([1500000, 1500000]);
    const b = borrow(s);
    expect(accountBalance(b.ledger, s.cashId)).toBe(4500000);
    expect(b.obligation.outstandingPaise).toBe(3000000);
    expect(safe(b.ledger, b.fi)).toBe(1500000);
    expect(netWorth(b.ledger, WS)).toBe(1500000); // liability offsets cash
    expect(monthlyFlows(b.ledger, WS, MONTH)).toEqual({ incomePaise: 0, expensePaise: 0 });
    const p1 = fiRecordSettlement(b.ledger, b.fi, { workspaceId: WS, obligationId: b.obligation.id, cashAccountId: s.cashId, principalPaise: 1000000, interestPaise: 0, feePaise: 0, occurredOn: ON, actorId: "u", idempotencyKey: "repay-1" });
    expect([accountBalance(p1.ledger, s.cashId), p1.fi.obligations[0].outstandingPaise, safe(p1.ledger, p1.fi)]).toEqual([3500000, 2000000, 1500000]);
    const p2 = fiRecordSettlement(p1.ledger, p1.fi, { workspaceId: WS, obligationId: b.obligation.id, cashAccountId: s.cashId, principalPaise: 2000000, interestPaise: 0, feePaise: 0, occurredOn: ON, actorId: "u", idempotencyKey: "repay-2" });
    expect([accountBalance(p2.ledger, s.cashId), p2.fi.obligations[0].outstandingPaise, p2.fi.obligations[0].status, safe(p2.ledger, p2.fi)]).toEqual([1500000, 0, "settled", 1500000]);
    const rev = fiReverseSettlement(p2.ledger, p2.fi, { workspaceId: WS, settlementId: p2.settlement.id, occurredOn: ON, actorId: "u", idempotencyKey: "rev-1" });
    expect([accountBalance(rev.ledger, s.cashId), rev.fi.obligations[0].outstandingPaise, safe(rev.ledger, rev.fi)]).toEqual([3500000, 2000000, 1500000]);
    // History: original preserved + marked, reversal appended, double reversal blocked
    expect(rev.fi.settlements).toHaveLength(3);
    expect(rev.fi.settlements.find((x) => x.id === p2.settlement.id)?.reversed).toBe(true);
    expect(rev.reversal.reversalOfId).toBe(p2.settlement.id);
    expect(() => fiReverseSettlement(rev.ledger, rev.fi, { workspaceId: WS, settlementId: p2.settlement.id, occurredOn: ON, actorId: "u", idempotencyKey: "rev-2" })).toThrow(/already reversed/);
    expect(() => fiReverseSettlement(rev.ledger, rev.fi, { workspaceId: WS, settlementId: rev.reversal.id, occurredOn: ON, actorId: "u", idempotencyKey: "rev-3" })).toThrow(/cannot be reversed/);
    // Duplicate reversal retry with same key replays, posts nothing new
    const replay = fiReverseSettlement(rev.ledger, rev.fi, { workspaceId: WS, settlementId: p2.settlement.id, occurredOn: ON, actorId: "u", idempotencyKey: "rev-1" });
    expect(replay.duplicate).toBe(true); expect(accountBalance(replay.ledger, s.cashId)).toBe(3500000);
  });

  it("lending 8000, collecting 8200: 200 interest income, principal never expense/income", () => {
    const s = opening(5000000);
    const lend = fiCreateObligation(s.ledger, s.fi, { workspaceId: WS, contactId: "rohan", direction: "receivable", principalPaise: 800000, interestPaise: 20000, cashAccountId: s.cashId, occurredOn: ON, actorId: "u", idempotencyKey: "lend-1" });
    expect(accountBalance(lend.ledger, s.cashId)).toBe(4200000);
    expect(netWorth(lend.ledger, WS)).toBe(5000000);
    expect(monthlyFlows(lend.ledger, WS, MONTH)).toEqual({ incomePaise: 0, expensePaise: 0 });
    expect(safe(lend.ledger, lend.fi)).toBe(4200000); // receivable excluded
    const collect = fiRecordSettlement(lend.ledger, lend.fi, { workspaceId: WS, obligationId: lend.obligation.id, cashAccountId: s.cashId, principalPaise: 800000, interestPaise: 20000, feePaise: 0, occurredOn: ON, actorId: "u", idempotencyKey: "collect-1" });
    expect(accountBalance(collect.ledger, s.cashId)).toBe(5020000);
    expect(collect.fi.obligations[0].outstandingPaise).toBe(0);
    expect(monthlyFlows(collect.ledger, WS, MONTH)).toEqual({ incomePaise: 20000, expensePaise: 0 });
    expect(netWorth(collect.ledger, WS)).toBe(5020000);
    const rev = fiReverseSettlement(collect.ledger, collect.fi, { workspaceId: WS, settlementId: collect.settlement.id, occurredOn: ON, actorId: "u", idempotencyKey: "rev-collect" });
    expect(accountBalance(rev.ledger, s.cashId)).toBe(4200000);
    expect(rev.fi.obligations[0]).toMatchObject({ outstandingPaise: 800000, interestPaise: 20000, status: "active" });
    expect(monthlyFlows(rev.ledger, WS, MONTH)).toEqual({ incomePaise: 0, expensePaise: 0 });
  });

  it("interest/fee separation, interest-only and fee-only settlements", () => {
    const s = opening(1500000);
    const b = fiCreateObligation(s.ledger, s.fi, { workspaceId: WS, contactId: "asha", direction: "payable", principalPaise: 1000000, interestPaise: 50000, feePaise: 10000, cashAccountId: s.cashId, occurredOn: ON, actorId: "u", idempotencyKey: "b-int" });
    const intOnly = fiRecordSettlement(b.ledger, b.fi, { workspaceId: WS, obligationId: b.obligation.id, cashAccountId: s.cashId, principalPaise: 0, interestPaise: 50000, feePaise: 0, occurredOn: ON, actorId: "u", idempotencyKey: "int-only" });
    expect(intOnly.fi.obligations[0]).toMatchObject({ outstandingPaise: 1000000, interestPaise: 0, feePaise: 10000 });
    expect(monthlyFlows(intOnly.ledger, WS, MONTH).expensePaise).toBe(50000);
    const feeOnly = fiRecordSettlement(intOnly.ledger, intOnly.fi, { workspaceId: WS, obligationId: b.obligation.id, cashAccountId: s.cashId, principalPaise: 0, interestPaise: 0, feePaise: 10000, occurredOn: ON, actorId: "u", idempotencyKey: "fee-only" });
    expect(feeOnly.fi.obligations[0].feePaise).toBe(0);
    expect(monthlyFlows(feeOnly.ledger, WS, MONTH).expensePaise).toBe(60000);
    expect(() => fiRecordSettlement(feeOnly.ledger, feeOnly.fi, { workspaceId: WS, obligationId: b.obligation.id, cashAccountId: s.cashId, principalPaise: 1000001, interestPaise: 0, feePaise: 0, occurredOn: ON, actorId: "u", idempotencyKey: "over" })).toThrow(/overpayment/);
  });

  it("idempotency: duplicate replay, changed payload blocked, deliberate identical posts", () => {
    const s = opening(1500000);
    const b = borrow(s);
    const dup = borrow({ ...s, ledger: b.ledger, fi: b.fi });
    expect(dup.duplicate).toBe(true); expect(accountBalance(dup.ledger, s.cashId)).toBe(4500000);
    expect(() => fiCreateObligation(b.ledger, b.fi, { workspaceId: WS, contactId: "asha", direction: "payable", principalPaise: 1, cashAccountId: s.cashId, occurredOn: ON, actorId: "u", idempotencyKey: "borrow-1" })).toThrow(/different payload/);
    const pay = { workspaceId: WS, obligationId: b.obligation.id, cashAccountId: s.cashId, principalPaise: 500000, interestPaise: 0, feePaise: 0, occurredOn: ON, actorId: "u" };
    const p1 = fiRecordSettlement(b.ledger, b.fi, { ...pay, idempotencyKey: "pay-dup" });
    const pDup = fiRecordSettlement(p1.ledger, p1.fi, { ...pay, idempotencyKey: "pay-dup" });
    expect(pDup.duplicate).toBe(true); expect(accountBalance(pDup.ledger, s.cashId)).toBe(4000000);
    expect(() => fiRecordSettlement(p1.ledger, p1.fi, { ...pay, principalPaise: 400000, idempotencyKey: "pay-dup" })).toThrow(/different payload/);
    const p2 = fiRecordSettlement(p1.ledger, p1.fi, { ...pay, idempotencyKey: "pay-new" });
    expect(p2.duplicate).toBe(false); expect(accountBalance(p2.ledger, s.cashId)).toBe(3500000);
  });

  it("multiple accounts: selected account respected; ineligible rejected", () => {
    const s = opening(1500000);
    const b = borrow(s, "borrow-bank", s.bankId);
    expect(accountBalance(b.ledger, s.bankId)).toBe(3000000);
    expect(accountBalance(b.ledger, s.cashId)).toBe(1500000);
    const repay = fiRecordSettlement(b.ledger, b.fi, { workspaceId: WS, obligationId: b.obligation.id, cashAccountId: s.cashId, principalPaise: 1000000, interestPaise: 0, feePaise: 0, occurredOn: ON, actorId: "u", idempotencyKey: "repay-cash" });
    expect(accountBalance(repay.ledger, s.cashId)).toBe(500000);
    expect(accountBalance(repay.ledger, s.bankId)).toBe(3000000);
    expect(() => borrow(s, "borrow-bad", b.obligation.balanceAccountId)).toThrow(/eligible/);
    expect(() => borrow(s, "borrow-none", "")).toThrow(/eligible/);
  });

  it("reserve + commitment overlap without double deduction; caps enforced", () => {
    const s = opening(4500000);
    const r = fiCreateReserve(s.fi, { amountPaise: 500000, purpose: "emergency", idempotencyKey: "res-1" });
    expect(fiCreateReserve(r.fi, { amountPaise: 500000, purpose: "emergency", idempotencyKey: "res-1" }).duplicate).toBe(true);
    expect(safe(s.ledger, r.fi)).toBe(4000000);
    const c = fiCreateCommitment(r.fi, { label: "Rent", amountPaise: 800000, dueOn: "2027-01-05", occurrenceKey: "rent-1" });
    const covered = fiAllocateCoverage(c.fi, { commitmentId: c.commitment.id, reserveId: r.reserve.id, amountPaise: 500000 });
    expect(safe(s.ledger, covered)).toBe(3700000);
    expect(() => fiAllocateCoverage(covered, { commitmentId: c.commitment.id, reserveId: r.reserve.id, amountPaise: 1 })).toThrow(/exceeds reserve/);
    const c2 = fiCreateCommitment(r.fi, { label: "Fee", amountPaise: 500000, dueOn: "2027-01-05", occurrenceKey: "fee-1" });
    const full = fiAllocateCoverage(c2.fi, { commitmentId: c2.commitment.id, reserveId: r.reserve.id, amountPaise: 500000 });
    expect(safe(s.ledger, full)).toBe(4000000);
  });

  it("zero and negative balances preserved", () => {
    const z = opening(0);
    expect(safe(z.ledger, z.fi)).toBe(0);
    const s = opening(100000);
    const b = fiCreateObligation(s.ledger, s.fi, { workspaceId: WS, contactId: "asha", direction: "payable", principalPaise: 3000000, cashAccountId: s.cashId, occurredOn: ON, actorId: "u", idempotencyKey: "b-neg" });
    const spent = fiRecordSettlement(b.ledger, b.fi, { workspaceId: WS, obligationId: b.obligation.id, cashAccountId: s.cashId, principalPaise: 0, interestPaise: 0, feePaise: 200000, occurredOn: ON, actorId: "u", idempotencyKey: "fee-neg" });
    expect(safe(spent.ledger, spent.fi)).toBeLessThan(0);
  });
  it("028E.4A: counterparty receivable never eligible cash; promise/coverage/release idempotent", () => {
    const s = opening(5000000);
    const lend = fiCreateObligation(s.ledger, s.fi, { workspaceId: WS, contactId: "rohan", direction: "receivable", principalPaise: 800000, cashAccountId: s.cashId, occurredOn: ON, actorId: "u", idempotencyKey: "lend-cp" });
    expect(() => fiCreateObligation(lend.ledger, lend.fi, { workspaceId: WS, contactId: "asha", direction: "payable", principalPaise: 1000, cashAccountId: lend.obligation.balanceAccountId!, occurredOn: ON, actorId: "u", idempotencyKey: "bad-cp" })).toThrow(/eligible/);
    const pr = fiCreatePromise(lend.fi, { obligationId: lend.obligation.id, amountPaise: 800000, promisedOn: "2027-01-10", idempotencyKey: "prom-1" });
    expect(fiCreatePromise(pr.fi, { obligationId: lend.obligation.id, amountPaise: 800000, promisedOn: "2027-01-10", idempotencyKey: "prom-1" }).duplicate).toBe(true);
    expect(() => fiCreatePromise(pr.fi, { obligationId: lend.obligation.id, amountPaise: 1, promisedOn: "2027-01-10", idempotencyKey: "prom-1" })).toThrow(/different payload/);
    const r = fiCreateReserve(pr.fi, { amountPaise: 500000, purpose: "emergency", idempotencyKey: "res-a" });
    const c = fiCreateCommitment(r.fi, { label: "Rent", amountPaise: 800000, dueOn: "2027-01-05", occurrenceKey: "rent-a" });
    const cov = fiAllocateCoverage(c.fi, { commitmentId: c.commitment.id, reserveId: r.reserve.id, amountPaise: 500000, idempotencyKey: "cov-1" });
    const covDup = fiAllocateCoverage(cov, { commitmentId: c.commitment.id, reserveId: r.reserve.id, amountPaise: 500000, idempotencyKey: "cov-1" });
    expect(covDup.commitments[0].coveredPaise).toBe(500000);
    const rel = fiReleaseReserve(cov, r.reserve.id);
    expect(fiReleaseReserve(rel, r.reserve.id).reserves[0].status).toBe("released");
  });
});
