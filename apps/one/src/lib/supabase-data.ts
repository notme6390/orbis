import { supabaseBrowserClient } from "@orbis/db";
import { classifyOptionalTableResult, type OptionalMetadataStatus } from "@orbis/personal";

/**
 * Supabase mode for One: one shared ORBIS project/Auth pool; owner transfers via
 * post_owner_transfer RPC (atomic, owner-of-both). Consolidated flows via
 * consolidated_external_flows (SECURITY INVOKER → RLS scopes aggregates, so staff
 * can never see personal totals). NOT live-tested here — no project provisioned.
 */
export async function loadMemberships() {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data: userData } = await sb.auth.getUser();
  if (!userData.user) throw new Error("Not signed in");
  const { data, error } = await sb.from("workspace_memberships")
    .select("workspace_id, role, workspaces!inner(id,type,name,timezone,archived_at)")
    .eq("user_id", userData.user.id);
  if (error) throw error;
  type WsRow = { type: string; name: string; timezone: string | null; archived_at: string | null };
  return (data ?? []).map((m: { workspace_id: string; role: string; workspaces: WsRow | WsRow[] }) => {
    const w = Array.isArray(m.workspaces) ? m.workspaces[0] : m.workspaces;
    return {
      workspaceId: m.workspace_id, role: m.role, type: w?.type ?? "", name: w?.name ?? "",
      timezone: w?.timezone ?? "Asia/Kolkata", archivedAt: w?.archived_at ?? null,
    };
  });
}
export async function fetchWorkspaceLedger(
  workspaceId: string,
  opts?: { ledgerRows?: boolean; workspaceType?: string; workspaceRole?: string },
): Promise<{
  accounts: Record<string, unknown>[];
  categories: Record<string, unknown>[];
  transactions: Record<string, unknown>[];
  entries: Record<string, unknown>[];
  obligationsStatus: OptionalMetadataStatus | null;
  counterpartyAccountIds: string[];
  debtAccountIds: string[];
  debts: Record<string, unknown>[];
}> {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  // Directive 014C: cashiers get account names only — no transactions or
  // entries reach the client, so balances/flows cannot be derived.
  // Manager/admin keep operational ledger rows (balances/P&L UI-hidden);
  // the owner keeps everything.
  const ledgerRows = opts?.ledgerRows !== false;
  const skipped = async () => ({ data: [] as never[], error: null });
  const safeOptional = async (query: PromiseLike<{ data: unknown[] | null; error: unknown }>) => {
    try { return await query; }
    catch (error) { return { data: null, error }; }
  };
  // FI-87: owner-only personal FI/debt metadata for account eligibility.
  // Never queried for business workspaces or non-owner/staff roles.
  // Note: FI-88 non-owner 200 [] / pagination completeness expansion is deferred pending PM approval.
  const isPersonalOwner = ledgerRows && opts?.workspaceType === "personal" && opts?.workspaceRole === "owner";
  // Cashier account names via settlement RPC (ORB-103/107); the scoped
  // direct-read policy is the pre-migration-17 fallback.
  const cashierAccounts = async () => {
    const rpc = await sb.rpc("pos_settlement_accounts", { p_workspace_id: workspaceId });
    if (!rpc.error) {
      return { data: ((rpc.data ?? []) as Record<string, unknown>[]).map((r) => ({
        id: r.account_id, workspace_id: workspaceId, name: r.account_name,
        account_type: r.account_type, kind: r.kind, archived_at: null,
      })), error: null };
    }
    return sb.from("financial_accounts")
      .select("id,workspace_id,name,account_type,kind,archived_at")
      .eq("workspace_id", workspaceId).eq("kind", "asset").is("archived_at", null);
  };
  const [accounts, categories, transactions, entries, obligations, debts] = await Promise.all([
    ledgerRows
      ? sb.from("financial_accounts").select("*").eq("workspace_id", workspaceId)
      : cashierAccounts(),
    ledgerRows ? sb.from("categories").select("*").eq("workspace_id", workspaceId) : skipped(),
    ledgerRows
      ? sb.from("transactions").select("*").eq("workspace_id", workspaceId).order("occurred_on", { ascending: false })
      : skipped(),
    ledgerRows
      ? sb.from("entries").select("*, transactions!inner(workspace_id)").eq("transactions.workspace_id", workspaceId)
      : skipped(),
    isPersonalOwner
      ? safeOptional(sb.from("financial_obligations").select("balance_account_id,existing_debt_id,direction,status").eq("workspace_id", workspaceId))
      : skipped(),
    isPersonalOwner
      ? safeOptional(sb.from("debts").select("id,account_id,name,lender,principal_paise,outstanding_paise,interest_rate_bps,emi_paise,due_day,archived_at").eq("workspace_id", workspaceId))
      : skipped(),
  ]);
  for (const r of [accounts, categories, transactions, entries]) if (r.error) throw r.error;
  let obligationsStatus: OptionalMetadataStatus | null = null;
  const counterpartyAccountIds: string[] = [];
  const debtAccountIds: string[] = [];
  let debtRows: Record<string, unknown>[] = [];
  if (isPersonalOwner) {
    const obRes = obligations as { data: unknown[] | null; error: unknown };
    obligationsStatus = classifyOptionalTableResult("financial_obligations", obRes);
    if (obligationsStatus.status === "ok") {
      for (const o of (obRes.data ?? []) as Record<string, unknown>[]) {
        if (typeof o.balance_account_id === "string" && !o.existing_debt_id) {
          counterpartyAccountIds.push(o.balance_account_id);
        }
      }
    }
    const debtRes = debts as { data: unknown[] | null; error: unknown };
    if (!debtRes.error && Array.isArray(debtRes.data)) {
      debtRows = debtRes.data as Record<string, unknown>[];
      for (const d of debtRows) {
        if (typeof d.account_id === "string" && d.account_id && !d.archived_at) {
          debtAccountIds.push(d.account_id);
        }
      }
    } else if (debtRes.error && obligationsStatus.status === "empty") {
      obligationsStatus = classifyOptionalTableResult("financial_obligations", { data: null, error: debtRes.error });
    }
  }
  return {
    accounts: (accounts.data ?? []) as Record<string, unknown>[],
    categories: (categories.data ?? []) as Record<string, unknown>[],
    transactions: (transactions.data ?? []) as Record<string, unknown>[],
    entries: (entries.data ?? []) as Record<string, unknown>[],
    obligationsStatus,
    counterpartyAccountIds,
    debtAccountIds,
    debts: debtRows,
  };
}
export async function fetchOwnerGroups() {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.from("owner_transfer_groups").select("*").order("created_at", { ascending: false });
  if (error) throw error;
  return data ?? [];
}
export async function rpcOwnerTransfer(args: {
  kind: "draw" | "contribution"; businessWorkspaceId: string; personalWorkspaceId: string;
  businessAccountId: string; personalAccountId: string; amountPaise: number;
  occurredOn: string; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const draw = args.kind === "draw";
  const { error } = await sb.rpc("post_owner_transfer", {
    p_kind: args.kind,
    p_source_workspace_id: draw ? args.businessWorkspaceId : args.personalWorkspaceId,
    p_source_account_id: draw ? args.businessAccountId : args.personalAccountId,
    p_destination_workspace_id: draw ? args.personalWorkspaceId : args.businessWorkspaceId,
    p_destination_account_id: draw ? args.personalAccountId : args.businessAccountId,
    p_amount_paise: args.amountPaise, p_occurred_on: args.occurredOn,
    p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error;
}
export async function rpcReverseOwnerTransfer(groupId: string, reason: string, idempotencyKey: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.rpc("reverse_owner_transfer", {
    p_group_id: groupId, p_reason: reason, p_idempotency_key: idempotencyKey,
  });
  if (error) throw error;
}

// Directive 007B.2 Stage C / 014C: management P&L (owner-only RPC).
export async function rpcManagementPnl(workspaceId: string, fromDate: string, toDate: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("management_pnl_report",
    { p_workspace_id: workspaceId, p_from_date: fromDate, p_to_date: toDate });
  if (error) throw error; return data as Record<string, unknown>;
}
