import { supabaseBrowserClient } from "@orbis/db";

/**
 * Supabase mode for POS: genuine queries/RPCs matching supabase/migrations.
 * Checkout goes through pos_checkout (DB-side prices, serialized invoice
 * numbers, ledger posting). NOT live-tested here — no project provisioned.
 */
export async function loadBusinessWorkspace(): Promise<{ workspaceId: string; role: string }> {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data: userData } = await sb.auth.getUser();
  if (!userData.user) throw new Error("Not signed in");
  const { data, error } = await sb.from("workspace_memberships")
    .select("workspace_id, role, workspaces!inner(type)")
    .eq("user_id", userData.user.id);
  if (error) throw error;
  const biz = (data ?? []).find((m: { workspaces: { type: string } | { type: string }[] }) => {
    const w = Array.isArray(m.workspaces) ? m.workspaces[0] : m.workspaces;
    return w?.type === "business";
  }) as { workspace_id: string; role: string } | undefined;
  if (!biz) {
    // First run: create business workspace via RPC (owner becomes member).
    const { data: wsId, error: cErr } = await sb.rpc("create_workspace", { p_type: "business", p_name: "My Business" });
    if (cErr) throw cErr;
    return { workspaceId: wsId as string, role: "owner" };
  }
  return { workspaceId: biz.workspace_id, role: biz.role };
}

export async function rpcCheckout(args: {
  workspaceId: string; items: { product_id: string; quantity: number }[];
  discountPaise: number; orderType: string; paymentMethod: string;
  tenderedPaise: number | null; settlementAccountId: string; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_checkout", {
    p_workspace_id: args.workspaceId, p_items: args.items,
    p_discount_paise: args.discountPaise, p_order_type: args.orderType,
    p_payment_method: args.paymentMethod, p_tendered_paise: args.tenderedPaise,
    p_settlement_account_id: args.settlementAccountId, p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error;
  return data;
}
export async function rpcPosExpense(args: {
  workspaceId: string; categoryLabel: string; amountPaise: number; expenseDate: string;
  paymentMethod: string; accountId: string; vendor: string; notes: string; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.rpc("post_pos_expense", {
    p_workspace_id: args.workspaceId, p_category_label: args.categoryLabel,
    p_amount_paise: args.amountPaise, p_expense_date: args.expenseDate,
    p_payment_method: args.paymentMethod, p_account_id: args.accountId,
    p_vendor: args.vendor || null, p_notes: args.notes || null, p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error;
}
export async function fetchPosTables(workspaceId: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const [products, categories, orders, invoices, accounts, profile] = await Promise.all([
    sb.from("pos_products").select("*").eq("workspace_id", workspaceId),
    sb.from("pos_categories").select("*").eq("workspace_id", workspaceId),
    sb.from("pos_orders").select("*").eq("workspace_id", workspaceId).order("created_at", { ascending: false }),
    sb.from("pos_invoices").select("*").eq("workspace_id", workspaceId),
    sb.from("financial_accounts").select("*").eq("workspace_id", workspaceId),
    sb.from("business_profiles").select("*").eq("workspace_id", workspaceId).maybeSingle(),
  ]);
  for (const r of [products, categories, orders, invoices, accounts, profile]) if (r.error) throw r.error;
  return { products: products.data ?? [], categories: categories.data ?? [], orders: orders.data ?? [], invoices: invoices.data ?? [], accounts: accounts.data ?? [], profile: profile.data };
}
