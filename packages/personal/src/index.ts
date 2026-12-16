/**
 * @orbis/personal — personal-finance domain logic shared by Orbis Money and Orbis One.
 * Pure functions over an in-memory LedgerState. The same rules are enforced in
 * Postgres (supabase/migrations) for Supabase mode; demo mode runs these directly.
 *
 * Ledger model: transactions (header) + entries (signed paise movements per account).
 * Asset balances are normally >= 0; liability balances are negative (amount owed).
 * Net worth = sum of all signed balances. Transfers/openings/owner-transfers are
 * excluded from income/expense. Corrections are reversal-only. Idempotency keys
 * make duplicate submissions post once.
 */
import { assertPaise, percentRatio, type Paise } from "@orbis/money";

export type AccountType = "cash" | "bank" | "wallet" | "savings" | "credit_card";
export type TxnType =
  | "opening" | "income" | "expense" | "transfer" | "refund" | "reversal"
  | "owner_draw_out" | "owner_draw_in" | "owner_contribution_out" | "owner_contribution_in"
  | "sale" | "business_expense";

export interface FinancialAccount {
  id: string; workspaceId: string; name: string; type: AccountType;
  kind: "asset" | "liability"; currency: "INR"; archivedAt: string | null;
  creditLimitPaise?: Paise; dueDay?: number;
}
export interface Category { id: string; workspaceId: string; name: string; kind: "income" | "expense"; isSystem: boolean; archivedAt: string | null; }
export interface Transaction {
  id: string; workspaceId: string; type: TxnType; categoryId: string | null;
  occurredOn: string; // YYYY-MM-DD business date (Asia/Kolkata)
  description: string; notes: string; status: "posted" | "reversed";
  reversalOfId: string | null; refundOfId: string | null; transferGroupId: string | null;
  idempotencyKey: string; createdBy: string; createdAt: string;
}
export interface Entry { id: string; transactionId: string; accountId: string; amountPaise: Paise; }
export interface Budget { id: string; workspaceId: string; categoryId: string; month: string; limitPaise: Paise; }
export interface Goal { id: string; workspaceId: string; name: string; targetPaise: Paise; deadline: string | null; archivedAt: string | null; }
export interface GoalContribution { id: string; goalId: string; amountPaise: Paise; occurredOn: string; note: string; }
export interface RecurringItem {
  id: string; workspaceId: string; name: string; kind: "bill" | "subscription" | "income";
  amountPaise: Paise; categoryId: string | null; accountId: string | null;
  frequency: "monthly" | "weekly" | "yearly"; nextDueOn: string; lastPaidOn: string | null; archivedAt: string | null;
}
export interface Debt {
  id: string; workspaceId: string; name: string; lender: string;
  principalPaise: Paise; outstandingPaise: Paise; interestRateBps: number;
  emiPaise: Paise; dueDay: number; archivedAt: string | null;
}
export interface AuditRecord { id: string; workspaceId: string; actorId: string; action: string; entityType: string; entityId: string; detail: string; createdAt: string; }

export interface LedgerState {
  accounts: FinancialAccount[]; categories: Category[]; transactions: Transaction[];
  entries: Entry[]; budgets: Budget[]; goals: Goal[]; goalContributions: GoalContribution[];
  recurring: RecurringItem[]; debts: Debt[]; audit: AuditRecord[];
}
export const emptyLedger = (): LedgerState => ({
  accounts: [], categories: [], transactions: [], entries: [], budgets: [],
  goals: [], goalContributions: [], recurring: [], debts: [], audit: [],
});

let counter = 0;
export const uid = (prefix = "id"): string =>
  `${prefix}_${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
export const todayIST = (): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
export const monthOf = (date: string): string => date.slice(0, 7);
export const currentMonthIST = (): string => monthOf(todayIST());

function audit(state: LedgerState, workspaceId: string, actorId: string, action: string, entityType: string, entityId: string, detail: string) {
  state.audit.push({ id: uid("aud"), workspaceId, actorId, action, entityType, entityId, detail, createdAt: new Date().toISOString() });
}
function clone(state: LedgerState): LedgerState { return JSON.parse(JSON.stringify(state)) as LedgerState; }

export interface PostResult { state: LedgerState; transaction: Transaction; duplicate: boolean; }

function findByIdempotency(state: LedgerState, workspaceId: string, key: string): Transaction | undefined {
  return state.transactions.find((t) => t.workspaceId === workspaceId && t.idempotencyKey === key);
}

/** Create an account plus its excluded opening entry, atomically (one state transition). */
export function createAccountWithOpening(
  state: LedgerState,
  input: { workspaceId: string; name: string; type: AccountType; openingPaise: Paise; openingOn: string; actorId: string; idempotencyKey: string; creditLimitPaise?: Paise; dueDay?: number },
): { state: LedgerState; account: FinancialAccount; duplicate: boolean } {
  const existing = findByIdempotency(state, input.workspaceId, input.idempotencyKey);
  if (existing) {
    const entry = state.entries.find((e) => e.transactionId === existing.id);
    const account = state.accounts.find((a) => a.id === entry?.accountId);
    if (account) return { state, account, duplicate: true };
  }
  assertPaise(input.openingPaise, "opening balance");
  const next = clone(state);
  const account: FinancialAccount = {
    id: uid("acc"), workspaceId: input.workspaceId, name: input.name.trim(),
    type: input.type, kind: input.type === "credit_card" ? "liability" : "asset",
    currency: "INR", archivedAt: null,
    creditLimitPaise: input.creditLimitPaise, dueDay: input.dueDay,
  };
  if (!account.name) throw new Error("Account name is required");
  next.accounts.push(account);
  // Liability opening: amount owed is stored as a negative signed balance.
  const signed = account.kind === "liability" ? -Math.abs(input.openingPaise) : input.openingPaise;
  if (signed !== 0) {
    const txn: Transaction = {
      id: uid("txn"), workspaceId: input.workspaceId, type: "opening", categoryId: null,
      occurredOn: input.openingOn, description: `Opening balance — ${account.name}`, notes: "",
      status: "posted", reversalOfId: null, refundOfId: null, transferGroupId: null,
      idempotencyKey: input.idempotencyKey, createdBy: input.actorId, createdAt: new Date().toISOString(),
    };
    next.transactions.push(txn);
    next.entries.push({ id: uid("ent"), transactionId: txn.id, accountId: account.id, amountPaise: signed });
  }
  audit(next, input.workspaceId, input.actorId, "account.create", "account", account.id, account.name);
  return { state: next, account, duplicate: false };
}

export interface PostInput {
  workspaceId: string; type: "income" | "expense" | "refund";
  accountId: string; categoryId: string | null; amountPaise: Paise;
  occurredOn: string; description: string; notes?: string;
  refundOfId?: string | null; actorId: string; idempotencyKey: string;
}
export function postTransaction(state: LedgerState, input: PostInput): PostResult {
  const dup = findByIdempotency(state, input.workspaceId, input.idempotencyKey);
  if (dup) return { state, transaction: dup, duplicate: true };
  assertPaise(input.amountPaise);
  if (input.amountPaise <= 0) throw new Error("Amount must be greater than zero");
  const account = state.accounts.find((a) => a.id === input.accountId && a.workspaceId === input.workspaceId);
  if (!account) throw new Error("Account not found in this workspace");
  if (account.archivedAt) throw new Error("Account is archived");
  if (input.categoryId) {
    const cat = state.categories.find((c) => c.id === input.categoryId && c.workspaceId === input.workspaceId);
    if (!cat) throw new Error("Category not found in this workspace");
    const expected = input.type === "income" ? "income" : "expense";
    if (cat.kind !== expected) throw new Error(`Category kind must be ${expected}`);
  }
  if (input.type === "refund" && !input.refundOfId) throw new Error("Refund must link to the original expense");
  const next = clone(state);
  const txn: Transaction = {
    id: uid("txn"), workspaceId: input.workspaceId, type: input.type,
    categoryId: input.categoryId, occurredOn: input.occurredOn,
    description: input.description.trim() || input.type, notes: input.notes ?? "",
    status: "posted", reversalOfId: null, refundOfId: input.refundOfId ?? null,
    transferGroupId: null, idempotencyKey: input.idempotencyKey,
    createdBy: input.actorId, createdAt: new Date().toISOString(),
  };
  // Expense on asset: balance down. Expense on credit card: owed up (more negative).
  // Income/refund: balance up (on a card, a refund reduces amount owed).
  const signed = input.type === "expense" ? -input.amountPaise : input.amountPaise;
  next.transactions.push(txn);
  next.entries.push({ id: uid("ent"), transactionId: txn.id, accountId: input.accountId, amountPaise: signed });
  audit(next, input.workspaceId, input.actorId, `transaction.${input.type}`, "transaction", txn.id, txn.description);
  return { state: next, transaction: txn, duplicate: false };
}

export function postTransfer(
  state: LedgerState,
  input: { workspaceId: string; fromAccountId: string; toAccountId: string; amountPaise: Paise; occurredOn: string; description: string; actorId: string; idempotencyKey: string },
): PostResult {
  const dup = findByIdempotency(state, input.workspaceId, input.idempotencyKey);
  if (dup) return { state, transaction: dup, duplicate: true };
  assertPaise(input.amountPaise);
  if (input.amountPaise <= 0) throw new Error("Transfer amount must be greater than zero");
  if (input.fromAccountId === input.toAccountId) throw new Error("Choose two different accounts");
  for (const id of [input.fromAccountId, input.toAccountId]) {
    const a = state.accounts.find((x) => x.id === id && x.workspaceId === input.workspaceId);
    if (!a) throw new Error("Account not found in this workspace");
    if (a.archivedAt) throw new Error(`Account ${a.name} is archived`);
  }
  const next = clone(state);
  const txn: Transaction = {
    id: uid("txn"), workspaceId: input.workspaceId, type: "transfer", categoryId: null,
    occurredOn: input.occurredOn, description: input.description.trim() || "Internal transfer",
    notes: "Recorded movement between your accounts — this does not move bank funds.",
    status: "posted", reversalOfId: null, refundOfId: null, transferGroupId: null,
    idempotencyKey: input.idempotencyKey, createdBy: input.actorId, createdAt: new Date().toISOString(),
  };
  next.transactions.push(txn);
  next.entries.push(
    { id: uid("ent"), transactionId: txn.id, accountId: input.fromAccountId, amountPaise: -input.amountPaise },
    { id: uid("ent"), transactionId: txn.id, accountId: input.toAccountId, amountPaise: input.amountPaise },
  );
  audit(next, input.workspaceId, input.actorId, "transaction.transfer", "transaction", txn.id, txn.description);
  return { state: next, transaction: txn, duplicate: false };
}

/** Reversal-only correction: original stays, a negating reversal is posted, original marked reversed. */
export function reverseTransaction(
  state: LedgerState,
  input: { workspaceId: string; transactionId: string; occurredOn: string; reason: string; actorId: string; idempotencyKey: string },
): PostResult {
  const dup = findByIdempotency(state, input.workspaceId, input.idempotencyKey);
  if (dup) return { state, transaction: dup, duplicate: true };
  const original = state.transactions.find((t) => t.id === input.transactionId && t.workspaceId === input.workspaceId);
  if (!original) throw new Error("Transaction not found");
  if (original.status === "reversed") throw new Error("Transaction is already reversed");
  if (original.type === "reversal") throw new Error("A reversal cannot be reversed; post a new transaction instead");
  const next = clone(state);
  const reversal: Transaction = {
    id: uid("txn"), workspaceId: input.workspaceId, type: "reversal",
    categoryId: original.categoryId, occurredOn: input.occurredOn,
    description: `Reversal: ${original.description}`, notes: input.reason,
    status: "posted", reversalOfId: original.id, refundOfId: null,
    transferGroupId: original.transferGroupId, idempotencyKey: input.idempotencyKey,
    createdBy: input.actorId, createdAt: new Date().toISOString(),
  };
  next.transactions.push(reversal);
  for (const e of state.entries.filter((x) => x.transactionId === original.id)) {
    next.entries.push({ id: uid("ent"), transactionId: reversal.id, accountId: e.accountId, amountPaise: -e.amountPaise });
  }
  const orig = next.transactions.find((t) => t.id === original.id);
  if (orig) orig.status = "reversed";
  audit(next, input.workspaceId, input.actorId, "transaction.reverse", "transaction", original.id, input.reason);
  return { state: next, transaction: reversal, duplicate: false };
}

// ---------- Derived values ----------
export function accountBalance(state: LedgerState, accountId: string): Paise {
  return state.entries.filter((e) => e.accountId === accountId).reduce((s, e) => s + e.amountPaise, 0);
}
export function workspaceAccounts(state: LedgerState, workspaceId: string): FinancialAccount[] {
  return state.accounts.filter((a) => a.workspaceId === workspaceId);
}
export function totalBalance(state: LedgerState, workspaceId: string): Paise {
  return workspaceAccounts(state, workspaceId).filter((a) => a.kind === "asset")
    .reduce((s, a) => s + accountBalance(state, a.id), 0);
}
export function netWorth(state: LedgerState, workspaceId: string): Paise {
  return workspaceAccounts(state, workspaceId).reduce((s, a) => s + accountBalance(state, a.id), 0);
}

const EXTERNAL_IN: TxnType[] = ["income", "sale"];
const EXTERNAL_OUT: TxnType[] = ["expense", "business_expense"];

/**
 * Monthly external flows. Income = income/sale entries; expenses = expense entries
 * minus refunds in the same month. Reversals count in the month they occur via
 * their negating entries, classified by the original type (reversal carries the
 * original category; sign flips the flow). Transfers/openings/owner transfers excluded.
 */
export function monthlyFlows(state: LedgerState, workspaceId: string, month: string): { incomePaise: Paise; expensePaise: Paise } {
  let income = 0, expense = 0;
  const txnById = new Map(state.transactions.map((t) => [t.id, t]));
  for (const e of state.entries) {
    const t = txnById.get(e.transactionId);
    if (!t || t.workspaceId !== workspaceId || monthOf(t.occurredOn) !== month) continue;
    if (EXTERNAL_IN.includes(t.type)) income += e.amountPaise;
    else if (EXTERNAL_OUT.includes(t.type)) expense += -e.amountPaise;
    else if (t.type === "refund") expense -= e.amountPaise;
    else if (t.type === "reversal" && t.reversalOfId) {
      const orig = txnById.get(t.reversalOfId);
      if (!orig) continue;
      if (EXTERNAL_IN.includes(orig.type)) income += e.amountPaise; // negative entry reduces income
      else if (EXTERNAL_OUT.includes(orig.type)) expense += -e.amountPaise; // positive entry reduces expense
      else if (orig.type === "refund") expense -= e.amountPaise;
    }
  }
  return { incomePaise: income, expensePaise: expense };
}

export interface DashboardMetrics {
  totalBalancePaise: Paise; netWorthPaise: Paise;
  incomePaise: Paise; expensePaise: Paise; savingsPaise: Paise;
  savingsRatePercent: number | null;
}
export function dashboardMetrics(state: LedgerState, workspaceId: string, month: string): DashboardMetrics {
  const flows = monthlyFlows(state, workspaceId, month);
  const savings = flows.incomePaise - flows.expensePaise;
  return {
    totalBalancePaise: totalBalance(state, workspaceId),
    netWorthPaise: netWorth(state, workspaceId),
    incomePaise: flows.incomePaise, expensePaise: flows.expensePaise,
    savingsPaise: savings,
    savingsRatePercent: percentRatio(savings, flows.incomePaise),
  };
}

export function categorySpending(state: LedgerState, workspaceId: string, month: string): { categoryId: string; spentPaise: Paise }[] {
  const map = new Map<string, number>();
  const txnById = new Map(state.transactions.map((t) => [t.id, t]));
  for (const e of state.entries) {
    const t = txnById.get(e.transactionId);
    if (!t || t.workspaceId !== workspaceId || monthOf(t.occurredOn) !== month || !t.categoryId) continue;
    if (t.type === "expense" || t.type === "business_expense") map.set(t.categoryId, (map.get(t.categoryId) ?? 0) - e.amountPaise);
    else if (t.type === "refund") map.set(t.categoryId, (map.get(t.categoryId) ?? 0) - e.amountPaise);
    else if (t.type === "reversal") map.set(t.categoryId, (map.get(t.categoryId) ?? 0) - e.amountPaise);
  }
  return [...map.entries()].map(([categoryId, spentPaise]) => ({ categoryId, spentPaise }))
    .filter((x) => x.spentPaise !== 0).sort((a, b) => b.spentPaise - a.spentPaise);
}

export function budgetUtilization(state: LedgerState, budget: Budget): { spentPaise: Paise; percent: number | null } {
  const spent = categorySpending(state, budget.workspaceId, budget.month)
    .find((c) => c.categoryId === budget.categoryId)?.spentPaise ?? 0;
  return { spentPaise: spent, percent: percentRatio(spent, budget.limitPaise) };
}

export function goalProgress(state: LedgerState, goal: Goal): { savedPaise: Paise; percent: number | null; monthlyNeededPaise: Paise | null } {
  const saved = state.goalContributions.filter((c) => c.goalId === goal.id).reduce((s, c) => s + c.amountPaise, 0);
  let monthlyNeeded: Paise | null = null;
  if (goal.deadline && saved < goal.targetPaise) {
    const months = Math.max(1, Math.ceil((new Date(goal.deadline).getTime() - Date.now()) / (30.44 * 24 * 3600 * 1000)));
    monthlyNeeded = Math.ceil((goal.targetPaise - saved) / months);
  }
  return { savedPaise: saved, percent: percentRatio(saved, goal.targetPaise), monthlyNeededPaise: monthlyNeeded };
}

/** Explainable, rule-based insights from real records only. */
export function insights(state: LedgerState, workspaceId: string, month: string): string[] {
  const out: string[] = [];
  const flows = monthlyFlows(state, workspaceId, month);
  const prev = prevMonth(month);
  const prevFlows = monthlyFlows(state, workspaceId, prev);
  const spending = categorySpending(state, workspaceId, month);
  const catName = (id: string) => state.categories.find((c) => c.id === id)?.name ?? "Category";
  if (spending.length && flows.expensePaise > 0) {
    const top = spending[0];
    out.push(`Top spending category this month: ${catName(top.categoryId)} at ${Math.round((top.spentPaise / flows.expensePaise) * 100)}% of expenses.`);
  }
  if (prevFlows.expensePaise > 0 && flows.expensePaise > prevFlows.expensePaise * 1.2) {
    out.push(`Expenses are up ${Math.round(((flows.expensePaise - prevFlows.expensePaise) / prevFlows.expensePaise) * 100)}% versus last month.`);
  }
  for (const b of state.budgets.filter((x) => x.workspaceId === workspaceId && x.month === month)) {
    const u = budgetUtilization(state, b);
    if (u.percent !== null && u.percent >= 100) out.push(`${catName(b.categoryId)} budget is over its limit (${Math.round(u.percent)}% used).`);
    else if (u.percent !== null && u.percent >= 80) out.push(`${catName(b.categoryId)} budget is ${Math.round(u.percent)}% used.`);
  }
  const subs = state.recurring.filter((r) => r.workspaceId === workspaceId && !r.archivedAt && r.kind === "subscription");
  if (subs.length) {
    const monthly = subs.reduce((s, r) => s + (r.frequency === "yearly" ? Math.round(r.amountPaise / 12) : r.frequency === "weekly" ? r.amountPaise * 4 : r.amountPaise), 0);
    out.push(`Subscriptions total about ₹${Math.round(monthly / 100).toLocaleString("en-IN")} per month across ${subs.length} item(s).`);
  }
  if (flows.incomePaise > 0) {
    const rate = percentRatio(flows.incomePaise - flows.expensePaise, flows.incomePaise);
    if (rate !== null) out.push(`Savings rate this month: ${rate.toFixed(0)}% of income.`);
  }
  if (!out.length) out.push("Add income and expenses to see insights computed from your records.");
  return out;
}
export function prevMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
export function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
export function advanceDate(date: string, frequency: "monthly" | "weekly" | "yearly"): string {
  const d = new Date(date + "T00:00:00Z");
  if (frequency === "weekly") d.setUTCDate(d.getUTCDate() + 7);
  else if (frequency === "monthly") d.setUTCMonth(d.getUTCMonth() + 1);
  else d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

export const SYSTEM_CATEGORIES: { name: string; kind: "income" | "expense" }[] = [
  { name: "Salary", kind: "income" }, { name: "Freelance", kind: "income" },
  { name: "Business Drawings", kind: "income" }, { name: "Interest", kind: "income" },
  { name: "Gifts", kind: "income" }, { name: "Other Income", kind: "income" },
  { name: "Food & Dining", kind: "expense" }, { name: "Transport", kind: "expense" },
  { name: "Housing & Rent", kind: "expense" }, { name: "Shopping", kind: "expense" },
  { name: "Education", kind: "expense" }, { name: "Healthcare", kind: "expense" },
  { name: "Entertainment", kind: "expense" }, { name: "Subscriptions", kind: "expense" },
  { name: "Utilities", kind: "expense" }, { name: "Other Expense", kind: "expense" },
];
export function seedCategories(state: LedgerState, workspaceId: string): LedgerState {
  const next = clone(state);
  for (const c of SYSTEM_CATEGORIES) {
    if (!next.categories.some((x) => x.workspaceId === workspaceId && x.name === c.name && x.kind === c.kind)) {
      next.categories.push({ id: uid("cat"), workspaceId, name: c.name, kind: c.kind, isSystem: true, archivedAt: null });
    }
  }
  return next;
}
