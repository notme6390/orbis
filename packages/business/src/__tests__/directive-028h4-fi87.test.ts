import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  consolidatedExternalFlows,
  postOwnerTransfer,
  reconciliationSummary,
  type OwnerTransferGroup,
} from "../index";
import {
  createAccountWithOpening,
  emptyFIState,
  emptyLedger,
  fiCreateObligation,
  isEligibleLiquidAssetAccount,
  isEligibleOwnerTransferAccount,
  netWorth,
  seedCategories,
  totalBalance,
  tryCalculateFromSnapshot,
  type FinancialAccount,
  type LedgerState,
} from "@orbis/personal";

const mockState = vi.hoisted(() => ({
  client: null as unknown,
  queriedTables: [] as string[],
}));

vi.mock("@orbis/db", () => ({
  supabaseBrowserClient: () => mockState.client,
}));

import { fetchWorkspaceLedger } from "../../../../apps/one/src/lib/supabase-data";

const BIZ = "ws_biz_h4";
const PER = "ws_per_h4";
const ON = "2026-12-30";

function makeMockSupabase(
  tables: Record<string, { data: unknown[] | null; error: unknown } | (() => Promise<never>)>,
) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: "u1" } }, error: null }) },
    rpc: async () => ({ data: [], error: null }),
    from: (table: string) => {
      mockState.queriedTables.push(table);
      const handler = tables[table] ?? { data: [], error: null };
      const resolve = () => (typeof handler === "function" ? handler() : Promise.resolve(handler));
      const chain = {
        select: () => chain,
        eq: () => chain,
        is: () => chain,
        order: () => chain,
        then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
          resolve().then(onFulfilled, onRejected),
      };
      return chain;
    },
  };
}

function buildOneLedger() {
  let ledger = seedCategories(emptyLedger(), BIZ);
  ledger = seedCategories(ledger, PER);
  ledger.workspaces = [
    { id: BIZ, type: "business", name: "Biz", timezone: "Asia/Kolkata", archivedAt: null },
    { id: PER, type: "personal", name: "Personal", timezone: "Asia/Kolkata", archivedAt: null },
  ];
  const addAcc = (
    workspaceId: string,
    name: string,
    type: FinancialAccount["type"],
    openingPaise: number,
    key: string,
  ) => {
    const r = createAccountWithOpening(ledger, {
      workspaceId, name, type, openingPaise, openingOn: ON, actorId: "owner", idempotencyKey: key,
    });
    ledger = r.state;
    return r.account;
  };
  const bizBank = addAcc(BIZ, "Biz Bank", "bank", 5000000, "bb");
  const bizCash = addAcc(BIZ, "Biz Cash", "cash", 1000000, "bc");
  const bizWallet = addAcc(BIZ, "Biz Wallet", "wallet", 500000, "bw");
  const bizSavings = addAcc(BIZ, "Biz Savings", "savings", 500000, "bs");
  const bizCard = addAcc(BIZ, "Biz Card", "credit_card", -200000, "bcc");
  const bizLoan = addAcc(BIZ, "Biz Loan", "loan", -1000000, "bl");

  const perBank = addAcc(PER, "Per Bank", "bank", 2000000, "pb");
  const perCash = addAcc(PER, "Per Cash", "cash", 500000, "pc");
  const perWallet = addAcc(PER, "Per Wallet", "wallet", 200000, "pw");
  const perSavings = addAcc(PER, "Per Savings", "savings", 300000, "ps");
  const perCard = addAcc(PER, "Per Card", "credit_card", -100000, "pcc");
  const perStandaloneLoan = addAcc(PER, "Standalone Loan", "loan", -500000, "pl");
  const perArchived: FinancialAccount = {
    id: "acc-per-arch", workspaceId: PER, name: "Archived Bank", type: "bank",
    kind: "asset", currency: "INR", archivedAt: ON,
  };
  const perConnectedRecv = {
    id: "acc-per-recv", workspaceId: PER, name: "Connected Receivable", type: "receivable" as FinancialAccount["type"],
    kind: "asset" as const, currency: "INR" as const, archivedAt: null,
    isCounterparty: true, counterpartyStatus: "confirmed_counterparty" as const,
  };
  const perUnlinkedRecv = {
    id: "acc-per-recv-raw", workspaceId: PER, name: "Unlinked Receivable", type: "receivable" as FinancialAccount["type"],
    kind: "asset" as const, currency: "INR" as const, archivedAt: null,
  };
  const perUnresolvedLoan: FinancialAccount = {
    id: "acc-per-unresolved", workspaceId: PER, name: "Unresolved Loan", type: "loan",
    kind: "liability", currency: "INR", archivedAt: null,
    isCounterparty: undefined, counterpartyStatus: "unresolved",
  };
  const perManagedDebtAcc: FinancialAccount = {
    id: "acc-per-debt-bank", workspaceId: PER, name: "Legacy Debt Linked", type: "bank",
    kind: "asset", currency: "INR", archivedAt: null,
  };
  ledger.accounts.push(perArchived, perConnectedRecv, perUnlinkedRecv, perUnresolvedLoan, perManagedDebtAcc);
  ledger.debts.push({
    id: "debt-1", workspaceId: PER, name: "Debt", lender: "Bank", accountId: perManagedDebtAcc.id,
    principalPaise: 100000, outstandingPaise: 100000, interestRateBps: 0, emiPaise: 0, dueDay: 1, archivedAt: null,
  });

  let fi = emptyFIState();
  fi.contacts.push({ id: "c-demo", name: "Friend Demo" });
  const borrow = fiCreateObligation(ledger, fi, {
    workspaceId: PER, contactId: "c-demo", direction: "payable",
    principalPaise: 200000, cashAccountId: perBank.id, occurredOn: ON,
    actorId: "owner", idempotencyKey: "h4-borrow",
  });
  ledger = borrow.ledger; fi = borrow.fi;
  const lend = fiCreateObligation(ledger, fi, {
    workspaceId: PER, contactId: "c-demo", direction: "receivable",
    principalPaise: 150000, cashAccountId: perBank.id, occurredOn: ON,
    actorId: "owner", idempotencyKey: "h4-lend",
  });
  ledger = lend.ledger; fi = lend.fi;

  const fiPayable = ledger.accounts.find((a) => a.id === borrow.obligation.balanceAccountId)!;
  const fiReceivable = ledger.accounts.find((a) => a.id === lend.obligation.balanceAccountId)!;

  return {
    ledger,
    bizBank, bizCash, bizWallet, bizSavings, bizCard, bizLoan,
    perBank, perCash, perWallet, perSavings, perCard, perStandaloneLoan,
    perArchived, perConnectedRecv, perUnlinkedRecv, perUnresolvedLoan,
    perManagedDebtAcc, fiPayable, fiReceivable,
  };
}

describe("028H.4 FI-87 owner-transfer eligibility & mandatory TrueBalance scenario", () => {
  beforeEach(() => {
    mockState.client = null;
    mockState.queriedTables = [];
  });

  it("shared helper allows only active liquid non-counterparty non-debt accounts", () => {
    const f = buildOneLedger();
    for (const ok of [f.bizBank, f.bizCash, f.bizWallet, f.bizSavings]) {
      expect(isEligibleLiquidAssetAccount(ok)).toBe(true);
      expect(isEligibleOwnerTransferAccount(f.ledger, BIZ, ok)).toBe(true);
      expect(isEligibleOwnerTransferAccount(f.ledger, PER, ok)).toBe(false);
    }
    for (const ok of [f.perBank, f.perCash, f.perWallet, f.perSavings]) {
      expect(isEligibleLiquidAssetAccount(ok)).toBe(true);
      expect(isEligibleOwnerTransferAccount(f.ledger, PER, ok)).toBe(true);
    }
    for (const bad of [
      f.bizCard, f.bizLoan, f.perCard, f.perStandaloneLoan,
      f.perArchived, f.perConnectedRecv, f.perUnlinkedRecv,
      f.perUnresolvedLoan, f.fiPayable, f.fiReceivable,
    ]) {
      expect(isEligibleLiquidAssetAccount(bad)).toBe(false);
      expect(isEligibleOwnerTransferAccount(f.ledger, bad.workspaceId, bad)).toBe(false);
    }
    expect(isEligibleOwnerTransferAccount(f.ledger, PER, f.perManagedDebtAcc)).toBe(false);
  });

  it("postOwnerTransfer accepts all four liquid account types and eliminates in consolidation", () => {
    const f = buildOneLedger();
    let ledger: LedgerState = f.ledger;
    let groups: OwnerTransferGroup[] = [];
    const pairs = [
      ["draw", f.bizBank.id, f.perBank.id, "k-bank"],
      ["draw", f.bizCash.id, f.perCash.id, "k-cash"],
      ["contribution", f.bizWallet.id, f.perWallet.id, "k-wallet"],
      ["contribution", f.bizSavings.id, f.perSavings.id, "k-savings"],
    ] as const;
    const beforeTotal = totalBalance(ledger, BIZ) + totalBalance(ledger, PER);
    for (const [kind, b, p, key] of pairs) {
      const r = postOwnerTransfer(ledger, groups, {
        kind, businessWorkspaceId: BIZ, personalWorkspaceId: PER,
        businessAccountId: b, personalAccountId: p,
        amountPaise: 50000, occurredOn: ON, actorId: "owner",
        actorRole: "owner", idempotencyKey: key,
      });
      ledger = r.ledger;
      groups = r.groups;
    }
    expect(totalBalance(ledger, BIZ) + totalBalance(ledger, PER)).toBe(beforeTotal);
    const rb = reconciliationSummary(ledger, BIZ);
    const rp = reconciliationSummary(ledger, PER);
    expect(rb.balanced).toBe(true);
    expect(rp.balanced).toBe(true);
    expect(rb.ownerNetPaise + rp.ownerNetPaise).toBe(0);
    expect(netWorth(ledger, BIZ) + netWorth(ledger, PER)).toBe(netWorth(f.ledger, BIZ) + netWorth(f.ledger, PER));
    const ext = consolidatedExternalFlows(ledger, BIZ, PER, "2026-12");
    expect(ext.incomePaise).toBe(0);
    expect(ext.expensePaise).toBe(0);
  });

  it("postOwnerTransfer rejects every ineligible account on draw and contribution with zero mutation", () => {
    const f = buildOneLedger();
    const txBefore = f.ledger.transactions.length;
    const enBefore = f.ledger.entries.length;
    const audBefore = f.ledger.audit.length;
    for (const kind of ["draw", "contribution"] as const) {
      for (const badPer of [
        f.fiReceivable, f.fiPayable, f.perConnectedRecv, f.perUnlinkedRecv,
        f.perUnresolvedLoan, f.perStandaloneLoan, f.perCard, f.perManagedDebtAcc,
      ]) {
        expect(() => postOwnerTransfer(f.ledger, [], {
          kind, businessWorkspaceId: BIZ, personalWorkspaceId: PER,
          businessAccountId: f.bizBank.id, personalAccountId: badPer.id,
          amountPaise: 10000, occurredOn: ON, actorId: "owner",
          actorRole: "owner", idempotencyKey: `bad-per-${kind}-${badPer.id}`,
        })).toThrow(/cash, bank, wallet, or savings/i);
      }
      for (const badBiz of [f.bizCard, f.bizLoan]) {
        expect(() => postOwnerTransfer(f.ledger, [], {
          kind, businessWorkspaceId: BIZ, personalWorkspaceId: PER,
          businessAccountId: badBiz.id, personalAccountId: f.perBank.id,
          amountPaise: 10000, occurredOn: ON, actorId: "owner",
          actorRole: "owner", idempotencyKey: `bad-biz-${kind}-${badBiz.id}`,
        })).toThrow(/cash, bank, wallet, or savings/i);
      }
    }
    expect(f.ledger.transactions).toHaveLength(txBefore);
    expect(f.ledger.entries).toHaveLength(enBefore);
    expect(f.ledger.audit).toHaveLength(audBefore);
  });

  it("One fetchWorkspaceLedger loads FI/debt metadata only for personal owner and fails safely on load error", async () => {
    const base = {
      financial_accounts: { data: [{ id: "a1", name: "Bank", account_type: "bank", kind: "asset", archived_at: null }], error: null },
      categories: { data: [], error: null },
      transactions: { data: [], error: null },
      entries: { data: [], error: null },
      financial_obligations: { data: [{ balance_account_id: "cp1", existing_debt_id: null }], error: null },
      debts: { data: [{ id: "d1", account_id: "debt-acc-1", archived_at: null }], error: null },
    };

    mockState.queriedTables = [];
    mockState.client = makeMockSupabase(base);
    await fetchWorkspaceLedger(BIZ, { ledgerRows: true, workspaceType: "business", workspaceRole: "owner" });
    expect(mockState.queriedTables).not.toContain("financial_obligations");
    expect(mockState.queriedTables).not.toContain("debts");

    mockState.queriedTables = [];
    mockState.client = makeMockSupabase(base);
    await fetchWorkspaceLedger(BIZ, { ledgerRows: false, workspaceType: "business", workspaceRole: "cashier" });
    expect(mockState.queriedTables).not.toContain("financial_obligations");
    expect(mockState.queriedTables).not.toContain("debts");

    mockState.queriedTables = [];
    mockState.client = makeMockSupabase(base);
    const pOwner = await fetchWorkspaceLedger(PER, { ledgerRows: true, workspaceType: "personal", workspaceRole: "owner" });
    expect(mockState.queriedTables).toContain("financial_obligations");
    expect(mockState.queriedTables).toContain("debts");
    expect(pOwner.obligationsStatus?.status).toBe("ok");
    expect(pOwner.counterpartyAccountIds).toEqual(["cp1"]);
    expect(pOwner.debtAccountIds).toEqual(["debt-acc-1"]);

    mockState.client = makeMockSupabase({
      ...base,
      financial_obligations: () => Promise.reject(new TypeError("Failed to fetch")),
    });
    const pErr = await fetchWorkspaceLedger(PER, { ledgerRows: true, workspaceType: "personal", workspaceRole: "owner" });
    expect(pErr.obligationsStatus?.status).toBe("network_error");
    expect(pErr.counterpartyAccountIds).toEqual([]);
  });

  it("mandatory TrueBalance scenario: Cash Rs 45,000, Reserved borrowing Rs 30,000, Safe-to-Spend Rs 15,000", () => {
    const calc = tryCalculateFromSnapshot({
      snapshotMode: "trusted_workspace",
      workspaceId: PER,
      workspaceType: "personal",
      asOf: "2026-12-10",
      horizonEnd: "2027-01-10",
      reconciliation: { status: "ok", mismatches: [] },
      accounts: [{ id: "cash-1", workspaceId: PER, kind: "cash", grossPaise: 4500000, restrictedPaise: 0, eligible: true }],
      obligations: [{
        id: "ob-1", workspaceId: PER, classification: "personal_borrowing",
        protectionMode: "full", sourceDebtId: null, outstandingPaise: 3000000,
        interestPayablePaise: 0, feesPayablePaise: 0, protectedPaise: null,
        overduePaise: 0, instalments: [], statementDuePaise: null,
        statementDueOn: null, statementId: null, statementBilledPaise: null,
        statementPaidPaise: null, unbilledPaise: null,
        scheduleStatus: "verified_empty", scheduleCompleteness: "verified_empty",
        scheduleCompleteThrough: "2027-01-10",
      }],
      reserves: [],
      commitments: [],
    }, { remainingDays: 31 });
    expect(calc.status).toBe("ok");
    if (calc.status === "ok") {
      expect(calc.result.safeToSpendPaise).toBe(1500000);
      expect(calc.result.protectedObligationsPaise).toBe(3000000);
    }
  });
});
