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
import { assertPaise, percentRatio, add, parseRupees, type Paise } from "@orbis/money";

export type AccountType = "cash" | "bank" | "wallet" | "savings" | "credit_card" | "loan";
export type TxnType =
  | "opening" | "income" | "expense" | "transfer" | "refund" | "reversal"
  | "owner_draw_out" | "owner_draw_in" | "owner_contribution_out" | "owner_contribution_in"
  | "sale" | "business_expense" | "debt_payment" | "sale_refund" | "supplier_payment";

export interface FinancialAccount {
  id: string; workspaceId: string; name: string; type: AccountType;
  kind: "asset" | "liability"; currency: "INR"; archivedAt: string | null;
  creditLimitPaise?: Paise; dueDay?: number;
  /** FI counterparty balance account: never an eligible cash account. */
  isCounterparty?: boolean;
  /** FI-81: classification confidence for connected accounts when
   *  financial_obligations metadata may fail to load. Undefined in demo/legacy
   *  fixtures where counterparties are explicitly flagged. */
  counterpartyStatus?: "confirmed_counterparty" | "confirmed_ordinary" | "unresolved";
}
export interface Category { id: string; workspaceId: string; name: string; kind: "income" | "expense"; isSystem: boolean; archivedAt: string | null; }
export interface TransactionSettlementSplit {
  principalPaise: Paise | null;
  interestPaise: Paise | null;
  feePaise: Paise | null;
  reversalOfId?: string | null;
}
export interface Transaction {
  id: string; workspaceId: string; type: TxnType; categoryId: string | null;
  occurredOn: string; // YYYY-MM-DD business date (Asia/Kolkata)
  description: string; notes: string; status: "posted" | "reversed";
  reversalOfId: string | null; refundOfId: string | null; transferGroupId: string | null;
  idempotencyKey: string; createdBy: string; createdAt: string;
  /** Canonical payload fingerprint for idempotency (ORB-005); optional for legacy rows. */
  payloadHash?: string;
  /** Debt payment split (ORB-001): interest is the only expense portion. */
  debtId?: string | null; principalPaise?: Paise; interestPaise?: Paise;
  /** FI-62: fee portion for presentation only; interestPaise remains interest+fee for FI accounting. */
  feePaise?: Paise;
  /** FI-68: presentation-only settlement metadata loaded from settlement_events.
   *  Never read by monthlyFlows, categorySpending, balances, netWorth or TrueBalance. */
  settlementSplit?: TransactionSettlementSplit;
  /** FI-07: originated by Financial Intelligence; generic reversal/mutation forbidden. */
  fiManaged?: boolean;
}
export interface Entry { id: string; transactionId: string; accountId: string; amountPaise: Paise; }
export interface Budget { id: string; workspaceId: string; categoryId: string; month: string; limitPaise: Paise; }
export interface Goal { id: string; workspaceId: string; name: string; targetPaise: Paise; deadline: string | null; archivedAt: string | null; }
export interface GoalContribution { id: string; goalId: string; workspaceId?: string; amountPaise: Paise; occurredOn: string; note: string; }
/** Workspace registry (Decision 06): archived workspaces reject all writes.
 * Optional for legacy demo state; unknown workspaces stay writable for
 * backward compatibility, known-archived ones never do. */
export interface WorkspaceInfo {
  id: string; type: "personal" | "business"; name: string;
  timezone: string; archivedAt: string | null;
}
export type RecurringFrequency = "weekly" | "monthly" | "quarterly" | "yearly";
export const RECURRING_FREQUENCIES: RecurringFrequency[] = ["weekly", "monthly", "quarterly", "yearly"];
export function assertRecurringFrequency(frequency: string): RecurringFrequency {
  if (!RECURRING_FREQUENCIES.includes(frequency as RecurringFrequency)) {
    throw new Error(`Invalid recurring frequency: ${frequency}`);
  }
  return frequency as RecurringFrequency;
}
export interface RecurringItem {
  id: string; workspaceId: string; name: string; kind: "bill" | "subscription" | "income";
  amountPaise: Paise; categoryId: string | null; accountId: string | null;
  frequency: RecurringFrequency; nextDueOn: string; lastPaidOn: string | null; archivedAt: string | null;
  /** Intended day-of-month (ORB-009). Optional for legacy items: when absent,
   * the day of nextDueOn is the anchor. Preserved across clamped months so
   * 31 Jan -> 28 Feb -> 31 Mar instead of drifting to the 28th forever. */
  anchorDay?: number;
}
export interface Debt {
  id: string; workspaceId: string; name: string; lender: string;
  /** Linked liability account (ORB-001). Legacy debts without one are subtracted in netWorth. */
  accountId?: string | null;
  principalPaise: Paise; outstandingPaise: Paise; interestRateBps: number;
  emiPaise: Paise; dueDay: number; archivedAt: string | null;
}
export interface AuditRecord { id: string; workspaceId: string; actorId: string; action: string; entityType: string; entityId: string; detail: string; createdAt: string; }

export interface IdempotencyRecord {
  workspaceId: string; key: string; operation: string; payloadHash: string; resultId: string;
}
export interface LedgerState {
  accounts: FinancialAccount[]; categories: Category[]; transactions: Transaction[];
  entries: Entry[]; budgets: Budget[]; goals: Goal[]; goalContributions: GoalContribution[];
  recurring: RecurringItem[]; debts: Debt[]; audit: AuditRecord[];
  /** Covers operations with no transaction row (e.g. zero-opening account) — ORB-005. */
  idempotencyRecords?: IdempotencyRecord[];
  workspaces?: WorkspaceInfo[];
}
export const emptyLedger = (): LedgerState => ({
  accounts: [], categories: [], transactions: [], entries: [], budgets: [],
  goals: [], goalContributions: [], recurring: [], debts: [], audit: [], idempotencyRecords: [], workspaces: [],
});

let counter = 0;
export const uid = (prefix = "id"): string =>
  `${prefix}_${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
/** Default business timezone (Decision 06.9); configurable per workspace. */
export const DEFAULT_TIMEZONE = "Asia/Kolkata";
export function assertTimezone(timezone: string): string {
  try { new Intl.DateTimeFormat("en-CA", { timeZone: timezone }); }
  catch { throw new Error(`Invalid timezone: ${timezone}`); }
  return timezone;
}
/** Business date (YYYY-MM-DD) of an instant in the given timezone. */
export function dateInTimezone(timezone: string = DEFAULT_TIMEZONE, at: Date = new Date()): string {
  assertTimezone(timezone);
  // formatToParts: en-CA ordering/separators vary by runtime, YYYY-MM-DD must not.
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}
export const todayInTimezone = dateInTimezone;
export const todayIST = (): string => dateInTimezone(DEFAULT_TIMEZONE);
export const monthOf = (date: string): string => date.slice(0, 7);
export const currentMonthInTimezone = (timezone: string = DEFAULT_TIMEZONE): string =>
  monthOf(dateInTimezone(timezone));
export const currentMonthIST = (): string => currentMonthInTimezone(DEFAULT_TIMEZONE);
/** Last `count` business dates ending today in `timezone`, oldest first. */
export function lastBusinessDates(count: number, timezone: string = DEFAULT_TIMEZONE, at: Date = new Date()): string[] {
  if (!Number.isSafeInteger(count) || count <= 0) throw new Error("count must be a positive integer");
  // Calendar arithmetic on the timezone-local date: subtracting fixed 24h
  // spans duplicates/skips a date across DST transitions, splitting or
  // merging daily report buckets.
  const [y, m, d] = dateInTimezone(timezone, at).split("-").map(Number);
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    out.push(new Date(Date.UTC(y, m - 1, d - i)).toISOString().slice(0, 10));
  }
  return out;
}
export function assertValidDate(date: string, label = "date"): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`${label} must be YYYY-MM-DD`);
  const d = new Date(date + "T00:00:00Z");
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) {
    throw new Error(`${label} is not a real calendar date: ${date}`);
  }
  return date;
}
export function assertValidMonth(month: string): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("month must be YYYY-MM");
  return month;
}
function assertDueDay(dueDay: number | undefined): void {
  if (dueDay !== undefined && (!Number.isSafeInteger(dueDay) || dueDay < 1 || dueDay > 31)) {
    throw new Error("dueDay must be an integer between 1 and 31");
  }
}

function audit(state: LedgerState, workspaceId: string, actorId: string, action: string, entityType: string, entityId: string, detail: string) {
  state.audit.push({ id: uid("aud"), workspaceId, actorId, action, entityType, entityId, detail, createdAt: new Date().toISOString() });
}
function clone(state: LedgerState): LedgerState { return JSON.parse(JSON.stringify(state)) as LedgerState; }

/** Reject writes to a known-archived workspace (Decision 06.1). */
export function assertWorkspaceWritable(state: LedgerState, workspaceId: string): void {
  const ws = (state.workspaces ?? []).find((w) => w.id === workspaceId);
  if (ws?.archivedAt) throw new Error("Workspace is archived and read-only");
}
/** FI-08 / FI-70 / FI-81: counterparty accounts report in net worth but only FI handlers may mutate them.
 *  Authoritative sources only: explicit isCounterparty flag (demo fiCreateObligation or
 *  connected financial_obligations.balance_account_id) or migration-18 account_type='receivable'.
 *  Never matches ordinary accounts purely by name. Unresolved loan accounts are tracked
 *  separately via isCounterpartyUnresolved() so they fail closed without being mislabelled. */
export function isCounterpartyAccount(a: FinancialAccount | undefined): boolean {
  if (!a) return false;
  if (a.isCounterparty === true) return true;
  if (a.isCounterparty === false) return false;
  return (a.type as string) === "receivable";
}
export function isCounterpartyUnresolved(a: FinancialAccount | undefined): boolean {
  return !!a && a.counterpartyStatus === "unresolved";
}
export function isCounterpartyOrUnresolved(a: FinancialAccount | undefined): boolean {
  return isCounterpartyAccount(a) || isCounterpartyUnresolved(a);
}
export const LIQUID_ELIGIBLE_ACCOUNT_TYPES = ["cash", "bank", "wallet", "savings"] as const;
/** FI-87: active liquid asset account eligible for cash movements (excludes receivable, loan, credit card, archived, FI counterparty, and unresolved accounts). */
export function isEligibleLiquidAssetAccount(a: FinancialAccount | undefined): boolean {
  if (!a || a.archivedAt || a.kind !== "asset") return false;
  if (!(LIQUID_ELIGIBLE_ACCOUNT_TYPES as readonly string[]).includes(a.type)) return false;
  if (isCounterpartyOrUnresolved(a)) return false;
  return true;
}
/** FI-87: owner-transfer account eligibility for both source and destination sides. */
export function isEligibleOwnerTransferAccount(
  state: Pick<LedgerState, "debts">,
  workspaceId: string,
  a: FinancialAccount | undefined,
): boolean {
  if (!a || a.workspaceId !== workspaceId) return false;
  if (!isEligibleLiquidAssetAccount(a)) return false;
  return !state.debts.some((d) => d.workspaceId === workspaceId && d.accountId === a.id && !d.archivedAt);
}
export function assertNotCounterpartyAccount(a: FinancialAccount | undefined, action = "modify"): void {
  if (isCounterpartyAccount(a)) throw new Error(`Financial Intelligence counterparty account cannot be ${action} directly — use the People ledger workflow`);
  if (isCounterpartyUnresolved(a)) throw new Error(`Account classification is temporarily unavailable (obligation metadata could not be loaded), so this loan account cannot be ${action} yet — retry loading workspace metadata first`);
}
/** FI-81: true when any entry on a transaction touches an account whose
 *  counterparty classification is temporarily unresolved. */
export function isTransactionUnresolvedAccount(
  state: Pick<LedgerState, "accounts" | "entries">,
  txn: Transaction,
): boolean {
  const byId = new Map(state.accounts.map((a) => [a.id, a]));
  return state.entries.some((e) => e.transactionId === txn.id && isCounterpartyUnresolved(byId.get(e.accountId)));
}
/** FI-32: account linked to a managed legacy debt. Ordinary transfers/postings
 * would move the liability balance without updating debt outstanding. */
export function managedDebtForAccount(state: LedgerState, workspaceId: string, accountId: string): Debt | undefined {
  return state.debts.find((d) => d.workspaceId === workspaceId && d.accountId === accountId && !d.archivedAt);
}
export const MANAGED_DEBT_ACCOUNT_MESSAGE = "This account is linked to a debt. Use Record Payment to update your outstanding balance correctly.";
export function assertNotManagedDebtAccount(state: LedgerState, workspaceId: string, accountId: string): void {
  if (managedDebtForAccount(state, workspaceId, accountId)) throw new Error(MANAGED_DEBT_ACCOUNT_MESSAGE);
}
/** FI-37: non-destructive reconciliation. Liability balance should equal
 * -outstandingPaise. Never rewrites either figure. */
export function debtReconciliation(state: LedgerState, debt: Debt): {
  outstandingPaise: Paise; liabilityBalancePaise: Paise | null;
  expectedLiabilityBalancePaise: Paise; discrepancyPaise: Paise | null; consistent: boolean;
} {
  const expected = -debt.outstandingPaise;
  if (!debt.accountId) return { outstandingPaise: debt.outstandingPaise, liabilityBalancePaise: null, expectedLiabilityBalancePaise: expected, discrepancyPaise: null, consistent: false };
  const bal = accountBalance(state, debt.accountId);
  const disc = bal - expected;
  return { outstandingPaise: debt.outstandingPaise, liabilityBalancePaise: bal, expectedLiabilityBalancePaise: expected, discrepancyPaise: disc, consistent: disc === 0 };
}
/** FI-07: FI-originated txn (explicit marker, legacy fi- or connected fi: key, or counterparty entry). */
export function isFIManagedTransaction(state: LedgerState, txn: Transaction): boolean {
  if (txn.fiManaged) return true;
  if (/^fi(:|-(obligation|settlement|reversal):)/.test(txn.idempotencyKey)) return true;
  const cp = new Set(state.accounts.filter((a) => isCounterpartyAccount(a)).map((a) => a.id));
  return state.entries.some((e) => e.transactionId === txn.id && cp.has(e.accountId));
}
export function workspaceTimezone(state: LedgerState, workspaceId: string): string {
  return (state.workspaces ?? []).find((w) => w.id === workspaceId)?.timezone ?? DEFAULT_TIMEZONE;
}
/**
 * Idempotent workspace creation (Decision 06.4): same key + same payload
 * replays the original workspace; same key + different payload throws.
 * The key is scoped to the actor, mirroring the SQL registry.
 */
export function createWorkspace(
  state: LedgerState,
  input: { type: "personal" | "business"; name: string; timezone?: string; actorId: string; idempotencyKey: string },
): { state: LedgerState; workspace: WorkspaceInfo; duplicate: boolean } {
  const timezone = assertTimezone(input.timezone ?? DEFAULT_TIMEZONE);
  const name = input.name.trim();
  if (!name) throw new Error("Workspace name is required");
  if (input.type !== "personal" && input.type !== "business") throw new Error("Invalid workspace type");
  const fingerprint = payloadFingerprint("create_workspace", { type: input.type, name, timezone, actorId: input.actorId });
  const rec = (state.idempotencyRecords ?? []).find(
    (r) => r.key === input.idempotencyKey && r.operation === "create_workspace");
  if (rec) {
    if (rec.payloadHash !== fingerprint) throw new Error("Idempotency key reused with a different payload");
    const workspace = (state.workspaces ?? []).find((w) => w.id === rec.resultId);
    if (workspace) return { state, workspace, duplicate: true };
    throw new Error("Idempotency record without workspace — data integrity error");
  }
  const next = clone(state);
  const workspace: WorkspaceInfo = { id: uid("ws"), type: input.type, name, timezone, archivedAt: null };
  next.workspaces = [...(next.workspaces ?? []), workspace];
  recordIdempotency(next, workspace.id, input.idempotencyKey, fingerprint, workspace.id);
  audit(next, workspace.id, input.actorId, "workspace.created", "workspace", workspace.id, name);
  return { state: next, workspace, duplicate: false };
}

export interface PostResult { state: LedgerState; transaction: Transaction; duplicate: boolean; }

function findByIdempotency(state: LedgerState, workspaceId: string, key: string): Transaction | undefined {
  return state.transactions.find((t) => t.workspaceId === workspaceId && t.idempotencyKey === key);
}

/** Deterministic canonical fingerprint of an operation payload (ORB-005). */
export function payloadFingerprint(operation: string, payload: Record<string, unknown>): string {
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>)
        .filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, canon(x)]));
    }
    return v;
  };
  return `${operation}:${JSON.stringify(canon(payload))}`;
}

/**
 * Idempotency gate (ORB-005): same key + same payload = replay; same key +
 * different payload/operation = hard error, never a silent unrelated result.
 * Returns the prior transaction when this is an exact replay, else null.
 */
function checkIdempotency(state: LedgerState, workspaceId: string, key: string, fingerprint: string): Transaction | null {
  const rec = (state.idempotencyRecords ?? []).find((r) => r.workspaceId === workspaceId && r.key === key);
  if (rec) {
    if (rec.payloadHash !== fingerprint) throw new Error("Idempotency key reused with a different payload");
    return state.transactions.find((t) => t.id === rec.resultId) ?? null;
  }
  const dup = findByIdempotency(state, workspaceId, key);
  if (dup) {
    // Decision 06.6: legacy rows without a fingerprint are verified against a
    // reconstructed fingerprint; unverifiable legacy keys fail closed rather
    // than silently replaying an unrelated result.
    const recorded = dup.payloadHash ?? reconstructFingerprint(state, dup);
    if (!recorded) {
      throw new Error("Legacy idempotency key cannot be verified — manual review required before replay");
    }
    if (recorded !== fingerprint) {
      throw new Error("Idempotency key reused with a different payload");
    }
    return dup;
  }
  return null;
}
function recordIdempotency(state: LedgerState, workspaceId: string, key: string, fingerprint: string, resultId: string) {
  state.idempotencyRecords = state.idempotencyRecords ?? [];
  state.idempotencyRecords.push({ workspaceId, key, operation: fingerprint.split(":")[0], payloadHash: fingerprint, resultId });
}

/**
 * Reconstruct the canonical fingerprint of a legacy transaction from its
 * stored fields + entries (Decision 06.6). Returns null when the original
 * payload cannot be determined exactly (opening/sale/owner types, missing
 * entries) — those keys must fail closed, never guess.
 */
export function reconstructFingerprint(state: LedgerState, txn: Transaction): string | null {
  const entries = state.entries.filter((e) => e.transactionId === txn.id);
  if (txn.type === "income" || txn.type === "expense" || txn.type === "refund") {
    if (entries.length !== 1) return null;
    return payloadFingerprint("post_transaction", {
      workspaceId: txn.workspaceId, type: txn.type, accountId: entries[0].accountId,
      categoryId: txn.categoryId, amountPaise: Math.abs(entries[0].amountPaise),
      occurredOn: txn.occurredOn, description: txn.description.trim(),
      notes: txn.notes || undefined, refundOfId: txn.refundOfId ?? undefined,
      actorId: txn.createdBy,
    });
  }
  if (txn.type === "transfer" && entries.length === 2) {
    const from = entries.find((e) => e.amountPaise < 0);
    const to = entries.find((e) => e.amountPaise > 0);
    if (!from || !to) return null;
    return payloadFingerprint("post_transfer", {
      workspaceId: txn.workspaceId, fromAccountId: from.accountId, toAccountId: to.accountId,
      amountPaise: to.amountPaise, occurredOn: txn.occurredOn,
      description: txn.description.trim(), actorId: txn.createdBy,
    });
  }
  if (txn.type === "reversal" && txn.reversalOfId) {
    return payloadFingerprint("reverse_transaction", {
      workspaceId: txn.workspaceId, transactionId: txn.reversalOfId,
      occurredOn: txn.occurredOn, reason: txn.notes, actorId: txn.createdBy,
    });
  }
  if (txn.type === "debt_payment" && txn.debtId && txn.interestPaise !== undefined) {
    const from = entries.find((e) => e.amountPaise < 0);
    if (!from) return null;
    return payloadFingerprint("debt_payment", {
      workspaceId: txn.workspaceId, debtId: txn.debtId, fromAccountId: from.accountId,
      totalPaise: -from.amountPaise, interestPaise: txn.interestPaise,
      categoryId: txn.categoryId, occurredOn: txn.occurredOn, actorId: txn.createdBy,
    });
  }
  return null;
}

/**
 * Backfill fingerprints onto legacy transactions where exactly
 * reconstructable (Decision 06.6). Idempotent; originals otherwise untouched.
 * Returns the ids that still need manual review.
 */
export function backfillLegacyFingerprints(
  state: LedgerState, actorId = "system",
): { state: LedgerState; backfilled: string[]; manualReview: string[] } {
  const next = clone(state);
  const backfilled: string[] = []; const manualReview: string[] = [];
  for (const txn of next.transactions) {
    if (txn.payloadHash) continue;
    const fp = reconstructFingerprint(next, txn);
    if (fp) { txn.payloadHash = fp; backfilled.push(txn.id); }
    else manualReview.push(txn.id);
  }
  if (backfilled.length) {
    audit(next, next.transactions[0]?.workspaceId ?? "", actorId,
      "idempotency.backfill", "transaction", backfilled[0],
      `${backfilled.length} legacy fingerprint(s) backfilled; ${manualReview.length} need manual review`);
  }
  return { state: next, backfilled, manualReview };
}

/** Create an account plus its excluded opening entry, atomically (one state transition). */
export function createAccountWithOpening(
  state: LedgerState,
  input: { workspaceId: string; name: string; type: AccountType; openingPaise: Paise; openingOn: string; actorId: string; idempotencyKey: string; creditLimitPaise?: Paise; dueDay?: number },
): { state: LedgerState; account: FinancialAccount; duplicate: boolean } {
  const fingerprint = payloadFingerprint("create_account", { ...input, idempotencyKey: undefined, name: input.name.trim() });
  const rec = (state.idempotencyRecords ?? []).find((r) => r.workspaceId === input.workspaceId && r.key === input.idempotencyKey);
  if (rec) {
    if (rec.payloadHash !== fingerprint) throw new Error("Idempotency key reused with a different payload");
    const account = state.accounts.find((a) => a.id === rec.resultId);
    if (account) return { state, account, duplicate: true };
  }
  const existing = checkIdempotency(state, input.workspaceId, input.idempotencyKey, fingerprint);
  if (existing) {
    const entry = state.entries.find((e) => e.transactionId === existing.id);
    const account = state.accounts.find((a) => a.id === entry?.accountId);
    if (account) return { state, account, duplicate: true };
    throw new Error("Idempotency key reused with a different payload");
  }
  assertWorkspaceWritable(state, input.workspaceId);
  assertPaise(input.openingPaise, "opening balance");
  assertValidDate(input.openingOn, "opening date");
  assertDueDay(input.dueDay);
  if (input.creditLimitPaise !== undefined) {
    assertPaise(input.creditLimitPaise, "credit limit");
    if (input.creditLimitPaise < 0) throw new Error("Credit limit cannot be negative");
  }
  const next = clone(state);
  const account: FinancialAccount = {
    id: uid("acc"), workspaceId: input.workspaceId, name: input.name.trim(),
    type: input.type, kind: input.type === "credit_card" || input.type === "loan" ? "liability" : "asset",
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
      payloadHash: fingerprint,
    };
    next.transactions.push(txn);
    next.entries.push({ id: uid("ent"), transactionId: txn.id, accountId: account.id, amountPaise: signed });
  }
  recordIdempotency(next, input.workspaceId, input.idempotencyKey, fingerprint, account.id);
  audit(next, input.workspaceId, input.actorId, "account.create", "account", account.id, account.name);
  return { state: next, account, duplicate: false };
}

export interface PostInput {
  workspaceId: string; type: "income" | "expense" | "refund";
  accountId: string; categoryId: string | null; amountPaise: Paise;
  occurredOn: string; description: string; notes?: string;
  refundOfId?: string | null; actorId: string; idempotencyKey: string;
}
/** Remaining refundable amount for an expense: original minus posted refunds (ORB-003). */
export function refundableRemainingPaise(state: LedgerState, expenseId: string): Paise {
  const original = state.transactions.find((t) => t.id === expenseId);
  if (!original) throw new Error("Original expense not found");
  const originalPaise = -state.entries.filter((e) => e.transactionId === expenseId)
    .reduce((s, e) => s + e.amountPaise, 0);
  const refunded = state.transactions
    .filter((t) => t.type === "refund" && t.refundOfId === expenseId && t.status === "posted")
    .reduce((s, t) => s + state.entries.filter((e) => e.transactionId === t.id)
      .reduce((x, e) => x + e.amountPaise, 0), 0);
  return Math.max(0, originalPaise - refunded);
}

export function postTransaction(state: LedgerState, input: PostInput): PostResult {
  const fingerprint = payloadFingerprint("post_transaction", { ...input, idempotencyKey: undefined, description: input.description.trim() });
  const dup = checkIdempotency(state, input.workspaceId, input.idempotencyKey, fingerprint);
  if (dup) return { state, transaction: dup, duplicate: true };
  assertWorkspaceWritable(state, input.workspaceId);
  assertPaise(input.amountPaise);
  assertValidDate(input.occurredOn);
  if (input.amountPaise <= 0) throw new Error("Amount must be greater than zero");
  const account = state.accounts.find((a) => a.id === input.accountId && a.workspaceId === input.workspaceId);
  if (!account) throw new Error("Account not found in this workspace");
  assertNotCounterpartyAccount(account, "used for generic income/expense/refund/import entries");
  assertNotManagedDebtAccount(state, input.workspaceId, input.accountId);
  if (account.archivedAt) throw new Error("Account is archived");
  if (input.categoryId) {
    const cat = state.categories.find((c) => c.id === input.categoryId && c.workspaceId === input.workspaceId);
    if (!cat) throw new Error("Category not found in this workspace");
    const expected = input.type === "income" ? "income" : "expense";
    if (cat.kind !== expected) throw new Error(`Category kind must be ${expected}`);
    // Archived categories reject new postings; a refund into the original
    // expense's (since-archived) category stays allowed — checked below.
    if (cat.archivedAt && input.type !== "refund") throw new Error("Category is archived");
  }
  // ORB-003: refund eligibility + cumulative cap.
  if (input.type !== "refund" && input.refundOfId) throw new Error("Only refunds may link to an original expense");
  if (input.type === "refund") {
    if (!input.refundOfId) throw new Error("Refund must link to the original expense");
    const original = state.transactions.find((t) => t.id === input.refundOfId);
    if (!original) throw new Error("Original expense not found");
    if (original.workspaceId !== input.workspaceId) throw new Error("Original expense is in another workspace");
    if (original.type !== "expense" && original.type !== "business_expense") throw new Error("Refunds must link to an expense");
    if (isFIManagedTransaction(state, original)) throw new Error("Financial Intelligence transactions cannot be refunded generically — use the People ledger workflow");
    if (isTransactionUnresolvedAccount(state, original)) throw new Error("Account classification is temporarily unavailable (obligation metadata could not be loaded), so this transaction cannot be refunded yet — retry loading workspace metadata first");
    if (original.status !== "posted") throw new Error("Original expense is not posted (reversed expenses cannot be refunded)");
    if (input.occurredOn < original.occurredOn) throw new Error("Refund date cannot be before the original expense date");
    if (input.categoryId && original.categoryId && input.categoryId !== original.categoryId) {
      throw new Error("Refund category must match the original expense category");
    }
    if (input.categoryId && input.categoryId !== original.categoryId) {
      const cat = state.categories.find((c) => c.id === input.categoryId);
      if (cat?.archivedAt) throw new Error("Category is archived");
    }
    const remaining = refundableRemainingPaise(state, original.id);
    if (input.amountPaise > remaining) {
      throw new Error(`Refund exceeds refundable amount remaining (${remaining} paise)`);
    }
  }
  const next = clone(state);
  const txn: Transaction = {
    id: uid("txn"), workspaceId: input.workspaceId, type: input.type,
    categoryId: input.categoryId, occurredOn: input.occurredOn,
    description: input.description.trim() || input.type, notes: input.notes ?? "",
    status: "posted", reversalOfId: null, refundOfId: input.refundOfId ?? null,
    transferGroupId: null, idempotencyKey: input.idempotencyKey,
    createdBy: input.actorId, createdAt: new Date().toISOString(), payloadHash: fingerprint,
  };
  // Expense on asset: balance down. Expense on credit card: owed up (more negative).
  // Income/refund: balance up (on a card, a refund reduces amount owed).
  const signed = input.type === "expense" ? -input.amountPaise : input.amountPaise;
  next.transactions.push(txn);
  next.entries.push({ id: uid("ent"), transactionId: txn.id, accountId: input.accountId, amountPaise: signed });
  recordIdempotency(next, input.workspaceId, input.idempotencyKey, fingerprint, txn.id);
  audit(next, input.workspaceId, input.actorId, `transaction.${input.type}`, "transaction", txn.id, txn.description);
  return { state: next, transaction: txn, duplicate: false };
}

export function postTransfer(
  state: LedgerState,
  input: { workspaceId: string; fromAccountId: string; toAccountId: string; amountPaise: Paise; occurredOn: string; description: string; actorId: string; idempotencyKey: string },
): PostResult {
  const fingerprint = payloadFingerprint("post_transfer", { ...input, idempotencyKey: undefined, description: input.description.trim() });
  const dup = checkIdempotency(state, input.workspaceId, input.idempotencyKey, fingerprint);
  if (dup) return { state, transaction: dup, duplicate: true };
  assertWorkspaceWritable(state, input.workspaceId);
  assertPaise(input.amountPaise);
  assertValidDate(input.occurredOn);
  if (input.amountPaise <= 0) throw new Error("Transfer amount must be greater than zero");
  if (input.fromAccountId === input.toAccountId) throw new Error("Choose two different accounts");
  for (const id of [input.fromAccountId, input.toAccountId]) {
    const a = state.accounts.find((x) => x.id === id && x.workspaceId === input.workspaceId);
    if (!a) throw new Error("Account not found in this workspace");
    assertNotCounterpartyAccount(a, "used in ordinary transfers");
    assertNotManagedDebtAccount(state, input.workspaceId, id);
    if (a.archivedAt) throw new Error(`Account ${a.name} is archived`);
  }
  const next = clone(state);
  const txn: Transaction = {
    id: uid("txn"), workspaceId: input.workspaceId, type: "transfer", categoryId: null,
    occurredOn: input.occurredOn, description: input.description.trim() || "Internal transfer",
    notes: "Recorded movement between your accounts — this does not move bank funds.",
    status: "posted", reversalOfId: null, refundOfId: null, transferGroupId: null,
    idempotencyKey: input.idempotencyKey, createdBy: input.actorId, createdAt: new Date().toISOString(),
    payloadHash: fingerprint,
  };
  next.transactions.push(txn);
  recordIdempotency(next, input.workspaceId, input.idempotencyKey, fingerprint, txn.id);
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
): PostResult { return reverseTransactionInternal(state, input, false); }
function reverseTransactionInternal(
  state: LedgerState,
  input: { workspaceId: string; transactionId: string; occurredOn: string; reason: string; actorId: string; idempotencyKey: string },
  allowFIManaged: boolean,
): PostResult {
  const fingerprint = payloadFingerprint("reverse_transaction", { ...input, idempotencyKey: undefined });
  const dup = checkIdempotency(state, input.workspaceId, input.idempotencyKey, fingerprint);
  if (dup) return { state, transaction: dup, duplicate: true };
  assertWorkspaceWritable(state, input.workspaceId);
  assertValidDate(input.occurredOn, "reversal date");
  const original = state.transactions.find((t) => t.id === input.transactionId && t.workspaceId === input.workspaceId);
  if (!original) throw new Error("Transaction not found");
  if (!allowFIManaged && isFIManagedTransaction(state, original)) {
    throw new Error("Financial Intelligence transactions cannot be reversed generically — reverse the settlement in the People ledger so the obligation stays synchronized");
  }
  if (!allowFIManaged && isTransactionUnresolvedAccount(state, original)) {
    throw new Error("Account classification is temporarily unavailable (obligation metadata could not be loaded), so this transaction cannot be reversed yet — retry loading workspace metadata first");
  }
  if (original.status === "reversed") throw new Error("Transaction is already reversed");
  if (original.type === "reversal") throw new Error("A reversal cannot be reversed; post a new transaction instead");
  // Single-sided reversal would break the paired workspace / POS records:
  // owner transfers reverse atomically in Orbis One, sales via POS refund.
  if (original.type.startsWith("owner_")) {
    throw new Error("Owner transfers cannot be reversed from one workspace — reverse the group in Orbis One");
  }
  if (original.type === "sale" || original.type === "sale_refund") {
    throw new Error("POS sales cannot be reversed here — use the POS refund flow");
  }
  if (original.debtId && (original.type === "opening" || original.type === "transfer")) {
    throw new Error("A loan opening/proceeds entry cannot be reversed while the debt record stands");
  }
  if (input.occurredOn < original.occurredOn) throw new Error("Reversal date cannot be before the original date");
  // ORB-003: reversing an expense with active refunds would double-count.
  const activeRefunds = state.transactions.some(
    (t) => t.type === "refund" && t.refundOfId === original.id && t.status === "posted");
  if (activeRefunds) throw new Error("Reverse the refund(s) first — this expense has active refunds");
  const next = clone(state);
  const reversal: Transaction = {
    id: uid("txn"), workspaceId: input.workspaceId, type: "reversal",
    categoryId: original.categoryId, occurredOn: input.occurredOn,
    description: `Reversal: ${original.description}`, notes: input.reason,
    status: "posted", reversalOfId: original.id, refundOfId: null,
    transferGroupId: original.transferGroupId, idempotencyKey: input.idempotencyKey,
    createdBy: input.actorId, createdAt: new Date().toISOString(), payloadHash: fingerprint,
    debtId: original.debtId ?? null, fiManaged: original.fiManaged,
    principalPaise: original.principalPaise, interestPaise: original.interestPaise, feePaise: original.feePaise,
    settlementSplit: original.settlementSplit
      ? { ...original.settlementSplit, reversalOfId: original.id }
      : undefined,
  };
  next.transactions.push(reversal);
  for (const e of state.entries.filter((x) => x.transactionId === original.id)) {
    next.entries.push({ id: uid("ent"), transactionId: reversal.id, accountId: e.accountId, amountPaise: -e.amountPaise });
  }
  const orig = next.transactions.find((t) => t.id === original.id);
  if (orig) orig.status = "reversed";
  // ORB-001: reversing a debt payment restores outstanding principal.
  if (original.type === "debt_payment" && original.debtId && original.principalPaise) {
    const d = next.debts.find((x) => x.id === original.debtId);
    if (d) d.outstandingPaise += original.principalPaise;
  }
  recordIdempotency(next, input.workspaceId, input.idempotencyKey, fingerprint, reversal.id);
  audit(next, input.workspaceId, input.actorId, "transaction.reverse", "transaction", original.id, input.reason);
  return { state: next, transaction: reversal, duplicate: false };
}

// ---------- FI-68: optional connected metadata classification & validation ----------
export type OptionalMetadataTable = "settlement_events" | "financial_obligations";
export type OptionalMetadataErrorKind = "missing_schema" | "permission_denied" | "network_error" | "unknown_error";
export interface OptionalMetadataStatus {
  table: OptionalMetadataTable;
  status: "ok" | "empty" | OptionalMetadataErrorKind;
  message?: string;
}

export function classifyOptionalTableError(error: unknown): { kind: OptionalMetadataErrorKind; message: string } {
  const errObj = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>;
  const code = typeof errObj.code === "string" ? errObj.code : "";
  const status = typeof errObj.status === "number" ? errObj.status : undefined;
  const rawMsg = typeof errObj.message === "string"
    ? errObj.message
    : error instanceof Error ? error.message : String(error ?? "Unknown error");
  const details = typeof errObj.details === "string" ? errObj.details : "";
  const combined = `${rawMsg} ${details}`;
  if (
    code === "42P01" || code === "42703" || code === "PGRST205" || code === "PGRST204"
    || /relation .* does not exist|column .* does not exist|could not find the (?:table|column) .* in the schema cache/i.test(combined)
  ) {
    return { kind: "missing_schema", message: rawMsg };
  }
  if (
    code === "42501" || status === 401 || status === 403
    || /permission denied|insufficient privilege|row-level security/i.test(combined)
  ) {
    return { kind: "permission_denied", message: rawMsg };
  }
  if (
    error instanceof TypeError
    || ["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "ECONNRESET", "ABORT_ERR", "FETCH_ERROR"].includes(code)
    || status === 0 || (status !== undefined && status >= 500)
    || /failed to fetch|network(?:error| request failed)|load failed|timeout|timed out|socket hang up|connection (?:refused|reset)/i.test(combined)
  ) {
    return { kind: "network_error", message: rawMsg };
  }
  return { kind: "unknown_error", message: rawMsg };
}

export function classifyOptionalTableResult(
  table: OptionalMetadataTable,
  result: { data?: unknown[] | null; error?: unknown },
): OptionalMetadataStatus {
  if (result.error) {
    const { kind, message } = classifyOptionalTableError(result.error);
    return { table, status: kind, message };
  }
  const rows = Array.isArray(result.data) ? result.data : [];
  return { table, status: rows.length > 0 ? "ok" : "empty" };
}

/** Strict integer-paise parser for optional PostgREST bigint fields.
 *  Never turns null, undefined, empty string, float, NaN or oversized values into 0. */
export function parseSafePaiseField(value: unknown): Paise | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

export function parseSettlementEventRow(row: Record<string, unknown>): {
  transactionId: string;
  split: TransactionSettlementSplit;
  invalidField: boolean;
} | null {
  if (typeof row.transaction_id !== "string" || !row.transaction_id) return null;
  const principalPaise = parseSafePaiseField(row.principal_paise);
  const interestPaise = parseSafePaiseField(row.interest_paise);
  const feePaise = parseSafePaiseField(row.fee_paise);
  const invalidField = principalPaise === null || interestPaise === null || feePaise === null;
  const reversalOfId = typeof row.reversal_of_id === "string" ? row.reversal_of_id : null;
  return {
    transactionId: row.transaction_id,
    split: { principalPaise, interestPaise, feePaise, reversalOfId },
    invalidField,
  };
}

// ---------- FI-62..FI-71: centralized transaction presentation ----------
// Presentation only: never alters entries, balances or accounting. Amount is
// signed cash movement over eligible (non-counterparty asset) accounts, except
// ordinary internal transfers (magnitude + from/to) and single-entry
// income/expense/refund/opening. Unknown metadata yields null, never ₹0.
export interface TransactionPresentation {
  amountPaise: Paise | null;
  cashMovementPaise: Paise | null;
  principalPaise: Paise | null;
  interestPaise: Paise | null;
  feePaise: Paise | null;
  interestAndFeesPaise: Paise | null;
  liabilityMovementPaise: Paise;
  receivableMovementPaise: Paise;
  isNonCash: boolean; isTransfer: boolean; isReversal: boolean;
  kind: "borrowing" | "lending" | "payable_settlement" | "receivable_collection" | "internal_transfer" | "debt_payment" | "income" | "expense" | "refund" | "opening" | "non_cash" | "reversal" | "other";
  label: string;
  breakdown: { label: string; amountPaise: Paise }[];
  fromAccountId: string | null; toAccountId: string | null;
  unknownReason: string | null;
}

const isFITxnKey = (key: string | undefined) => !!key && /^fi(:|-(obligation|settlement|reversal):)/.test(key);
const isSafePaiseValue = (v: unknown): v is Paise => typeof v === "number" && Number.isSafeInteger(v);

export function transactionPresentation(
  state: Pick<LedgerState, "accounts" | "entries"> & Partial<Pick<LedgerState, "transactions" | "debts">>,
  txn: Transaction,
  settlement?: { principalPaise: Paise | null; interestPaise: Paise | null; feePaise: Paise | null; reversalOfId?: string | null } | null,
): TransactionPresentation {
  const entries = state.entries.filter((e) => e.transactionId === txn.id);
  const base: TransactionPresentation = {
    amountPaise: null, cashMovementPaise: null, principalPaise: null,
    interestPaise: null, feePaise: null, interestAndFeesPaise: null,
    liabilityMovementPaise: 0, receivableMovementPaise: 0,
    isNonCash: false, isTransfer: false, kind: "other",
    isReversal: txn.type === "reversal",
    label: txn.type === "reversal" ? "Reversal" : txn.type.replace(/_/g, " "),
    breakdown: [], fromAccountId: null, toAccountId: null, unknownReason: null,
  };
  if (!entries.length) return { ...base, unknownReason: "No ledger entries recorded" };
  const acc = new Map(state.accounts.map((a) => [a.id, a]));
  if (entries.some((e) => !acc.has(e.accountId)))
    return { ...base, unknownReason: "Account details unavailable" };
  const debtAccountIds = new Set((state.debts ?? []).map((d) => d.accountId).filter((id): id is string => !!id));
  const fiManagedTxn = !!(txn.fiManaged || isFITxnKey(txn.idempotencyKey));
  // FI-70: prefer authoritative isCounterparty flag (demo/financial_obligations)
  // and migration-18 account_type='receivable'. Only when the flag is unknown
  // (undefined) AND the transaction itself carries FI ledger metadata do we
  // classify an unlinked loan liability account as the counterparty leg — never
  // relying exclusively on account names.
  const isCounterpartyForTxn = (a: FinancialAccount, forFiTxn: boolean): boolean => {
    if (a.isCounterparty === true) return true;
    if (a.isCounterparty === false) return false;
    if ((a.type as string) === "receivable") return true;
    if (debtAccountIds.has(a.id)) return false;
    if (forFiTxn && a.kind === "liability" && a.type === "loan") return true;
    return false;
  };
  const original = txn.type === "reversal" && txn.reversalOfId
    ? state.transactions?.find((t) => t.id === txn.reversalOfId)
    : undefined;
  const effectiveFiTxn = fiManagedTxn || !!(original && (original.fiManaged || isFITxnKey(original.idempotencyKey)));
  const eligible = (e: Entry) => {
    const a = acc.get(e.accountId)!;
    return a.kind === "asset" && !isCounterpartyForTxn(a, effectiveFiTxn) && ["cash", "bank", "wallet", "savings"].includes(a.type);
  };
  const cashEntries = entries.filter(eligible);
  const cash = cashEntries.reduce((sum, e) => sum + e.amountPaise, 0);
  base.liabilityMovementPaise = entries.filter((e) => acc.get(e.accountId)!.kind === "liability")
    .reduce((sum, e) => sum + e.amountPaise, 0);
  base.receivableMovementPaise = entries.filter((e) => isCounterpartyForTxn(acc.get(e.accountId)!, effectiveFiTxn) && acc.get(e.accountId)!.kind === "asset")
    .reduce((sum, e) => sum + e.amountPaise, 0);
  // Split precedence: explicit settlement arg > loaded settlementSplit (never
  // mutating transactions.principalPaise/interestPaise) > stored feePaise.
  // Missing/null/invalid fee stays null (combined "Interest & fees"), never ₹0.
  const split = settlement ?? txn.settlementSplit ?? null;
  if (split) {
    const sp = split.principalPaise;
    const si = split.interestPaise;
    const sf = split.feePaise;
    base.principalPaise = isSafePaiseValue(sp) ? sp : (isSafePaiseValue(txn.principalPaise) ? txn.principalPaise : null);
    if (isSafePaiseValue(si) && isSafePaiseValue(sf)) {
      const agreesWithTxn = !isSafePaiseValue(txn.interestPaise) || si + sf === txn.interestPaise;
      if (agreesWithTxn) {
        base.interestPaise = si;
        base.feePaise = sf;
      } else {
        base.interestAndFeesPaise = isSafePaiseValue(txn.interestPaise) && txn.interestPaise > 0 ? txn.interestPaise : null;
      }
    } else if (isSafePaiseValue(txn.interestPaise) && txn.interestPaise > 0) {
      base.interestAndFeesPaise = txn.interestPaise;
    } else if (isSafePaiseValue(si) && si > 0) {
      base.interestAndFeesPaise = si;
    }
  } else if (txn.principalPaise !== undefined || txn.interestPaise !== undefined) {
    base.principalPaise = isSafePaiseValue(txn.principalPaise) ? txn.principalPaise : null;
    if (txn.feePaise !== undefined) {
      if (isSafePaiseValue(txn.feePaise) && isSafePaiseValue(txn.interestPaise)) {
        base.feePaise = txn.feePaise;
        base.interestPaise = txn.interestPaise - txn.feePaise;
      } else if (isSafePaiseValue(txn.interestPaise) && txn.interestPaise > 0) {
        base.interestAndFeesPaise = txn.interestPaise;
      }
    } else if (effectiveFiTxn && isSafePaiseValue(txn.interestPaise) && txn.interestPaise > 0) {
      base.interestAndFeesPaise = txn.interestPaise;
    } else {
      base.interestPaise = isSafePaiseValue(txn.interestPaise) ? txn.interestPaise : null;
    }
  }
  const ordinaryTransfer = (txn.type === "transfer" || txn.type === "reversal") && entries.length === 2 && cashEntries.length === 2
    && entries[0].amountPaise === -entries[1].amountPaise && txn.principalPaise === undefined;
  if (ordinaryTransfer) {
    const from = entries.find((e) => e.amountPaise < 0)!;
    const to = entries.find((e) => e.amountPaise > 0)!;
    base.fromAccountId = from.accountId; base.toAccountId = to.accountId;
    base.cashMovementPaise = 0;
    base.amountPaise = Math.abs(from.amountPaise);
    base.isTransfer = true; base.kind = "internal_transfer";
    base.label = txn.type === "reversal" ? "Reversal of transfer" : "Transfer";
    base.breakdown = [{ label: `${acc.get(from.accountId)!.name} → ${acc.get(to.accountId)!.name}`, amountPaise: base.amountPaise }];
    return base;
  }
  if (cashEntries.length) {
    base.cashMovementPaise = cash;
    base.amountPaise = cash;
  } else if (["income", "expense", "refund", "opening", "sale", "sale_refund", "business_expense", "supplier_payment"].includes(txn.type)
      || (txn.type === "reversal" && entries.length === 1)) {
    // e.g. expense on a credit card / opening liability: signed entry is the
    // amount; explicitly non-cash when no eligible account moved.
    base.amountPaise = entries.reduce((sum, e) => sum + e.amountPaise, 0);
    base.cashMovementPaise = 0;
    base.isNonCash = true;
  } else {
    base.cashMovementPaise = 0; base.isNonCash = true;
    base.amountPaise = base.liabilityMovementPaise || base.receivableMovementPaise || null;
    if (base.amountPaise === null) base.unknownReason = "Cash movement unavailable";
  }
  if (base.principalPaise === null && (base.liabilityMovementPaise !== 0 || base.receivableMovementPaise !== 0)
      && ["debt_payment", "transfer", "opening", "reversal"].includes(txn.type))
    base.principalPaise = Math.abs(base.liabilityMovementPaise || base.receivableMovementPaise);
  // FI-65 / FI-67: classify non-reversal FI cash flows by counterparty side &
  // cash direction. For reversals, derive the ORIGINAL operation from
  // original transaction / authoritative settlement relationship — never guess
  // borrowing/lending from the reversal's cash sign.
  const cpLiability = entries.some((e) => isCounterpartyForTxn(acc.get(e.accountId)!, effectiveFiTxn) && acc.get(e.accountId)!.kind === "liability");
  const cpAsset = entries.some((e) => isCounterpartyForTxn(acc.get(e.accountId)!, effectiveFiTxn) && acc.get(e.accountId)!.kind === "asset");
  if (txn.type === "reversal") {
    base.kind = "reversal";
    if (original) {
      const origEntries = state.entries.filter((e) => e.transactionId === original.id);
      const origCash = origEntries.filter(eligible).reduce((sum, e) => sum + e.amountPaise, 0);
      if (cpLiability) {
        if (original.debtId && !effectiveFiTxn) base.label = "Reversal of debt payment";
        else if (origCash > 0) base.label = "Reversal of borrowing";
        else if (origCash < 0) base.label = original.type === "debt_payment" && original.debtId ? "Reversal of debt payment" : "Reversal of repayment";
        else base.label = "Reversal";
      } else if (cpAsset) {
        if (origCash > 0) base.label = "Reversal of collection";
        else if (origCash < 0) base.label = "Reversal of lending";
        else base.label = "Reversal";
      } else if (original.type === "debt_payment") {
        base.label = "Reversal of debt payment";
      } else if (original.type === "income") {
        base.label = "Reversal of income";
      } else if (original.type === "expense") {
        base.label = "Reversal of expense";
      } else if (original.type === "refund") {
        base.label = "Reversal of refund";
      } else if (original.type === "opening") {
        base.label = original.debtId ? "Reversal of debt creation" : "Reversal of opening balance";
      } else {
        base.label = "Reversal";
      }
    } else if (split?.reversalOfId && cpLiability) {
      base.label = "Reversal of repayment";
    } else if (split?.reversalOfId && cpAsset) {
      base.label = "Reversal of collection";
    } else if (txn.debtId) {
      base.label = "Reversal of debt payment";
    } else {
      base.label = "Reversal";
    }
  } else if (txn.debtId && txn.type === "debt_payment" && !effectiveFiTxn) {
    base.kind = "debt_payment";
    base.label = "Debt payment";
  } else if ((cpLiability || cpAsset) && base.cashMovementPaise) {
    const inflow = base.cashMovementPaise > 0;
    base.kind = cpLiability ? (inflow ? "borrowing" : "payable_settlement") : (inflow ? "receivable_collection" : "lending");
    base.label = { borrowing: "Borrowing", lending: "Lending", payable_settlement: "Repayment", receivable_collection: "Collection" }[base.kind];
  } else if (txn.type === "debt_payment") {
    base.kind = "debt_payment";
    base.label = "Debt payment";
  } else if (["income", "expense", "refund", "opening"].includes(txn.type)) {
    base.kind = txn.type as TransactionPresentation["kind"];
    if (txn.type === "opening") base.label = txn.debtId ? "Debt created (no cash)" : "Opening balance";
  } else if (base.isNonCash) {
    base.kind = "non_cash";
  }
  if (txn.type !== "reversal") {
    if (txn.debtId && txn.type === "opening") base.label = "Debt created (no cash)";
    else if (txn.debtId && txn.type === "transfer") base.label = "Loan proceeds";
  }
  const parts: { label: string; amountPaise: Paise }[] = [];
  if (base.principalPaise && !(txn.debtId && txn.type === "transfer")) parts.push({ label: "Principal", amountPaise: base.principalPaise });
  if (base.interestPaise) parts.push({ label: "Interest", amountPaise: base.interestPaise });
  if (base.feePaise) parts.push({ label: "Fee", amountPaise: base.feePaise });
  if (base.interestAndFeesPaise) parts.push({ label: "Interest & fees", amountPaise: base.interestAndFeesPaise });
  if (txn.debtId && txn.type === "transfer" && base.principalPaise && base.amountPaise !== null
      && Math.abs(base.amountPaise) !== base.principalPaise)
    parts.push({ label: "Debt created", amountPaise: base.principalPaise });
  base.breakdown = parts;
  return base;
}

// ---------- Derived values ----------
export function accountBalance(state: LedgerState, accountId: string): Paise {
  // BigInt-checked sum (Decision 06.11): overflow throws, never wraps silently.
  return add(...state.entries.filter((e) => e.accountId === accountId).map((e) => e.amountPaise));
}
export function workspaceAccounts(state: LedgerState, workspaceId: string): FinancialAccount[] {
  return state.accounts.filter((a) => a.workspaceId === workspaceId);
}
export function totalBalance(state: LedgerState, workspaceId: string): Paise {
  return add(...workspaceAccounts(state, workspaceId).filter((a) => a.kind === "asset")
    .map((a) => accountBalance(state, a.id)));
}
export function netWorth(state: LedgerState, workspaceId: string): Paise {
  const accounts = add(...workspaceAccounts(state, workspaceId)
    .map((a) => accountBalance(state, a.id)));
  // ORB-001: debts linked to a liability account are already in account
  // balances; legacy unlinked debts must still reduce net worth.
  const unlinkedDebt = add(...state.debts
    .filter((d) => d.workspaceId === workspaceId && !d.accountId) // archived unlinked debt is still owed until outstanding is zero
    .map((d) => assertPaise(d.outstandingPaise, "outstanding")));
  return add(accounts, -unlinkedDebt);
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
    else if (t.type === "sale_refund") income += e.amountPaise; // negative entry on refund date (ORB-007)
    else if (t.type === "supplier_payment") expense += -e.amountPaise; // 007B.2: external cash outflow once; NOT operating expense (categorySpending excludes it)
    else if (t.type === "transfer" && (t.interestPaise ?? 0) > 0 && t.principalPaise !== undefined) {
      // ORB-193 receivable collection: principal is not income; only the
      // interest portion is income, counted once on the positive cash entry.
      if (e.amountPaise > 0) income += t.interestPaise ?? 0;
    }
    else if (t.type === "debt_payment") {
      // Only the interest portion is an expense (ORB-001); count it once,
      // on the payment-account entry (negative), not the liability entry.
      if (e.amountPaise < 0) expense += t.interestPaise ?? 0;
    }
    else if (t.type === "reversal" && t.reversalOfId) {
      const orig = txnById.get(t.reversalOfId);
      if (!orig) continue;
      if (EXTERNAL_IN.includes(orig.type)) income += e.amountPaise; // negative entry reduces income
      else if (EXTERNAL_OUT.includes(orig.type)) expense += -e.amountPaise; // positive entry reduces expense
      else if (orig.type === "refund") expense -= e.amountPaise;
      else if (orig.type === "sale_refund") income += e.amountPaise;
      else if (orig.type === "supplier_payment") expense += -e.amountPaise;
      else if (orig.type === "debt_payment" && e.amountPaise > 0) expense -= orig.interestPaise ?? 0;
      else if (orig.type === "transfer" && (orig.interestPaise ?? 0) > 0 && orig.principalPaise !== undefined && e.amountPaise < 0) income -= orig.interestPaise ?? 0;
    }
  }
  assertPaise(income, "monthly income"); assertPaise(expense, "monthly expenses");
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

export const UNCATEGORISED = "__uncategorised__";
export function categorySpending(state: LedgerState, workspaceId: string, month: string): { categoryId: string; spentPaise: Paise }[] {
  const map = new Map<string, number>();
  const txnById = new Map(state.transactions.map((t) => [t.id, t]));
  for (const e of state.entries) {
    const t = txnById.get(e.transactionId);
    if (!t || t.workspaceId !== workspaceId || monthOf(t.occurredOn) !== month) continue;
    const catId = t.categoryId ?? UNCATEGORISED;
    if (t.type === "debt_payment") { if (e.amountPaise < 0) map.set(catId, (map.get(catId) ?? 0) + (t.interestPaise ?? 0)); }
    else if (t.type === "expense" || t.type === "business_expense") map.set(catId, (map.get(catId) ?? 0) - e.amountPaise);
    else if (t.type === "refund") map.set(catId, (map.get(catId) ?? 0) - e.amountPaise);
    else if (t.type === "reversal" && t.reversalOfId) {
      // Classify by the ORIGINAL type (mirrors monthlyFlows): reversing
      // income/a transfer/an owner transfer is not spending.
      const orig = txnById.get(t.reversalOfId);
      if (!orig) continue;
      if (orig.type === "expense" || orig.type === "business_expense" || orig.type === "refund") {
        map.set(catId, (map.get(catId) ?? 0) - e.amountPaise);
      } else if (orig.type === "debt_payment" && e.amountPaise > 0) {
        map.set(catId, (map.get(catId) ?? 0) - (orig.interestPaise ?? 0));
      }
    }
  }
  return [...map.entries()].map(([categoryId, spentPaise]) => ({ categoryId, spentPaise }))
    .filter((x) => x.spentPaise !== 0).sort((a, b) => b.spentPaise - a.spentPaise);
}

export function budgetUtilization(state: LedgerState, budget: Budget): { spentPaise: Paise; percent: number | null } {
  const spent = categorySpending(state, budget.workspaceId, budget.month)
    .find((c) => c.categoryId === budget.categoryId)?.spentPaise ?? 0;
  return { spentPaise: spent, percent: percentRatio(spent, budget.limitPaise) };
}

export function goalProgress(
  state: LedgerState, goal: Goal, asOf: string = todayIST(),
): { savedPaise: Paise; percent: number | null; monthlyNeededPaise: Paise | null } {
  assertValidDate(asOf, "as-of date");
  // Future-dated contributions are not saved yet; contributions recorded
  // against another workspace never count toward this goal.
  const saved = add(...state.goalContributions
    .filter((c) => c.goalId === goal.id && c.occurredOn <= asOf
      && (!c.workspaceId || c.workspaceId === goal.workspaceId))
    .map((c) => assertPaise(c.amountPaise, "contribution")));
  let monthlyNeeded: Paise | null = null;
  if (goal.deadline && saved < goal.targetPaise) {
    let deadlineValid = true;
    try { assertValidDate(goal.deadline, "goal deadline"); } catch { deadlineValid = false; }
    if (deadlineValid) {
      if (goal.deadline <= asOf) {
        monthlyNeeded = goal.targetPaise - saved; // due now / overdue
      } else {
        const [ay, am, ad] = asOf.split("-").map(Number);
        const [dy, dm, dd] = goal.deadline.split("-").map(Number);
        const months = Math.max(1, Math.ceil((dy - ay) * 12 + (dm - am) + (dd - ad) / 30.44));
        monthlyNeeded = Math.ceil((goal.targetPaise - saved) / months);
      }
    }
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
  const catName = (id: string) => id === UNCATEGORISED ? "Uncategorised" : state.categories.find((c) => c.id === id)?.name ?? "Category";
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
    const monthly = subs.reduce((s, r) => s + monthlyEquivalentPaise(r.amountPaise, r.frequency), 0);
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
export function advanceDate(date: string, frequency: RecurringFrequency, anchorDay?: number): string {
  assertValidDate(date);
  assertRecurringFrequency(frequency);
  if (anchorDay !== undefined
    && (!Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31)) {
    throw new Error(`Invalid anchor day: ${anchorDay}`);
  }
  const d = new Date(date + "T00:00:00Z");
  if (frequency === "weekly") { d.setUTCDate(d.getUTCDate() + 7); return d.toISOString().slice(0, 10); }
  // Clamp to the target month end, but aim at the anchor day (ORB-009):
  // 31 Jan + 1 month = 28/29 Feb, and the next advance returns to 31 Mar;
  // 30 Nov + 1 quarter = 28 Feb (29 Feb leap), then 30 May;
  // 29 Feb yearly = 28 Feb in non-leap years, back to 29 Feb in leap years.
  // Without an anchor (legacy items) the current day is the anchor.
  const months = frequency === "monthly" ? 1 : frequency === "quarterly" ? 3 : 12;
  const day = anchorDay ?? d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + months, 1);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d.toISOString().slice(0, 10);
}

/**
 * Monthly-equivalent cost of a recurring amount, exact rational arithmetic
 * rounded half-up to paise: weekly ×52/12, quarterly ÷3, yearly ÷12.
 */
export function monthlyEquivalentPaise(amountPaise: Paise, frequency: RecurringFrequency): Paise {
  assertPaise(amountPaise, "recurring amount");
  assertRecurringFrequency(frequency);
  const [num, den] = frequency === "weekly" ? [52n, 12n]
    : frequency === "quarterly" ? [1n, 3n]
    : frequency === "yearly" ? [1n, 12n] : [1n, 1n];
  const n = BigInt(amountPaise) * num;
  const rounded = n >= 0n ? (2n * n + den) / (2n * den) : -((2n * -n + den) / (2n * den));
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER) || rounded < -BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Monthly equivalent exceeds safe integer paise range");
  }
  return Number(rounded);
}

// ---------- Debt accounting (ORB-001) ----------
/**
 * Create a debt linked to a liability account. Pre-existing debt posts an
 * excluded opening entry (-outstanding). New borrowing with proceeds posts
 * asset +proceeds / liability -proceeds; neither side is income or expense.
 */
export function createDebtWithLiability(
  state: LedgerState,
  input: { workspaceId: string; name: string; lender: string; principalPaise: Paise; outstandingPaise: Paise;
    interestRateBps: number; emiPaise: Paise; dueDay: number; openedOn: string;
    proceedsAccountId?: string | null; proceedsPaise?: Paise; actorId: string; idempotencyKey: string },
): { state: LedgerState; debt: Debt; duplicate: boolean } {
  const fingerprint = payloadFingerprint("create_debt", { ...input, idempotencyKey: undefined, name: input.name.trim() });
  const rec = (state.idempotencyRecords ?? []).find((r) => r.workspaceId === input.workspaceId && r.key === input.idempotencyKey);
  if (rec) {
    if (rec.payloadHash !== fingerprint) throw new Error("Idempotency key reused with a different payload");
    const debt = state.debts.find((d) => d.id === rec.resultId);
    if (debt) return { state, debt, duplicate: true };
    throw new Error("Idempotency record without debt — data integrity error");
  }
  assertWorkspaceWritable(state, input.workspaceId);
  assertValidDate(input.openedOn, "opened date");
  if (input.dueDay === undefined || input.dueDay === null) throw new Error("dueDay is required");
  assertDueDay(input.dueDay);
  assertPaise(input.emiPaise, "EMI");
  if (input.emiPaise < 0) throw new Error("EMI cannot be negative");
  if (!Number.isSafeInteger(input.interestRateBps) || input.interestRateBps < 0 || input.interestRateBps > 100000) {
    throw new Error("Interest rate must be between 0% and 1000%");
  }
  assertPaise(input.principalPaise, "principal"); assertPaise(input.outstandingPaise, "outstanding");
  if (input.principalPaise < 0 || input.outstandingPaise < 0) throw new Error("Debt amounts cannot be negative");
  if (input.outstandingPaise > input.principalPaise) {
    // Outstanding can exceed original principal only via capitalized interest;
    // require the caller to model that explicitly rather than silently —
    // including on the new-borrowing/proceeds path.
    throw new Error("Outstanding cannot exceed principal");
  }
  if (!input.name.trim()) throw new Error("Debt name is required");
  const proceeds = input.proceedsPaise ?? 0;
  assertPaise(proceeds, "proceeds");
  if (proceeds < 0) throw new Error("Proceeds cannot be negative");
  if (proceeds > 0) {
    const acc = state.accounts.find((a) => a.id === input.proceedsAccountId && a.workspaceId === input.workspaceId);
    if (!acc || acc.kind !== "asset" || acc.archivedAt) throw new Error("Proceeds account must be an active asset account in this workspace");
    assertNotCounterpartyAccount(acc, "used as a debt proceeds account");
    if (proceeds !== input.outstandingPaise) throw new Error("New borrowing proceeds must equal the initial outstanding amount");
  }
  const next = clone(state);
  const account: FinancialAccount = {
    id: uid("acc"), workspaceId: input.workspaceId, name: `${input.name.trim()} (loan)`,
    type: "loan", kind: "liability", currency: "INR", archivedAt: null,
  };
  next.accounts.push(account);
  const debt: Debt = {
    id: uid("debt"), workspaceId: input.workspaceId, name: input.name.trim(), lender: input.lender,
    accountId: account.id, principalPaise: input.principalPaise, outstandingPaise: input.outstandingPaise,
    interestRateBps: input.interestRateBps, emiPaise: input.emiPaise, dueDay: input.dueDay, archivedAt: null,
  };
  next.debts.push(debt);
  if (input.outstandingPaise > 0) {
    const txn: Transaction = {
      id: uid("txn"), workspaceId: input.workspaceId, type: proceeds > 0 ? "transfer" : "opening",
      categoryId: null, occurredOn: input.openedOn,
      description: proceeds > 0 ? `Loan proceeds — ${debt.name}` : `Opening loan balance — ${debt.name}`,
      notes: "Recorded borrowing — not income.", status: "posted", reversalOfId: null,
      refundOfId: null, transferGroupId: null, idempotencyKey: `${input.idempotencyKey}:opening`,
      createdBy: input.actorId, createdAt: new Date().toISOString(), payloadHash: fingerprint, debtId: debt.id,
    };
    next.transactions.push(txn);
    next.entries.push({ id: uid("ent"), transactionId: txn.id, accountId: account.id, amountPaise: -input.outstandingPaise });
    if (proceeds > 0 && input.proceedsAccountId) {
      next.entries.push({ id: uid("ent"), transactionId: txn.id, accountId: input.proceedsAccountId, amountPaise: proceeds });
    }
  }
  recordIdempotency(next, input.workspaceId, input.idempotencyKey, fingerprint, debt.id);
  audit(next, input.workspaceId, input.actorId, "debt.create", "debt", debt.id, debt.name);
  return { state: next, debt, duplicate: false };
}

/**
 * Record a debt payment atomically (ORB-001): payment account -total,
 * liability account +principal (owed falls), interest recorded separately
 * as the only expense portion. Overpayment is rejected, never clamped.
 */
export function recordDebtPayment(
  state: LedgerState,
  input: { workspaceId: string; debtId: string; fromAccountId: string; totalPaise: Paise;
    interestPaise: Paise; categoryId: string | null; occurredOn: string;
    actorId: string; idempotencyKey: string },
): PostResult {
  const fingerprint = payloadFingerprint("debt_payment", { ...input, idempotencyKey: undefined });
  const dup = checkIdempotency(state, input.workspaceId, input.idempotencyKey, fingerprint);
  if (dup) return { state, transaction: dup, duplicate: true };
  assertWorkspaceWritable(state, input.workspaceId);
  assertValidDate(input.occurredOn, "payment date");
  assertPaise(input.totalPaise, "payment total"); assertPaise(input.interestPaise, "interest");
  if (input.totalPaise <= 0) throw new Error("Payment must be greater than zero");
  if (input.interestPaise < 0 || input.interestPaise > input.totalPaise) {
    throw new Error("Interest must be between zero and the payment total");
  }
  const debt = state.debts.find((d) => d.id === input.debtId && d.workspaceId === input.workspaceId);
  if (!debt || debt.archivedAt) throw new Error("Debt not found in this workspace");
  if (!debt.accountId) throw new Error("Debt has no linked liability account — migrate it before recording payments");
  const liability = state.accounts.find((a) => a.id === debt.accountId && a.workspaceId === input.workspaceId);
  assertNotCounterpartyAccount(liability, "paid through the generic debt workflow");
  if (!liability || liability.kind !== "liability") {
    throw new Error("Linked liability account is missing or not a liability in this workspace");
  }
  if (liability.archivedAt) throw new Error("Linked liability account is archived");
  // FI-38: never accept a new payment into an inconsistent debt/liability
  // relationship. Idempotent replay above returns before this check, and
  // reversal/recovery paths are unaffected. Nothing is auto-corrected.
  const rec = debtReconciliation(state, debt);
  if (!rec.consistent) {
    throw new Error(`Reconciliation required: debt outstanding is ${rec.outstandingPaise} paise but the linked liability balance is ${rec.liabilityBalancePaise} paise (expected ${rec.expectedLiabilityBalancePaise} paise). Review the account history and resolve the discrepancy before recording a new payment; no records were changed.`);
  }
  const from = state.accounts.find((a) => a.id === input.fromAccountId && a.workspaceId === input.workspaceId);
  if (!from || from.kind !== "asset" || from.archivedAt) throw new Error("Payment account must be an active asset account in this workspace");
  assertNotCounterpartyAccount(from, "used as a debt payment account");
  const principalPaise = input.totalPaise - input.interestPaise;
  if (principalPaise > debt.outstandingPaise) {
    throw new Error(`Principal portion exceeds outstanding (${debt.outstandingPaise} paise)`);
  }
  if (input.categoryId) {
    const cat = state.categories.find((c) => c.id === input.categoryId && c.workspaceId === input.workspaceId);
    if (!cat || cat.kind !== "expense" || cat.archivedAt) throw new Error("Interest category must be an active expense category in this workspace");
  }
  const next = clone(state);
  const txn: Transaction = {
    id: uid("txn"), workspaceId: input.workspaceId, type: "debt_payment",
    categoryId: input.categoryId, occurredOn: input.occurredOn,
    description: `Debt payment — ${debt.name}`,
    notes: `Principal ${principalPaise} paise, interest ${input.interestPaise} paise.`,
    status: "posted", reversalOfId: null, refundOfId: null, transferGroupId: null,
    idempotencyKey: input.idempotencyKey, createdBy: input.actorId,
    createdAt: new Date().toISOString(), payloadHash: fingerprint,
    debtId: debt.id, principalPaise, interestPaise: input.interestPaise,
  };
  next.transactions.push(txn);
  next.entries.push({ id: uid("ent"), transactionId: txn.id, accountId: input.fromAccountId, amountPaise: -input.totalPaise });
  if (principalPaise > 0) {
    next.entries.push({ id: uid("ent"), transactionId: txn.id, accountId: debt.accountId, amountPaise: principalPaise });
  }
  const d = next.debts.find((x) => x.id === debt.id)!;
  d.outstandingPaise -= principalPaise;
  recordIdempotency(next, input.workspaceId, input.idempotencyKey, fingerprint, txn.id);
  audit(next, input.workspaceId, input.actorId, "debt.payment", "debt", debt.id, txn.description);
  return { state: next, transaction: txn, duplicate: false };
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
  assertWorkspaceWritable(state, workspaceId);
  const next = clone(state);
  for (const c of SYSTEM_CATEGORIES) {
    if (!next.categories.some((x) => x.workspaceId === workspaceId && x.name === c.name && x.kind === c.kind)) {
      next.categories.push({ id: uid("cat"), workspaceId, name: c.name, kind: c.kind, isSystem: true, archivedAt: null });
    }
  }
  return next;
}

// ---------- Budgets / goals / recurring (Decision 06.7 schema alignment) ----------
/** Upsert by (workspace, category, month) — mirrors the SQL unique constraint. */
export function upsertBudget(
  state: LedgerState,
  input: { workspaceId: string; categoryId: string; month: string; limitPaise: Paise; actorId: string },
): { state: LedgerState; budget: Budget } {
  assertWorkspaceWritable(state, input.workspaceId);
  assertValidMonth(input.month);
  assertPaise(input.limitPaise, "budget limit");
  if (input.limitPaise <= 0) throw new Error("Budget limit must be greater than zero");
  const cat = state.categories.find((c) => c.id === input.categoryId && c.workspaceId === input.workspaceId);
  if (!cat || cat.kind !== "expense" || cat.archivedAt) throw new Error("Budget category must be an active expense category in this workspace");
  const next = clone(state);
  const existing = next.budgets.find(
    (b) => b.workspaceId === input.workspaceId && b.categoryId === input.categoryId && b.month === input.month);
  if (existing) {
    existing.limitPaise = input.limitPaise;
    audit(next, input.workspaceId, input.actorId, "budget.update", "budget", existing.id, `${cat.name} ${input.month}`);
    return { state: next, budget: existing };
  }
  const budget: Budget = { id: uid("bud"), workspaceId: input.workspaceId, categoryId: input.categoryId, month: input.month, limitPaise: input.limitPaise };
  next.budgets.push(budget);
  audit(next, input.workspaceId, input.actorId, "budget.create", "budget", budget.id, `${cat.name} ${input.month}`);
  return { state: next, budget };
}

export function createGoal(
  state: LedgerState,
  input: { workspaceId: string; name: string; targetPaise: Paise; deadline: string | null; actorId: string },
): { state: LedgerState; goal: Goal } {
  assertWorkspaceWritable(state, input.workspaceId);
  assertPaise(input.targetPaise, "goal target");
  if (input.targetPaise <= 0) throw new Error("Goal target must be greater than zero");
  if (!input.name.trim()) throw new Error("Goal name is required");
  if (input.deadline) assertValidDate(input.deadline, "goal deadline");
  const next = clone(state);
  const goal: Goal = { id: uid("goal"), workspaceId: input.workspaceId, name: input.name.trim(), targetPaise: input.targetPaise, deadline: input.deadline, archivedAt: null };
  next.goals.push(goal);
  audit(next, input.workspaceId, input.actorId, "goal.create", "goal", goal.id, goal.name);
  return { state: next, goal };
}

export function addGoalContribution(
  state: LedgerState,
  input: { workspaceId: string; goalId: string; amountPaise: Paise; occurredOn: string; note?: string; actorId: string },
): { state: LedgerState; contribution: GoalContribution } {
  assertWorkspaceWritable(state, input.workspaceId);
  assertPaise(input.amountPaise, "contribution");
  if (input.amountPaise === 0) throw new Error("Contribution cannot be zero");
  assertValidDate(input.occurredOn, "contribution date");
  const goal = state.goals.find((g) => g.id === input.goalId && g.workspaceId === input.workspaceId);
  if (!goal || goal.archivedAt) throw new Error("Goal not found in this workspace");
  // Negative contributions are withdrawals/corrections, but saved can
  // never go below zero.
  const savedSoFar = add(...state.goalContributions
    .filter((c) => c.goalId === goal.id && (!c.workspaceId || c.workspaceId === goal.workspaceId))
    .map((c) => assertPaise(c.amountPaise, "contribution")));
  if (savedSoFar + input.amountPaise < 0) {
    throw new Error(`Withdrawal exceeds amount saved toward this goal (${savedSoFar} paise)`);
  }
  const next = clone(state);
  const contribution: GoalContribution = {
    id: uid("gc"), goalId: input.goalId, workspaceId: input.workspaceId,
    amountPaise: input.amountPaise, occurredOn: input.occurredOn, note: input.note ?? "",
  };
  next.goalContributions.push(contribution);
  audit(next, input.workspaceId, input.actorId, "goal.contribution", "goal", goal.id, `${input.amountPaise} paise`);
  return { state: next, contribution };
}

export function createRecurringItem(
  state: LedgerState,
  input: { workspaceId: string; name: string; kind: RecurringItem["kind"]; amountPaise: Paise;
    categoryId: string | null; accountId: string | null; frequency: RecurringItem["frequency"];
    nextDueOn: string; actorId: string },
): { state: LedgerState; item: RecurringItem } {
  assertWorkspaceWritable(state, input.workspaceId);
  assertRecurringFrequency(input.frequency);
  if (!["bill", "subscription", "income"].includes(input.kind)) throw new Error(`Invalid recurring kind: ${input.kind}`);
  assertPaise(input.amountPaise, "recurring amount");
  if (input.amountPaise <= 0) throw new Error("Recurring amount must be greater than zero");
  if (!input.name.trim()) throw new Error("Recurring item name is required");
  assertValidDate(input.nextDueOn, "next due date");
  if (input.accountId) {
    const acc = state.accounts.find((a) => a.id === input.accountId && a.workspaceId === input.workspaceId);
    if (!acc || acc.archivedAt) throw new Error("Account not found in this workspace");
    assertNotCounterpartyAccount(acc, "used for recurring items");
  }
  if (input.categoryId) {
    const cat = state.categories.find((c) => c.id === input.categoryId && c.workspaceId === input.workspaceId);
    const expected = input.kind === "income" ? "income" : "expense";
    if (!cat || cat.kind !== expected || cat.archivedAt) throw new Error(`Category must be an active ${expected} category in this workspace`);
  }
  const next = clone(state);
  const item: RecurringItem = {
    id: uid("rec"), workspaceId: input.workspaceId, name: input.name.trim(), kind: input.kind,
    amountPaise: input.amountPaise, categoryId: input.categoryId, accountId: input.accountId,
    frequency: input.frequency, nextDueOn: input.nextDueOn, lastPaidOn: null, archivedAt: null,
    anchorDay: Number(input.nextDueOn.slice(8, 10)),
  };
  next.recurring.push(item);
  audit(next, input.workspaceId, input.actorId, "recurring.create", "recurring_item", item.id, item.name);
  return { state: next, item };
}

/**
 * Mark a recurring item paid atomically: ledger posting (idempotent per due
 * date) + schedule advance in one state transition — never one without the
 * other. An exact retry for the same due date is a duplicate, not a repost.
 */
export function markRecurringPaid(
  state: LedgerState,
  input: { workspaceId: string; itemId: string; paidOn: string; actorId: string },
): { state: LedgerState; duplicate: boolean } {
  assertWorkspaceWritable(state, input.workspaceId);
  assertValidDate(input.paidOn, "paid date");
  const item = state.recurring.find((r) => r.id === input.itemId && r.workspaceId === input.workspaceId);
  if (!item || item.archivedAt) throw new Error("Recurring item not found in this workspace");
  if (!item.accountId) throw new Error("Set an account on this item before marking it paid");
  const key = `recurring:${item.id}:${item.nextDueOn}`;
  const type = item.kind === "income" ? "income" : "expense";
  // Recovery: a posting for this due date already exists but the schedule
  // never advanced (interrupted write / legacy state). A retry on a later
  // paidOn date must advance without reposting — routing it through
  // postTransaction would throw a payload-mismatch (occurredOn differs)
  // and leave the item stuck overdue forever.
  const existing = state.transactions.find(
    (t) => t.workspaceId === input.workspaceId && t.idempotencyKey === key);
  if (existing) {
    const entry = state.entries.find((e) => e.transactionId === existing.id);
    const matches = existing.type === type && existing.categoryId === item.categoryId
      && entry?.accountId === item.accountId
      && Math.abs(entry?.amountPaise ?? 0) === item.amountPaise;
    if (!matches) throw new Error("Idempotency key reused with a different payload");
    const recovered = clone(state);
    const r = recovered.recurring.find((x) => x.id === item.id)!;
    r.lastPaidOn = item.lastPaidOn && item.lastPaidOn > existing.occurredOn
      ? item.lastPaidOn : existing.occurredOn;
    r.anchorDay = item.anchorDay ?? Number(item.nextDueOn.slice(8, 10));
    r.nextDueOn = advanceDate(item.nextDueOn, item.frequency, r.anchorDay);
    audit(recovered, input.workspaceId, input.actorId, "recurring.paid.recovered", "recurring_item", item.id, item.name);
    return { state: recovered, duplicate: true };
  }
  const posted = postTransaction(state, {
    workspaceId: input.workspaceId, type, accountId: item.accountId,
    categoryId: item.categoryId, amountPaise: item.amountPaise, occurredOn: input.paidOn,
    description: item.name, actorId: input.actorId, idempotencyKey: key,
  });
  if (posted.duplicate) return { state, duplicate: true }; // unreachable: pre-checked above
  const next = clone(posted.state);
  const r = next.recurring.find((x) => x.id === item.id)!;
  r.lastPaidOn = input.paidOn;
  r.anchorDay = item.anchorDay ?? Number(item.nextDueOn.slice(8, 10));
  r.nextDueOn = advanceDate(item.nextDueOn, item.frequency, r.anchorDay);
  audit(next, input.workspaceId, input.actorId, "recurring.paid", "recurring_item", item.id, item.name);
  return { state: next, duplicate: false };
}

// ---------- CSV import rows (Money Import/Export) ----------
export interface TransactionImportRow {
  date: string; type: "income" | "expense"; description: string;
  category: string; amountPaise: Paise;
}
/**
 * Validate one import row: date,type,description,category,amount_rupees.
 * Amount must be positive — a negative amount is an error, never silently
 * flipped with Math.abs. Extra non-empty columns are rejected so a shifted
 * (unquoted-comma) row cannot import against the wrong fields.
 */
export function parseTransactionImportRow(cells: string[]): TransactionImportRow {
  const trimmed = cells.map((c) => (c ?? "").trim());
  while (trimmed.length && trimmed[trimmed.length - 1] === "") trimmed.pop();
  if (trimmed.length !== 5) {
    throw new Error(`expected 5 columns (date,type,description,category,amount_rupees), got ${trimmed.length}`);
  }
  const [date, rawType, description, category, amount] = trimmed;
  assertValidDate(date, "import date");
  const type = rawType.toLowerCase();
  if (type !== "income" && type !== "expense") throw new Error("type must be income or expense");
  const amountPaise = parseRupees(amount);
  if (amountPaise <= 0) throw new Error("amount must be greater than zero (use type to set direction)");
  return { date, type, description: description || "Imported", category, amountPaise };
}
/**
 * Import idempotency key. Account and category are part of the identity:
 * the same row imported into a different account/category is a different
 * posting, not a payload-mismatch error against the first import.
 * Occurrence 1 keeps the plain key (compatible with earlier imports);
 * identical rows beyond the first carry a `#n` suffix (ORB-010) so a file
 * containing the same row twice imports both, while a re-import of that
 * file still recognises both as duplicates.
 */
export function transactionImportKey(accountId: string, row: TransactionImportRow, occurrence = 1): string {
  if (!Number.isInteger(occurrence) || occurrence < 1) {
    throw new Error(`Invalid import occurrence: ${occurrence}`);
  }
  const base = `import:${accountId}:${row.date}:${row.type}:${row.description}:${row.category.toLowerCase()}:${row.amountPaise}`;
  return occurrence === 1 ? base : `${base}#${occurrence}`;
}

/**
 * Pre-007A import keys (ORB-010): `import:date:type:description:amountPaise`
 * — no account, no category, and the description was the raw cell, so an
 * empty description produced `...::amount` while the posted description
 * fell back to "Imported". Both spellings are candidates, which is
 * inherently ambiguous: a row literally described "Imported" and a row
 * with an empty description share a legacy identity, and a legacy key
 * cannot distinguish account/category. Matching is therefore conservative
 * (a legacy match counts as already imported).
 */
export function legacyTransactionImportKeys(
  row: TransactionImportRow, rawDescription?: string,
): string[] {
  const descriptions = new Set<string>([row.description]);
  if (rawDescription !== undefined) descriptions.add(rawDescription);
  if (row.description === "Imported") descriptions.add("");
  if (rawDescription !== undefined && rawDescription.trim() === "") descriptions.add("Imported");
  return [...descriptions].map(
    (d) => `import:${row.date}:${row.type}:${d}:${row.amountPaise}`);
}

export interface TransactionImportPlanEntry {
  row: TransactionImportRow;
  /** 1-based position of this row among identical rows in the file. */
  occurrence: number;
  duplicate: boolean;
  /** Idempotency key to post with; null when the row is a duplicate. */
  key: string | null;
}

/**
 * Plan a CSV import occurrence-aware (ORB-010). Existing postings are
 * counted per identical-row identity across BOTH key generations: the
 * current account/category key (plain and `#n` occurrence forms) and the
 * legacy pre-007A keys. The first `existingCount` identical rows in the
 * file are duplicates; any beyond that are genuinely new postings (so a
 * file with two identical rows imports both the first time, neither on
 * re-import, and a later file with three imports exactly one more).
 */
export function planTransactionImport(
  existingKeys: Iterable<string>,
  accountId: string,
  rows: (TransactionImportRow & { rawDescription?: string })[],
): TransactionImportPlanEntry[] {
  const existing = [...existingKeys];
  const existingSet = new Set(existing);
  // First pass: union the legacy candidates of every identical row (raw
  // descriptions may differ in whitespace / empty-vs-"Imported" spelling).
  const legacyByBase = new Map<string, Set<string>>();
  for (const row of rows) {
    const base = transactionImportKey(accountId, row);
    const set = legacyByBase.get(base) ?? new Set<string>();
    for (const k of legacyTransactionImportKeys(row, row.rawDescription)) set.add(k);
    legacyByBase.set(base, set);
  }
  const groups = new Map<string, { existingCount: number; seenInFile: number; assigned: number }>();
  return rows.map((row) => {
    const base = transactionImportKey(accountId, row);
    let group = groups.get(base);
    if (!group) {
      const legacy = [...(legacyByBase.get(base) ?? [])];
      const isMatch = (key: string) =>
        key === base || legacy.includes(key)
        || [base, ...legacy].some((b) => {
          if (!key.startsWith(`${b}#`)) return false;
          const n = Number(key.slice(b.length + 1));
          return Number.isInteger(n) && n >= 2;
        });
      group = { existingCount: existing.filter(isMatch).length, seenInFile: 0, assigned: 0 };
      groups.set(base, group);
    }
    group.seenInFile += 1;
    const occurrence = group.seenInFile;
    if (occurrence <= group.existingCount) {
      return { row, occurrence, duplicate: true, key: null };
    }
    // Next occurrence number after everything already posted; bump past
    // any orphaned `#n` key so the assigned key is never already in use.
    let n = group.existingCount + group.assigned + 1;
    while (existingSet.has(transactionImportKey(accountId, row, n))) n += 1;
    group.assigned += 1;
    const key = transactionImportKey(accountId, row, n);
    existingSet.add(key);
    return { row, occurrence, duplicate: false, key };
  });
}

// ---------- Legacy demo debt migration (Decision 05) ----------
export interface LegacyDebtMigrationReport {
  migratedDebtIds: string[];
  alreadyLinkedDebtIds: string[];
  /** Debts left untouched for manual correction, with the reason. */
  manualCorrection: { debtId: string; name: string; reason: string }[];
  /** Deep copy of the pre-migration debt records (backup/export). */
  backup: Debt[];
  netWorthBeforePaise: Paise;
  netWorthAfterPaise: Paise;
}

/**
 * Migrate legacy unlinked debts to linked liability accounts (Decision 05).
 * Idempotent (linked debts are skipped), original debt records are preserved
 * (only accountId is added), and net worth is unchanged: the excluded opening
 * entry (-outstanding) replaces the unlinked-debt subtraction exactly, so
 * nothing is double-counted. Outstanding > principal (capitalized interest)
 * and invalid amounts are reported for manual correction, never guessed.
 */
export function migrateLegacyDebts(
  state: LedgerState,
  input: { workspaceId: string; actorId: string; migratedOn: string },
): { state: LedgerState; report: LegacyDebtMigrationReport } {
  assertWorkspaceWritable(state, input.workspaceId);
  assertValidDate(input.migratedOn, "migration date");
  const backup: Debt[] = JSON.parse(JSON.stringify(
    state.debts.filter((d) => d.workspaceId === input.workspaceId)));
  const report: LegacyDebtMigrationReport = {
    migratedDebtIds: [], alreadyLinkedDebtIds: [], manualCorrection: [],
    backup, netWorthBeforePaise: netWorth(state, input.workspaceId), netWorthAfterPaise: 0,
  };
  const next = clone(state);
  for (const debt of next.debts.filter((d) => d.workspaceId === input.workspaceId && !d.archivedAt)) {
    if (debt.accountId) {
      const linked = next.accounts.find((a) => a.id === debt.accountId);
      if (isCounterpartyAccount(linked)) { report.manualCorrection.push({ debtId: debt.id, name: debt.name, reason: "Linked to a Financial Intelligence counterparty account — manage in the People ledger" }); continue; }
      if (isCounterpartyUnresolved(linked)) { report.manualCorrection.push({ debtId: debt.id, name: debt.name, reason: "Account classification is temporarily unavailable (obligation metadata could not be loaded) — retry before migrating" }); continue; }
      report.alreadyLinkedDebtIds.push(debt.id); continue;
    }
    if (!Number.isSafeInteger(debt.outstandingPaise) || debt.outstandingPaise < 0
        || !Number.isSafeInteger(debt.principalPaise) || debt.principalPaise < 0) {
      report.manualCorrection.push({ debtId: debt.id, name: debt.name, reason: "Invalid principal/outstanding amount" });
      continue;
    }
    if (debt.outstandingPaise > debt.principalPaise) {
      report.manualCorrection.push({ debtId: debt.id, name: debt.name,
        reason: "Outstanding exceeds principal (capitalized interest modelling deferred)" });
      continue;
    }
    const account: FinancialAccount = {
      id: uid("acc"), workspaceId: input.workspaceId, name: `${debt.name} (loan)`,
      type: "loan", kind: "liability", currency: "INR", archivedAt: null,
    };
    next.accounts.push(account);
    debt.accountId = account.id;
    if (debt.outstandingPaise > 0) {
      const txn: Transaction = {
        id: uid("txn"), workspaceId: input.workspaceId, type: "opening", categoryId: null,
        occurredOn: input.migratedOn, description: `Opening loan balance — ${debt.name} (legacy migration)`,
        notes: "Legacy debt migration: excluded opening entry; net worth unchanged.",
        status: "posted", reversalOfId: null, refundOfId: null, transferGroupId: null,
        idempotencyKey: `legacy-debt-migration:${debt.id}`, createdBy: input.actorId,
        createdAt: new Date().toISOString(), debtId: debt.id,
      };
      next.transactions.push(txn);
      next.entries.push({ id: uid("ent"), transactionId: txn.id, accountId: account.id, amountPaise: -debt.outstandingPaise });
    }
    report.migratedDebtIds.push(debt.id);
    audit(next, input.workspaceId, input.actorId, "debt.legacy_migrated", "debt", debt.id, debt.name);
  }
  report.netWorthAfterPaise = netWorth(next, input.workspaceId);
  if (report.netWorthAfterPaise !== report.netWorthBeforePaise) {
    throw new Error("Legacy debt migration would change net worth — aborted");
  }
  return { state: next, report };
}

// ---------- Financial Intelligence demo/domain operations (028E.4) ----------
// Demo borrowing/lending/settlements post through THIS ledger (transactions +
// entries + counterparty liability/receivable accounts), never a parallel
// balance system. Connected mode uses migration-18 RPCs, which post the same
// shapes server-side. Borrowed/lent principal is a transfer, never income or
// expense; only settled interest/fees flow through monthlyFlows.
export interface FIContact { id: string; name: string; phone?: string; archived?: boolean }
export interface FIObligation {
  id: string; contactId: string; direction: "payable" | "receivable";
  principalPaise: Paise; outstandingPaise: Paise; interestPaise: Paise; feePaise: Paise;
  dueOn?: string; classification: string; status: "active" | "settled";
  createdOn: string; note?: string; cashAccountId?: string; balanceAccountId?: string;
  idempotencyKey?: string;
}
export interface FISettlement {
  id: string; obligationId: string; principalPaise: Paise; interestPaise: Paise; feePaise: Paise;
  reversalOfId?: string; occurredOn: string; reversed?: boolean;
  /** FI-09: portion deducted from previously recorded interest/fees (connected parity). */
  interestDeductedPaise?: Paise; feeDeductedPaise?: Paise;
  idempotencyKey: string; cashAccountId?: string; transactionId?: string;
}
export interface FIReserve { id: string; amountPaise: Paise; purpose: string; status: "active" | "released"; obligationId?: string; idempotencyKey?: string }
export interface FICommitment { id: string; label: string; amountPaise: Paise; dueOn: string; coveredPaise: Paise; coveredByReserveId?: string; occurrenceKey?: string; coverageKeys?: string[] }
export interface FIPromise { id: string; obligationId: string; amountPaise: Paise; promisedOn: string; note?: string; idempotencyKey?: string }
export interface FIState {
  contacts: FIContact[]; obligations: FIObligation[]; settlements: FISettlement[];
  reserves: FIReserve[]; commitments: FICommitment[]; promises: FIPromise[];
}
export const emptyFIState = (): FIState => ({ contacts: [], obligations: [], settlements: [], reserves: [], commitments: [], promises: [] });
const cloneFI = (fi: FIState): FIState => JSON.parse(JSON.stringify(fi)) as FIState;

function assertEligibleCashAccount(state: LedgerState, ws: string, accountId: string): FinancialAccount {
  const a = state.accounts.find((x) => x.id === accountId && x.workspaceId === ws);
  if (!a || a.kind !== "asset" || a.archivedAt || isCounterpartyOrUnresolved(a) || !["cash", "bank", "wallet", "savings"].includes(a.type)) {
    throw new Error("Choose an eligible active cash, bank, wallet or savings account in this workspace");
  }
  return a;
}
function fiPost(state: LedgerState, input: {
  workspaceId: string; type: TxnType; occurredOn: string; description: string; notes: string;
  actorId: string; idempotencyKey: string; principalPaise: Paise; interestPaise: Paise; feePaise?: Paise;
  entries: { accountId: string; amountPaise: Paise }[];
}): { state: LedgerState; transaction: Transaction } {
  const fingerprint = payloadFingerprint("fi_post", { ...input, idempotencyKey: undefined });
  const dup = checkIdempotency(state, input.workspaceId, input.idempotencyKey, fingerprint);
  if (dup) return { state, transaction: dup };
  assertWorkspaceWritable(state, input.workspaceId);
  assertValidDate(input.occurredOn);
  const next = clone(state);
  const txn: Transaction = {
    id: uid("txn"), workspaceId: input.workspaceId, type: input.type, categoryId: null,
    occurredOn: input.occurredOn, description: input.description, notes: input.notes,
    status: "posted", reversalOfId: null, refundOfId: null, transferGroupId: null,
    idempotencyKey: input.idempotencyKey, createdBy: input.actorId,
    createdAt: new Date().toISOString(), payloadHash: fingerprint,
    principalPaise: input.principalPaise, interestPaise: input.interestPaise, feePaise: input.feePaise, fiManaged: true,
  };
  next.transactions.push(txn);
  for (const e of input.entries) if (e.amountPaise !== 0) next.entries.push({ id: uid("ent"), transactionId: txn.id, accountId: e.accountId, amountPaise: e.amountPaise });
  recordIdempotency(next, input.workspaceId, input.idempotencyKey, fingerprint, txn.id);
  audit(next, input.workspaceId, input.actorId, `fi.${input.type}`, "transaction", txn.id, input.description);
  return { state: next, transaction: txn };
}

export function fiCreateObligation(ledger: LedgerState, fi: FIState, input: {
  workspaceId: string; contactId: string; direction: "payable" | "receivable";
  principalPaise: Paise; interestPaise?: Paise; feePaise?: Paise; dueOn?: string; note?: string;
  cashAccountId: string; occurredOn: string; actorId: string; idempotencyKey: string;
}): { ledger: LedgerState; fi: FIState; obligation: FIObligation; duplicate: boolean } {
  const prior = fi.obligations.find((o) => o.idempotencyKey === input.idempotencyKey);
  if (prior) {
    if (prior.contactId !== input.contactId || prior.direction !== input.direction || prior.principalPaise !== input.principalPaise || prior.cashAccountId !== input.cashAccountId || prior.interestPaise !== (input.interestPaise ?? 0) || prior.feePaise !== (input.feePaise ?? 0) || (prior.dueOn ?? undefined) !== (input.dueOn ?? undefined) || (prior.note ?? undefined) !== (input.note ?? undefined)) {
      throw new Error("Idempotency key reused with a different payload");
    }
    return { ledger, fi, obligation: prior, duplicate: true };
  }
  const contact = fi.contacts.find((c) => c.id === input.contactId && !c.archived);
  if (!contact) throw new Error("Choose an active contact");
  assertPaise(input.principalPaise, "principal");
  if (input.principalPaise <= 0) throw new Error("Principal must be greater than zero");
  const interest = input.interestPaise ?? 0; const fee = input.feePaise ?? 0;
  assertPaise(interest, "interest"); assertPaise(fee, "fee");
  if (interest < 0 || fee < 0) throw new Error("Interest and fees cannot be negative");
  assertEligibleCashAccount(ledger, input.workspaceId, input.cashAccountId);
  const nextFi = cloneFI(fi);
  const counterparty: FinancialAccount = {
    id: uid("acc"), workspaceId: input.workspaceId,
    name: input.direction === "payable" ? `Money to return — ${contact.name}` : `Money to receive — ${contact.name}`,
    type: input.direction === "payable" ? "loan" : "savings",
    kind: input.direction === "payable" ? "liability" : "asset",
    currency: "INR", archivedAt: null, isCounterparty: true,
  };
  const withAccount: LedgerState = { ...ledger, accounts: [...ledger.accounts, counterparty] };
  const p = input.principalPaise;
  const posted = fiPost(withAccount, {
    workspaceId: input.workspaceId, type: "transfer", occurredOn: input.occurredOn,
    description: input.direction === "payable" ? `Borrowed from ${contact.name}` : `Lent to ${contact.name}`,
    notes: "Financial Intelligence principal — not income, not expense.",
    actorId: input.actorId, idempotencyKey: `fi-obligation:${input.idempotencyKey}`,
    principalPaise: p, interestPaise: 0,
    entries: input.direction === "payable"
      ? [{ accountId: input.cashAccountId, amountPaise: p }, { accountId: counterparty.id, amountPaise: -p }]
      : [{ accountId: input.cashAccountId, amountPaise: -p }, { accountId: counterparty.id, amountPaise: p }],
  });
  const obligation: FIObligation = {
    id: uid("fio"), contactId: input.contactId, direction: input.direction,
    principalPaise: p, outstandingPaise: p, interestPaise: interest, feePaise: fee,
    dueOn: input.dueOn, classification: input.direction === "payable" ? "personal_borrowing" : "personal_lending",
    status: "active", createdOn: input.occurredOn, note: input.note,
    cashAccountId: input.cashAccountId, balanceAccountId: counterparty.id, idempotencyKey: input.idempotencyKey,
  };
  nextFi.obligations.push(obligation);
  return { ledger: posted.state, fi: nextFi, obligation, duplicate: false };
}

export function fiRecordSettlement(ledger: LedgerState, fi: FIState, input: {
  workspaceId: string; obligationId: string; cashAccountId: string;
  principalPaise: Paise; interestPaise: Paise; feePaise: Paise;
  occurredOn: string; actorId: string; idempotencyKey: string;
}): { ledger: LedgerState; fi: FIState; settlement: FISettlement; duplicate: boolean } {
  const prior = fi.settlements.find((s) => s.idempotencyKey === input.idempotencyKey && !s.reversalOfId);
  if (prior) {
    if (prior.obligationId !== input.obligationId || prior.principalPaise !== input.principalPaise || prior.interestPaise !== input.interestPaise || prior.feePaise !== input.feePaise || prior.cashAccountId !== input.cashAccountId) {
      throw new Error("Idempotency key reused with a different payload");
    }
    return { ledger, fi, settlement: prior, duplicate: true };
  }
  const ob = fi.obligations.find((o) => o.id === input.obligationId);
  if (!ob || ob.status !== "active") throw new Error("Obligation is not active");
  if (!ob.balanceAccountId) throw new Error("Obligation has no ledger balance account — reconciliation required");
  for (const [v, label] of [[input.principalPaise, "principal"], [input.interestPaise, "interest"], [input.feePaise, "fee"]] as const) {
    assertPaise(v, label); if (v < 0) throw new Error(`${label} cannot be negative`);
  }
  const total = input.principalPaise + input.interestPaise + input.feePaise;
  if (total <= 0) throw new Error("Enter a settlement amount");
  if (input.principalPaise > ob.outstandingPaise) throw new Error("Principal exceeds outstanding — overpayment blocked");
  // FI-09 / connected parity: interest/fees may arise at settlement beyond
  // previously recorded amounts. Only the deducted portion reduces recorded
  // outstanding interest/fees; reversal restores exactly that portion.
  const interestDeductedPaise = Math.min(input.interestPaise, ob.interestPaise);
  const feeDeductedPaise = Math.min(input.feePaise, ob.feePaise);
  assertEligibleCashAccount(ledger, input.workspaceId, input.cashAccountId);
  const contact = fi.contacts.find((c) => c.id === ob.contactId);
  const payable = ob.direction === "payable";
  const posted = fiPost(ledger, {
    workspaceId: input.workspaceId, type: payable ? "debt_payment" : "transfer", occurredOn: input.occurredOn,
    description: payable ? `Repayment to ${contact?.name ?? "contact"}` : `Collection from ${contact?.name ?? "contact"}`,
    notes: `Principal ${input.principalPaise} paise, interest ${input.interestPaise} paise, fee ${input.feePaise} paise.`,
    actorId: input.actorId, idempotencyKey: `fi-settlement:${input.idempotencyKey}`,
    principalPaise: input.principalPaise, interestPaise: input.interestPaise + input.feePaise, feePaise: input.feePaise,
    entries: payable
      ? [{ accountId: input.cashAccountId, amountPaise: -total }, { accountId: ob.balanceAccountId, amountPaise: input.principalPaise }]
      : [{ accountId: input.cashAccountId, amountPaise: total }, { accountId: ob.balanceAccountId, amountPaise: -input.principalPaise }],
  });
  const nextFi = cloneFI(fi);
  const target = nextFi.obligations.find((o) => o.id === ob.id)!;
  target.outstandingPaise -= input.principalPaise;
  target.interestPaise -= interestDeductedPaise;
  target.feePaise -= feeDeductedPaise;
  if (target.outstandingPaise === 0 && target.interestPaise === 0 && target.feePaise === 0) target.status = "settled";
  const settlement: FISettlement = {
    id: uid("fis"), obligationId: ob.id, principalPaise: input.principalPaise,
    interestPaise: input.interestPaise, feePaise: input.feePaise, occurredOn: input.occurredOn,
    idempotencyKey: input.idempotencyKey, cashAccountId: input.cashAccountId, transactionId: posted.transaction.id,
    interestDeductedPaise, feeDeductedPaise,
  };
  nextFi.settlements.push(settlement);
  return { ledger: posted.state, fi: nextFi, settlement, duplicate: false };
}

export function fiReverseSettlement(ledger: LedgerState, fi: FIState, input: {
  workspaceId: string; settlementId: string; occurredOn: string; actorId: string; idempotencyKey: string;
}): { ledger: LedgerState; fi: FIState; reversal: FISettlement; duplicate: boolean } {
  const prior = fi.settlements.find((s) => s.idempotencyKey === input.idempotencyKey && s.reversalOfId);
  if (prior) {
    if (prior.reversalOfId !== input.settlementId) throw new Error("Idempotency key reused with a different payload");
    return { ledger, fi, reversal: prior, duplicate: true };
  }
  const original = fi.settlements.find((s) => s.id === input.settlementId);
  if (!original) throw new Error("Settlement not found");
  if (original.reversalOfId) throw new Error("A reversal entry cannot be reversed");
  if (original.reversed || fi.settlements.some((s) => s.reversalOfId === original.id)) throw new Error("Settlement is already reversed");
  if (!original.transactionId) throw new Error("Settlement has no ledger transaction — reconciliation required");
  const reversed = reverseTransactionInternal(ledger, {
    workspaceId: input.workspaceId, transactionId: original.transactionId,
    occurredOn: input.occurredOn, reason: "Financial Intelligence settlement reversal",
    actorId: input.actorId, idempotencyKey: `fi-reversal:${input.idempotencyKey}`,
  }, true);
  const nextFi = cloneFI(fi);
  const orig = nextFi.settlements.find((s) => s.id === original.id)!;
  orig.reversed = true;
  const ob = nextFi.obligations.find((o) => o.id === original.obligationId)!;
  ob.outstandingPaise += original.principalPaise;
  ob.interestPaise += original.interestDeductedPaise ?? original.interestPaise;
  ob.feePaise += original.feeDeductedPaise ?? original.feePaise;
  ob.status = "active";
  const reversal: FISettlement = {
    id: uid("fis"), obligationId: original.obligationId, principalPaise: original.principalPaise,
    interestPaise: original.interestPaise, feePaise: original.feePaise, reversalOfId: original.id,
    occurredOn: input.occurredOn, idempotencyKey: input.idempotencyKey,
    cashAccountId: original.cashAccountId, transactionId: reversed.transaction.id,
  };
  nextFi.settlements.push(reversal);
  return { ledger: reversed.state, fi: nextFi, reversal, duplicate: false };
}

/** FI-08: domain guard for account archive/edit/opening-balance adjustment paths. */
export function assertAccountMutable(state: LedgerState, workspaceId: string, accountId: string): FinancialAccount {
  const a = state.accounts.find((x) => x.id === accountId && x.workspaceId === workspaceId);
  if (!a) throw new Error("Account not found in this workspace");
  assertNotCounterpartyAccount(a, "edited, archived or balance-adjusted");
  return a;
}
export function fiCreatePromise(fi: FIState, input: { obligationId: string; amountPaise: Paise; promisedOn: string; note?: string; idempotencyKey: string }): { fi: FIState; promise: FIPromise; duplicate: boolean } {
  const prior = fi.promises.find((x) => x.idempotencyKey === input.idempotencyKey);
  if (prior) {
    if (prior.obligationId !== input.obligationId || prior.amountPaise !== input.amountPaise || prior.promisedOn !== input.promisedOn) throw new Error("Idempotency key reused with a different payload");
    return { fi, promise: prior, duplicate: true };
  }
  const ob = fi.obligations.find((o) => o.id === input.obligationId && o.status === "active");
  if (!ob) throw new Error("Obligation is not active");
  assertPaise(input.amountPaise, "promise amount");
  if (input.amountPaise <= 0) throw new Error("Promise amount must be greater than zero");
  assertValidDate(input.promisedOn, "promise date");
  const next = cloneFI(fi);
  const promise: FIPromise = { id: uid("fip"), obligationId: input.obligationId, amountPaise: input.amountPaise, promisedOn: input.promisedOn, note: input.note, idempotencyKey: input.idempotencyKey };
  next.promises.push(promise);
  return { fi: next, promise, duplicate: false };
}
export function fiCreateReserve(fi: FIState, input: { amountPaise: Paise; purpose: string; obligationId?: string; idempotencyKey: string }): { fi: FIState; reserve: FIReserve; duplicate: boolean } {
  const prior = fi.reserves.find((r) => r.idempotencyKey === input.idempotencyKey);
  if (prior) {
    if (prior.amountPaise !== input.amountPaise || prior.purpose !== input.purpose) throw new Error("Idempotency key reused with a different payload");
    return { fi, reserve: prior, duplicate: true };
  }
  assertPaise(input.amountPaise, "reserve amount");
  if (input.amountPaise <= 0) throw new Error("Reserve amount must be greater than zero");
  const next = cloneFI(fi);
  const reserve: FIReserve = { id: uid("fir"), amountPaise: input.amountPaise, purpose: input.purpose || "emergency", status: "active", obligationId: input.obligationId, idempotencyKey: input.idempotencyKey };
  next.reserves.push(reserve);
  return { fi: next, reserve, duplicate: false };
}
export function fiReleaseReserve(fi: FIState, reserveId: string): FIState {
  const next = cloneFI(fi);
  const r = next.reserves.find((x) => x.id === reserveId);
  if (!r) throw new Error("Reserve not found");
  if (r.status === "released") return fi; // idempotent replay
  r.status = "released";
  return next;
}
export function fiCreateCommitment(fi: FIState, input: { label: string; amountPaise: Paise; dueOn: string; occurrenceKey: string }): { fi: FIState; commitment: FICommitment; duplicate: boolean } {
  const prior = fi.commitments.find((c) => c.occurrenceKey === input.occurrenceKey);
  if (prior) {
    if (prior.label !== input.label.trim() || prior.amountPaise !== input.amountPaise || prior.dueOn !== input.dueOn) throw new Error("Idempotency key reused with a different payload");
    return { fi, commitment: prior, duplicate: true };
  }
  if (!input.label.trim()) throw new Error("Enter a commitment label");
  assertPaise(input.amountPaise, "commitment amount");
  if (input.amountPaise <= 0) throw new Error("Commitment amount must be greater than zero");
  assertValidDate(input.dueOn, "due date");
  const next = cloneFI(fi);
  const commitment: FICommitment = { id: uid("fic"), label: input.label.trim(), amountPaise: input.amountPaise, dueOn: input.dueOn, coveredPaise: 0, occurrenceKey: input.occurrenceKey };
  next.commitments.push(commitment);
  return { fi: next, commitment, duplicate: false };
}
export function fiAllocateCoverage(fi: FIState, input: { commitmentId: string; reserveId: string; amountPaise: Paise; idempotencyKey?: string }): FIState {
  if (input.idempotencyKey && fi.commitments.some((c) => c.coverageKeys?.includes(input.idempotencyKey!))) return fi;
  assertPaise(input.amountPaise, "coverage amount");
  if (input.amountPaise <= 0) throw new Error("Coverage amount must be greater than zero");
  const reserve = fi.reserves.find((r) => r.id === input.reserveId && r.status === "active");
  if (!reserve) throw new Error("Choose an active reserve");
  const commitment = fi.commitments.find((c) => c.id === input.commitmentId);
  if (!commitment) throw new Error("Commitment not found");
  if (input.amountPaise > commitment.amountPaise - commitment.coveredPaise) throw new Error("Coverage exceeds uncovered amount");
  const alreadyFromReserve = fi.commitments.filter((c) => c.coveredByReserveId === reserve.id).reduce((s, c) => s + c.coveredPaise, 0);
  if (alreadyFromReserve + input.amountPaise > reserve.amountPaise) throw new Error("Coverage exceeds reserve amount");
  const next = cloneFI(fi);
  const target = next.commitments.find((c) => c.id === commitment.id)!;
  target.coveredPaise += input.amountPaise;
  target.coveredByReserveId = reserve.id;
  if (input.idempotencyKey) target.coverageKeys = [...(target.coverageKeys ?? []), input.idempotencyKey];
  return next;
}

// ---------- Directive 028E.5B: FI-16 totals + FI-20 pending-submission guard ----------
// One definition of "money to return / receive" shared by the overview KPI and
// every People-ledger contact row: outstanding principal + interest + fees for
// ACTIVE obligations. Payables and receivables are always reported separately,
// never netted against each other.
export interface FIDirectionTotals { principalPaise: Paise; interestPaise: Paise; feePaise: Paise; totalPaise: Paise }
export interface FIContactTotals { payable: FIDirectionTotals; receivable: FIDirectionTotals }
const emptyDirectionTotals = (): FIDirectionTotals => ({ principalPaise: 0, interestPaise: 0, feePaise: 0, totalPaise: 0 });
export function fiObligationTotalPaise(o: Pick<FIObligation, "outstandingPaise" | "interestPaise" | "feePaise">): Paise {
  return o.outstandingPaise + o.interestPaise + o.feePaise;
}
export function fiContactTotals(obligations: readonly FIObligation[], contactId: string): FIContactTotals {
  const totals: FIContactTotals = { payable: emptyDirectionTotals(), receivable: emptyDirectionTotals() };
  for (const o of obligations) {
    if (o.contactId !== contactId || o.status !== "active") continue;
    const d = totals[o.direction];
    d.principalPaise += o.outstandingPaise; d.interestPaise += o.interestPaise; d.feePaise += o.feePaise;
    d.totalPaise += fiObligationTotalPaise(o);
  }
  return totals;
}
export function fiOverviewTotals(obligations: readonly FIObligation[]): { toReturnPaise: Paise; toReceivePaise: Paise } {
  let toReturnPaise = 0, toReceivePaise = 0;
  for (const o of obligations) {
    if (o.status !== "active") continue;
    if (o.direction === "payable") toReturnPaise += fiObligationTotalPaise(o);
    else toReceivePaise += fiObligationTotalPaise(o);
  }
  return { toReturnPaise, toReceivePaise };
}

/** FI-20/FI-22: pending-submission recovery state machine (pure, unit-tested).
 *  One stable idempotency key per logical operation slot, bound to a HASH of
 *  its payload (payload itself is never retained, so guard metadata can be
 *  persisted across reload without storing financial data).
 *  - Ambiguous failure: same payload reuses the key; changed payload blocked.
 *  - Confirmed server success + failed refresh (saved-pending-refresh): the
 *    slot is LOCKED. reset()/clear()/clearAll() REFUSE to remove it (FI-22:
 *    manual reset previously minted a fresh key for the same payload — a
 *    duplicate-write risk). Only successful reconciliation
 *    (reconcile()/resolveAfterRefresh()) releases it, after which a
 *    deliberate identical operation posts with a fresh key.
 *  - Scope binds records to one workspace+user; tokens bind async completion
 *    to the initiating record so stale responses cannot touch newer records.
 *  - FI-23: merge() unions persisted metadata across tabs (saved protection
 *    never downgrades, stale tabs cannot erase newer records). FI-25:
 *    captureSaved()/resolveAfterRefresh(captured) release only the exact
 *    submissions captured when a refresh began. */
export type FiSubmissionBlockCode = "saved_pending_refresh" | "payload_changed";
export class FiSubmissionBlockedError extends Error {
  readonly code: FiSubmissionBlockCode; readonly slot: string;
  constructor(code: FiSubmissionBlockCode, slot: string, message: string) { super(message); this.code = code; this.slot = slot; }
}
interface FiSubmissionRecord { key: string; fingerprint: string; savedPendingRefresh: boolean; token: string; rev: number }
export interface FiSavedSubmissionRef { slot: string; key: string; token: string }
/** 028E.5E.1 Task B: complete identity of an unresolved submission, captured
 *  when the manual-reset action is presented. Reset is bound to this exact
 *  scope+slot+key+token, never to the slot alone. */
export interface FiPendingSubmissionRef { scope: string; slot: string; key: string; token: string }
function fiPayloadFingerprint(payload: unknown): string {
  const text = JSON.stringify(payload) ?? "null";
  let h1 = 5381, h2 = 52711;
  for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); h1 = ((h1 * 33) ^ c) >>> 0; h2 = ((h2 * 31) + c) >>> 0; }
  return `${text.length}:${h1.toString(36)}:${h2.toString(36)}`;
}
export class FiSubmissionGuard {
  private records = new Map<string, FiSubmissionRecord>();
  private tombstones = new Map<string, number>(); // slot -> deletion revision (FI-23)
  private nextToken = 1;
  private revision = 0;
  // FI-24 (028E.5E): tokens are globally unique per guard instance (tab), not
  // a per-tab counter — two tabs can no longer mint the same token for
  // different keys, so a stale completion cannot clear a replacement record.
  readonly instanceId: string;
  constructor(readonly scope: string = "", instanceId?: string) {
    this.instanceId = instanceId ?? `g${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  }
  private identityMatches(r: FiSubmissionRecord, token?: string, key?: string): boolean {
    return (token === undefined || token === r.token) && (key === undefined || key === r.key);
  }
  begin(slot: string, payload: unknown, makeKey: () => string): { key: string; token: string } {
    const fingerprint = fiPayloadFingerprint(payload);
    const existing = this.records.get(slot);
    if (existing) {
      if (existing.savedPendingRefresh) throw new FiSubmissionBlockedError("saved_pending_refresh", slot,
        "Your transaction was saved successfully, but the latest financial information could not be loaded. Refresh to update your balance. Please do not submit the transaction again.");
      if (existing.fingerprint !== fingerprint) throw new FiSubmissionBlockedError("payload_changed", slot,
        "This form changed after a submission whose outcome is not yet confirmed. Retry the original values with the same key, or refresh to reconcile before entering changed values.");
      return { key: existing.key, token: existing.token };
    }
    const key = makeKey(); const token = `${this.instanceId}.${this.nextToken++}`;
    this.records.set(slot, { key, fingerprint, savedPendingRefresh: false, token, rev: ++this.revision }); this.tombstones.delete(slot);
    return { key, token };
  }
  keyFor(slot: string, payload: unknown, makeKey: () => string): string { return this.begin(slot, payload, makeKey).key; }
  /** Confirmed write, refresh failed: lock slot. Stale token = no-op. */
  markSavedPendingRefresh(slot: string, token?: string, key?: string): boolean {
    const r = this.records.get(slot); if (!r || !this.identityMatches(r, token, key)) return false;
    if (!r.savedPendingRefresh) { r.savedPendingRefresh = true; r.rev = ++this.revision; }
    return true;
  }
  isSavedPendingRefresh(slot: string): boolean { return this.records.get(slot)?.savedPendingRefresh ?? false; }
  /** 028E.5E.1 Task A: record a CONFIRMED server success against the
   *  initiating submission's original scope and complete identity,
   *  immediately — before lock release, refresh, or any UI generation check.
   *  A workspace switch / sign-out / unmount during the RPC therefore cannot
   *  drop protection and let a queued equivalent submission execute. If the
   *  record was removed while the RPC was in flight it is recreated as
   *  saved-pending-refresh; a replacement record (different key/token) is
   *  preserved untouched and false is returned. Metadata only. */
  recordConfirmedSave(slot: string, payload: unknown, key: string, token: string): boolean {
    const r = this.records.get(slot);
    if (r) {
      if (!this.identityMatches(r, token, key)) return false; // preserve replacement
      if (!r.savedPendingRefresh) { r.savedPendingRefresh = true; r.rev = ++this.revision; }
      return true;
    }
    this.records.set(slot, { key, fingerprint: fiPayloadFingerprint(payload), savedPendingRefresh: true, token, rev: ++this.revision });
    this.tombstones.delete(slot);
    return true;
  }
  /** 028E.5E.1 Task B: capture the complete identity of the unresolved
   *  record a manual reset would target. Null when absent or confirmed
   *  saved (no reset is ever offered for a confirmed save, FI-22). */
  capturePending(slot: string): FiPendingSubmissionRef | null {
    const r = this.records.get(slot);
    if (!r || r.savedPendingRefresh) return null;
    return { scope: this.scope, slot, key: r.key, token: r.token };
  }
  /** 028E.5E.1 Task B: identity-bound manual reset. Refuses foreign scope,
   *  confirmed saves, and stale actions whose record was cancelled,
   *  reconciled, saved or replaced since capture. Callers re-read shared
   *  storage (merge) before invoking. */
  resetIdentity(ref: FiPendingSubmissionRef): boolean {
    if (ref.scope !== this.scope) return false;
    return this.clear(ref.slot, ref.token, ref.key);
  }
  /** FI-23 (028E.5E): authoritative revalidation immediately before executing
   *  a (possibly queued) submission, after re-reading shared storage inside
   *  the lock. Rejects if the record was confirmed-saved, reconciled/cleared,
   *  cancelled, superseded by a different key/token, or payload-changed —
   *  a queued duplicate must never execute, nor silently become a new
   *  legitimate submission. Genuinely ambiguous (unresolved, same identity)
   *  retries validate ok and reuse the original key. */
  validateBeforeExecute(slot: string, payload: unknown, key: string, token: string): { ok: true } | { ok: false; reason: "saved_pending_refresh" | "reconciled_or_cancelled" | "superseded" | "payload_changed" } {
    const r = this.records.get(slot);
    if (!r) return { ok: false, reason: "reconciled_or_cancelled" };
    if (r.savedPendingRefresh) return { ok: false, reason: "saved_pending_refresh" };
    if (r.key !== key || r.token !== token) return { ok: false, reason: "superseded" };
    if (r.fingerprint !== fiPayloadFingerprint(payload)) return { ok: false, reason: "payload_changed" };
    return { ok: true };
  }
  savedSlots(): string[] { return [...this.records].filter(([, r]) => r.savedPendingRefresh).map(([s]) => s); }
  /** FI-25: identities of saved submissions, captured when a refresh begins.
   *  Only these exact records may be released by that refresh. */
  captureSaved(): FiSavedSubmissionRef[] {
    return [...this.records].filter(([, r]) => r.savedPendingRefresh).map(([slot, r]) => ({ slot, key: r.key, token: r.token }));
  }
  /** ONLY release path for a confirmed saved submission: reconciliation.
   *  Token-bound when a token is supplied (FI-24/FI-25). */
  reconcile(slot: string, token?: string, key?: string): boolean {
    const r = this.records.get(slot); if (!r?.savedPendingRefresh) return false;
    if (!this.identityMatches(r, token, key)) return false;
    this.records.delete(slot); this.tombstones.set(slot, ++this.revision); return true;
  }
  /** FI-25 scoped release: with captured refs, releases only records that
   *  still match slot+key+token — submissions saved after the refresh began,
   *  or replaced since capture, stay protected. Without refs (legacy callers)
   *  releases all currently-saved slots. */
  resolveAfterRefresh(captured?: readonly FiSavedSubmissionRef[]): string[] {
    if (!captured) return this.savedSlots().filter((s) => this.reconcile(s));
    const released: string[] = [];
    for (const ref of captured) {
      const r = this.records.get(ref.slot);
      if (r?.savedPendingRefresh && r.key === ref.key && r.token === ref.token && this.reconcile(ref.slot, ref.token, ref.key)) released.push(ref.slot);
    }
    return released;
  }
  /** Success-path clear. REFUSES confirmed saved records (FI-22) and stale tokens. */
  clear(slot: string, token?: string, key?: string): boolean {
    const r = this.records.get(slot);
    if (!r || r.savedPendingRefresh || !this.identityMatches(r, token, key)) return false;
    this.records.delete(slot); this.tombstones.set(slot, ++this.revision); return true;
  }
  /** Manual reset: only for unresolved/ambiguous records, never confirmed saves. */
  reset(slot: string, token?: string, key?: string): boolean { return this.clear(slot, token, key); }
  /** Clears unresolved records only; confirmed saved protection survives. */
  clearAll(): void { for (const [slot, r] of this.records) if (!r.savedPendingRefresh) { this.records.delete(slot); this.tombstones.set(slot, ++this.revision); } }
  /** Metadata only (slot, key, payload hash, flag, seq/rev) — no payload/financial data. */
  serialize(): string {
    return JSON.stringify({ v: 2, scope: this.scope, revision: this.revision, records: [...this.records].map(([slot, r]) => ({ slot, key: r.key, fingerprint: r.fingerprint, savedPendingRefresh: r.savedPendingRefresh, token: r.token, rev: r.rev })), tombstones: [...this.tombstones].map(([slot, rev]) => ({ slot, rev })) });
  }
  /** FI-23 cross-tab merge: union another tab's persisted metadata into this
   *  guard without ever downgrading protection. A confirmed-saved record
   *  always wins over an unresolved one; otherwise the higher revision wins
   *  (key order breaks ties deterministically so tabs converge). Records only
   *  present locally are preserved — a stale tab merging before it persists
   *  can therefore never erase a newer tab's protected record. Scope mismatch
   *  (different workspace/user) is ignored. Returns records changed. */
  merge(json: string | null | undefined): number {
    let changed = 0;
    try {
      const data = JSON.parse(json ?? "") as { scope?: string; revision?: number; records?: { slot: string; key: string; fingerprint: string; savedPendingRefresh: boolean; token?: string; seq?: number; rev?: number }[] };
      if (data.scope !== this.scope || !Array.isArray(data.records)) return 0;
      const tombs = (data as { tombstones?: { slot: string; rev: number }[] }).tombstones;
      if (Array.isArray(tombs)) for (const t of tombs) {
        if (!t.slot || typeof t.rev !== "number") continue;
        const local = this.records.get(t.slot);
        if (local && t.rev >= local.rev) { this.records.delete(t.slot); changed++; }
        if (t.rev > (this.tombstones.get(t.slot) ?? -1)) this.tombstones.set(t.slot, t.rev);
        if (t.rev > this.revision) this.revision = t.rev;
      }
      for (const inc of data.records) {
        if (!inc.slot || !inc.key || !inc.fingerprint) continue;
        const incoming: FiSubmissionRecord = { key: inc.key, fingerprint: inc.fingerprint, savedPendingRefresh: !!inc.savedPendingRefresh, token: inc.token ?? `${inc.key}:legacy${inc.seq ?? 0}`, rev: inc.rev ?? 0 };
        if ((this.tombstones.get(inc.slot) ?? -1) >= (inc.rev ?? 0)) continue; // deleted newer than this record
        const local = this.records.get(inc.slot);
        if (!local) { this.records.set(inc.slot, incoming); changed++; }
        else if (incoming.savedPendingRefresh && !local.savedPendingRefresh) { this.records.set(inc.slot, incoming); changed++; }
        else if (local.savedPendingRefresh && !incoming.savedPendingRefresh) { /* never downgrade */ }
        else if (incoming.rev > local.rev || (incoming.rev === local.rev && incoming.key > local.key)) { this.records.set(inc.slot, incoming); changed++; }
        const adopted = this.records.get(inc.slot)!; if (adopted.rev > (this.tombstones.get(inc.slot) ?? -1)) this.tombstones.delete(inc.slot);
        if (adopted.rev > this.revision) this.revision = adopted.rev;
      }
      if (typeof data.revision === "number" && data.revision > this.revision) this.revision = data.revision;
    } catch { /* corrupted metadata: keep local protection rather than crash */ }
    return changed;
  }
  static restore(scope: string, json: string | null | undefined): FiSubmissionGuard {
    const g = new FiSubmissionGuard(scope);
    g.merge(json);
    return g;
  }
}


/** FI-23/FI-24 (028E.5E): production submission coordinator used by the Money
 *  component. The RPC is invoked ONLY after acquiring the per-slot lock,
 *  re-reading shared storage (sync) and revalidating the complete submission
 *  identity (scope guard + slot + key + token + payload fingerprint) plus
 *  workspace/user generation (isCurrent). A submission queued behind another
 *  tab therefore cannot execute after that tab confirmed-saved (refresh
 *  failed), reconciled, or superseded it. Without Web Locks, withLock runs
 *  inline: storage revalidation still applies at execution time, but two
 *  tabs can race between validation and RPC — server-side idempotency (where
 *  the RPC accepts a key) remains the authoritative defence; no universal
 *  exactly-once claim is made. */
export type FiGuardedOutcome =
  | { status: "saved" }
  | { status: "saved_pending_refresh" }
  | { status: "blocked"; reason: string }
  | { status: "stale" }
  | { status: "failed"; error: unknown };
export async function fiExecuteGuardedSubmission(args: {
  guard: FiSubmissionGuard; slot: string; payload: unknown; key: string; token: string;
  sync: () => void; persist: () => void;
  withLock: <T>(run: () => Promise<T>) => Promise<T>;
  isCurrent: () => boolean;
  run: (key: string) => Promise<unknown>;
  refresh: () => Promise<void>;
  onRunSuccess?: () => void;
}): Promise<FiGuardedOutcome> {
  return args.withLock(async (): Promise<FiGuardedOutcome> => {
    args.sync(); // re-read shared storage AFTER acquiring the lock
    if (!args.isCurrent()) return { status: "stale" };
    const verdict = args.guard.validateBeforeExecute(args.slot, args.payload, args.key, args.token);
    if (!verdict.ok) { args.persist(); return { status: "blocked", reason: verdict.reason }; }
    try { await args.run(args.key); }
    catch (error) { return { status: "failed", error }; } // ambiguous: record+key preserved for same-key retry
    // 028E.5E.1 Task A: confirmed success is recorded against the original
    // scope+identity IMMEDIATELY, inside the lock and before refresh or any
    // UI generation check. Outcome recording is thereby separated from UI
    // updates: a workspace switch / sign-out / unmount during the RPC can
    // no longer return "stale" without protection and let a queued
    // equivalent submission execute. Only UI effects below are gated on
    // isCurrent(), so a different workspace is never mutated.
    args.sync(); args.guard.recordConfirmedSave(args.slot, args.payload, args.key, args.token); args.persist();
    if (!args.isCurrent()) return { status: "stale" }; // saved + protected; UI untouched
    args.onRunSuccess?.();
    try {
      await args.refresh();
      if (!args.isCurrent()) return { status: "stale" }; // protection remains for reconciliation
      args.sync(); args.guard.reconcile(args.slot, args.token, args.key); args.persist();
      return { status: "saved" };
    } catch {
      if (!args.isCurrent()) return { status: "stale" }; // protection already recorded above
      args.sync(); args.guard.recordConfirmedSave(args.slot, args.payload, args.key, args.token); args.persist();
      return { status: "saved_pending_refresh" };
    }
  });
}


/** FI-28/FI-30: refresh coordination with epoch isolation.
 *  Within one scope (epoch), compatible refresh requests coalesce: while
 *  one refresh runs, further requests queue exactly ONE trailing refresh
 *  (latest task) and all queued callers settle with it, so a refresh
 *  requested after a committed write always executes a read that starts
 *  after that write instead of failing or reusing a stale in-flight read.
 *  invalidate() (workspace/user/session change, sign-out, unmount) starts
 *  a new epoch: it rejects only the obsolete epoch's QUEUED work. The
 *  obsolete epoch's already-running refresh keeps its own lane — its
 *  completion can never reject, clear, resolve or queue work in the new
 *  epoch, and new-epoch requests start immediately without waiting for
 *  it. Callers must still guard state setters by epoch/scope (a running
 *  obsolete task's own side effects are the caller's to suppress).
 *  Refresh never replays a financial mutation: tasks are reads only. */
export class FiRefreshCoordinator {
  private epoch = 0;
  private lanes = new Map<number, {
    running: Promise<void> | null;
    queued: { task: () => Promise<void>; resolve: () => void; reject: (e: unknown) => void }[];
  }>();
  /** Current scope epoch; capture before a refresh and compare before
   *  applying its results or errors to state. */
  get currentEpoch(): number { return this.epoch; }
  private lane(epoch: number) {
    let lane = this.lanes.get(epoch);
    if (!lane) { lane = { running: null, queued: [] }; this.lanes.set(epoch, lane); }
    return lane;
  }
  request(task: () => Promise<void>): Promise<void> {
    const epoch = this.epoch;
    const lane = this.lane(epoch);
    if (!lane.running) return this.start(epoch, lane, task);
    return new Promise<void>((resolve, reject) => { lane.queued.push({ task, resolve, reject }); });
  }
  private start(epoch: number, lane: ReturnType<FiRefreshCoordinator["lane"]>, task: () => Promise<void>): Promise<void> {
    const run = (async () => { await task(); })();
    lane.running = run;
    const settle = () => {
      if (lane.running === run) lane.running = null;
      if (epoch !== this.epoch) {
        // Obsolete lane: touch nothing outside it. Queued obsolete work
        // was already rejected by invalidate(); reject defensively and
        // drop the lane so it cannot affect the current epoch.
        const q = lane.queued; lane.queued = [];
        q.forEach((w) => w.reject(new Error("stale refresh scope")));
        if (this.lanes.get(epoch) === lane) this.lanes.delete(epoch);
        return;
      }
      if (lane.queued.length) {
        const waiters = lane.queued; lane.queued = [];
        const latest = waiters[waiters.length - 1].task;
        this.start(epoch, lane, latest).then(
          () => waiters.forEach((w) => w.resolve()),
          (e) => waiters.forEach((w) => w.reject(e)),
        );
      }
    };
    run.then(settle, settle);
    return run;
  }
  invalidate(): void {
    this.epoch++;
    for (const [epoch, lane] of this.lanes) {
      if (epoch === this.epoch) continue;
      const q = lane.queued; lane.queued = [];
      q.forEach((w) => w.reject(new Error("stale refresh scope")));
      if (!lane.running) this.lanes.delete(epoch);
    }
  }
  get inFlight(): boolean { return this.lanes.get(this.epoch)?.running != null; }
}

export * from "./truebalance/index";
