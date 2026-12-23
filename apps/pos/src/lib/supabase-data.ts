import { supabaseBrowserClient } from "@orbis/db";
import {
  businessDateAt, maskPhone, customerLookupQueryAllowed,
  CASHIER_CUSTOMER_LOOKUP_MAX_RESULTS,
} from "@orbis/business";

/**
 * Supabase mode for POS: genuine queries/RPCs matching supabase/migrations.
 * Checkout goes through pos_checkout (DB-side prices, serialized invoice
 * numbers, ledger posting). NOT live-tested here — no project provisioned.
 */
export interface BusinessMembership {
  workspaceId: string; role: string; timezone: string; archivedAt: string | null;
}

/**
 * Membership-only lookup (ORB-111 revalidation): returns the caller's
 * business workspace + role, or null when they have none (removed,
 * expired session rejected by RLS, or first run). Never creates a
 * workspace, so periodic/focus revalidation cannot provision one as a
 * side effect. The query is RLS-scoped to auth.uid(); the supplied
 * userId only selects among the caller's own memberships.
 */
export async function loadBusinessMembership(
  userId: string,
): Promise<BusinessMembership | null> {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.from("workspace_memberships")
    .select("workspace_id, role, workspaces!inner(type,timezone,archived_at)")
    .eq("user_id", userId);
  if (error) throw error;
  type WsRow = { type: string; timezone: string | null; archived_at: string | null };
  const biz = (data ?? []).find((m: { workspaces: WsRow | WsRow[] }) => {
    const w = Array.isArray(m.workspaces) ? m.workspaces[0] : m.workspaces;
    return w?.type === "business";
  }) as { workspace_id: string; role: string; workspaces: WsRow | WsRow[] } | undefined;
  if (!biz) return null;
  const w = Array.isArray(biz.workspaces) ? biz.workspaces[0] : biz.workspaces;
  return {
    workspaceId: biz.workspace_id, role: biz.role,
    timezone: w?.timezone ?? "Asia/Kolkata", archivedAt: w?.archived_at ?? null,
  };
}

/**
 * Resolve the business workspace. Returns null when the caller has no
 * business membership unless opts.createIfMissing (explicit action).
 * ORB-088: when the caller already holds a server-validated session
 * user (AuthGate getUser / SIGNED_IN), pass its id to avoid a second
 * sequential auth.getUser() network round trip before the membership
 * query. Authorization is unchanged: the membership query and every
 * later query/RPC are RLS-checked against the JWT's auth.uid().
 */
export async function loadBusinessWorkspace(
  knownUserId?: string,
  opts?: { createIfMissing?: boolean },
): Promise<BusinessMembership | null> {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  let userId = knownUserId;
  if (!userId) {
    const { data: userData } = await sb.auth.getUser();
    if (!userData.user) throw new Error("Not signed in");
    userId = userData.user.id;
  }
  const biz = await loadBusinessMembership(userId);
  if (!biz) {
    // Directive 015.1: never auto-create on session load. Removed staff
    // must see access-revoked/no-workspace, not a fresh business they
    // own. Creation happens only on explicit user action.
    if (!opts?.createIfMissing) return null;
    // Explicit first-run creation via RPC (owner becomes member).
    // Stable per-user idempotency key (Decision 06.4/06.5): a retry after a
    // network failure replays the same workspace instead of creating another.
    const storageKey = `orbis-create-business-${userId}`;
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
  return biz;
}


/** True when an RPC error means migration 17 is not applied yet (ORB-107
 *  new client + old DB). Only then may the loader use the documented
 *  fallback; any other error is surfaced, never silently downgraded. */
function isMissingFunction(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null;
  return !!e && (e.code === "PGRST202" || e.code === "42883"
    || /does not exist|not find the function|schema cache/i.test(e.message ?? ""));
}

/**
 * Server business date (ORB-104): pos_current_business_date RPC is the
 * source of truth (workspace timezone + cutoff, server clock). Fallback
 * for a pre-migration-17 database only: compute from the workspace
 * timezone + stored cutoff on the device clock — enforcement is absent
 * on that database and the date can drift at midnight/cutoff.
 */
export async function rpcCurrentBusinessDate(
  workspaceId: string, timezone: string,
): Promise<{ businessDate: string; source: "server" | "fallback" }> {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_current_business_date",
    { p_workspace_id: workspaceId });
  if (!error) {
    if (typeof data === "string" && /^\d{4}-\d{2}-\d{2}$/.test(data)) {
      return { businessDate: data, source: "server" };
    }
    throw new Error("Not a member of this workspace");
  }
  if (!isMissingFunction(error)) throw error;
  const { data: profile } = await sb.from("business_profiles")
    .select("business_day_cutoff").eq("workspace_id", workspaceId).maybeSingle();
  const cutoff = (profile as { business_day_cutoff?: string } | null)
    ?.business_day_cutoff ?? "00:00";
  return { businessDate: businessDateAt(timezone, cutoff), source: "fallback" };
}

/** Owner-only workspace timezone change (ORB-110; DB trigger enforces). */
export async function updateWorkspaceTimezone(workspaceId: string, timezone: string) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { error } = await sb.from("workspaces")
    .update({ timezone }).eq("id", workspaceId);
  if (error) throw error;
}

export interface CustomerLookupResult { id: string; name: string; phone: string }

/**
 * Bounded masked customer lookup (ORB-106). Server RPC enforces the
 * 3-character minimum, 10-row cap and masking. Pre-migration-17 fallback
 * searches name/phone directly and masks client-side (enforcement absent
 * on that database; documented in the 014C.1 compatibility matrix).
 */
export async function rpcCustomerLookup(
  workspaceId: string, query: string,
): Promise<CustomerLookupResult[]> {
  const q = query.trim();
  // ORB-112 request-shape bound (3..64 chars) before any network call.
  // Result bound/masking are server-enforced; this is not rate limiting.
  if (!customerLookupQueryAllowed(q)) return [];
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_customer_lookup",
    { p_workspace_id: workspaceId, p_query: q, p_limit: 10 });
  if (!error) {
    return ((data ?? []) as Record<string, unknown>[])
      .slice(0, CASHIER_CUSTOMER_LOOKUP_MAX_RESULTS).map((r) => ({
        id: r.customer_id as string, name: r.customer_name as string,
        phone: (r.masked_phone as string) ?? "",
      }));
  }
  if (!isMissingFunction(error)) throw error;
  const like = `%${q.replace(/[%_,()]/g, "")}%`;
  const { data: rows, error: qErr } = await sb.from("pos_customers")
    .select("id,name,phone").eq("workspace_id", workspaceId)
    .is("archived_at", null).or(`name.ilike.${like},phone.ilike.${like}`)
    .order("name").limit(10);
  if (qErr) throw qErr;
  return ((rows ?? []) as Record<string, unknown>[])
    .slice(0, CASHIER_CUSTOMER_LOOKUP_MAX_RESULTS).map((r) => ({
      id: r.id as string, name: r.name as string,
      phone: maskPhone((r.phone as string) ?? ""),
    }));
}

/** Create customer via minimising RPC (cashier: name+phone only). */
export async function rpcCreateCustomer(args: {
  workspaceId: string; name: string; phone: string; email: string; role: string;
}) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const { data, error } = await sb.rpc("pos_create_customer", {
    p_workspace_id: args.workspaceId, p_name: args.name, p_phone: args.phone,
    p_email: args.role === "cashier" ? "" : args.email, p_notes: "",
  });
  if (!error) return data;
  if (!isMissingFunction(error)) throw error;
  await insertCustomer({ workspace_id: args.workspaceId, name: args.name,
    phone: args.phone, email: args.role === "cashier" ? "" : args.email });
  return null;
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
 * POS dataset loader, role-scoped (Directive 014C / ORB-085).
 *
 * Manager+ keep the full reporting dataset (Decision 06.8) so daily sales
 * by method, refunds, balances and reports reconcile in Supabase mode
 * exactly as in demo mode.
 *
 * Cashier scope is own-current-business-day only (014C.1): orders come
 * from pos_orders_for_caller (sanitized customer snapshots), products
 * from pos_catalogue (selling fields + stock status, never quantities),
 * accounts from pos_settlement_accounts, and customers are NOT loaded at
 * all (bounded masked lookup on demand via rpcCustomerLookup). Direct
 * pos_products/pos_orders/pos_customers reads are manager+ in the DB.
 * Items/payments/invoices are fetched only for the cashier's order ids.
 * Ledger transactions/entries, expenses, refunds,
 * credit notes, suppliers, inventory/procurement, recipes, stock counts
 * and staff lists are not fetched at all for a cashier — the data never
 * reaches the client, so dashboard aggregates, balances and CSV exports
 * cannot be derived from it. This mirrors (never replaces) the RLS/RPC
 * enforcement owned by the authorization migration.
 */
export interface PosLoaderScope {
  role: string;
  userId: string;
  /** Current business date in the workspace timezone (YYYY-MM-DD). */
  businessDate: string;
}

export async function fetchPosTables(workspaceId: string, scope?: PosLoaderScope) {
  const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
  const cashier = scope?.role === "cashier";
  const skipped = async () => ({ data: [] as never[], error: null });

  // Cashier: own-current-day orders via RPC so child rows
  // (items/payments/invoices) can be scoped to exactly those orders.
  // The RPC sanitizes customer snapshots server-side (ORB-106).
  // ORB-088: this is a promise started together with every independent
  // query below (catalogue/accounts/categories/profile no longer wait
  // for it); only the child-row queries depend on its result.
  const loadCashierOrders = async ():
    Promise<{ data: Record<string, unknown>[]; error: unknown }> => {
    if (!cashier) return { data: [], error: null };
    if (!scope?.userId || !scope?.businessDate) {
      throw new Error("Cashier loader scope requires userId and businessDate");
    }
    const rpc = await sb.rpc("pos_orders_for_caller", { p_workspace_id: workspaceId });
    if (!rpc.error) {
      return { data: (rpc.data ?? []) as Record<string, unknown>[], error: null };
    } else if (isMissingFunction(rpc.error)) {
      // Pre-migration-17 fallback: direct own-day read + client-side
      // snapshot sanitization before anything reaches state/cache.
      const direct = await sb.from("pos_orders").select("*")
        .eq("workspace_id", workspaceId)
        .eq("created_by", scope.userId)
        .eq("business_date", scope.businessDate)
        .order("created_at", { ascending: false });
      if (direct.error) throw direct.error;
      return {
        data: ((direct.data ?? []) as Record<string, unknown>[]).map((o) => ({
          ...o, payload_hash: null, ledger_transaction_id: null,
          customer_snapshot: o.customer_snapshot
            ? { name: (o.customer_snapshot as Record<string, unknown>).name ?? "",
                phone: maskPhone(String(
                  (o.customer_snapshot as Record<string, unknown>).phone ?? "")),
                email: "" }
            : null,
        })),
        error: null,
      };
    } else throw rpc.error;
  };
  // Cashier catalogue (ORB-103) + settlement accounts via RPC; documented
  // pre-migration-17 fallbacks never request stock_quantity.
  const cashierProducts = async () => {
    const rpc = await sb.rpc("pos_catalogue", { p_workspace_id: workspaceId });
    if (!rpc.error) {
      return { data: ((rpc.data ?? []) as Record<string, unknown>[]).map((r) => ({
        id: r.product_id, workspace_id: r.workspace_id, category_id: r.category_id,
        name: r.name, sku: "", price_paise: r.price_paise,
        tax_rate_basis_points: r.tax_rate_basis_points, stock_quantity: null,
        stock_status: r.stock_status, is_available: r.is_available,
        archived_at: null, pricing_mode: r.pricing_mode,
      })), error: null };
    }
    if (!isMissingFunction(rpc.error)) throw rpc.error;
    const direct = await sb.from("pos_products")
      .select("id,workspace_id,category_id,name,price_paise,tax_rate_basis_points,is_available,archived_at,pricing_mode")
      .eq("workspace_id", workspaceId).is("archived_at", null);
    if (direct.error) throw direct.error;
    return { data: ((direct.data ?? []) as Record<string, unknown>[]).map((r) => ({
      ...r, sku: "", stock_quantity: null, stock_status: "untracked",
    })), error: null };
  };
  const cashierAccounts = async () => {
    const rpc = await sb.rpc("pos_settlement_accounts", { p_workspace_id: workspaceId });
    if (!rpc.error) {
      return { data: ((rpc.data ?? []) as Record<string, unknown>[]).map((r) => ({
        id: r.account_id, workspace_id: workspaceId, name: r.account_name,
        account_type: r.account_type, kind: r.kind, archived_at: null,
      })), error: null };
    }
    if (!isMissingFunction(rpc.error)) throw rpc.error;
    return sb.from("financial_accounts")
      .select("id,workspace_id,name,account_type,kind,archived_at")
      .eq("workspace_id", workspaceId).eq("kind", "asset").is("archived_at", null);
  };
  const cashierOrdersPromise = loadCashierOrders();
  const childRows = async (table: string) => {
    if (!cashier) {
      return sb.from(table).select("*").eq("workspace_id", workspaceId);
    }
    const ownOrderIds = (await cashierOrdersPromise).data.map((o) => o.id);
    return ownOrderIds.length
      ? sb.from(table).select("*").eq("workspace_id", workspaceId).in("order_id", ownOrderIds)
      : skipped();
  };

  // ORB-088: one parallel wave. This loader previously awaited six
  // sequential waves (core, refunds, customers, suppliers/staff,
  // inventory, procurement), so data-ready time summed six round-trip
  // latencies and gated the nav. Every query below is independent
  // (cashier child rows wait only on the orders RPC, started above);
  // role scoping is unchanged — cashier entries are skipped locally
  // and never reach the network. Manager+ issue 32 concurrent reads;
  // cashiers issue at most 8 (orders/catalogue/settlement RPCs,
  // categories, profile, and up to 3 child-row reads).
  const [products, categories, orders, orderItems, payments, invoices, accounts, profile,
    transactions, entries, ledgerCategories, expenses,
    refunds, refundItems, creditNotes, customers, refundReversals,
    suppliers, invitations, members,
    inventoryItems, goodsReceipts, supplierPayments,
    purchaseOrders, purchaseOrderItems, goodsReceiptItems,
    supplierPaymentAllocations, supplierReturns, stockMovements,
    recipes, recipeLines, stockCounts] = await Promise.all([
    cashier
      ? cashierProducts()
      : sb.from("pos_products").select("*").eq("workspace_id", workspaceId),
    sb.from("pos_categories").select("*").eq("workspace_id", workspaceId),
    cashier
      ? cashierOrdersPromise
      : sb.from("pos_orders").select("*").eq("workspace_id", workspaceId).order("created_at", { ascending: false }),
    childRows("pos_order_items"),
    childRows("pos_payments"),
    childRows("pos_invoices"),
    cashier
      ? cashierAccounts()
      : sb.from("financial_accounts").select("*").eq("workspace_id", workspaceId),
    sb.from("business_profiles").select("*").eq("workspace_id", workspaceId).maybeSingle(),
    cashier ? skipped()
      : sb.from("transactions").select("*").eq("workspace_id", workspaceId).order("occurred_on", { ascending: false }),
    cashier ? skipped()
      : sb.from("entries").select("*").eq("workspace_id", workspaceId),
    cashier ? skipped()
      : sb.from("categories").select("*").eq("workspace_id", workspaceId),
    cashier ? skipped()
      : sb.from("pos_expenses").select("*").eq("workspace_id", workspaceId),
    // Directive 006 tables (tolerated pre-migration, see below).
    // Cashiers never fetch refunds/credit notes (manager+ surface).
    ...(cashier ? [skipped(), skipped(), skipped()] : [
      sb.from("pos_refunds").select("*").eq("workspace_id", workspaceId).order("created_at", { ascending: false }),
      sb.from("pos_refund_items").select("*").eq("workspace_id", workspaceId),
      sb.from("credit_notes").select("*").eq("workspace_id", workspaceId).order("issued_at", { ascending: false }),
    ]),
    // Directive 007A tables (tolerated pre-migration).
    // Cashiers load no customer rows at all (ORB-106): lookup is on
    // demand, bounded and masked, via rpcCustomerLookup.
    cashier
      ? skipped()
      : sb.from("pos_customers").select("*").eq("workspace_id", workspaceId),
    cashier ? skipped()
      : sb.from("pos_refund_reversals").select("*").eq("workspace_id", workspaceId),
    // Directive 007B.1 tables (tolerated pre-migration).
    // Suppliers and staff lists are manager+ surfaces; cashiers skip them.
    ...(cashier ? [skipped(), skipped(), skipped()] : [
      sb.from("pos_suppliers").select("*").eq("workspace_id", workspaceId),
      sb.from("staff_invitations").select("id,workspace_id,email,role,expires_at,status,created_at")
        .eq("workspace_id", workspaceId),
      sb.from("workspace_memberships").select("user_id,role,created_at")
        .eq("workspace_id", workspaceId),
    ]),
    // Directive 007B.2 Stage A tables (tolerated pre-migration).
    ...(cashier ? [skipped(), skipped(), skipped()] : [
      sb.from("inventory_items").select("*").eq("workspace_id", workspaceId),
      sb.from("goods_receipts").select("*").eq("workspace_id", workspaceId),
      sb.from("supplier_payments").select("*").eq("workspace_id", workspaceId),
    ]),
    // Directive 007B.2 Stage B + procurement detail (tolerated
    // pre-migration as empty; RLS is manager+ for all of these and
    // cashiers do not fetch them at all, 014C).
    ...(cashier
      ? [skipped(), skipped(), skipped(), skipped(), skipped(),
        skipped(), skipped(), skipped(), skipped()]
      : [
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
    ]),
  ]);
  for (const r of [products, categories, orders, orderItems, payments, invoices, accounts,
    profile, transactions, entries, ledgerCategories, expenses]) if (r.error) throw r.error;
  const refundsAvailable = !refunds.error && !refundItems.error && !creditNotes.error;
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
