import { supabaseBrowserClient } from "@orbis/db";
import {
  classifyOptionalTableResult,
  emptyLedger,
  parseSettlementEventRow,
  type LedgerState,
  type OptionalMetadataStatus,
  type TransactionSettlementSplit,
} from "@orbis/personal";

/**
 * Supabase mode data layer. Genuine queries/RPCs matching supabase/migrations.
 * NOT live-tested in this build environment (no Supabase project provisioned) —
 * see docs/PROJECT_STATUS.md audit checklist. Demo mode does not use this file.
 */
/**
 * Directive 016.1 (ORB-088 model, Money): membership lookup is split
 * from the ledger load so the shell/nav can render as soon as session +
 * personal membership are known, instead of gating nav on getUser()
 * twice plus nine table queries. AuthGate already server-validated the
 * user; passing the id avoids a second sequential auth round trip.
 * No membership still throws access-revoked — nothing is auto-created.
 */
export async function loadPersonalWorkspace(userId?: string): Promise<{
  workspaceId: string;
  workspace: { id: string; type: string; name: string; timezone: string | null; archived_at: string | null } | undefined;
}> {
  const sb = supabaseBrowserClient();
  if (!sb) throw new Error("Supabase not configured");
  let uid = userId;
  if (!uid) {
    const { data: userData } = await sb.auth.getUser();
    if (!userData.user) throw new Error("Not signed in");
    uid = userData.user.id;
  }
  const { data: memberships, error: mErr } = await sb
    .from("workspace_memberships")
    .select("workspace_id, role, workspaces!inner(id,type,name,timezone,archived_at)")
    .eq("user_id", uid);
  if (mErr) throw mErr;
  const personal = (memberships ?? []).find((m: { workspaces: { type: string } | { type: string }[] }) => {
    const w = Array.isArray(m.workspaces) ? m.workspaces[0] : m.workspaces;
    return w?.type === "personal";
  }) as { workspace_id: string; workspaces: { id: string; type: string; name: string; timezone: string | null; archived_at: string | null } | { id: string; type: string; name: string; timezone: string | null; archived_at: string | null }[] } | undefined;
  if (!personal) throw new Error("Access revoked or no workspace: this account has no personal workspace. No new workspace has been created for you; contact support/the workspace owner if access was removed.");
  const wsRow = Array.isArray(personal.workspaces) ? personal.workspaces[0] : personal.workspaces;
  return { workspaceId: personal.workspace_id, workspace: wsRow };
}

export async function loadPersonalLedger(
  userId?: string,
  onWorkspace?: (workspaceId: string) => void,
): Promise<{
  workspaceId: string;
  state: LedgerState;
  metadataStatus: {
    settlement_events: OptionalMetadataStatus;
    financial_obligations: OptionalMetadataStatus;
  };
  metadataWarnings: OptionalMetadataStatus[];
}> {
  const sb = supabaseBrowserClient();
  if (!sb) throw new Error("Supabase not configured");
  const { workspaceId, workspace: wsRow } = await loadPersonalWorkspace(userId);
  // Shell-first: membership confirmed, nav may render while tables load.
  onWorkspace?.(workspaceId);
  // FI-68 / FI-70: optional migration-18 queries capture network throws instead
  // of aborting core ledger load, while classifying missing schema, permission
  // denial, network failure and legitimate empty results explicitly.
  const safeOptional = async (query: PromiseLike<{ data: unknown[] | null; error: unknown }>) => {
    try { return await query; }
    catch (error) { return { data: null, error }; }
  };
  const [accounts, categories, transactions, entries, budgets, goals, contributions, recurring, debts, settlements, obligations] = await Promise.all([
    sb.from("financial_accounts").select("*").eq("workspace_id", workspaceId),
    sb.from("categories").select("*").eq("workspace_id", workspaceId),
    sb.from("transactions").select("*").eq("workspace_id", workspaceId).order("occurred_on", { ascending: false }),
    sb.from("entries").select("*, transactions!inner(workspace_id)").eq("transactions.workspace_id", workspaceId),
    sb.from("budgets").select("*").eq("workspace_id", workspaceId),
    sb.from("goals").select("*").eq("workspace_id", workspaceId),
    sb.from("goal_contributions").select("*").eq("workspace_id", workspaceId),
    sb.from("recurring_items").select("*").eq("workspace_id", workspaceId),
    sb.from("debts").select("*").eq("workspace_id", workspaceId),
    // FI-64 / FI-68: presentation-only settlement split by transaction_id.
    safeOptional(sb.from("settlement_events").select("transaction_id,principal_paise,interest_paise,fee_paise,reversal_of_id").eq("workspace_id", workspaceId)),
    // FI-70: authoritative counterparty relationship from migration 18.
    safeOptional(sb.from("financial_obligations").select("balance_account_id,existing_debt_id,direction,status").eq("workspace_id", workspaceId)),
  ]);
  for (const r of [accounts, categories, transactions, entries, budgets, goals, contributions, recurring, debts]) {
    if (r.error) throw r.error;
  }
  const settlementStatus = classifyOptionalTableResult("settlement_events", settlements);
  const obligationStatus = classifyOptionalTableResult("financial_obligations", obligations);
  const metadataWarnings: OptionalMetadataStatus[] = [];
  if (settlementStatus.status !== "ok" && settlementStatus.status !== "empty") metadataWarnings.push(settlementStatus);
  if (obligationStatus.status !== "ok" && obligationStatus.status !== "empty") metadataWarnings.push(obligationStatus);

  // Authoritative counterparty account IDs when financial_obligations loaded cleanly.
  // Obligations linked to an existing_debt_id reuse the user's managed debt liability
  // account (not a People-ledger-only counterparty), so exclude them here.
  const obligationsLoaded = obligationStatus.status === "ok" || obligationStatus.status === "empty";
  const counterpartyAccountIds = new Set<string>();
  if (obligationsLoaded) {
    for (const o of (obligations.data ?? []) as Record<string, unknown>[]) {
      if (typeof o.balance_account_id === "string" && !o.existing_debt_id) {
        counterpartyAccountIds.add(o.balance_account_id);
      }
    }
  }

  const state = emptyLedger();
  state.workspaces = [{
    id: workspaceId, type: "personal", name: wsRow?.name ?? "Personal",
    timezone: wsRow?.timezone ?? "Asia/Kolkata", archivedAt: wsRow?.archived_at ?? null,
  }];
  // FI-81: compute managed legacy debt account IDs before mapping accounts so
  // loan accounts created by debts remain distinguishable from unlinked loan
  // accounts that might be FI payable counterparties during obligation metadata failures.
  const debtAccountIds = new Set<string>();
  for (const d of (debts.data ?? []) as Record<string, unknown>[]) {
    if (typeof d.account_id === "string" && d.account_id) debtAccountIds.add(d.account_id);
  }

  state.accounts = (accounts.data ?? []).map((a: Record<string, unknown>) => {
    const id = a.id as string;
    const accountType = a.account_type as string;
    // Migration 18 creates pure People-ledger counterparties only as
    // 'receivable' (asset) or 'loan' (liability, not linked to debts).
    // Ordinary cash/bank/wallet/savings/credit_card accounts and managed legacy
    // debt accounts keep reliable classification even if financial_obligations fails.
    let isCounterparty: boolean | undefined;
    let counterpartyStatus: "confirmed_counterparty" | "confirmed_ordinary" | "unresolved";
    if (accountType === "receivable") {
      isCounterparty = true;
      counterpartyStatus = "confirmed_counterparty";
    } else if (obligationsLoaded) {
      const confirmedCp = counterpartyAccountIds.has(id);
      isCounterparty = confirmedCp;
      counterpartyStatus = confirmedCp ? "confirmed_counterparty" : "confirmed_ordinary";
    } else if (accountType === "loan" && !debtAccountIds.has(id)) {
      isCounterparty = undefined;
      counterpartyStatus = "unresolved";
    } else {
      isCounterparty = false;
      counterpartyStatus = "confirmed_ordinary";
    }
    return {
      id, workspaceId, name: a.name as string,
      type: accountType as LedgerState["accounts"][0]["type"],
      kind: a.kind as "asset" | "liability", currency: "INR",
      archivedAt: (a.archived_at as string | null) ?? null,
      isCounterparty,
      counterpartyStatus,
      creditLimitPaise: a.credit_limit_paise != null ? Number(a.credit_limit_paise) : undefined,
      dueDay: a.due_day != null ? Number(a.due_day) : undefined,
    };
  });
  state.categories = (categories.data ?? []).map((c: Record<string, unknown>) => ({
    id: c.id as string, workspaceId, name: c.name as string,
    kind: c.kind as "income" | "expense", isSystem: Boolean(c.is_system),
    archivedAt: (c.archived_at as string | null) ?? null,
  }));
  // FI-68: store validated settlement metadata strictly on presentation-only
  // settlementSplit — never overwrite transactions.principal_paise or
  // transactions.interest_paise, and never coerce null/invalid fees to 0.
  const settlementByTxn = new Map<string, TransactionSettlementSplit>();
  let invalidSettlementRows = 0;
  if (settlementStatus.status === "ok") {
    for (const raw of (settlements.data ?? []) as Record<string, unknown>[]) {
      const parsed = parseSettlementEventRow(raw);
      if (!parsed) continue;
      if (parsed.invalidField) invalidSettlementRows += 1;
      settlementByTxn.set(parsed.transactionId, parsed.split);
    }
  }
  if (invalidSettlementRows > 0) {
    metadataWarnings.push({
      table: "settlement_events",
      status: "unknown_error",
      message: `${invalidSettlementRows} settlement event row(s) had missing or invalid numeric split fields; affected fees are shown combined rather than as ₹0.`,
    });
  }
  state.transactions = (transactions.data ?? []).map((t: Record<string, unknown>) => {
    const id = t.id as string;
    const settlementSplit = settlementByTxn.get(id);
    return {
      id, workspaceId, type: t.type as LedgerState["transactions"][0]["type"],
      categoryId: (t.category_id as string | null) ?? null, occurredOn: t.occurred_on as string,
      description: t.description as string, notes: (t.notes as string) ?? "",
      status: t.status as "posted" | "reversed",
      reversalOfId: (t.reversal_of_id as string | null) ?? null,
      refundOfId: (t.related_transaction_id as string | null) ?? null,
      transferGroupId: (t.transfer_group_id as string | null) ?? null,
      idempotencyKey: t.idempotency_key as string, createdBy: t.created_by as string,
      createdAt: t.created_at as string,
      // Debt-payment split: without these, monthlyFlows/categorySpending
      // would report zero EMI interest expense in Supabase mode.
      debtId: (t.debt_id as string | null) ?? null,
      principalPaise: t.principal_paise != null ? Number(t.principal_paise) : undefined,
      interestPaise: t.interest_paise != null ? Number(t.interest_paise) : undefined,
      ...(settlementSplit ? { settlementSplit, fiManaged: true } : {}),
    };
  });
  state.entries = (entries.data ?? []).map((e: Record<string, unknown>) => ({
    id: e.id as string, transactionId: e.transaction_id as string,
    accountId: e.account_id as string, amountPaise: Number(e.amount_paise),
  }));
  state.budgets = (budgets.data ?? []).map((b: Record<string, unknown>) => ({
    id: b.id as string, workspaceId, categoryId: b.category_id as string,
    month: String(b.month).slice(0, 7), limitPaise: Number(b.limit_paise),
  }));
  state.goals = (goals.data ?? []).map((g: Record<string, unknown>) => ({
    id: g.id as string, workspaceId, name: g.name as string,
    targetPaise: Number(g.target_paise), deadline: (g.deadline as string | null) ?? null,
    archivedAt: (g.archived_at as string | null) ?? null,
  }));
  const goalIds = new Set(state.goals.map((g) => g.id));
  state.goalContributions = (contributions.data ?? [])
    .filter((c: Record<string, unknown>) => goalIds.has(c.goal_id as string))
    .map((c: Record<string, unknown>) => ({
      id: c.id as string, goalId: c.goal_id as string, workspaceId,
      amountPaise: Number(c.amount_paise),
      occurredOn: c.occurred_on as string, note: (c.note as string) ?? "",
    }));
  state.recurring = (recurring.data ?? []).map((r: Record<string, unknown>) => ({
    id: r.id as string, workspaceId, name: r.name as string,
    kind: r.kind as "bill" | "subscription" | "income", amountPaise: Number(r.amount_paise),
    categoryId: (r.category_id as string | null) ?? null, accountId: (r.account_id as string | null) ?? null,
    frequency: r.frequency as LedgerState["recurring"][0]["frequency"], nextDueOn: r.next_due_on as string,
    lastPaidOn: (r.last_paid_on as string | null) ?? null, archivedAt: (r.archived_at as string | null) ?? null,
    anchorDay: r.anchor_day != null ? Number(r.anchor_day) : undefined,
  }));
  state.debts = (debts.data ?? []).map((d: Record<string, unknown>) => ({
    accountId: (d.account_id as string | null) ?? null,
    id: d.id as string, workspaceId, name: d.name as string, lender: (d.lender as string) ?? "",
    principalPaise: Number(d.principal_paise), outstandingPaise: Number(d.outstanding_paise),
    interestRateBps: Number(d.interest_rate_bps), emiPaise: Number(d.emi_paise),
    dueDay: Number(d.due_day), archivedAt: (d.archived_at as string | null) ?? null,
  }));
  return {
    workspaceId,
    state,
    metadataStatus: {
      settlement_events: settlementStatus,
      financial_obligations: obligationStatus,
    },
    metadataWarnings,
  };
}

export async function rpcPostTransaction(args: {
  workspaceId: string; type: string; accountId: string; categoryId: string | null;
  amountPaise: number; occurredOn: string; description: string; idempotencyKey: string;
  refundOfId?: string | null;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.rpc("post_transaction", {
    p_workspace_id: args.workspaceId, p_type: args.type, p_account_id: args.accountId,
    p_category_id: args.categoryId, p_amount_paise: args.amountPaise,
    p_occurred_on: args.occurredOn, p_description: args.description,
    p_idempotency_key: args.idempotencyKey, p_related_transaction_id: args.refundOfId ?? null,
  });
  if (error) throw error;
}
export async function rpcPostTransfer(args: {
  workspaceId: string; fromAccountId: string; toAccountId: string; amountPaise: number;
  occurredOn: string; description: string; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.rpc("post_transfer", {
    p_workspace_id: args.workspaceId, p_from_account_id: args.fromAccountId,
    p_to_account_id: args.toAccountId, p_amount_paise: args.amountPaise,
    p_occurred_on: args.occurredOn, p_description: args.description,
    p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error;
}
export async function rpcReverseTransaction(args: { workspaceId: string; transactionId: string; reason: string; idempotencyKey: string }) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  void args.workspaceId;
  const { error } = await sb.rpc("reverse_transaction", {
    p_transaction_id: args.transactionId,
    p_reason: args.reason, p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error;
}
export async function rpcCreateAccount(args: {
  workspaceId: string; name: string; type: string; openingPaise: number; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.rpc("create_account_with_opening", {
    p_workspace_id: args.workspaceId, p_name: args.name, p_account_type: args.type,
    p_kind: args.type === "credit_card" || args.type === "loan" ? "liability" : "asset",
    p_opening_balance_paise: args.type === "credit_card" || args.type === "loan" ? -Math.abs(args.openingPaise) : args.openingPaise, p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error;
}
export async function insertRow(table: string, row: Record<string, unknown>) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.from(table).insert(row);
  if (error) throw error;
}
export async function updateRow(table: string, id: string, patch: Record<string, unknown>) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.from(table).update(patch).eq("id", id);
  if (error) throw error;
}

/** Upsert honoring the budgets unique (workspace_id, category_id, month). */
export async function upsertRow(table: string, row: Record<string, unknown>, onConflict: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.from(table).upsert(row, { onConflict });
  if (error) throw error;
}

/** Atomic recurring mark-paid (posting + schedule advance in one RPC). */
export async function rpcMarkRecurringPaid(args: { itemId: string; paidOn: string }) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.rpc("mark_recurring_paid", {
    p_item_id: args.itemId, p_paid_on: args.paidOn,
  });
  if (error) throw error;
}

export async function rpcCreateDebt(args: {
  workspaceId: string; name: string; lender: string; principalPaise: number;
  outstandingPaise: number; interestRateBps: number; emiPaise: number; dueDay: number;
  idempotencyKey: string; proceedsAccountId?: string | null; proceedsPaise?: number;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.rpc("create_debt_with_liability", {
    p_workspace_id: args.workspaceId, p_name: args.name, p_lender: args.lender,
    p_principal_paise: args.principalPaise, p_outstanding_paise: args.outstandingPaise,
    p_interest_rate_bps: args.interestRateBps, p_emi_paise: args.emiPaise,
    p_due_day: args.dueDay, p_idempotency_key: args.idempotencyKey,
    p_proceeds_account_id: args.proceedsAccountId ?? null,
    p_proceeds_paise: args.proceedsPaise ?? 0,
  });
  if (error) throw error;
}
export async function rpcRecordDebtPayment(args: {
  workspaceId: string; debtId: string; fromAccountId: string; totalPaise: number;
  interestPaise: number; categoryId: string | null; occurredOn: string; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.rpc("record_debt_payment", {
    p_workspace_id: args.workspaceId, p_debt_id: args.debtId,
    p_from_account_id: args.fromAccountId, p_total_paise: args.totalPaise,
    p_interest_paise: args.interestPaise, p_category_id: args.categoryId,
    p_occurred_on: args.occurredOn, p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error;
}
