import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  assertAccountMutable,
  assertNotCounterpartyAccount,
  createRecurringItem,
  emptyLedger,
  isCounterpartyAccount,
  isCounterpartyOrUnresolved,
  isCounterpartyUnresolved,
  isTransactionUnresolvedAccount,
  migrateLegacyDebts,
  monthlyFlows,
  netWorth,
  postTransaction,
  postTransfer,
  recordDebtPayment,
  reverseTransaction,
  totalBalance,
  transactionPresentation,
  type FinancialAccount,
  type LedgerState,
  type Transaction,
} from "../index";

const mockState = vi.hoisted(() => ({
  client: null as unknown,
}));

vi.mock("@orbis/db", () => ({
  supabaseBrowserClient: () => mockState.client,
}));

import { loadPersonalLedger } from "../../../../apps/money/src/lib/supabase-data";

const WS = "w1";
const ON = "2026-12-30";

function makeMockSupabase(
  tables: Record<string, { data: unknown[] | null; error: unknown } | (() => Promise<never>)>,
) {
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

function baseTables(overrides: Record<string, { data: unknown[] | null; error: unknown } | (() => Promise<never>)> = {}) {
  return {
    workspace_memberships: {
      data: [{
        workspace_id: WS,
        role: "owner",
        workspaces: { id: WS, type: "personal", name: "Personal", timezone: "Asia/Kolkata", archived_at: null },
      }],
      error: null,
    },
    financial_accounts: {
      data: [
        { id: "acc-bank", name: "HDFC Bank", account_type: "bank", kind: "asset", archived_at: null },
        { id: "acc-lookalike", name: "Money to receive — savings", account_type: "savings", kind: "asset", archived_at: null },
        { id: "acc-card", name: "Borrowing (liability)", account_type: "credit_card", kind: "liability", archived_at: null },
        { id: "acc-fi-loan", name: "Friend Ledger (renamed)", account_type: "loan", kind: "liability", archived_at: null },
        { id: "acc-fi-recv", name: "Renamed Receivable", account_type: "receivable", kind: "asset", archived_at: null },
        { id: "acc-legacy-debt", name: "Home Loan", account_type: "loan", kind: "liability", archived_at: null },
        { id: "acc-ordinary-loan", name: "Standalone Car Loan", account_type: "loan", kind: "liability", archived_at: null },
      ],
      error: null,
    },
    categories: {
      data: [{ id: "cat-exp", name: "Other Expense", kind: "expense", is_system: true, archived_at: null }],
      error: null,
    },
    transactions: {
      data: [
        {
          id: "tx-bank-exp", type: "expense", category_id: "cat-exp", occurred_on: ON,
          description: "Groceries", notes: "", status: "posted", reversal_of_id: null,
          related_transaction_id: null, transfer_group_id: null, idempotency_key: "exp-1",
          created_by: "u1", created_at: ON, debt_id: null, principal_paise: null, interest_paise: null,
        },
        {
          id: "tx-debt-open", type: "opening", category_id: null, occurred_on: ON,
          description: "Opening loan balance", notes: "", status: "posted", reversal_of_id: null,
          related_transaction_id: null, transfer_group_id: null, idempotency_key: "open-debt-home",
          created_by: "u1", created_at: ON, debt_id: "debt-home", principal_paise: null, interest_paise: null,
        },
        {
          id: "tx-fi-legacy-key", type: "transfer", category_id: null, occurred_on: ON,
          description: "Unmarked FI loan adjustment", notes: "", status: "posted", reversal_of_id: null,
          related_transaction_id: null, transfer_group_id: null, idempotency_key: "legacy-non-fi-key",
          created_by: "u1", created_at: ON, debt_id: null, principal_paise: null, interest_paise: null,
        },
      ],
      error: null,
    },
    entries: {
      data: [
        { id: "e1", transaction_id: "tx-bank-exp", account_id: "acc-bank", amount_paise: -50000 },
        { id: "e-debt-open", transaction_id: "tx-debt-open", account_id: "acc-legacy-debt", amount_paise: -5000000 },
        { id: "e2", transaction_id: "tx-fi-legacy-key", account_id: "acc-bank", amount_paise: 100000 },
        { id: "e3", transaction_id: "tx-fi-legacy-key", account_id: "acc-fi-loan", amount_paise: -100000 },
      ],
      error: null,
    },
    budgets: { data: [], error: null },
    goals: { data: [], error: null },
    goal_contributions: { data: [], error: null },
    recurring_items: { data: [], error: null },
    debts: {
      data: [{
        id: "debt-home", name: "Home Loan", lender: "Demo Bank", account_id: "acc-legacy-debt",
        principal_paise: 5000000, outstanding_paise: 5000000, interest_rate_bps: 900,
        emi_paise: 50000, due_day: 5, archived_at: null,
      }],
      error: null,
    },
    settlement_events: { data: [], error: null },
    financial_obligations: {
      data: [
        { balance_account_id: "acc-fi-loan", existing_debt_id: null, direction: "payable", status: "active" },
        { balance_account_id: "acc-fi-recv", existing_debt_id: null, direction: "receivable", status: "active" },
        { balance_account_id: "acc-legacy-debt", existing_debt_id: "debt-home", direction: "payable", status: "active" },
      ],
      error: null,
    },
    ...overrides,
  };
}

describe("028I-C.1 FI-81 counterparty metadata failure safety", () => {
  beforeEach(() => { mockState.client = null; });

  it("1 & 7 & 8 & 9: normal obligation metadata resolves renamed counterparties, lookalike ordinary accounts, and debt-linked obligations accurately", async () => {
    mockState.client = makeMockSupabase(baseTables());
    const r = await loadPersonalLedger("u1");
    expect(r.metadataStatus.financial_obligations.status).toBe("ok");
    expect(r.metadataWarnings).toEqual([]);

    const byId = (id: string) => r.state.accounts.find((a) => a.id === id);
    expect(byId("acc-fi-loan")?.isCounterparty).toBe(true);
    expect(byId("acc-fi-loan")?.counterpartyStatus).toBe("confirmed_counterparty");
    expect(byId("acc-fi-recv")?.isCounterparty).toBe(true);
    expect(byId("acc-fi-recv")?.counterpartyStatus).toBe("confirmed_counterparty");
    expect(byId("acc-lookalike")?.isCounterparty).toBe(false);
    expect(byId("acc-lookalike")?.counterpartyStatus).toBe("confirmed_ordinary");
    expect(byId("acc-card")?.isCounterparty).toBe(false);
    expect(byId("acc-card")?.counterpartyStatus).toBe("confirmed_ordinary");
    expect(byId("acc-legacy-debt")?.isCounterparty).toBe(false);
    expect(byId("acc-legacy-debt")?.counterpartyStatus).toBe("confirmed_ordinary");
    expect(byId("acc-ordinary-loan")?.isCounterparty).toBe(false);
    expect(byId("acc-ordinary-loan")?.counterpartyStatus).toBe("confirmed_ordinary");
    expect(isCounterpartyUnresolved(byId("acc-fi-loan"))).toBe(false);
    expect(isCounterpartyUnresolved(byId("acc-ordinary-loan"))).toBe(false);
  });

  it("2: legitimately empty obligation results confirm ordinary loans and still protect receivable type", async () => {
    mockState.client = makeMockSupabase(baseTables({
      financial_obligations: { data: [], error: null },
    }));
    const r = await loadPersonalLedger("u1");
    expect(r.metadataStatus.financial_obligations.status).toBe("empty");
    expect(r.metadataWarnings).toEqual([]);

    const byId = (id: string) => r.state.accounts.find((a) => a.id === id);
    expect(byId("acc-ordinary-loan")?.isCounterparty).toBe(false);
    expect(byId("acc-ordinary-loan")?.counterpartyStatus).toBe("confirmed_ordinary");
    expect(byId("acc-fi-recv")?.isCounterparty).toBe(true);
    expect(byId("acc-fi-recv")?.counterpartyStatus).toBe("confirmed_counterparty");
  });

  it.each([
    ["3: network failure", () => Promise.reject(new TypeError("Failed to fetch")), "network_error"],
    ["4: permission denial", { data: null, error: { code: "42501", message: "permission denied for table financial_obligations" } }, "permission_denied"],
    ["5: missing migration-18 schema", { data: null, error: { code: "PGRST205", message: "Could not find the table 'public.financial_obligations' in the schema cache" } }, "missing_schema"],
    ["6: unexpected database error", { data: null, error: { code: "XX000", message: "internal error" } }, "unknown_error"],
  ] as const)("scenario %s marks unlinked loan accounts unresolved without misclassifying ordinary cash/card/debt accounts", async (_label, response, expectedStatus) => {
    mockState.client = makeMockSupabase(baseTables({
      financial_obligations: response,
    }));
    const r = await loadPersonalLedger("u1");
    expect(r.metadataStatus.financial_obligations.status).toBe(expectedStatus);
    expect(r.metadataWarnings.some((w) => w.table === "financial_obligations" && w.status === expectedStatus)).toBe(true);

    const byId = (id: string) => r.state.accounts.find((a) => a.id === id);

    // Receivable stays authoritatively confirmed counterparty via account_type.
    expect(byId("acc-fi-recv")?.isCounterparty).toBe(true);
    expect(byId("acc-fi-recv")?.counterpartyStatus).toBe("confirmed_counterparty");

    // Unlinked loan accounts (renamed FI payable AND standalone loan) are UNRESOLVED — not confirmed ordinary, not permanently flagged counterparty.
    for (const loanId of ["acc-fi-loan", "acc-ordinary-loan"]) {
      const acc = byId(loanId);
      expect(acc?.isCounterparty).toBeUndefined();
      expect(isCounterpartyAccount(acc)).toBe(false);
      expect(isCounterpartyUnresolved(acc)).toBe(true);
      expect(isCounterpartyOrUnresolved(acc)).toBe(true);
    }

    // Ordinary liquid/card accounts (even with FI-style names) remain usable.
    for (const safeId of ["acc-bank", "acc-lookalike", "acc-card"]) {
      const acc = byId(safeId);
      expect(acc?.isCounterparty).toBe(false);
      expect(acc?.counterpartyStatus).toBe("confirmed_ordinary");
      expect(isCounterpartyOrUnresolved(acc)).toBe(false);
    }

    // Existing legacy debt linked to an FI obligation stays governed by Debts / FI-32.
    expect(byId("acc-legacy-debt")?.isCounterparty).toBe(false);
    expect(byId("acc-legacy-debt")?.counterpartyStatus).toBe("confirmed_ordinary");

    // Generic domain operations MUST refuse unresolved loan accounts.
    expect(() => assertNotCounterpartyAccount(byId("acc-fi-loan"), "modified")).toThrow(/temporarily unavailable/i);
    expect(() => assertAccountMutable(r.state, WS, "acc-fi-loan")).toThrow(/temporarily unavailable/i);
    expect(() => postTransaction(r.state, {
      workspaceId: WS, type: "expense", accountId: "acc-fi-loan", categoryId: "cat-exp",
      amountPaise: 1000, occurredOn: ON, description: "Unsafe", actorId: "u1", idempotencyKey: "k1",
    })).toThrow(/temporarily unavailable/i);
    expect(() => postTransfer(r.state, {
      workspaceId: WS, fromAccountId: "acc-bank", toAccountId: "acc-fi-loan",
      amountPaise: 1000, occurredOn: ON, description: "Unsafe transfer", actorId: "u1", idempotencyKey: "k2",
    })).toThrow(/temporarily unavailable/i);
    expect(() => createRecurringItem(r.state, {
      workspaceId: WS, name: "Unsafe bill", kind: "bill", amountPaise: 1000,
      categoryId: "cat-exp", accountId: "acc-fi-loan", frequency: "monthly", nextDueOn: ON, actorId: "u1",
    })).toThrow(/temporarily unavailable/i);

    // Unmarked transaction touching an unresolved loan account cannot be reversed generically.
    const unmarkedTxn = r.state.transactions.find((t) => t.id === "tx-fi-legacy-key")!;
    expect(isTransactionUnresolvedAccount(r.state, unmarkedTxn)).toBe(true);
    expect(() => reverseTransaction(r.state, {
      workspaceId: WS, transactionId: "tx-fi-legacy-key", occurredOn: ON,
      reason: "Unsafe reversal", actorId: "u1", idempotencyKey: "k3",
    })).toThrow(/temporarily unavailable/i);

    // Ordinary bank/savings workflows still succeed, and legacy debt stays payable via recordDebtPayment
    // (while generic postTransaction/postTransfer into the legacy debt loan remains blocked by FI-32).
    expect(() => postTransaction(r.state, {
      workspaceId: WS, type: "expense", accountId: "acc-lookalike", categoryId: "cat-exp",
      amountPaise: 2500, occurredOn: ON, description: "Safe savings expense", actorId: "u1", idempotencyKey: "k-ok",
    })).not.toThrow();
    expect(() => recordDebtPayment(r.state, {
      workspaceId: WS, debtId: "debt-home", fromAccountId: "acc-bank", totalPaise: 50000,
      interestPaise: 5000, categoryId: "cat-exp", occurredOn: ON, actorId: "u1", idempotencyKey: "k-emi",
    })).not.toThrow();
    expect(() => postTransaction(r.state, {
      workspaceId: WS, type: "expense", accountId: "acc-legacy-debt", categoryId: "cat-exp",
      amountPaise: 1000, occurredOn: ON, description: "Blocked FI-32", actorId: "u1", idempotencyKey: "k-fi32",
    })).toThrow(/linked to a debt/i);

    // Accounting & balance calculations remain completely invariant.
    expect(totalBalance(r.state, WS)).toBe(50000);
    expect(netWorth(r.state, WS)).toBe(-5050000);
    expect(monthlyFlows(r.state, WS, "2026-12")).toEqual({ incomePaise: 0, expensePaise: 50000 });
    expect(transactionPresentation(r.state, r.state.transactions[0]).amountPaise).toBe(-50000);
  });

  it("10 & 11: replaces stale metadata on failure and cleanly recovers after metadata returns", async () => {
    // Load 1: healthy metadata
    mockState.client = makeMockSupabase(baseTables());
    const r1 = await loadPersonalLedger("u1");
    expect(r1.state.accounts.find((a) => a.id === "acc-fi-loan")?.counterpartyStatus).toBe("confirmed_counterparty");
    expect(r1.state.accounts.find((a) => a.id === "acc-ordinary-loan")?.counterpartyStatus).toBe("confirmed_ordinary");

    // Load 2: obligations fails — must NOT retain stale confirmed_ordinary on standalone loan or drop guard on FI loan
    mockState.client = makeMockSupabase(baseTables({
      financial_obligations: () => Promise.reject(new TypeError("Failed to fetch")),
    }));
    const r2 = await loadPersonalLedger("u1");
    expect(r2.state.accounts.find((a) => a.id === "acc-fi-loan")?.counterpartyStatus).toBe("unresolved");
    expect(r2.state.accounts.find((a) => a.id === "acc-ordinary-loan")?.counterpartyStatus).toBe("unresolved");
    expect(r2.metadataWarnings.some((w) => w.table === "financial_obligations" && w.status === "network_error")).toBe(true);

    // Load 3: metadata recovers
    mockState.client = makeMockSupabase(baseTables());
    const r3 = await loadPersonalLedger("u1");
    expect(r3.metadataWarnings).toEqual([]);
    expect(r3.state.accounts.find((a) => a.id === "acc-fi-loan")?.isCounterparty).toBe(true);
    expect(r3.state.accounts.find((a) => a.id === "acc-fi-loan")?.counterpartyStatus).toBe("confirmed_counterparty");
    expect(r3.state.accounts.find((a) => a.id === "acc-ordinary-loan")?.isCounterparty).toBe(false);
    expect(r3.state.accounts.find((a) => a.id === "acc-ordinary-loan")?.counterpartyStatus).toBe("confirmed_ordinary");
    expect(() => assertAccountMutable(r3.state, WS, "acc-ordinary-loan")).not.toThrow();
    expect(() => assertAccountMutable(r3.state, WS, "acc-fi-loan")).toThrow(/People ledger workflow/i);
  });

  it("migrateLegacyDebts skips debts linked to unresolved accounts instead of mutating them", () => {
    const unresolvedLoan: FinancialAccount = {
      id: "acc-u", workspaceId: WS, name: "Unresolved", type: "loan", kind: "liability",
      currency: "INR", archivedAt: null, counterpartyStatus: "unresolved",
    };
    const s: LedgerState = {
      ...emptyLedger(),
      workspaces: [{ id: WS, type: "personal", name: "P", timezone: "Asia/Kolkata", archivedAt: null }],
      accounts: [unresolvedLoan],
      debts: [{
        id: "d-u", workspaceId: WS, name: "Legacy Debt", lender: "F", accountId: "acc-u",
        principalPaise: 10000, outstandingPaise: 10000, interestRateBps: 0, emiPaise: 0, dueDay: 5, archivedAt: null,
      }],
    };
    const { report } = migrateLegacyDebts(s, { workspaceId: WS, actorId: "u1", migratedOn: ON });
    expect(report.migratedDebtIds).toEqual([]);
    expect(report.manualCorrection).toHaveLength(1);
    expect(report.manualCorrection[0].reason).toMatch(/temporarily unavailable/i);
  });

  it("App.tsx enforces FI-81 guards across selectors, archive, import, reversal, and exposes Retry metadata action", () => {
    const appSrc = readFileSync(new URL("../../../../apps/money/src/components/App.tsx", import.meta.url), "utf8");
    expect(appSrc).toContain("isCounterpartyUnresolved");
    expect(appSrc).toContain("isTransactionUnresolvedAccount");
    expect(appSrc).toContain("Retry metadata");
    expect(appSrc).toContain("isAccountRestricted");
    expect(appSrc).not.toContain("const activeAccounts = accounts.filter((a) => !a.archivedAt && !isCounterparty(a));");
  });

  it("preserves demo-mode ordinary loan behavior when counterpartyStatus is undefined", () => {
    const demoLoan: FinancialAccount = {
      id: "acc-demo-loan", workspaceId: WS, name: "Demo personal loan", type: "loan", kind: "liability",
      currency: "INR", archivedAt: null,
    };
    const demoCash: FinancialAccount = {
      id: "acc-demo-cash", workspaceId: WS, name: "Cash", type: "cash", kind: "asset",
      currency: "INR", archivedAt: null,
    };
    const txn: Transaction = {
      id: "tx-demo", workspaceId: WS, type: "opening", categoryId: null, occurredOn: ON,
      description: "Opening", notes: "", status: "posted", reversalOfId: null, refundOfId: null,
      transferGroupId: null, idempotencyKey: "k-demo", createdBy: "u1", createdAt: ON,
    };
    expect(isCounterpartyAccount(demoLoan)).toBe(false);
    expect(isCounterpartyUnresolved(demoLoan)).toBe(false);
    expect(() => assertNotCounterpartyAccount(demoLoan, "paid")).not.toThrow();
    expect(isTransactionUnresolvedAccount({ accounts: [demoLoan, demoCash], entries: [{ id: "e", transactionId: txn.id, accountId: demoLoan.id, amountPaise: -100 }] }, txn)).toBe(false);
  });
});
