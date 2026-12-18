import { supabaseBrowserClient } from "@orbis/db";

/**
 * Supabase mode for POS: genuine queries/RPCs matching supabase/migrations.
 * Checkout goes through pos_checkout (DB-side prices, serialized invoice
 * numbers, ledger posting). NOT live-tested here — no project provisioned.
 */
export async function loadBusinessWorkspace(): Promise<{
  workspaceId: string; role: string; timezone: string; archivedAt: string | null;
}> {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data: userData } = await sb.auth.getUser();
  if (!userData.user) throw new Error("Not signed in");
  const { data, error } = await sb.from("workspace_memberships")
    .select("workspace_id, role, workspaces!inner(type,timezone,archived_at)")
    .eq("user_id", userData.user.id);
  if (error) throw error;
  type WsRow = { type: string; timezone: string | null; archived_at: string | null };
  const biz = (data ?? []).find((m: { workspaces: WsRow | WsRow[] }) => {
    const w = Array.isArray(m.workspaces) ? m.workspaces[0] : m.workspaces;
    return w?.type === "business";
  }) as { workspace_id: string; role: string; workspaces: WsRow | WsRow[] } | undefined;
  if (!biz) {
    // First run: create business workspace via RPC (owner becomes member).
    // Stable per-user idempotency key (Decision 06.4/06.5): a retry after a
    // network failure replays the same workspace instead of creating another.
    const storageKey = `orbis-create-business-${userData.user.id}`;
    let key = localStorage.getItem(storageKey);
    if (!key) {
      key = `create-business-${crypto.randomUUID()}`;
      localStorage.setItem(storageKey, key);
    }
    const { data: wsId, error: cErr } = await sb.rpc("create_workspace", {
      p_type: "business", p_name: "My Business", p_idempotency_key: key,
      p_timezone: "Asia/Kolkata",
    });
    if (cErr) throw cErr;
    return { workspaceId: wsId as string, role: "owner", timezone: "Asia/Kolkata", archivedAt: null };
  }
  const w = Array.isArray(biz.workspaces) ? biz.workspaces[0] : biz.workspaces;
  return {
    workspaceId: biz.workspace_id, role: biz.role,
    timezone: w?.timezone ?? "Asia/Kolkata", archivedAt: w?.archived_at ?? null,
  };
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
  const { data, error } = await sb.rpc("post_pos_expense", {
    p_workspace_id: args.workspaceId, p_category_label: args.categoryLabel,
    p_amount_paise: args.amountPaise, p_expense_date: args.expenseDate,
    p_payment_method: args.paymentMethod, p_account_id: args.accountId,
    p_vendor: args.vendor || null, p_notes: args.notes || null, p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error;
  return data as string;
}
/**
 * Full POS reporting dataset (Decision 06.8): order items, payments, ledger
 * transactions/entries and expenses are fetched too, so daily sales by
 * method, refunds, balances and reports reconcile in Supabase mode exactly
 * as in demo mode. RLS scopes every row (cashier: sale/refund ledger only).
 */
export async function fetchPosTables(workspaceId: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const [products, categories, orders, orderItems, payments, invoices, accounts, profile,
    transactions, entries, ledgerCategories, expenses] = await Promise.all([
    sb.from("pos_products").select("*").eq("workspace_id", workspaceId),
    sb.from("pos_categories").select("*").eq("workspace_id", workspaceId),
    sb.from("pos_orders").select("*").eq("workspace_id", workspaceId).order("created_at", { ascending: false }),
    sb.from("pos_order_items").select("*").eq("workspace_id", workspaceId),
    sb.from("pos_payments").select("*").eq("workspace_id", workspaceId),
    sb.from("pos_invoices").select("*").eq("workspace_id", workspaceId),
    sb.from("financial_accounts").select("*").eq("workspace_id", workspaceId),
    sb.from("business_profiles").select("*").eq("workspace_id", workspaceId).maybeSingle(),
    sb.from("transactions").select("*").eq("workspace_id", workspaceId).order("occurred_on", { ascending: false }),
    sb.from("entries").select("*").eq("workspace_id", workspaceId),
    sb.from("categories").select("*").eq("workspace_id", workspaceId),
    sb.from("pos_expenses").select("*").eq("workspace_id", workspaceId),
  ]);
  for (const r of [products, categories, orders, orderItems, payments, invoices, accounts,
    profile, transactions, entries, ledgerCategories, expenses]) if (r.error) throw r.error;
  // Directive 006 tables: tolerate a not-yet-migrated database so previews
  // keep working before 20261218000100 is applied (refund UI then reports
  // the migration requirement instead of breaking the whole app).
  const [refunds, refundItems, creditNotes] = await Promise.all([
    sb.from("pos_refunds").select("*").eq("workspace_id", workspaceId).order("created_at", { ascending: false }),
    sb.from("pos_refund_items").select("*").eq("workspace_id", workspaceId),
    sb.from("credit_notes").select("*").eq("workspace_id", workspaceId).order("issued_at", { ascending: false }),
  ]);
  const refundsAvailable = !refunds.error && !refundItems.error && !creditNotes.error;
  // Directive 007A tables: tolerate pre-migration database similarly.
  const [customers, refundReversals] = await Promise.all([
    sb.from("pos_customers").select("*").eq("workspace_id", workspaceId),
    sb.from("pos_refund_reversals").select("*").eq("workspace_id", workspaceId),
  ]);
  // Directive 007B.1 tables: tolerate pre-migration database similarly.
  const [suppliers, invitations, members] = await Promise.all([
    sb.from("pos_suppliers").select("*").eq("workspace_id", workspaceId),
    sb.from("staff_invitations").select("id,workspace_id,email,role,expires_at,status,created_at")
      .eq("workspace_id", workspaceId),
    sb.from("workspace_memberships").select("user_id,role,created_at")
      .eq("workspace_id", workspaceId),
  ]);
  // Directive 007B.2 Stage A tables: tolerate pre-migration database.
  const [inventoryItems, goodsReceipts, supplierPayments] = await Promise.all([
    sb.from("inventory_items").select("*").eq("workspace_id", workspaceId),
    sb.from("goods_receipts").select("*").eq("workspace_id", workspaceId),
    sb.from("supplier_payments").select("*").eq("workspace_id", workspaceId),
  ]);
  // Directive 007B.2 Stage B + procurement detail tables. RLS is manager+
  // for all of these, so a cashier simply receives zero rows; a pre-Stage-B
  // database errors and is tolerated as empty (Stage B RPCs then report the
  // missing migration instead of breaking checkout).
  const [purchaseOrders, purchaseOrderItems, goodsReceiptItems,
    supplierPaymentAllocations, supplierReturns, stockMovements,
    recipes, recipeLines, stockCounts] = await Promise.all([
    sb.from("purchase_orders").select("*").eq("workspace_id", workspaceId),
    sb.from("purchase_order_items").select("*").eq("workspace_id", workspaceId),
    sb.from("goods_receipt_items").select("*").eq("workspace_id", workspaceId),
    sb.from("supplier_payment_allocations").select("*").eq("workspace_id", workspaceId),
    sb.from("supplier_returns").select("*").eq("workspace_id", workspaceId),
    sb.from("stock_movements").select("*").eq("workspace_id", workspaceId)
      .order("created_at", { ascending: false }).limit(500),
    sb.from("pos_recipes").select("*").eq("workspace_id", workspaceId),
    sb.from("pos_recipe_lines").select("*").eq("workspace_id", workspaceId),
    sb.from("pos_stock_counts").select("*").eq("workspace_id", workspaceId),
  ]);
  return {
    products: products.data ?? [], categories: categories.data ?? [],
    orders: orders.data ?? [], orderItems: orderItems.data ?? [],
    payments: payments.data ?? [], invoices: invoices.data ?? [],
    accounts: accounts.data ?? [], profile: profile.data,
    transactions: transactions.data ?? [], entries: entries.data ?? [],
    ledgerCategories: ledgerCategories.data ?? [], expenses: expenses.data ?? [],
    refunds: refundsAvailable ? (refunds.data ?? []) : [],
    refundItems: refundsAvailable ? (refundItems.data ?? []) : [],
    creditNotes: refundsAvailable ? (creditNotes.data ?? []) : [],
    refundsAvailable,
    customers: customers.error ? [] : (customers.data ?? []),
    refundReversals: refundReversals.error ? [] : (refundReversals.data ?? []),
    suppliers: suppliers.error ? [] : (suppliers.data ?? []),
    inventoryItems: inventoryItems.error ? [] : (inventoryItems.data ?? []),
    goodsReceipts: goodsReceipts.error ? [] : (goodsReceipts.data ?? []),
    supplierPayments: supplierPayments.error ? [] : (supplierPayments.data ?? []),
    purchaseOrders: purchaseOrders.error ? [] : (purchaseOrders.data ?? []),
    purchaseOrderItems: purchaseOrderItems.error ? [] : (purchaseOrderItems.data ?? []),
    goodsReceiptItems: goodsReceiptItems.error ? [] : (goodsReceiptItems.data ?? []),
    supplierPaymentAllocations: supplierPaymentAllocations.error ? []
      : (supplierPaymentAllocations.data ?? []),
    supplierReturns: supplierReturns.error ? [] : (supplierReturns.data ?? []),
    stockMovements: stockMovements.error ? [] : (stockMovements.data ?? []),
    recipes: recipes.error ? [] : (recipes.data ?? []),
    recipeLines: recipeLines.error ? [] : (recipeLines.data ?? []),
    stockCounts: stockCounts.error ? [] : (stockCounts.data ?? []),
    invitations: invitations.error ? [] : (invitations.data ?? []),
    members: members.error ? [] : (members.data ?? []),
  };
}

/** Atomic inventory adjustment RPC (Decision 06.3). */
export async function rpcAdjustInventory(args: {
  workspaceId: string; productId: string; deltaQty?: number; resultingQty?: number;
  reason: string; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("adjust_pos_inventory", {
    p_workspace_id: args.workspaceId, p_product_id: args.productId,
    p_delta_qty: args.deltaQty ?? null, p_resulting_qty: args.resultingQty ?? null,
    p_reason: args.reason, p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error;
  return data;
}

export async function rpcPosRefund(args: {
  orderId: string; reason: string; accountId: string; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_refund_order", {
    p_order_id: args.orderId, p_reason: args.reason,
    p_account_id: args.accountId, p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error;
  return data;
}

/** Product/category/profile writes (policies verified live, acceptance 35/35). */
export async function insertPosProduct(row: Record<string, unknown>) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.from("pos_products").insert(row); if (error) throw error;
}
export async function updatePosProduct(id: string, patch: Record<string, unknown>) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.from("pos_products").update(patch).eq("id", id); if (error) throw error;
}
export async function insertPosCategory(workspaceId: string, name: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.from("pos_categories").insert({ workspace_id: workspaceId, name });
  if (error) throw error;
}
export async function upsertBusinessProfile(row: Record<string, unknown>) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.from("business_profiles").upsert(row, { onConflict: "workspace_id" });
  if (error) throw error;
}
export async function rpcCreateBusinessAccount(args: {
  workspaceId: string; name: string; openingPaise: number; openedOn: string; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.rpc("create_account_with_opening", {
    p_workspace_id: args.workspaceId, p_name: args.name, p_account_type: "bank",
    p_kind: "asset", p_opening_balance_paise: args.openingPaise,
    p_opened_on: args.openedOn, p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error;
}

/** Directive 006 partial refund RPC (amounts derived in DB from snapshots). */
export async function rpcPosRefundPartial(args: {
  orderId: string;
  items: { order_item_id: string; quantity: number; restock_quantity: number; condition: string }[];
  reason: string; accountId: string; settlementMethod: string | null; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_refund_partial", {
    p_order_id: args.orderId, p_items: args.items, p_reason: args.reason,
    p_account_id: args.accountId, p_settlement_method: args.settlementMethod,
    p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error;
  return data as Record<string, unknown>;
}

/** Directive 007A customer + credit-note reversal RPCs. */
export async function insertCustomer(row: Record<string, unknown>) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.from("pos_customers").insert(row); if (error) throw error;
}
export async function rpcAttachCustomer(orderId: string, customerId: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_attach_customer",
    { p_order_id: orderId, p_customer_id: customerId });
  if (error) throw error; return data;
}
export async function rpcDeleteCustomer(customerId: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_delete_customer", { p_customer_id: customerId });
  if (error) throw error; return data;
}
export async function rpcReverseCreditNote(args: {
  refundId: string; mode: string; reason: string; accountId: string | null;
  settlementMethod: string | null; removeRestockedStock: boolean; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_reverse_credit_note", {
    p_refund_id: args.refundId, p_mode: args.mode, p_reason: args.reason,
    p_account_id: args.accountId, p_settlement_method: args.settlementMethod,
    p_remove_restocked_stock: args.removeRestockedStock,
    p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error; return data as Record<string, unknown>;
}

/** Directive 007B.1 suppliers + staff invitations. */
export async function insertSupplier(row: Record<string, unknown>) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.from("pos_suppliers").insert(row); if (error) throw error;
}
export async function updateSupplier(id: string, patch: Record<string, unknown>) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.from("pos_suppliers").update(patch).eq("id", id); if (error) throw error;
}
export async function rpcLinkExpenseSupplier(expenseId: string, supplierId: string | null) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.rpc("link_expense_supplier",
    { p_expense_id: expenseId, p_supplier_id: supplierId });
  if (error) throw error;
}
export async function rpcCreateStaffInvitation(args: {
  workspaceId: string; email: string; role: string; tokenHash: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("create_staff_invitation", {
    p_workspace_id: args.workspaceId, p_email: args.email, p_role: args.role,
    p_token_hash: args.tokenHash, p_expires_in_days: 7 });
  if (error) throw error; return data;
}
export async function rpcAcceptStaffInvitation(tokenHash: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("accept_staff_invitation", { p_token_hash: tokenHash });
  if (error) throw error; return data;
}
export async function rpcCancelStaffInvitation(invitationId: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.rpc("cancel_staff_invitation", { p_invitation_id: invitationId });
  if (error) throw error;
}
export async function rpcChangeStaffRole(workspaceId: string, userId: string, role: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.rpc("change_staff_role",
    { p_workspace_id: workspaceId, p_user_id: userId, p_new_role: role });
  if (error) throw error;
}
export async function rpcRevokeStaffMember(workspaceId: string, userId: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.rpc("revoke_staff_member",
    { p_workspace_id: workspaceId, p_user_id: userId });
  if (error) throw error;
}

// Directive 007B.2 Stage A inventory/procurement RPCs.
export async function insertInventoryItem(row: Record<string, unknown>) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.from("inventory_items").insert(row); if (error) throw error;
}
export async function rpcPostGoodsReceipt(args: Record<string, unknown>) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("post_goods_receipt", args);
  if (error) throw error; return data;
}
export async function rpcPostSupplierPayment(args: Record<string, unknown>) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("post_supplier_payment", args);
  if (error) throw error; return data;
}
export async function rpcSupplierOutstanding(workspaceId: string, supplierId: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("supplier_outstanding_paise",
    { p_workspace_id: workspaceId, p_supplier_id: supplierId });
  if (error) throw error; return Number(data);
}

// Directive 007B.2 Stage B RPCs (migration 20261219000200). All manager+;
// cashier calls are denied in the database, and recipe/consumption rows are
// manager-only under RLS. Migration 14 adds pos_recipe_archive (manager+,
// audited; active recipe of a sellable product cannot be archived).
export async function rpcRecipeCreateDraft(args: {
  workspaceId: string; productId: string; yieldQtyMilli: number;
  lines: { item_id: string; qty_milli: number }[]; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_recipe_create_draft", {
    p_workspace_id: args.workspaceId, p_product_id: args.productId,
    p_yield_qty_milli: args.yieldQtyMilli, p_lines: args.lines,
    p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error; return data as Record<string, unknown>;
}
export async function rpcRecipeActivate(recipeId: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_recipe_activate", { p_recipe_id: recipeId });
  if (error) throw error; return data as Record<string, unknown>;
}
export async function rpcRecipeArchive(recipeId: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_recipe_archive", { p_recipe_id: recipeId });
  if (error) throw error; return data as Record<string, unknown>;
}
export async function rpcWastagePost(args: {
  workspaceId: string; itemId: string; qtyMilli: number; kind: string;
  date: string; reason: string; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_wastage_post", {
    p_workspace_id: args.workspaceId, p_item_id: args.itemId,
    p_qty_milli: args.qtyMilli, p_kind: args.kind, p_date: args.date,
    p_reason: args.reason, p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error; return data as Record<string, unknown>;
}
export async function rpcStockCountStart(args: {
  workspaceId: string; businessDate: string;
  lines: { item_id: string; counted_qty_milli: number }[];
  note: string; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_stock_count_start", {
    p_workspace_id: args.workspaceId, p_business_date: args.businessDate,
    p_lines: args.lines, p_note: args.note, p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error; return data as Record<string, unknown>;
}
export async function rpcStockCountApprove(countId: string, idempotencyKey: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_stock_count_approve",
    { p_count_id: countId, p_idempotency_key: idempotencyKey });
  if (error) throw error; return data as Record<string, unknown>;
}
export async function rpcMigrateProductStock(args: {
  workspaceId: string; date: string; idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_migrate_product_stock", {
    p_workspace_id: args.workspaceId, p_date: args.date,
    p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error; return data as Record<string, unknown>;
}

// ORB-017 procurement UI RPCs (Stage A functions, Stage B return semantics).
export async function rpcCreatePurchaseOrder(args: Record<string, unknown>) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("create_purchase_order", args);
  if (error) throw error; return data as Record<string, unknown>;
}
export async function rpcSetPurchaseOrderStatus(args: {
  workspaceId: string; orderId: string; status: string; reason: string | null;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("set_purchase_order_status", {
    p_workspace_id: args.workspaceId, p_order_id: args.orderId,
    p_status: args.status, p_reason: args.reason,
  });
  if (error) throw error; return data as Record<string, unknown>;
}
export async function rpcPostSupplierReturn(args: {
  workspaceId: string; supplierId: string; receiptId: string | null;
  itemId: string; qtyMilli: number; returnedOn: string; reason: string;
  idempotencyKey: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("post_supplier_return", {
    p_workspace_id: args.workspaceId, p_supplier_id: args.supplierId,
    p_receipt_id: args.receiptId, p_item_id: args.itemId,
    p_qty_milli: args.qtyMilli, p_returned_on: args.returnedOn,
    p_reason: args.reason, p_idempotency_key: args.idempotencyKey,
  });
  if (error) throw error; return data as Record<string, unknown>;
}

// Directive 007B.2 Stage C RPCs (migration 20261219000400).
export async function rpcProfitabilityReport(workspaceId: string, fromDate: string, toDate: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_profitability_report",
    { p_workspace_id: workspaceId, p_from_date: fromDate, p_to_date: toDate });
  if (error) throw error; return data as Record<string, unknown>;
}
export async function rpcSupplierAgeingReport(workspaceId: string, asOf: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("supplier_ageing_report",
    { p_workspace_id: workspaceId, p_as_of: asOf });
  if (error) throw error; return data as Record<string, unknown>;
}
export async function rpcStockCountObserve(countId: string,
  lines: { item_id: string; counted_qty_milli: number }[], observedAt: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_stock_count_observe",
    { p_count_id: countId, p_lines: lines, p_observed_at: observedAt });
  if (error) throw error; return data as Record<string, unknown>;
}
