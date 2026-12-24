"use client";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { formatINR, parseRupees, toCsv } from "@orbis/money";
import {
  computeCheckout, checkout, refundPartial, computePartialRefund, remainingRefundable,
  dailySales, posSalesReport, posTaxSummary, refundReportEntries, adjustInventory,
  priorRefundsFor, reverseCreditNote, createCustomer, customerHistory,
  deleteCustomer, exportCustomersCsv, invoicePdf, creditNotePdf,
  createSupplier, updateSupplier, setSupplierArchived, searchSuppliers,
  exportSuppliersCsv, supplierHistory, canInvite, createStaffInvitation,
  acceptStaffInvitation, cancelStaffInvitation, changeStaffRole,
  revokeStaffMember, hashInvitationToken,
  createInventoryItem, postGoodsReceipt, postSupplierPayment,
  inventoryValuation, lowStockReport, supplierOutstandingPaise, supplierAgeing,
  createRecipeDraft, activateRecipe, archiveRecipe,
  theoreticalRecipeCost, estimatedRecipeMargin,
  postWastage, wastageReport, startStockCount, approveStockCount,
  migrateProductStockToInventory, createPurchaseOrder, setPurchaseOrderStatus,
  postSupplierReturn, WASTAGE_KINDS, profitabilityReport, profitabilityCsv,
  inventoryAnalytics, supplierAgeingCsv, periodRange, recordStockCountObservation,
  type BaseUnit, type InventoryKind, type CostingMode, type WastageKind,
  type Recipe, type StockMovementType, type PurchaseOrderStatus,
  canAdministerProducts, canChangeBusinessDaySettings, canExportCsv,
  canViewBusinessBalances, canViewManagementPnl,
  cashierOwnSalesToday, customerLookupForRole, scopeOrdersForRole,
  stockLabelForRole, stockStatus, stockStatusLabel, businessDateAt,
  lastBusinessDatesEnding, pruneHeldOrders, sanitizeCustomerSnapshot,
  visibleHeldOrders, CASHIER_CUSTOMER_LOOKUP_MIN_QUERY,
  posViewIdsForRole, posSessionScopeAction, isSessionExpiredError,
  shouldRefreshPosOnViewEntry, workspaceAccessState, NO_WORKSPACE_MESSAGE,
  type PosSessionScope,
  type CartLine, type HeldOrder, type PosInvoice, type PosOrder, type CreditNote,
  type RefundCondition, type RefundSelection, type Role, type CreditNoteReversalMode, type PricingMode,
} from "@orbis/business";
import {
  accountBalance, postTransaction, uid, monthlyFlows, emptyLedger,
  type LedgerState,
} from "@orbis/personal";
import { Card, Stat, EmptyState, BarChart, Skeleton, NoticeBanner } from "@orbis/ui";
import { LayoutDashboard, ShoppingCart, ReceiptText, Package, Users, Truck, Boxes, Wallet, BarChart3, Settings as SettingsIcon } from "lucide-react";
import { Shell, AuthGate, useLocalState, useFormIdempotencyKey, usePromptIdempotencyKeys, download, signOut, SUPABASE_MODE } from "@/lib/shell";
import { demoSeed, BIZ_WS, type PosAppState } from "@/lib/seed";
import * as db from "@/lib/supabase-data";

const VIEWS = [
  { id: "dashboard", label: "Dashboard" }, { id: "checkout", label: "Checkout" },
  { id: "orders", label: "Orders & Invoices", mobileLabel: "Orders" }, { id: "products", label: "Products" },
  { id: "customers", label: "Customers" }, { id: "suppliers", label: "Suppliers" }, { id: "inventory", label: "Inventory" }, { id: "expenses", label: "Expenses" }, { id: "reports", label: "Reports" },
  { id: "settings", label: "Settings & Staff" },
];

const VIEW_ICONS: Record<string, React.ReactNode> = {
  dashboard: <LayoutDashboard size={18} />, checkout: <ShoppingCart size={18} />,
  orders: <ReceiptText size={18} />, products: <Package size={18} />, customers: <Users size={18} />,
  suppliers: <Truck size={18} />, inventory: <Boxes size={18} />, expenses: <Wallet size={18} />,
  reports: <BarChart3 size={18} />, settings: <SettingsIcon size={18} />,
};
const VIEW_META: Record<string, { title: string; hint: string }> = {
  dashboard: { title: "Business at a glance", hint: "Today's recorded sales, refunds, tax and stock alerts." },
  checkout: { title: "Checkout", hint: "Tap products, confirm totals, record payment — never processed by Orbis." },
  orders: { title: "Orders & invoices", hint: "Immutable invoices; refunds and credit notes preserve history." },
  products: { title: "Products", hint: "Prices, tax modes and stock for the counter catalogue." },
  customers: { title: "Customers", hint: "Optional customer records attached to invoices." },
  suppliers: { title: "Suppliers & procurement", hint: "Purchase orders, receipts, payments, returns and ageing." },
  inventory: { title: "Inventory", hint: "Weighted-average costing, recipes, wastage and stock counts." },
  expenses: { title: "Expenses", hint: "Business outflows recorded against ledger accounts." },
  reports: { title: "Reports", hint: "Profitability with incomplete-cost and N/A semantics preserved." },
  settings: { title: "Settings & staff", hint: "Business profile, roles and permission-aware access." },
};

function downloadPdf(filename: string, bytes: Uint8Array) {
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a"); a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}
export default function App() {
  return <AuthGate appName="Orbis POS">{(user) => <PosApp user={user} />}</AuthGate>;
}

function safePosRole(role: string): Role {
  return (["owner", "admin", "manager", "cashier"] as const)
    .includes(role as Role) ? role as Role : "cashier";
}

function PosApp({ user }: { user: { id: string; email: string } }) {
  const [view, setView] = useState("checkout");
  const [local, setLocal, hydrated] = useLocalState<PosAppState>("orbis-pos-demo-v1", demoSeed);
  const [remote, setRemote] = useState<PosAppState | null>(null);
  const [workspaceId, setWorkspaceId] = useState(BIZ_WS);
  const [error, setError] = useState(""); const [notice, setNotice] = useState("");
  const [noWorkspace, setNoWorkspace] = useState(false);
  const state = SUPABASE_MODE ? remote : local;
  // Directive 014C: track the loaded (user, workspace, role) scope so a
  // role/workspace/user change clears the previous scope's data before
  // refetching — stale broader data is never rendered under a narrower role.
  const loadedScopeRef = useRef<string | null>(null);
  // ORB-104: server business date is the single "today" for dashboard,
  // totals, history, invoice/payment/customer surfaces and reprints.
  const [serverBusinessDate, setServerBusinessDate] = useState<string | null>(null);
  const businessDateRef = useRef<string | null>(null);
  const workspaceRef = useRef<{ id: string; timezone: string } | null>(null);
  // Held orders are client-local. Connected mode keeps them in memory
  // (never persisted with customer data); demo mode uses local state.
  const [held, setHeld] = useState<HeldOrder[]>([]);
  const heldScopeRef = useRef<{ workspaceId: string; role: Role; actorId: string;
    businessDate: string } | null>(null);
  const [, setDayTick] = useState(0);
  // ORB-088 shell-first: once session + membership (role) are known the
  // permission-filtered shell/nav renders; view data loads behind a
  // per-view skeleton instead of gating nav on every table query.
  // Keyed by user id so a previous account's role can never render for
  // a new account (multi-tab account switch, ORB-111).
  const [shellScope, setShellScope] = useState<PosSessionScope | null>(null);
  const shellScopeRef = useRef<PosSessionScope | null>(null);
  const reloadInFlightRef = useRef<Promise<void> | null>(null);
  const reloadQueuedRef = useRef(false);
  const lastLoadedAtRef = useRef<number | null>(null);
  const revalidatingRef = useRef(false);
  const clearSessionScope = () => {
    setRemote(null); setShellScope(null); shellScopeRef.current = null;
    setHeld([]); heldScopeRef.current = null;
    loadedScopeRef.current = null; lastLoadedAtRef.current = null;
  };

  const reloadOnce = async (createIfMissing = false) => {
    if (!SUPABASE_MODE) return;
    try {
      // AuthGate already server-validated this user; passing the id
      // avoids a second sequential auth.getUser() round trip (ORB-088).
      const membership = await db.loadBusinessWorkspace(user.id,
        { createIfMissing });
      if (workspaceAccessState(membership !== null) === "no-workspace") {
        // Removed staff / never provisioned: clear any previous scope
        // and show access-revoked. No workspace is auto-created.
        clearSessionScope(); setNoWorkspace(true); setError("");
        return;
      }
      setNoWorkspace(false);
      const { workspaceId: wsId, role, timezone, archivedAt } = membership!;
      // Preserve the real membership role (Decision 04): admin/manager must
      // never be presented as owner.
      const safeRole: Role = safePosRole(role);
      const nextScope = `${user.id}:${wsId}:${safeRole}`;
      if (loadedScopeRef.current !== null && loadedScopeRef.current !== nextScope) {
        setRemote(null); setError(""); setNotice("");
      }
      loadedScopeRef.current = nextScope;
      // Session + membership known: shell/nav may render now (ORB-088),
      // filtered to this role, while data loads behind the skeleton.
      const nextShellScope = { userId: user.id, workspaceId: wsId, role: safeRole };
      shellScopeRef.current = nextShellScope;
      setShellScope(nextShellScope);
      setWorkspaceId(wsId);
      workspaceRef.current = { id: wsId, timezone };
      // ORB-104: ask the server for the current business date (timezone +
      // cutoff) before loading, so every surface agrees at midnight/cutoff.
      const { businessDate: serverDate } =
        await db.rpcCurrentBusinessDate(wsId, timezone);
      const prevHeldScope = heldScopeRef.current;
      const nextHeldScope = { workspaceId: wsId, role: safeRole,
        actorId: user.id, businessDate: serverDate };
      setHeld((h) => pruneHeldOrders(h, prevHeldScope, nextHeldScope));
      heldScopeRef.current = nextHeldScope;
      if (businessDateRef.current !== null
          && businessDateRef.current !== serverDate) {
        setNotice(`Business day rolled over to ${serverDate}; data refreshed.`);
      }
      businessDateRef.current = serverDate;
      setServerBusinessDate(serverDate);
      const t = await db.fetchPosTables(wsId, {
        role: safeRole, userId: user.id, businessDate: serverDate,
      });
      const base = demoSeed();
      const pos = {
        ...base.pos,
        profile: t.profile ? {
          workspaceId: wsId, name: (t.profile as Record<string, unknown>).display_name as string ?? "My Business",
          address: ((t.profile as Record<string, unknown>).address as string) ?? "",
          phone: ((t.profile as Record<string, unknown>).phone as string) ?? "",
          email: ((t.profile as Record<string, unknown>).email as string) ?? "",
          taxId: ((t.profile as Record<string, unknown>).tax_identifier as string) ?? "",
          currency: "INR" as const, timezone,
          receiptFooter: ((t.profile as Record<string, unknown>).receipt_footer as string) ?? "Thank you",
          invoicePrefix: "INV-", defaultTaxBps: 500,
          defaultPricingMode: ((t.profile as Record<string, unknown>).default_pricing_mode as PricingMode) ?? "tax_exclusive",
          businessDayCutoff: String((t.profile as Record<string, unknown>).business_day_cutoff ?? "00:00").slice(0, 5),
        } : { ...base.pos.profile, workspaceId: wsId, name: "My Business", timezone },
        categories: (t.categories as Record<string, unknown>[]).map((c) => ({ id: c.id as string, workspaceId: wsId, name: c.name as string, archivedAt: (c.archived_at as string | null) ?? null })),
        products: (t.products as Record<string, unknown>[]).map((p) => ({
          id: p.id as string, workspaceId: wsId, categoryId: (p.category_id as string | null) ?? null,
          name: p.name as string, sku: (p.sku as string) ?? "", pricePaise: Number(p.price_paise),
          taxBps: Number(p.tax_rate_basis_points ?? 500),
          stockQty: p.stock_quantity === null || p.stock_quantity === undefined ? null : Number(p.stock_quantity),
          isAvailable: Boolean(p.is_available), archivedAt: (p.archived_at as string | null) ?? null,
          pricingMode: (p.pricing_mode as PricingMode | null) ?? undefined,
          costingMode: (p.costing_mode as CostingMode | null) ?? undefined,
          inventoryItemId: (p.inventory_item_id as string | null) ?? null,
          stockMigratedAt: (p.stock_migrated_at as string | null) ?? null,
          stockStatus: (p.stock_status as PosAppState["pos"]["products"][0]["stockStatus"]) ?? undefined,
        })),
        orders: (t.orders as Record<string, unknown>[]).map((o) => ({
          id: o.id as string, workspaceId: wsId, status: (o.status === "refunded" || o.status === "partially_refunded" ? o.status : "completed") as "completed" | "partially_refunded" | "refunded",
          orderType: o.order_type as "dine_in" | "takeaway",
          items: (t.orderItems as Record<string, unknown>[])
            .filter((i) => i.order_id === o.id)
            .map((i) => ({
              id: i.id as string,
              productId: i.product_id as string, productName: i.product_name as string,
              unitPricePaise: Number(i.unit_price_paise), quantity: Number(i.quantity),
              lineSubtotalPaise: Number(i.line_subtotal_paise),
              discountAllocatedPaise: Number(i.discount_allocated_paise),
              taxBps: Number(i.tax_rate_basis_points), taxPaise: Number(i.tax_paise),
              lineTotalPaise: Number(i.line_total_paise),
              pricingMode: (i.pricing_mode as PricingMode | null) ?? undefined,
              taxablePaise: i.taxable_paise === null || i.taxable_paise === undefined ? undefined : Number(i.taxable_paise),
            })),
          subtotalPaise: Number(o.subtotal_paise), discountPaise: Number(o.discount_paise),
          taxablePaise: Number(o.taxable_paise), taxPaise: Number(o.tax_paise), totalPaise: Number(o.total_paise),
          idempotencyKey: o.idempotency_key as string, createdBy: o.created_by as string,
          businessDate: o.business_date as string, createdAt: o.created_at as string,
          refundReason: (o.refund_reason as string | null) ?? null,
          refundBusinessDate: (o.refund_business_date as string | null) ?? null,
          refundedPaise: Number(o.refunded_paise ?? 0),
          payloadHash: (o.payload_hash as string | null) ?? undefined,
          customerId: (o.customer_id as string | null) ?? null,
          // Defense in depth (ORB-106): cashier state never holds a full
          // snapshot, even if a fallback path returned one.
          customerSnapshot: sanitizeCustomerSnapshot(
            (o.customer_snapshot as { name: string; phone: string; email: string } | null) ?? null,
            safeRole),
        })),
        invoices: (t.invoices as Record<string, unknown>[]).map((i) => {
          // SQL snapshot keys are snake_case; map to the domain snapshot shape.
          const snap = (i.snapshot ?? {}) as Record<string, unknown>;
          const biz = (snap.business ?? {}) as Record<string, unknown>;
          return {
            id: i.id as string, workspaceId: wsId, orderId: i.order_id as string,
            invoiceNumber: i.invoice_number as string, sequenceValue: Number(i.sequence_value),
            issuedAt: i.issued_at as string, status: (i.status === "credited" || i.status === "partially_credited" ? i.status : "issued") as "issued" | "partially_credited" | "credited",
            snapshot: {
              businessName: (biz.display_name as string) ?? "",
              address: (biz.address as string) ?? "",
              taxId: (biz.tax_identifier as string) ?? "",
              receiptFooter: (biz.receipt_footer as string) ?? "",
              items: ((snap.items ?? []) as Record<string, unknown>[]).map((x) => ({
                productId: "", productName: x.product_name as string,
                unitPricePaise: Number(x.unit_price_paise), quantity: Number(x.quantity),
                lineSubtotalPaise: Number(x.line_subtotal_paise),
                discountAllocatedPaise: Number(x.discount_allocated_paise),
                taxBps: Number(x.tax_rate_basis_points), taxPaise: Number(x.tax_paise),
                lineTotalPaise: x.line_total_paise === undefined || x.line_total_paise === null
                  ? Number(x.line_subtotal_paise) - Number(x.discount_allocated_paise) + Number(x.tax_paise)
                  : Number(x.line_total_paise),
                pricingMode: (x.pricing_mode as PricingMode | null) ?? undefined,
                taxablePaise: x.taxable_paise === undefined || x.taxable_paise === null ? undefined : Number(x.taxable_paise),
              })),
              subtotalPaise: Number(snap.subtotal_paise ?? 0),
              discountPaise: Number(snap.discount_paise ?? 0),
              taxPaise: Number(snap.tax_paise ?? 0),
              totalPaise: Number(snap.total_paise ?? 0),
              paymentMethod: (snap.payment_method as string) ?? "",
            },
          };
        }),
        payments: (t.payments as Record<string, unknown>[]).map((pay) => ({
          id: pay.id as string, orderId: pay.order_id as string,
          method: pay.method as "cash" | "upi" | "card",
          amountPaise: Number(pay.amount_paise),
          tenderedPaise: pay.tendered_paise === null ? null : Number(pay.tendered_paise),
          changePaise: pay.change_paise === null ? null : Number(pay.change_paise),
          referenceNote: (pay.reference_note as string) ?? "",
          status: (pay.status === "refunded" || pay.status === "partially_refunded" ? pay.status : "recorded") as "recorded" | "partially_refunded" | "refunded",
        })),
        refunds: (t.refunds as Record<string, unknown>[]).map((r) => ({
          id: r.id as string, workspaceId: wsId, orderId: r.order_id as string,
          invoiceNumber: null, creditNoteId: (r.credit_note_id as string) ?? "",
          creditNoteNumber: r.credit_note_number as string,
          businessDate: r.business_date as string, reason: r.reason as string,
          authorizedBy: r.authorized_by as string,
          settlementMethod: r.settlement_method as "cash" | "upi" | "card" | "bank",
          settlementAccountId: r.settlement_account_id as string,
          subtotalPaise: Number(r.subtotal_paise), discountPaise: Number(r.discount_paise),
          taxPaise: Number(r.tax_paise), totalPaise: Number(r.total_paise),
          remainingAfterPaise: Number(r.remaining_after_paise),
          ledgerTransactionId: (r.ledger_transaction_id as string | null) ?? null,
          idempotencyKey: r.idempotency_key as string, payloadHash: r.payload_hash as string,
          status: "posted" as const, createdAt: r.created_at as string,
          items: (t.refundItems as Record<string, unknown>[])
            .filter((i) => i.refund_id === r.id)
            .map((i) => ({
              id: i.id as string, refundId: r.id as string,
              orderItemId: (i.order_item_id as string | null) ?? null,
              productId: i.product_id as string, productName: i.product_name as string,
              quantity: Number(i.quantity), restockedQuantity: Number(i.restocked_quantity),
              condition: i.condition as RefundCondition,
              unitPricePaise: Number(i.unit_price_paise),
              subtotalPaise: Number(i.subtotal_paise), discountPaise: Number(i.discount_paise),
              taxBps: Number(i.tax_rate_basis_points), taxPaise: Number(i.tax_paise),
              totalPaise: Number(i.total_paise),
              inventoryAdjustmentId: (i.inventory_movement_id as string | null) ?? null,
            })),
        })),
        creditNotes: (t.creditNotes as Record<string, unknown>[]).map((c) => {
          const snap = (c.snapshot ?? {}) as Record<string, unknown>;
          const biz = (snap.business ?? {}) as Record<string, unknown>;
          const refund = (t.refunds as Record<string, unknown>[]).find((r) => r.id === c.refund_id);
          return {
            id: c.id as string, workspaceId: wsId, refundId: c.refund_id as string,
            orderId: c.order_id as string, creditNoteNumber: c.credit_note_number as string,
            series: c.series as string, periodKey: (c.period_key as string) ?? "",
            sequenceValue: Number(c.sequence_value), issuedAt: c.issued_at as string,
            status: "issued" as const,
            snapshot: {
              businessName: (biz.display_name as string) ?? "",
              address: (biz.address as string) ?? "", phone: (biz.phone as string) ?? "",
              email: (biz.email as string) ?? "", taxId: (biz.tax_identifier as string) ?? "",
              invoiceNumber: (snap.invoice_number as string | null) ?? null,
              refundDate: (snap.refund_date as string) ?? "",
              reason: (snap.reason as string) ?? "",
              settlementMethod: (snap.settlement_method as string) ?? "",
              authorizedBy: (snap.authorized_by as string) ?? "",
              items: ((snap.items ?? []) as Record<string, unknown>[]).map((x, idx) => ({
                id: `${c.id as string}-${idx}`, refundId: c.refund_id as string,
                orderItemId: (x.order_item_id as string | null) ?? null,
                productId: (x.product_id as string) ?? "",
                productName: x.product_name as string, quantity: Number(x.quantity),
                restockedQuantity: Number(x.restocked_quantity ?? 0),
                condition: (x.condition as RefundCondition) ?? "not_returned",
                unitPricePaise: Number(x.unit_price_paise),
                subtotalPaise: Number(x.subtotal_paise), discountPaise: Number(x.discount_paise),
                taxBps: Number(x.tax_rate_basis_points), taxPaise: Number(x.tax_paise),
                totalPaise: Number(x.total_paise), inventoryAdjustmentId: null,
              })),
              subtotalPaise: Number(snap.subtotal_paise ?? refund?.subtotal_paise ?? 0),
              discountPaise: Number(snap.discount_paise ?? refund?.discount_paise ?? 0),
              taxPaise: Number(snap.tax_paise ?? refund?.tax_paise ?? 0),
              totalPaise: Number(snap.total_paise ?? refund?.total_paise ?? 0),
            },
          };
        }),
        nextCreditNoteSeq: (t.creditNotes as unknown[]).length + 1,
        customers: (t.customers as Record<string, unknown>[]).map((c) => ({
          id: c.id as string, workspaceId: wsId, name: c.name as string,
          phone: (c.phone as string) ?? "", email: (c.email as string) ?? "",
          notes: (c.notes as string) ?? "", archivedAt: (c.archived_at as string | null) ?? null,
          anonymizedAt: (c.anonymized_at as string | null) ?? null,
          createdAt: c.created_at as string, updatedAt: c.updated_at as string,
        })),
        refundReversals: (t.refundReversals as Record<string, unknown>[]).map((r) => ({
          id: r.id as string, workspaceId: wsId, refundId: r.refund_id as string,
          creditNoteId: r.credit_note_id as string,
          creditNoteNumber: ((t.refunds as Record<string, unknown>[])
            .find((x) => x.id === r.refund_id)?.credit_note_number as string) ?? "",
          orderId: r.order_id as string, mode: r.mode as CreditNoteReversalMode,
          reason: r.reason as string, authorizedBy: r.authorized_by as string,
          businessDate: r.business_date as string,
          settlementAccountId: (r.settlement_account_id as string | null) ?? null,
          settlementMethod: (r.settlement_method as string | null) ?? null,
          amountPaise: Number(r.amount_paise), ledgerAmountPaise: Number(r.ledger_amount_paise),
          ledgerTransactionId: (r.ledger_transaction_id as string | null) ?? null,
          stockRemovedQuantity: Number(r.stock_removed_quantity),
          idempotencyKey: r.idempotency_key as string, payloadHash: r.payload_hash as string,
          createdAt: r.created_at as string,
        })),
        suppliers: (t.suppliers as Record<string, unknown>[]).map((x) => ({
          id: x.id as string, workspaceId: wsId, name: x.name as string,
          phone: (x.phone as string) ?? "", archivedAt: (x.archived_at as string | null) ?? null,
          contactPerson: (x.contact_person as string) ?? "", email: (x.email as string) ?? "",
          address: (x.address as string) ?? "", category: (x.category as string) ?? "",
          notes: (x.notes as string) ?? "", createdBy: x.created_by as string,
          paymentTermsDays: x.payment_terms_days === null || x.payment_terms_days === undefined
            ? undefined : Number(x.payment_terms_days),
          createdAt: x.created_at as string, updatedAt: x.updated_at as string,
        })),
        inventoryItems: ((t.inventoryItems ?? []) as Record<string, unknown>[]).map((x) => ({
          id: x.id as string, workspaceId: wsId, name: x.name as string,
          sku: (x.sku as string) ?? null, kind: x.kind as InventoryKind,
          baseUnit: x.base_unit as BaseUnit, onHandMilli: Number(x.on_hand_milli),
          valuePaise: Number(x.value_paise),
          reorderLevelMilli: x.reorder_level_milli === null ? null : Number(x.reorder_level_milli),
          parLevelMilli: x.par_level_milli === null ? null : Number(x.par_level_milli),
          allowFractionalPieces: Boolean(x.allow_fractional_pieces),
          productId: (x.product_id as string) ?? null, conversions: [],
          uncosted: Boolean(x.uncosted),
          archivedAt: (x.archived_at as string) ?? null, createdBy: x.created_by as string,
          createdAt: x.created_at as string, updatedAt: x.updated_at as string,
        })),
        // Stage B / procurement collections (manager+ RLS; cashier gets []).
        stockMovements: ((t.stockMovements ?? []) as Record<string, unknown>[]).map((x) => {
          const reason = (x.reason as string) ?? "";
          // SQL wastage rows encode kind as "kind: reason", source_type
          // 'wastage'; domain wastageReport expects sourceType 'wastage:<kind>'.
          const kind = reason.split(":")[0].trim();
          return {
            id: x.id as string, workspaceId: wsId, itemId: x.item_id as string,
            type: x.type as StockMovementType, qtyMilli: Number(x.qty_milli),
            valuePaise: Number(x.value_paise), businessDate: x.business_date as string,
            reason, actorId: x.actor_id as string,
            sourceType: x.type === "wastage"
              ? `wastage:${kind === "damage" ? "damaged" : kind}` : ((x.source_type as string) ?? ""),
            sourceId: (x.source_id as string | null) ?? null,
            reversalOfId: (x.reversal_of_id as string | null) ?? null,
            idempotencyKey: x.idempotency_key as string, createdAt: x.created_at as string,
          };
        }),
        purchaseOrders: ((t.purchaseOrders ?? []) as Record<string, unknown>[]).map((x) => ({
          id: x.id as string, workspaceId: wsId, supplierId: x.supplier_id as string,
          poNumber: x.po_number as string, status: x.status as PurchaseOrderStatus,
          orderedOn: x.ordered_on as string, expectedOn: (x.expected_on as string | null) ?? null,
          notes: (x.notes as string) ?? "", createdBy: x.created_by as string,
          idempotencyKey: x.idempotency_key as string, payloadHash: x.payload_hash as string,
          createdAt: x.created_at as string, closeReason: (x.close_reason as string | null) ?? null,
          items: ((t.purchaseOrderItems ?? []) as Record<string, unknown>[])
            .filter((i) => i.purchase_order_id === x.id)
            .map((i) => ({
              id: i.id as string, itemId: i.item_id as string,
              descriptionSnapshot: i.description_snapshot as string,
              orderedQtyMilli: Number(i.ordered_qty_milli),
              purchaseQtyMilli: Number(i.purchase_qty_milli),
              purchaseUnit: i.purchase_unit as string,
              unitPricePaisePerPurchaseUnit: Number(i.unit_price_paise),
              taxBps: Number(i.tax_rate_basis_points ?? 0),
              lineTotalPaise: Number(i.line_total_paise),
              receivedQtyMilli: Number(i.received_qty_milli ?? 0),
            })),
        })),
        goodsReceipts: ((t.goodsReceipts ?? []) as Record<string, unknown>[]).map((x) => ({
          id: x.id as string, workspaceId: wsId, supplierId: x.supplier_id as string,
          purchaseOrderId: (x.purchase_order_id as string | null) ?? null,
          supplierInvoiceRef: (x.supplier_invoice_ref as string) ?? "",
          receivedOn: x.received_on as string, dueOn: x.due_on as string,
          paymentTermsDaysSnapshot: Number(x.payment_terms_days_snapshot ?? 0),
          taxTreatment: (x.tax_treatment as "included_in_cost" | "excluded_from_cost") ?? "included_in_cost",
          discountPaise: Number(x.discount_paise ?? 0),
          deliveryChargePaise: Number(x.delivery_charge_paise ?? 0),
          goodsPaise: Number(x.goods_paise ?? 0), taxPaise: Number(x.tax_paise ?? 0),
          totalPayablePaise: Number(x.total_payable_paise ?? 0),
          status: (x.status as "posted" | "reversed") ?? "posted",
          variancePaise: Number(x.variance_paise ?? 0),
          items: ((t.goodsReceiptItems ?? []) as Record<string, unknown>[])
            .filter((i) => i.goods_receipt_id === x.id)
            .map((i) => ({
              id: i.id as string, itemId: i.item_id as string,
              poItemId: (i.purchase_order_item_id as string | null) ?? null,
              receivedQtyMilli: Number(i.received_qty_milli),
              purchaseQtyMilli: Number(i.purchase_qty_milli),
              purchaseUnit: i.purchase_unit as string,
              unitPricePaisePerPurchaseUnit: Number(i.unit_price_paise),
              taxBps: Number(i.tax_rate_basis_points ?? 0),
              goodsPaise: Number(i.goods_paise),
              discountAllocatedPaise: Number(i.discount_allocated_paise ?? 0),
              deliveryAllocatedPaise: Number(i.delivery_allocated_paise ?? 0),
              taxPaise: Number(i.tax_paise ?? 0),
              inventoryValuePaise: Number(i.inventory_value_paise),
              payablePaise: Number(i.payable_paise),
              movementId: (i.movement_id as string) ?? "",
            })),
          receivedBy: x.received_by as string,
          idempotencyKey: x.idempotency_key as string, payloadHash: x.payload_hash as string,
          createdAt: x.created_at as string,
        })),
        supplierPayments: ((t.supplierPayments ?? []) as Record<string, unknown>[]).map((x) => ({
          id: x.id as string, workspaceId: wsId, supplierId: x.supplier_id as string,
          paidOn: x.paid_on as string, amountPaise: Number(x.amount_paise),
          method: x.method as "cash" | "upi" | "card" | "bank",
          accountId: x.account_id as string, referenceNote: (x.reference_note as string) ?? "",
          allocations: ((t.supplierPaymentAllocations ?? []) as Record<string, unknown>[])
            .filter((a) => a.supplier_payment_id === x.id)
            .map((a) => ({ receiptId: a.goods_receipt_id as string,
              amountPaise: Number(a.amount_paise) })),
          unallocatedPaise: Number(x.unallocated_paise ?? 0),
          advanceApprovedByOwner: Boolean(x.advance_approved_by_owner),
          status: (x.status as "posted" | "reversed") ?? "posted",
          ledgerTransactionId: x.ledger_transaction_id as string,
          createdBy: x.created_by as string,
          idempotencyKey: x.idempotency_key as string, payloadHash: x.payload_hash as string,
          createdAt: x.created_at as string,
        })),
        supplierReturns: ((t.supplierReturns ?? []) as Record<string, unknown>[]).map((x) => ({
          id: x.id as string, workspaceId: wsId, supplierId: x.supplier_id as string,
          receiptId: (x.goods_receipt_id as string | null) ?? null,
          itemId: x.item_id as string, qtyMilli: Number(x.qty_milli),
          valuePaise: Number(x.value_paise), returnedOn: x.returned_on as string,
          reason: x.reason as string, movementId: x.movement_id as string,
          actorId: (x.actor_id as string) ?? (x.created_by as string) ?? "",
          idempotencyKey: x.idempotency_key as string, payloadHash: x.payload_hash as string,
          createdAt: x.created_at as string,
        })),
        recipes: ((t.recipes ?? []) as Record<string, unknown>[]).map((x) => ({
          id: x.id as string, workspaceId: wsId, productId: x.product_id as string,
          version: Number(x.version), status: x.status as Recipe["status"],
          yieldQtyMilli: Number(x.yield_qty_milli ?? 1000),
          lines: ((t.recipeLines ?? []) as Record<string, unknown>[])
            .filter((l) => l.recipe_id === x.id)
            .map((l) => ({
              itemId: l.item_id as string, itemNameSnapshot: l.name_snapshot as string,
              qtyMilli: Number(l.qty_milli), baseUnit: l.base_unit_snapshot as BaseUnit,
            })),
          createdBy: x.created_by as string, createdAt: x.created_at as string,
          activatedAt: null,
        })),
        // SQL counts are multi-line documents; domain sessions are per item.
        // The UI creates single-line counts, so one session per line is exact.
        stockCounts: ((t.stockCounts ?? []) as Record<string, unknown>[]).flatMap((x) =>
          ((x.lines ?? []) as Record<string, unknown>[]).map((l) => ({
            id: x.id as string, workspaceId: wsId, itemId: l.item_id as string,
            expectedMilliAtStart: 0,
            countedMilli: l.counted_qty_milli === undefined ? null : Number(l.counted_qty_milli),
            status: x.status as "open" | "approved" | "cancelled",
            startedBy: x.started_by as string, createdAt: x.created_at as string,
            approvedBy: (x.approved_by as string | null) ?? null,
            approvedAt: (x.approved_at as string | null) ?? null,
          }))),
        staffMembers: (t.members as Record<string, unknown>[]).map((m) => ({
          userId: m.user_id as string, email: m.user_id as string,
          role: m.role as Role, joinedAt: m.created_at as string,
        })),
        staffInvitations: (t.invitations as Record<string, unknown>[]).map((i) => ({
          id: i.id as string, workspaceId: wsId, email: i.email as string,
          role: i.role as Exclude<Role, "owner">, tokenHash: "",
          invitedBy: "", expiresAt: i.expires_at as string,
          status: i.status as "pending" | "accepted" | "cancelled" | "expired",
          createdAt: i.created_at as string,
        })),
        held: [], nextInvoiceSeq: (t.invoices as unknown[]).length + 1,
        inventoryAdjustments: [],
      };
      const ledger: LedgerState = {
        ...emptyLedger(),
        workspaces: [{ id: wsId, type: "business", name: pos.profile.name, timezone, archivedAt }],
        accounts: (t.accounts as Record<string, unknown>[]).map((a) => ({
          id: a.id as string, workspaceId: wsId, name: a.name as string,
          type: a.account_type as LedgerState["accounts"][0]["type"],
          kind: a.kind as "asset" | "liability", currency: "INR" as const,
          archivedAt: (a.archived_at as string | null) ?? null,
        })),
        categories: (t.ledgerCategories as Record<string, unknown>[]).map((c) => ({
          id: c.id as string, workspaceId: wsId, name: c.name as string,
          kind: c.kind as "income" | "expense", isSystem: Boolean(c.is_system),
          archivedAt: (c.archived_at as string | null) ?? null,
        })),
        transactions: (t.transactions as Record<string, unknown>[]).map((x) => ({
          id: x.id as string, workspaceId: wsId,
          type: x.type as LedgerState["transactions"][0]["type"],
          categoryId: (x.category_id as string | null) ?? null,
          occurredOn: x.occurred_on as string, description: (x.description as string) ?? "",
          notes: (x.notes as string) ?? "", status: x.status as "posted" | "reversed",
          reversalOfId: (x.reversal_of_id as string | null) ?? null,
          refundOfId: (x.related_transaction_id as string | null) ?? null,
          transferGroupId: (x.transfer_group_id as string | null) ?? null,
          idempotencyKey: x.idempotency_key as string, createdBy: x.created_by as string,
          createdAt: x.created_at as string,
          payloadHash: (x.payload_hash as string | null) ?? undefined,
        })),
        entries: (t.entries as Record<string, unknown>[]).map((e) => ({
          id: e.id as string, transactionId: e.transaction_id as string,
          accountId: e.account_id as string, amountPaise: Number(e.amount_paise),
        })),
      };
      setRemote({ pos, ledger, role: safeRole });
      lastLoadedAtRef.current = Date.now();
    } catch (e) {
      // Expired/invalid session: clear every trace of the previous
      // scope instead of leaving restricted data on screen (ORB-111).
      // Other failures keep the shell (if established) with Retry.
      if (isSessionExpiredError(e)) clearSessionScope();
      setError(e instanceof Error ? e.message : "Failed to load business data");
    }
  };
  // Coalesce concurrent reloads (ORB-088): initial load, view entry,
  // mutation completion, rollover and revalidation used to race full
  // multi-table reloads. A reload requested while one is in flight
  // queues exactly one rerun, so post-mutation freshness is preserved
  // without duplicate parallel loads.
  const reload = (): Promise<void> => {
    if (!SUPABASE_MODE) return Promise.resolve();
    if (reloadInFlightRef.current) {
      reloadQueuedRef.current = true;
      return reloadInFlightRef.current;
    }
    const loop = (async () => {
      do {
        reloadQueuedRef.current = false;
        await reloadOnce();
      } while (reloadQueuedRef.current);
    })();
    reloadInFlightRef.current = loop;
    void loop.finally(() => {
      if (reloadInFlightRef.current === loop) reloadInFlightRef.current = null;
    });
    return loop;
  };
  // Reload (with scope clearing above) whenever the signed-in user changes.
  useEffect(() => { clearSessionScope(); setError(""); setNotice(""); void reload(); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user.id]);
  // Re-fetch when entering a data view so Orders/Reports never show the
  // pre-sale/pre-refund snapshot if a mutation reload raced navigation.
  useEffect(() => {
    // ORB-088: no duplicate full reload when data just loaded (initial
    // load / mutation reload) or a load is already in flight.
    if (["orders", "reports", "dashboard"].includes(view)
        && shouldRefreshPosOnViewEntry({
          lastLoadedAtMs: lastLoadedAtRef.current, nowMs: Date.now(),
          loadInFlight: reloadInFlightRef.current !== null,
        })) void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  // Open-across-boundary refresh (ORB-104): poll + focus/visibility
  // recheck; a changed server business date reloads scoped data and
  // prunes cashier held orders (in reload). Demo recomputes locally.
  useEffect(() => {
    const check = () => {
      if (!SUPABASE_MODE) { setDayTick((n) => n + 1); return; }
      const wsRef = workspaceRef.current;
      if (!wsRef || !businessDateRef.current || revalidatingRef.current) return;
      revalidatingRef.current = true;
      void (async () => {
        try {
          // ORB-111 active-session revalidation (60s poll + focus/
          // visibility): one membership query, no workspace creation.
          // Removal/demotion/promotion/workspace or account switch
          // clears the previous scope's data before reloading; an
          // unchanged scope costs no data reload (ORB-088).
          const membership = await db.loadBusinessMembership(user.id);
          const nextScope: PosSessionScope | null = membership
            ? { userId: user.id, workspaceId: membership.workspaceId,
                role: safePosRole(membership.role) }
            : null;
          if (posSessionScopeAction(shellScopeRef.current, nextScope)
              === "clear-and-reload") {
            clearSessionScope(); setError(""); setNotice("");
            void reload();
            return;
          }
          const { businessDate: d } =
            await db.rpcCurrentBusinessDate(wsRef.id, wsRef.timezone);
          if (d !== businessDateRef.current) void reload();
        } catch (e) {
          if (isSessionExpiredError(e)) {
            clearSessionScope();
            setError("Session expired — sign in again.");
          }
          /* transient failure: keep current screen, next poll retries */
        } finally { revalidatingRef.current = false; }
      })();
    };
    const timer = window.setInterval(check, 60_000);
    const onVisible = () => { if (document.visibilityState === "visible") check(); };
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", onVisible);
    return () => { window.clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", onVisible); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user.id]);

  const createBusinessExplicitly = async () => {
    setError(""); setNoWorkspace(false);
    await reloadOnce(true);
  };
  const run = async (fn: () => Promise<void> | void, ok?: string) => {
    setError(""); setNotice("");
    try { await fn(); if (ok) setNotice(ok); }
    catch (e) { setError(e instanceof Error ? e.message : (e as {message?:string})?.message ?? "Something went wrong"); window.scrollTo({ top: 0, behavior: "smooth" }); }
    finally { if (SUPABASE_MODE) await reload(); }
  };
  const apply = (next: PosAppState) => { if (!SUPABASE_MODE) setLocal(next); };

  if (!hydrated || !state) {
    // ORB-088 shell-first: session + membership already verified, so
    // render the permission-filtered shell/nav with a per-view
    // skeleton (or Retry) while data loads. No view data, aggregates
    // or unauthorized views are shown. Without a verified scope for
    // this exact user, fall through to the plain loading screen.
    const earlyScope = SUPABASE_MODE && hydrated
      && shellScope?.userId === user.id ? shellScope : null;
    if (earlyScope) {
      const earlyIds = posViewIdsForRole(earlyScope.role, VIEWS.map((v) => v.id));
      const earlyViews = VIEWS.filter((v) => earlyIds.includes(v.id));
      const earlyView = earlyViews.some((v) => v.id === view) ? view : "checkout";
      return (
        <Shell appName="Orbis POS" tagline="Smart Business Management" accent="#B45309"
          views={earlyViews} view={earlyView} setView={setView}
          userLabel={`${user.email} (${earlyScope.role})`} onSignOut={signOut}
          layout="sidebar" icons={VIEW_ICONS}>
          <div className="mb-3">
            <p className="eyebrow">Orbis POS</p>
            <h2 className="font-display mt-0.5 text-[26px] font-semibold leading-tight sm:text-4xl">
              {earlyScope.role === "cashier" && earlyView === "dashboard"
                ? "My sales today" : VIEW_META[earlyView]?.title}</h2>
          </div>
          {error ? (
            <div role="alert" className="rounded-[4px] border border-red-500/40 bg-red-500/10 p-4">
              <p className="text-sm font-semibold">Could not load your workspace data.</p>
              <p className="mt-1 text-sm">{error}</p>
              <button type="button" className="btn mt-3" onClick={() => { setError(""); void reload(); }}>Retry</button>
            </div>
          ) : <Skeleton label={`Loading ${VIEW_META[earlyView]?.title ?? "Orbis POS"}`} rows={4} />}
        </Shell>);
    }
    return (
      <main className="mx-auto max-w-3xl p-8">
        <p className="eyebrow mb-3">Orbis POS</p>
        {noWorkspace ? (
          <div role="alert" className="rounded-[4px] border border-red-500/40 bg-red-500/10 p-4">
            <p className="text-sm font-semibold">Access revoked — no workspace</p>
            <p className="mt-1 text-sm">{NO_WORKSPACE_MESSAGE}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" className="btn" onClick={() => void reload()}>Check again</button>
              <button type="button" className="btn-ghost" onClick={() => void createBusinessExplicitly()}>Create my own business workspace</button>
              <button type="button" className="btn-ghost" onClick={signOut}>Sign out</button>
            </div>
          </div>
        ) : error ? (
          <div role="alert" className="rounded-[4px] border border-red-500/40 bg-red-500/10 p-4">
            <p className="text-sm font-semibold">Could not load your workspace.</p>
            <p className="mt-1 text-sm">{error}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" className="btn" onClick={() => { setError(""); void reload(); }}>Retry</button>
              <button type="button" className="btn-ghost" onClick={() => void signOut()}>Sign out</button>
            </div>
          </div>
        ) : (<>
          <Skeleton label="Loading Orbis POS" rows={4} />
          <button type="button" className="btn-ghost mt-4" onClick={() => void signOut()}>Sign out</button>
        </>)}
      </main>);
  }
  const ws = workspaceId;
  const isCashier = state.role === "cashier";
  // Demo mirrors the connected policy with a distinct fictional cashier
  // actor, so owner-made demo sales are not the cashier's "own" sales.
  const effectiveUser = !SUPABASE_MODE && isCashier
    ? { ...user, id: "demo-cashier" } : user;
  const businessDate = SUPABASE_MODE
    ? (serverBusinessDate ?? businessDateAt(
        state.pos.profile.timezone, state.pos.profile.businessDayCutoff))
    : businessDateAt(state.pos.profile.timezone, state.pos.profile.businessDayCutoff);
  const scopeKey = `${ws}:${state.role}:${effectiveUser.id}:${businessDate}`;
  const visibleIds = posViewIdsForRole(state.role, VIEWS.map((v) => v.id));
  const visibleViews = VIEWS.filter((v) => visibleIds.includes(v.id));
  const effectiveView = visibleViews.some((v) => v.id === view) ? view : "checkout";
  // Store aggregates are never computed for a cashier (014C): the cashier
  // dashboard is own-current-day sales only, in demo and connected mode.
  const today = isCashier ? null : dailySales(state.pos, ws, businessDate);
  const mySales = isCashier
    ? cashierOwnSalesToday(state.pos, { workspaceId: ws, actorId: effectiveUser.id, businessDate })
    : null;
  const accounts = state.ledger.accounts.filter((a) => a.workspaceId === ws && !a.archivedAt);

  return (
    <Shell appName="Orbis POS" tagline="Smart Business Management" accent="#B45309" views={visibleViews} view={effectiveView} setView={setView}
      userLabel={`${user.email} (${state.role})`} onSignOut={signOut} layout="sidebar" icons={VIEW_ICONS}>
      {error && <NoticeBanner kind="error">{error}</NoticeBanner>}
      {notice && <NoticeBanner kind="notice">{notice}</NoticeBanner>}
      <div className="no-print mb-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs sm:mb-3 sm:text-sm">
        <span className="chip max-w-full break-words bg-slate-200 dark:bg-slate-800">{state.pos.profile.name}</span>
        <div className="flex max-w-full flex-wrap items-center gap-2" role="group" aria-label="Acting role">
        <span className="shrink-0 whitespace-nowrap">Acting role:</span>
        {(["owner", "cashier"] as const).map((r) => (
          <button key={r} disabled={SUPABASE_MODE} onClick={() => {
            // Role switch clears notices and any view the new role cannot
            // see; keyed views below remount, dropping cart/selection/search.
            setError(""); setNotice("");
            if (r === "cashier" && !posViewIdsForRole("cashier", VIEWS.map((v) => v.id)).includes(view)) setView("checkout");
            apply({ ...state, role: r });
          }}
            aria-pressed={state.role === r}
            className={`chip min-h-[44px] shrink-0 whitespace-nowrap px-3 capitalize ${state.role === r ? "" : "bg-slate-200 dark:bg-slate-800"}`} style={state.role === r ? { background: "var(--accent)", color: "var(--accent-ink)" } : undefined}>{r}</button>
        ))}
        </div>
        <span className="hidden text-xs text-slate-500 sm:inline">{SUPABASE_MODE ? "Role from workspace membership." : "Demo role switch — cashier sees only their own sales today (10% discount cap, no refunds/expenses/settings/exports)."}</span>
      </div>

      <div className="obs-page-head obs-pos-head mb-3">
        <p className="eyebrow">Orbis POS · {state.pos.profile.name} · <span className="obs-pos-date">{businessDate}</span></p>
        <h2 className="font-display mt-0.5 text-[26px] font-semibold leading-tight sm:text-4xl">{isCashier && effectiveView === "dashboard" ? "My sales today" : VIEW_META[effectiveView]?.title}</h2>
        <p className="muted mt-0.5 max-w-xl text-[13px] leading-snug sm:text-sm">{isCashier && effectiveView === "dashboard" ? "Your own orders for the current business day only." : VIEW_META[effectiveView]?.hint}</p>
      </div>
      {effectiveView === "dashboard" && isCashier && mySales && (
        <div className="space-y-4">
          <section className="hero-panel p-4 sm:p-6" aria-label="My sales today">
            <div className="relative z-10 flex flex-wrap items-end justify-between gap-3">
              <div><p className="text-[11px] font-bold uppercase tracking-[.16em] text-amber-300">My sales today · {mySales.businessDate}</p>
              <p className="font-display mt-1 text-4xl font-semibold tabular-nums sm:text-5xl">{formatINR(mySales.totalPaise)}</p>
              <p className="mt-1 text-sm text-slate-300">{mySales.orderCount} order(s) recorded by you today</p></div>
              <button className="btn" onClick={() => setView("checkout")}>Open checkout</button>
            </div>
          </section>
          <p className="text-xs text-slate-500">Cashier view: only your own orders for the current
            business day. Store totals, payment breakdowns and balances are manager/owner surfaces.</p>
          <Card>
            <h2 className="mb-2 font-semibold">Low stock</h2>
            {state.pos.products.filter((p) => !p.archivedAt
              && ["low_stock", "out_of_stock"].includes(p.stockStatus ?? stockStatus(p.stockQty))).length === 0
              ? <p className="text-sm text-slate-500">No products are low on stock.</p>
              : <ul className="text-sm">{state.pos.products
                .filter((p) => !p.archivedAt && ["low_stock", "out_of_stock"].includes(p.stockStatus ?? stockStatus(p.stockQty)))
                .map((p) => <li key={p.id} className="py-1">{p.name}: <strong>{p.stockStatus ? stockStatusLabel(p.stockStatus) : stockLabelForRole(p.stockQty, state.role)}</strong></li>)}</ul>}
          </Card>
        </div>
      )}
      {effectiveView === "dashboard" && !isCashier && today && (
        <div className="space-y-4">
          <section className="hero-panel p-4 sm:p-6" aria-label="Today net sales">
            <div className="relative z-10 flex flex-wrap items-end justify-between gap-3">
              <div><p className="text-[11px] font-bold uppercase tracking-[.16em] text-amber-300">Today · net sales</p>
              <p className="font-display mt-1 text-4xl font-semibold tabular-nums sm:text-5xl">{formatINR(today.netPaise)}</p>
              <p className="mt-1 text-sm text-slate-300">{today.orderCount} order(s) · gross {formatINR(today.grossPaise)} · refunds {formatINR(today.refundsPaise)}</p></div>
              <button className="btn" onClick={() => setView("checkout")}>Open checkout</button>
            </div>
            <dl className="obs-pos-breakdown relative z-10">
              <div><dt>Gross</dt><dd>{formatINR(today.grossPaise)}</dd></div>
              <div><dt>Refunds</dt><dd>{formatINR(today.refundsPaise)}</dd></div>
              <div><dt>Tax inside totals</dt><dd>{formatINR(today.taxPaise)}</dd></div>
              <div><dt>Average order</dt><dd>{formatINR(today.orderCount ? Math.round(today.netPaise / today.orderCount) : 0)}</dd></div>
            </dl>
          </section>
          <div className={`obs-pos-kpi grid grid-cols-2 gap-3 ${canViewBusinessBalances(state.role) ? "lg:grid-cols-5" : "lg:grid-cols-4"}`}>
            <Stat label="Today's sales (net)" value={formatINR(today.netPaise)} sub={`${today.orderCount} order(s), gross ${formatINR(today.grossPaise)}`} tone="pos" />
            <Stat label="Refunds today" value={formatINR(today.refundsPaise)} sub={`${today.refundCount} refund(s)`} tone={today.refundsPaise ? "neg" : undefined} />
            <Stat label="Tax collected today" value={formatINR(today.taxPaise)} sub="Inside sale totals" />
            <Stat label="Discounts today" value={formatINR(today.discountPaise)} />
            {canViewBusinessBalances(state.role) && <div className="col-span-2 lg:col-span-1"><Stat label="Business cash + bank" value={formatINR(accounts.reduce((s, a) => s + accountBalance(state.ledger, a.id), 0))} sub="Ledger-derived · owner only" /></div>}
          </div>
          <Card><BarChart title="Today by payment method (recorded only)"
            data={Object.entries(today.byMethod).map(([k, v]) => ({ label: k.toUpperCase(), value: v, display: formatINR(v) }))} />
            <p className="mt-2 text-xs text-slate-500">Cash/UPI/card are recorded, never processed or verified by Orbis POS.</p></Card>
          <Card><h2 className="section-title mb-2 font-semibold">Recent activity</h2>
            {state.pos.orders.filter((o) => o.workspaceId === ws && o.businessDate === businessDate).length === 0
              ? <p className="text-sm text-slate-500">No orders yet today.</p>
              : <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-800">{[...state.pos.orders].filter((o) => o.workspaceId === ws && o.businessDate === businessDate).slice(-5).reverse().map((o) => (
                <li key={o.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span>{o.orderType === "dine_in" ? "Dine-in" : "Takeaway"} · {o.items.reduce((a, i) => a + i.quantity, 0)} item(s) · {o.status.replaceAll("_", " ")}</span>
                  <strong className="tabular-nums">{formatINR(o.totalPaise)}</strong></li>))}</ul>}
          </Card>
          <Card>
            <h2 className="mb-2 font-semibold">Low stock</h2>
            {state.pos.products.filter((p) => p.stockQty !== null && p.stockQty <= 5 && !p.archivedAt).length === 0
              ? <p className="text-sm text-slate-500">Nothing at or below 5 units.</p>
              : <ul className="text-sm">{state.pos.products.filter((p) => p.stockQty !== null && p.stockQty <= 5 && !p.archivedAt)
                .map((p) => <li key={p.id} className="py-1">{p.name}: <strong>{p.stockQty}</strong> left</li>)}</ul>}
          </Card>
        </div>
      )}
      {effectiveView === "checkout" && <Checkout key={scopeKey} state={state} ws={ws} user={effectiveUser} apply={apply} run={run} businessDate={businessDate} held={held} setHeld={setHeld} onBusinessDayRollover={() => void reload()} />}
      {effectiveView === "orders" && <Orders key={scopeKey} state={state} ws={ws} user={effectiveUser} apply={apply} run={run} businessDate={businessDate} />}
      {effectiveView === "products" && <Products key={scopeKey} state={state} ws={ws} user={effectiveUser} apply={apply} run={run} businessDate={businessDate} />}
      {effectiveView === "customers" && <Customers key={scopeKey} state={state} ws={ws} user={effectiveUser} apply={apply} run={run} businessDate={businessDate} />}
      {effectiveView === "inventory" && <Inventory key={scopeKey} state={state} ws={ws} user={effectiveUser} apply={apply} run={run} businessDate={businessDate} />}
      {effectiveView === "suppliers" && <Suppliers key={scopeKey} state={state} ws={ws} user={effectiveUser} apply={apply} run={run} businessDate={businessDate} />}
      {effectiveView === "expenses" && <Expenses key={scopeKey} state={state} ws={ws} user={effectiveUser} apply={apply} run={run} businessDate={businessDate} />}
      {effectiveView === "reports" && <Reports key={scopeKey} state={state} ws={ws} businessDate={businessDate} />}
      {effectiveView === "settings" && <Settings key={scopeKey} state={state} ws={ws} user={user} apply={apply} run={run} setLocal={setLocal} businessDate={businessDate} />}
    </Shell>
  );
}

type Ctx = { state: PosAppState; ws: string; apply: (s: PosAppState) => void;
  businessDate: string;
  run: (fn: () => Promise<void> | void, ok?: string) => Promise<void> };

function Checkout({ state, ws, user, apply, run, businessDate, held, setHeld,
  onBusinessDayRollover }: Ctx & { user: { id: string }; held: HeldOrder[];
  setHeld: React.Dispatch<React.SetStateAction<HeldOrder[]>>;
  onBusinessDayRollover: () => void }) {
  const [cart, setCart] = useState<CartLine[]>([]);
  const [search, setSearch] = useState(""); const [catFilter, setCatFilter] = useState("all");
  const [discount, setDiscount] = useState("0"); const [orderType, setOrderType] = useState<"dine_in" | "takeaway">("dine_in");
  const [method, setMethod] = useState<"cash" | "upi" | "card">("cash");
  const [tendered, setTendered] = useState(""); const [accountId, setAccountId] = useState("");
  const [lastInvoice, setLastInvoice] = useState<PosInvoice | null>(null);
  const [customerId, setCustomerId] = useState(""); const [customerQuery, setCustomerQuery] = useState("");
  const [lookupResults, setLookupResults] = useState<{ id: string; name: string; phone: string }[]>([]);
  // Connected cashier lookup is server-side, bounded + masked (ORB-106);
  // no customer rows are loaded into state. Results clear with the
  // scope-keyed remount on user/workspace/role/day change.
  useEffect(() => {
    if (!SUPABASE_MODE || state.role !== "cashier"
        || customerQuery.trim().length < CASHIER_CUSTOMER_LOOKUP_MIN_QUERY) {
      setLookupResults([]); return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      void db.rpcCustomerLookup(ws, customerQuery)
        .then((rows) => { if (live) setLookupResults(rows); })
        .catch(() => { if (live) setLookupResults([]); });
    }, 300);
    return () => { live = false; window.clearTimeout(timer); };
  }, [customerQuery, state.role, ws]);
  const customerOptions = SUPABASE_MODE && state.role === "cashier"
    ? lookupResults
    : customerLookupForRole(state.pos.customers ?? [],
        { workspaceId: ws, role: state.role as Role, query: customerQuery });
  const accounts = state.ledger.accounts.filter((a) => a.workspaceId === ws && !a.archivedAt && a.kind === "asset")
    .sort((x, y) => (x.type === "cash" ? 0 : 1) - (y.type === "cash" ? 0 : 1));
  const products = state.pos.products.filter((p) => !p.archivedAt && p.isAvailable)
    .filter((p) => catFilter === "all" || p.categoryId === catFilter)
    .filter((p) => p.name.toLowerCase().includes(search.toLowerCase()));
  const discountPaise = (() => { try { return parseRupees(discount || "0"); } catch { return 0; } })();
  const totals = useMemo(() => {
    if (!cart.length) return null;
    try { return computeCheckout(state.pos.products, cart, discountPaise, state.pos.profile.defaultPricingMode ?? "tax_exclusive"); } catch { return null; }
  }, [cart, discountPaise, state.pos.products, state.pos.profile.defaultPricingMode]);
  const add = (productId: string) => setCart((c) => {
    const found = c.find((l) => l.productId === productId);
    return found ? c.map((l) => l.productId === productId ? { ...l, quantity: l.quantity + 1 } : l) : [...c, { productId, quantity: 1 }];
  });
  const setQty = (productId: string, qty: number) =>
    setCart((c) => qty <= 0 ? c.filter((l) => l.productId !== productId) : c.map((l) => l.productId === productId ? { ...l, quantity: qty } : l));

  const heldOrders = visibleHeldOrders(
    SUPABASE_MODE ? held : state.pos.held,
    { workspaceId: ws, role: state.role as Role, actorId: user.id, businessDate });
  const hold = () => {
    if (!cart.length) return;
    const label = window.prompt("Hold label (e.g. Table 4):", `Order ${heldOrders.length + 1}`);
    if (!label) return;
    // Held lines carry product ids/quantities only — never customer data.
    const entry: HeldOrder = { id: uid("held"), label, lines: cart, orderType,
      createdAt: new Date().toISOString(), createdBy: user.id,
      workspaceId: ws, businessDate };
    if (SUPABASE_MODE) setHeld((h) => [...h, entry]);
    else {
      const next = JSON.parse(JSON.stringify(state)) as PosAppState;
      next.pos.held.push(entry); apply(next);
    }
    setCart([]);
  };
  const resume = (id: string) => {
    const entry = heldOrders.find((h) => h.id === id); if (!entry) return;
    setCart(entry.lines); setOrderType(entry.orderType);
    if (SUPABASE_MODE) setHeld((h) => h.filter((x) => x.id !== id));
    else {
      const next = JSON.parse(JSON.stringify(state)) as PosAppState;
      next.pos.held = next.pos.held.filter((h) => h.id !== id); apply(next);
    }
  };

  const checkoutKey = useFormIdempotencyKey("checkout",
    JSON.stringify([cart, discount, orderType, method, tendered, accountId, customerId]));
  const complete = () => void run(async () => {
    if (!totals) throw new Error("Cart is empty or invalid");
    const settle = accountId || accounts[0]?.id;
    if (!settle) throw new Error("Add a business cash/bank account in Settings first");
    const key = checkoutKey;
    if (SUPABASE_MODE) {
      // Open-across-boundary recheck (ORB-104): never complete a sale
      // against a stale business day; refresh and ask for review.
      const { businessDate: currentDate } =
        await db.rpcCurrentBusinessDate(ws, state.pos.profile.timezone);
      if (currentDate !== businessDate) {
        onBusinessDayRollover();
        throw new Error(
          `Business day rolled over to ${currentDate}; data refreshed — review the cart and complete the sale again.`);
      }
      const saleResult = await db.rpcCheckout({ workspaceId: ws, items: cart.map((l) => ({ product_id: l.productId, quantity: l.quantity })),
        discountPaise, orderType, paymentMethod: method,
        tenderedPaise: method === "cash" ? (tendered.trim() ? parseRupees(tendered) : totals.totalPaise) : null,
        settlementAccountId: settle, idempotencyKey: key }) as { order_id?: string };
      if (customerId && saleResult?.order_id) {
        await db.rpcAttachCustomer(saleResult.order_id, customerId);
      }
      setLastInvoice(null);
    } else {
      const r = checkout(state.pos, state.ledger, {
        workspaceId: ws, lines: cart, discountPaise, orderType, paymentMethod: method,
        tenderedPaise: method === "cash" ? (tendered.trim() ? parseRupees(tendered) : totals.totalPaise) : null,
        businessDate, actorId: user.id, role: state.role as Role,
        idempotencyKey: key, ledgerAccountId: settle, customerId: customerId || null,
      });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
      setLastInvoice(r.invoice);
    }
    setCart([]); setDiscount("0"); setTendered("");
  }, "Sale recorded. Invoice issued (immutable snapshot).");

  return (
    <div className="grid items-start gap-4 lg:grid-cols-5">
      <div className="space-y-3 lg:col-span-3">
        <div className="obs-pos-toolbar no-print flex gap-2">
          <input aria-label="Search products" placeholder="Search products…" value={search} onChange={(e) => setSearch(e.target.value)} />
          <select aria-label="Category" value={catFilter} onChange={(e) => setCatFilter(e.target.value)} className="w-44">
            <option value="all">All categories</option>
            {state.pos.categories.filter((c) => !c.archivedAt).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        {products.length === 0 ? <EmptyState title="No products match" hint="Add products in the Products tab." /> : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {products.map((p) => (
              <button key={p.id} onClick={() => add(p.id)}
                aria-label={`${p.name}${cart.find((l) => l.productId === p.id) ? ` In cart ×${cart.find((l) => l.productId === p.id)!.quantity}` : ""} ${formatINR(p.pricePaise)} ${(p.pricingMode ?? state.pos.profile.defaultPricingMode ?? "tax_exclusive") === "tax_inclusive" ? "incl." : "+"} ${(p.taxBps / 100).toFixed(p.taxBps % 100 ? 2 : 0)}% tax${p.stockStatus ? ` ${stockStatusLabel(p.stockStatus)}` : p.stockQty !== null ? ` ${state.role === "cashier" ? stockLabelForRole(p.stockQty, state.role) : `Stock: ${p.stockQty}`}` : ""}`}
                className="product-tile obs-tile">
                <span className="block font-semibold leading-snug">{p.name}</span>
                {cart.find((l) => l.productId === p.id) && <span className="obs-tile-cart">In cart ×{cart.find((l) => l.productId === p.id)!.quantity}</span>}
                <span className="font-display mt-1 block text-xl font-semibold tabular-nums">{formatINR(p.pricePaise)}<span className="block whitespace-nowrap font-sans text-xs font-normal text-slate-500"> {(p.pricingMode ?? state.pos.profile.defaultPricingMode ?? "tax_exclusive") === "tax_inclusive" ? "incl." : "+"} {(p.taxBps / 100).toFixed(p.taxBps % 100 ? 2 : 0)}% tax</span></span>
                {p.stockStatus
                  ? <span className={`obs-stock-pill text-xs ${p.stockStatus === "out_of_stock" || p.stockStatus === "low_stock" ? "font-semibold text-red-600" : "text-slate-500"}`}>{stockStatusLabel(p.stockStatus)}</span>
                  : p.stockQty !== null && <span className={`obs-stock-pill text-xs ${p.stockQty <= 5 ? "font-semibold text-red-600" : "text-slate-500"}`}>{state.role === "cashier" ? stockLabelForRole(p.stockQty, state.role) : `Stock: ${p.stockQty}`}</span>}
              </button>))}
          </div>)}
        {heldOrders.length > 0 && (
          <Card><h3 className="mb-2 font-semibold">Held orders</h3>
            <div className="flex flex-wrap gap-2">{heldOrders.map((h) => (
              <button key={h.id} className="btn-ghost" onClick={() => resume(h.id)}>Resume {h.label} ({h.lines.length} lines)</button>))}</div></Card>
        )}
      </div>
      <Card className="cart-rail lg:col-span-2">
        <div className="cart-scroll">
        <h2 id="pos-cart" className="font-display mb-3 text-xl font-semibold">Cart{cart.length ? ` · ${cart.reduce((a,l)=>a+l.quantity,0)} item(s)` : ""}</h2>
        {cart.length === 0 ? <EmptyState title="Cart is empty" hint="Tap products to add them." /> : (
          <ul className="cart-lines divide-y divide-slate-100 dark:divide-slate-800">
            {cart.map((l) => { const p = state.pos.products.find((x) => x.id === l.productId)!; return (
              <li key={l.productId} className="flex items-center justify-between py-2 text-sm">
                <span>{p.name}<span className="block text-xs text-slate-500">{formatINR(p.pricePaise)} each</span></span>
                <span className="flex items-center gap-1">
                  <button className="btn-ghost min-w-[44px] px-2" aria-label={`Decrease ${p.name}`} onClick={() => setQty(l.productId, l.quantity - 1)}>−</button>
                  <span className="w-8 text-center font-semibold">{l.quantity}</span>
                  <button className="btn-ghost min-w-[44px] px-2" aria-label={`Increase ${p.name}`} onClick={() => setQty(l.productId, l.quantity + 1)}>+</button>
                </span></li>); })}
          </ul>)}
        <div className="mt-3 grid gap-3">
          <div><label htmlFor="otype">Order type</label>
            <select id="otype" value={orderType} onChange={(e) => setOrderType(e.target.value as typeof orderType)}>
              <option value="dine_in">Dine-in</option><option value="takeaway">Takeaway</option></select></div>
          <div><label htmlFor="disc">Discount (₹){state.role === "cashier" ? " — cashier cap 10%" : ""}</label>
            <input id="disc" inputMode="decimal" value={discount} onChange={(e) => setDiscount(e.target.value)} /></div>
          <div><label htmlFor="paym">Recorded payment method</label>
            <select id="paym" value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
              <option value="cash">Cash</option><option value="upi">UPI (recorded)</option><option value="card">Card (recorded)</option></select></div>
          {method === "cash" && <div><label htmlFor="tend">Cash tendered (₹)</label>
            <input id="tend" inputMode="decimal" value={tendered} onChange={(e) => setTendered(e.target.value)} placeholder="Exact if blank" /></div>}
          <div><label htmlFor="cust">Customer (optional)</label>
            {state.role === "cashier" && (
              <input aria-label="Search customer by name or phone" placeholder="Search name or phone…"
                value={customerQuery} onChange={(e) => { setCustomerQuery(e.target.value); setCustomerId(""); }} className="mb-1" />)}
            <select id="cust" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
              <option value="">Walk-in / no customer</option>
              {customerOptions.map((c) => (
                <option key={c.id} value={c.id}>{c.name}{c.phone ? ` · ${c.phone}` : ""}</option>))}
            </select>
            {state.role === "cashier" && customerQuery.trim().length < CASHIER_CUSTOMER_LOOKUP_MIN_QUERY &&
              <span className="block text-xs text-slate-500">Type at least {CASHIER_CUSTOMER_LOOKUP_MIN_QUERY} characters to look up a customer.</span>}</div>
          <div><label htmlFor="settle">Settlement account (ledger)</label>
            <select id="settle" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">Default: {accounts[0]?.name ?? "none"}</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select></div>
        </div>
        <p className="mt-2 text-xs text-slate-500">Prices/tax are recalculated from product records at checkout — client totals are never trusted in Supabase mode (pos_checkout RPC).</p>
        </div>
        <div className="cart-footer">{totals && (
          <dl className="mt-4 space-y-1 border-t border-slate-200 pt-3 text-sm dark:border-slate-800">
            <div className="flex justify-between"><dt>Subtotal</dt><dd>{formatINR(totals.subtotalPaise)}</dd></div>
            <div className="flex justify-between"><dt>Discount</dt><dd>−{formatINR(totals.discountPaise)}</dd></div>
            <div className="flex justify-between"><dt>Tax</dt><dd>{formatINR(totals.taxPaise)}</dd></div>
            <div className="obs-payable flex justify-between border-t pt-2 text-2xl font-bold"><dt>Total payable</dt><dd>{formatINR(totals.totalPaise)}</dd></div>
            {method === "cash" && tendered && (() => { try { const ch = parseRupees(tendered) - totals.totalPaise;
              return <div className="flex justify-between"><dt>Change</dt><dd>{ch >= 0 ? formatINR(ch) : "Insufficient"}</dd></div>; } catch { return null; } })()}
          </dl>)}
        <div className="mt-4 flex gap-2">
          <button className="btn obs-complete-sale flex-1 justify-center" disabled={!cart.length} onClick={complete}>Complete sale</button>
          <button className="btn-ghost" disabled={!cart.length} onClick={hold}>Hold</button>
          <button className="btn-ghost" disabled={!cart.length} onClick={() => setCart([])}>Clear</button>
        </div>
        </div>
        {lastInvoice && <InvoiceView invoice={lastInvoice} />}
      </Card>
      {cart.length > 0 && totals && (
        <a href="#pos-cart" className="no-print fixed inset-x-0 bottom-[calc(3.75rem+env(safe-area-inset-bottom))] z-30 flex min-h-[52px] items-center justify-between px-4 text-sm font-semibold text-white lg:hidden" style={{ background: "var(--accent)", color: "var(--accent-ink)", borderRadius: "var(--r-nav)" }}>
          <span>{cart.reduce((a,l)=>a+l.quantity,0)} item(s) in cart</span>
          <span className="tabular-nums">{formatINR(totals.totalPaise)} · View cart ↑</span>
        </a>)}
    </div>
  );
}

export function InvoiceView({ invoice, customerName }: { invoice: PosInvoice; customerName?: string | null }) {
  const [width, setWidth] = useState<"80" | "58" | "a4">("80");
  const s = invoice.snapshot;
  return (
    <div className="mt-4">
      <div className="no-print mb-2 flex gap-2">
        {(["80", "58", "a4"] as const).map((w) => (
          <button key={w} aria-pressed={width === w} aria-label={`Receipt width ${w === "a4" ? "A4" : w + " mm"}`} className={`chip ${width === w ? "bg-emerald-500 text-slate-900" : "bg-slate-200 dark:bg-slate-800"}`} onClick={() => setWidth(w)}>
            {w === "a4" ? "A4 / PDF" : `${w}mm`}</button>))}
        <button className="btn-ghost" onClick={() => window.print()}>Print</button>
        <button className="btn-ghost" onClick={() => downloadPdf(
          `${invoice.invoiceNumber}-${width}.pdf`,
          invoicePdf(invoice, width === "a4" ? "a4" : width === "58" ? "receipt58" : "receipt80",
            { customerName }))}>Download PDF</button>
      </div>
      <div className="mx-auto rounded-[4px] border border-dashed border-slate-300 bg-white p-4 font-mono text-sm text-slate-900"
        style={{ maxWidth: width === "58" ? 220 : width === "80" ? 300 : 560 }}>
        <p className="text-center font-bold">{s.businessName}</p>
        {s.address && <p className="text-center text-xs">{s.address}</p>}
        {s.taxId && <p className="text-center text-xs">Tax ID: {s.taxId}</p>}
        <p className="mt-2 text-center text-xs">Invoice {invoice.invoiceNumber} · {new Date(invoice.issuedAt).toLocaleString("en-IN")}{invoice.status === "credited" ? " · CREDITED/REFUNDED" : invoice.status === "partially_credited" ? " · PARTIALLY CREDITED" : ""}</p>
        <table className="mt-2 w-full text-xs"><tbody>
          {s.items.map((i, idx) => (
            <tr key={idx}><td>{i.productName} ×{i.quantity}</td><td className="text-right">{formatINR(i.lineTotalPaise)}</td></tr>))}
        </tbody></table>
        <div className="mt-2 border-t border-dashed pt-2 text-xs">
          <p className="flex justify-between"><span>Subtotal</span><span>{formatINR(s.subtotalPaise)}</span></p>
          <p className="flex justify-between"><span>Discount</span><span>−{formatINR(s.discountPaise)}</span></p>
          <p className="flex justify-between"><span>Tax</span><span>{formatINR(s.taxPaise)}</span></p>
          <p className="flex justify-between text-base font-bold"><span>Total</span><span>{formatINR(s.totalPaise)}</span></p>
          <p>Paid by: {s.paymentMethod.toUpperCase()} (recorded)</p>
        </div>
        <p className="mt-2 text-center text-xs">{s.receiptFooter}</p>
      </div>
      <p className="no-print mt-1 text-center text-xs text-slate-500">Direct PDF download (selectable text). Thermal-printer hardware support is unverified until hardware testing.</p>
    </div>
  );
}

export function creditNoteHtml(cn: CreditNote): string {
  const s = cn.snapshot;
  const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const rows = s.items.map((i) =>
    `<tr><td>${esc(i.productName)} ×${i.quantity}</td><td style="text-align:right">${formatINR(i.subtotalPaise)}</td>` +
    `<td style="text-align:right">−${formatINR(i.discountPaise)}</td>` +
    `<td style="text-align:right">${formatINR(i.taxPaise)}</td>` +
    `<td style="text-align:right">${formatINR(i.totalPaise)}</td></tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Credit Note ${esc(cn.creditNoteNumber)}</title>` +
    `<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:2rem auto;color:#0f172a}` +
    `table{width:100%;border-collapse:collapse}td,th{padding:.35rem;border-bottom:1px solid #e2e8f0;text-align:left}</style></head><body>` +
    `<h1>${esc(s.businessName)}</h1>${s.address ? `<p>${esc(s.address)}</p>` : ""}` +
    `${s.taxId ? `<p>Tax ID: ${esc(s.taxId)}</p>` : ""}` +
    `<h2>Credit Note ${esc(cn.creditNoteNumber)}</h2>` +
    `<p>Original invoice: ${esc(s.invoiceNumber ?? "—")} · Refund date: ${esc(s.refundDate)}<br>` +
    `Reason: ${esc(s.reason)} · Settlement: ${esc(s.settlementMethod.toUpperCase())} (recorded, not processed)</p>` +
    `<table><thead><tr><th>Item</th><th style="text-align:right">Subtotal</th><th style="text-align:right">Discount</th>` +
    `<th style="text-align:right">Tax adj.</th><th style="text-align:right">Refund</th></tr></thead><tbody>${rows}</tbody></table>` +
    `<p>Subtotal ${formatINR(s.subtotalPaise)} · Discount −${formatINR(s.discountPaise)} · Tax adjustment ${formatINR(s.taxPaise)}</p>` +
    `<p><strong>Total refund: ${formatINR(s.totalPaise)}</strong></p>` +
    `<p style="color:#64748b;font-size:.85em">Original invoice preserved. GST credit-note compliance is not claimed — verify applicable requirements.</p>` +
    `</body></html>`;
}

export function CreditNoteView({ creditNote, reversed }: { creditNote: CreditNote; reversed?: boolean }) {
  const s = creditNote.snapshot;
  return (
    <div className="mt-3">
      <div className="no-print mb-2 flex flex-wrap gap-2">
        <button className="btn-ghost" onClick={() => window.print()}>Print</button>
        <button className="btn-ghost" onClick={() => downloadPdf(
          `${creditNote.creditNoteNumber}.pdf`, creditNotePdf(creditNote, "a4", { reversed }))}>
          Download PDF (A4)</button>
        <button className="btn-ghost" onClick={() => downloadPdf(
          `${creditNote.creditNoteNumber}-80mm.pdf`, creditNotePdf(creditNote, "receipt80", { reversed }))}>
          PDF 80mm</button>
        <button className="btn-ghost" onClick={() =>
          download(`${creditNote.creditNoteNumber}.html`, creditNoteHtml(creditNote), "text/html")}>
          Download HTML</button>
      </div>
      <div className="mx-auto max-w-md rounded-[4px] border border-dashed border-slate-300 bg-white p-4 font-mono text-sm text-slate-900">
        <p className="text-center font-bold">{s.businessName}</p>
        {s.address && <p className="text-center text-xs">{s.address}</p>}
        {s.taxId && <p className="text-center text-xs">Tax ID: {s.taxId}</p>}
        <p className="mt-2 text-center text-xs font-bold">CREDIT NOTE {creditNote.creditNoteNumber}{reversed ? " · REVERSED" : ""}</p>
        <p className="text-center text-xs">Original invoice {s.invoiceNumber ?? "—"} · {s.refundDate}</p>
        <table className="mt-2 w-full text-xs"><tbody>
          {s.items.map((i) => (
            <tr key={i.id}><td>{i.productName} ×{i.quantity}
              <span className="block text-slate-500">disc −{formatINR(i.discountPaise)} · tax {formatINR(i.taxPaise)}</span></td>
              <td className="text-right align-top">{formatINR(i.totalPaise)}</td></tr>))}
        </tbody></table>
        <div className="mt-2 border-t border-dashed pt-2 text-xs">
          <p className="flex justify-between"><span>Subtotal</span><span>{formatINR(s.subtotalPaise)}</span></p>
          <p className="flex justify-between"><span>Discount</span><span>−{formatINR(s.discountPaise)}</span></p>
          <p className="flex justify-between"><span>Tax adjustment</span><span>{formatINR(s.taxPaise)}</span></p>
          <p className="flex justify-between text-base font-bold"><span>Total refund</span><span>{formatINR(s.totalPaise)}</span></p>
          <p>Reason: {s.reason}</p>
          <p>Settlement: {s.settlementMethod.toUpperCase()} (recorded, not processed)</p>
        </div>
      </div>
      <p className="no-print mt-1 text-center text-xs text-slate-500">
        Original invoice preserved. GST credit-note compliance is not claimed.</p>
    </div>
  );
}

type RefundDraftLine = { quantity: number; restock: boolean; condition: RefundCondition };

function Orders({ state, ws, user, apply, run, businessDate }: Ctx & { user: { id: string } }) {
  const promptKey = usePromptIdempotencyKeys();
  const [search, setSearch] = useState(""); const [date, setDate] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [refundingId, setRefundingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, RefundDraftLine>>({});
  const [refundReason, setRefundReason] = useState("");
  const [settlementMethod, setSettlementMethod] = useState<string>("");
  const [accountId, setAccountId] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [lastCreditNote, setLastCreditNote] = useState<CreditNote | null>(null);
  const [historyOrderId, setHistoryOrderId] = useState<string | null>(null);
  const [shownCreditNote, setShownCreditNote] = useState<string | null>(null);
  const [reversingId, setReversingId] = useState<string | null>(null);
  const [reversalMode, setReversalMode] = useState<CreditNoteReversalMode>("document_only");
  const [reversalReason, setReversalReason] = useState("");
  const [reversalRemoveStock, setReversalRemoveStock] = useState(false);
  // ORB-039: clear unauthorized refund/reversal UI state on permission change
  useEffect(() => { if (state.role === "cashier") {
    setRefundingId(null); setDraft({}); setRefundReason(""); setConfirming(false);
    setReversingId(null); setReversalReason(""); setLastCreditNote(null);
  } }, [state.role]);
  const submitReversal = (refundId: string) => {
    if (state.role === "cashier") return;
    const reason = reversalReason.trim(); if (!reason) return;
    const settle = accounts[0];
    const payload = JSON.stringify([reversalMode, reason, reversalRemoveStock, settle?.id]);
    const key = promptKey("idem", `pos-reversal:${refundId}`, payload);
    void run(async () => {
      if (SUPABASE_MODE) {
        await db.rpcReverseCreditNote({ refundId, mode: reversalMode, reason,
          accountId: reversalMode === "repayment_received" ? (settle?.id ?? null) : null,
          settlementMethod: null, removeRestockedStock: reversalRemoveStock,
          idempotencyKey: key });
      } else {
        const r = reverseCreditNote(state.pos, state.ledger, { refundId,
          mode: reversalMode, reason, actorId: user.id, role: state.role as Role,
          businessDate,
          idempotencyKey: key, settlementAccountId: settle?.id,
          removeRestockedStock: reversalRemoveStock });
        apply({ ...state, pos: r.pos, ledger: r.ledger });
      }
      setReversingId(null); setReversalReason("");
    }, "Credit note reversal recorded. Original refund/credit note preserved.");
  };
  const accounts = state.ledger.accounts.filter((a) => a.workspaceId === ws && !a.archivedAt && a.kind === "asset")
    .sort((x, y) => (x.type === "cash" ? 0 : 1) - (y.type === "cash" ? 0 : 1));
  // Directive 014C: cashier order history is own-current-business-day
  // only (demo mirrors the connected loader scope); manager+ see all.
  const orders = scopeOrdersForRole(state.pos.orders, {
      workspaceId: ws, role: state.role as Role, actorId: user.id,
      businessDate,
    })
    .filter((o) => state.role === "cashier" || !date || o.businessDate === date)
    .filter((o) => {
      const inv = state.pos.invoices.find((i) => i.orderId === o.id);
      return !search || (inv?.invoiceNumber ?? "").toLowerCase().includes(search.toLowerCase());
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const openRefund = (orderId: string) => {
    const order = state.pos.orders.find((o) => o.id === orderId)!;
    const { perItem } = remainingRefundable(state.pos, order);
    const next: Record<string, RefundDraftLine> = {};
    for (const x of perItem) {
      next[x.item.productId] = { quantity: x.remainingQuantity, restock: false, condition: "not_returned" };
    }
    setDraft(next); setRefundReason(""); setSettlementMethod(""); setAccountId("");
    setConfirming(false); setLastCreditNote(null); setRefundingId(orderId);
  };

  const selectionsFor = (order: PosOrder): RefundSelection[] => order.items
    .filter((i) => (draft[i.productId]?.quantity ?? 0) > 0)
    .map((i) => {
      const d = draft[i.productId];
      return { orderItemId: i.id, productId: i.productId, quantity: d.quantity,
        restockQuantity: d.restock ? d.quantity : 0,
        condition: d.restock ? "resellable" as const : d.condition };
    });

  const submitRefund = (order: PosOrder) => {
    if (state.role === "cashier") return;
    const reason = refundReason.trim();
    const selections = selectionsFor(order);
    if (!reason || !selections.length || processing) return;
    const settle = accounts.find((a) => a.id === accountId) ?? accounts[0];
    const pay = state.pos.payments.find((p) => p.orderId === order.id);
    const method = (settlementMethod || pay?.method || "cash") as "cash" | "upi" | "card" | "bank";
    setProcessing(true);
    void run(async () => {
      try {
        if (!settle) throw new Error("No settlement account");
        const payload = JSON.stringify([selections, reason, settle.id, method]);
        const key = promptKey("idem", `pos-refund-partial:${order.id}`, payload);
        if (SUPABASE_MODE) {
          if (selections.some((s) => !s.orderItemId)) {
            throw new Error("Order items are missing database IDs — reload and try again");
          }
          const result = await db.rpcPosRefundPartial({
            orderId: order.id,
            items: selections.map((s) => ({ order_item_id: s.orderItemId!,
              quantity: s.quantity, restock_quantity: s.restockQuantity ?? 0,
              condition: s.condition ?? "not_returned" })),
            reason, accountId: settle.id, settlementMethod: method, idempotencyKey: key,
          });
          void result;
          setLastCreditNote(null);
          setRefundingId(null);
          return;
        }
        const r = refundPartial(state.pos, state.ledger, {
          orderId: order.id, selections, reason, actorId: user.id,
          role: state.role as Role, businessDate,
          ledgerAccountId: settle.id, settlementMethod: method, idempotencyKey: key,
        });
        apply({ ...state, pos: r.pos, ledger: r.ledger });
        setLastCreditNote(r.creditNote);
        setRefundingId(null);
      } finally { setProcessing(false); setConfirming(false); }
    }, "Refund recorded; credit note issued (open Refunds history). Original invoice preserved.")
      .catch(() => undefined);
  };

  return (
    <Card>
      <div className="mb-3 grid gap-3 sm:grid-cols-2">
        <div><label htmlFor="os">Search invoice number</label><input id="os" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        {state.role === "cashier"
          ? <p className="self-end text-xs text-slate-500">Your orders for the current business day only.
              Earlier or other staff invoices are manager-mediated.</p>
          : <div><label htmlFor="od">Business date</label><input id="od" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>}
      </div>
      {lastCreditNote && <CreditNoteView creditNote={lastCreditNote} />}
      {orders.length === 0 ? <EmptyState title={state.role === "cashier" ? "No sales by you today yet" : "No orders yet"} hint="Complete a sale in Checkout." /> : (
        <ul className="divide-y divide-slate-100 dark:divide-slate-800">
          {orders.map((o) => { const inv = state.pos.invoices.find((i) => i.orderId === o.id);
            const pay = state.pos.payments.find((p) => p.orderId === o.id);
            const rem = remainingRefundable(state.pos, o);
            const history = (state.pos.refunds ?? []).filter((r) => r.orderId === o.id);
            const canRefund = rem.remainingPaise > 0 && o.status !== "refunded"
              && rem.perItem.some((x) => x.remainingQuantity > 0);
            return (
            <li key={o.id} className="py-2 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span><strong>{inv?.invoiceNumber ?? o.id}</strong> · {o.businessDate} · {o.orderType.replace("_", "-")}
                  <span className="block text-xs text-slate-500">{o.items.map((i) => `${i.productName} ×${i.quantity}`).join(", ") || "Items in invoice snapshot"}
                    {pay ? ` · ${pay.method.toUpperCase()}` : ""}
                    {o.status === "refunded" ? " · REFUNDED" : o.status === "partially_refunded"
                      ? ` · PARTIALLY REFUNDED (${formatINR(rem.refundedPaise)} of ${formatINR(o.totalPaise)})` : ""}
                  </span></span>
                <span className="flex flex-wrap items-center gap-2"><span className="font-semibold">{formatINR(o.totalPaise)}</span>
                  {inv && <button className="btn-ghost" onClick={() => setSelected(selected === inv.id ? null : inv.id)}>Invoice</button>}
                  {state.role !== "cashier" && history.length > 0 && <button className="btn-ghost"
                    onClick={() => setHistoryOrderId(historyOrderId === o.id ? null : o.id)}>
                    Refunds ({history.length})</button>}
                  {canRefund && state.role !== "cashier" && refundingId !== o.id &&
                    <button className="btn-ghost" onClick={() => openRefund(o.id)}>Refund</button>}
                </span>
              </div>
              {historyOrderId === o.id && (
                <div className="mt-2 rounded-[4px] bg-slate-50 p-3 dark:bg-slate-800/50">
                  <h3 className="mb-1 font-semibold">Refund history</h3>
                  <ul className="space-y-1 text-xs">
                    {history.map((r) => {
                      const cn = (state.pos.creditNotes ?? []).find((c) => c.id === r.creditNoteId);
                      const reversal = (state.pos.refundReversals ?? []).find((x) => x.refundId === r.id);
                      return (
                      <li key={r.id} className="flex flex-wrap items-center justify-between gap-2">
                        <span><strong>{r.creditNoteNumber ?? r.invoiceNumber ?? "Legacy refund"}</strong> · {r.businessDate} · {r.reason}
                          · {r.settlementMethod.toUpperCase()} · by {r.authorizedBy}
                          <span className="block text-slate-500">
                            {r.items.map((i) => `${i.productName} ×${i.quantity}${i.restockedQuantity ? ` (restocked ${i.restockedQuantity})` : ""}`).join(", ")}
                          </span></span>
                        <span className="flex items-center gap-2">
                          <span className="font-semibold">−{formatINR(r.totalPaise)}</span>
                          {cn && <button className="btn-ghost" onClick={() =>
                            setShownCreditNote(shownCreditNote === cn.id ? null : cn.id)}>Credit note</button>}
                          {!reversal && state.role !== "cashier" && (
                            <button className="btn-ghost" onClick={() =>
                              setReversingId(reversingId === r.id ? null : r.id)}>Reverse</button>)}
                        </span>
                        {reversal && <span className="w-full text-slate-500">
                          Reversed ({reversal.mode.replace(/_/g, " ")}) · {reversal.businessDate} · {reversal.reason}</span>}
                        {state.role !== "cashier" && reversingId === r.id && !reversal && (
                          <form className="w-full space-y-2 rounded-lg border border-slate-200 p-2 dark:border-slate-700"
                            onSubmit={(e) => { e.preventDefault(); submitReversal(r.id); }}>
                            <label>Reversal type
                              <select value={reversalMode} className="w-full"
                                onChange={(e) => setReversalMode(e.target.value as CreditNoteReversalMode)}>
                                <option value="document_only">Document only — void for reissue, no cash movement</option>
                                <option value="payout_never_made">Erroneous record — payout never made</option>
                                <option value="repayment_received">Customer repaid the refund</option>
                              </select></label>
                            <label>Reason (required)
                              <input value={reversalReason} required className="w-full"
                                onChange={(e) => setReversalReason(e.target.value)} /></label>
                            {reversalMode !== "document_only" && (
                              <label className="flex items-center gap-1">
                                <input type="checkbox" checked={reversalRemoveStock}
                                  onChange={(e) => setReversalRemoveStock(e.target.checked)} />
                                Goods not retained — remove restocked units from stock</label>)}
                            <p className="text-slate-500">Reversing the document alone never increases cash.
                              Ledger moves only for attested payout-never-made / repayment.</p>
                            <button className="btn" disabled={!reversalReason.trim()}>Confirm reversal</button>
                          </form>)}
                        {cn && shownCreditNote === cn.id && <div className="w-full">
                          <CreditNoteView creditNote={cn} reversed={!!reversal} /></div>}
                      </li>); })}
                  </ul>
                  <p className="mt-1 text-xs text-slate-500">
                    Refunded {formatINR(rem.refundedPaise)} · Remaining refundable {formatINR(rem.remainingPaise)}</p>
                </div>
              )}
              {state.role !== "cashier" && refundingId === o.id && (() => {
                const selections = selectionsFor(o);
                let calc: ReturnType<typeof computePartialRefund> | null = null;
                let calcError = "";
                try { calc = selections.length ? computePartialRefund(o, priorRefundsFor(state.pos, o.id), selections) : null; }
                catch (e) { calcError = e instanceof Error ? e.message : "Invalid refund"; }
                return (
                <form className="mt-2 space-y-3 rounded-[4px] border border-slate-200 p-3 dark:border-slate-800"
                  onSubmit={(e) => { e.preventDefault(); if (!confirming) setConfirming(true); else submitRefund(o); }}>
                  <div className="grid grid-cols-3 gap-2 text-center text-xs">
                    <div className="rounded-lg bg-slate-50 p-2 dark:bg-slate-800/50">Paid
                      <span className="block text-sm font-bold">{formatINR(o.totalPaise)}</span></div>
                    <div className="rounded-lg bg-slate-50 p-2 dark:bg-slate-800/50">Already refunded
                      <span className="block text-sm font-bold">{formatINR(rem.refundedPaise)}</span></div>
                    <div className="rounded-lg bg-slate-50 p-2 dark:bg-slate-800/50">Remaining
                      <span className="block text-sm font-bold">{formatINR(rem.remainingPaise)}</span></div>
                  </div>
                  <ul className="space-y-2">
                    {rem.perItem.map(({ item, remainingQuantity }) => {
                      const d = draft[item.productId] ?? { quantity: 0, restock: false, condition: "not_returned" as RefundCondition };
                      const setLine = (patch: Partial<RefundDraftLine>) =>
                        setDraft((prev) => ({ ...prev, [item.productId]: { ...d, ...patch } }));
                      return (
                      <li key={item.productId} className="flex flex-wrap items-center gap-2">
                        <span className="min-w-40 flex-1">{item.productName}
                          <span className="block text-xs text-slate-500">
                            {formatINR(item.unitPricePaise)} + {(item.taxBps / 100)}% tax · {remainingQuantity} refundable</span></span>
                        <span className="flex items-center gap-1">
                          <button type="button" className="btn-ghost min-w-[44px] px-2" aria-label={`Decrease refund ${item.productName}`}
                            onClick={() => setLine({ quantity: Math.max(0, d.quantity - 1) })}>−</button>
                          <input aria-label={`Refund quantity ${item.productName}`} type="number" min={0}
                            max={remainingQuantity} value={d.quantity} className="w-16 text-center"
                            onChange={(e) => setLine({ quantity: Math.max(0,
                              Math.min(remainingQuantity, Number(e.target.value) || 0)) })} />
                          <button type="button" className="btn-ghost min-w-[44px] px-2" aria-label={`Increase refund ${item.productName}`}
                            onClick={() => setLine({ quantity: Math.min(remainingQuantity, d.quantity + 1) })}>+</button>
                        </span>
                        <label className="flex items-center gap-1 text-xs">
                          <input type="checkbox" checked={d.restock} disabled={d.quantity === 0}
                            onChange={(e) => setLine({ restock: e.target.checked,
                              condition: e.target.checked ? "resellable" : "not_returned" })} />
                          Restock (resellable only)</label>
                        {!d.restock && d.quantity > 0 && (
                          <select aria-label={`Return condition ${item.productName}`} value={d.condition}
                            className="w-36" onChange={(e) => setLine({ condition: e.target.value as RefundCondition })}>
                            <option value="not_returned">Not returned</option>
                            <option value="consumed">Consumed</option>
                            <option value="damaged">Damaged</option>
                          </select>)}
                      </li>); })}
                  </ul>
                  <p className="text-xs text-slate-500">Default: no restocking. Tick Restock only when the
                    returned product is confirmed reusable/resellable.</p>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div><label htmlFor={`refund-reason-${o.id}`}>Refund reason (required)</label>
                      <input id={`refund-reason-${o.id}`} value={refundReason} required
                        onChange={(e) => { setRefundReason(e.target.value); setConfirming(false); }}
                        placeholder="e.g. Wrong item served" /></div>
                    <div><label htmlFor={`refund-method-${o.id}`}>Settlement method</label>
                      <select id={`refund-method-${o.id}`} value={settlementMethod}
                        onChange={(e) => { setSettlementMethod(e.target.value); setConfirming(false); }}>
                        <option value="">Original: {(pay?.method ?? "cash").toUpperCase()}</option>
                        <option value="cash">Cash</option><option value="upi">UPI</option>
                        <option value="card">Card</option><option value="bank">Bank</option>
                      </select></div>
                    <div><label htmlFor={`refund-account-${o.id}`}>From account</label>
                      <select id={`refund-account-${o.id}`} value={accountId}
                        onChange={(e) => { setAccountId(e.target.value); setConfirming(false); }}>
                        <option value="">Default: {accounts[0]?.name ?? "none"}</option>
                        {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                      </select></div>
                  </div>
                  {calcError && <p className="text-sm text-red-600" role="alert">{calcError}</p>}
                  {calc && (
                    <dl className="space-y-1 border-t border-slate-200 pt-2 text-sm dark:border-slate-800">
                      <div className="flex justify-between"><dt>Refund subtotal</dt><dd>{formatINR(calc.subtotalPaise)}</dd></div>
                      <div className="flex justify-between"><dt>Discount portion</dt><dd>−{formatINR(calc.discountPaise)}</dd></div>
                      <div className="flex justify-between"><dt>Tax adjustment</dt><dd>{formatINR(calc.taxPaise)}</dd></div>
                      <div className="flex justify-between text-base font-bold"><dt>Refund total</dt><dd>{formatINR(calc.totalPaise)}</dd></div>
                      <div className="flex justify-between text-xs text-slate-500"><dt>Remaining after</dt><dd>{formatINR(calc.remainingAfterPaise)}</dd></div>
                    </dl>)}
                  {confirming && calc && (
                    <p className="rounded-lg bg-amber-50 p-2 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200" role="alert">
                      Confirm refund of {formatINR(calc.totalPaise)} for invoice {inv?.invoiceNumber ?? o.id}?
                      A credit note will be issued; the original invoice stays unchanged.
                      Settlement is recorded only — no payment is processed.</p>)}
                  <div className="flex flex-wrap gap-2">
                    <button className="btn-primary" type="submit"
                      disabled={!refundReason.trim() || !calc || processing}>
                      {processing ? "Processing…" : confirming ? "Confirm refund" : "Review refund"}</button>
                    <button className="btn-ghost" type="button" disabled={processing}
                      onClick={() => { setRefundingId(null); setConfirming(false); }}>Cancel</button>
                  </div>
                </form>); })()}
              {inv && selected === inv.id && <InvoiceView invoice={inv} />}
            </li>); })}
        </ul>)}
      <p className="mt-2 text-xs text-slate-500">Finalized invoices are immutable snapshots. Corrections happen via refund/credit note, never by editing history.</p>
    </Card>
  );
}


function Products({ state, ws, user, apply, run }: Ctx & { user: { id: string } }) {
  const [name, setName] = useState(""); const [price, setPrice] = useState("");
  const [catId, setCatId] = useState(""); const [tax, setTax] = useState("5");
  const [stock, setStock] = useState(""); const [newCat, setNewCat] = useState("");
  const [pricingMode, setPricingMode] = useState<PricingMode>("tax_exclusive");
  const promptKey = usePromptIdempotencyKeys();
  const mutate = (fn: (s: PosAppState) => void, ok: string, remote?: () => Promise<void>) => void run(async () => {
    if (state.role === "cashier") throw new Error("Cashiers cannot edit products.");
    if (SUPABASE_MODE) { if (!remote) throw new Error("Not available in Supabase mode."); await remote(); return; }
    const next = JSON.parse(JSON.stringify(state)) as PosAppState; fn(next); apply(next);
  }, ok);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    mutate((next) => {
      const pricePaise = parseRupees(price);
      if (pricePaise < 0) throw new Error("Price cannot be negative");
      const taxBps = Math.round(Number(tax) * 100);
      if (!Number.isFinite(taxBps) || taxBps < 0 || taxBps > 10000) throw new Error("Tax must be between 0% and 100%");
      const stockQty = stock === "" ? null : Number(stock);
      if (stockQty !== null && (!Number.isSafeInteger(stockQty) || stockQty < 0)) {
        throw new Error("Stock must be a non-negative integer (blank = untracked)");
      }
      next.pos.products.push({
        id: uid("prod"), workspaceId: ws, categoryId: catId || null, name: name.trim(), sku: "",
        pricePaise, taxBps, stockQty, isAvailable: true, archivedAt: null, pricingMode,
      });
    }, "Product added.", async () => {
      const pricePaise = parseRupees(price);
      if (pricePaise < 0) throw new Error("Price cannot be negative");
      const taxBps = Math.round(Number(tax) * 100);
      if (!Number.isFinite(taxBps) || taxBps < 0 || taxBps > 10000) throw new Error("Tax must be between 0% and 100%");
      const stockQty = stock === "" ? null : Number(stock);
      if (stockQty !== null && (!Number.isSafeInteger(stockQty) || stockQty < 0)) throw new Error("Stock must be a non-negative integer (blank = untracked)");
      await db.insertPosProduct({ workspace_id: ws, category_id: catId || null, name: name.trim(),
        price_paise: pricePaise, tax_rate_basis_points: taxBps, stock_quantity: stockQty, is_available: true, pricing_mode: pricingMode });
    });
    setName(""); setPrice("");
  };
  return (
    <div className="space-y-4">
      <Card>
        <h2 className="mb-3 font-semibold">Products</h2>
        {state.role === "cashier" && <p className="mb-3 text-xs text-slate-500">
          Selling catalogue only — product, price and stock administration is manager/owner work.
          Stock is shown as status, not exact quantity.</p>}
        <p className="muted mb-1 text-xs lg:hidden">Scroll sideways — all columns preserved; product name stays pinned.</p><div className="table-scroll max-w-full overflow-x-auto" tabIndex={0} role="region" aria-label="Products table, scrollable"><table className="products-table w-full min-w-[680px] text-sm">
          <thead><tr className="text-left text-slate-500"><th scope="col" className="py-1">Name</th><th scope="col">Category</th><th scope="col">Price</th><th scope="col">Tax</th><th scope="col">Stock</th>{state.role !== "cashier" && <th scope="col">Costing</th>}<th scope="col">Available</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{state.pos.products.filter((p) => p.workspaceId === ws).map((p) => (
            <tr key={p.id} className={`border-t border-slate-100 dark:border-slate-800 ${p.archivedAt ? "opacity-50" : ""}`}>
              <td className="max-w-[220px] break-words py-1 font-medium" title={p.name}>{p.name}{p.archivedAt ? " (archived)" : ""}</td>
              <td>{state.pos.categories.find((c) => c.id === p.categoryId)?.name ?? "—"}</td>
              <td className="whitespace-nowrap tabular-nums">{formatINR(p.pricePaise)}</td><td>{(p.taxBps / 100)}% {(p.pricingMode ?? state.pos.profile.defaultPricingMode ?? "tax_exclusive") === "tax_inclusive" ? "incl." : "excl."}</td>
              <td className="whitespace-nowrap">{p.stockStatus ? stockStatusLabel(p.stockStatus) : stockLabelForRole(p.stockQty, state.role as Role)}</td>
              {state.role !== "cashier" && (
                <td><span className="chip bg-slate-200 dark:bg-slate-800">
                  {p.costingMode ?? (p.stockQty !== null ? "legacy" : "untracked")}</span>
                  <span className="block text-xs text-slate-500">
                    {p.costingMode === "direct"
                      ? (p.inventoryItemId
                        ? `linked: ${(state.pos.inventoryItems ?? []).find((i) => i.id === p.inventoryItemId)?.name ?? "inventory item"}`
                        : "no inventory link")
                      : p.costingMode === "recipe" ? "recipe ingredients"
                      : p.stockQty !== null ? "run cutover in Inventory" : "no consumption"}</span></td>)}
              <td>{p.isAvailable ? "Yes" : "No"}</td>
              <td className="space-x-2 whitespace-nowrap text-right">
                {canAdministerProducts(state.role as Role) && !p.archivedAt && <>
                  <button className="underline" aria-label={`${p.isAvailable ? "Hide" : "Show"} ${p.name}`} onClick={() => mutate((n) => { const x = n.pos.products.find((y) => y.id === p.id); if (x) x.isAvailable = !x.isAvailable; }, "Availability updated.", () => db.updatePosProduct(p.id, { is_available: !p.isAvailable }))}>
                    {p.isAvailable ? "Hide" : "Show"}</button>
                  <button className="underline" aria-label={`Change price for ${p.name}`} onClick={() => { const v = window.prompt(`New price for ${p.name} in ₹:`, String(p.pricePaise / 100));
                    if (v) mutate((n) => { const x = n.pos.products.find((y) => y.id === p.id); if (x) x.pricePaise = parseRupees(v); }, "Price updated. Past invoices keep their snapshot.", () => db.updatePosProduct(p.id, { price_paise: parseRupees(v) })); }}>Price</button>
                  <button className="underline" aria-label={`Archive ${p.name}`} onClick={() => mutate((n) => { const x = n.pos.products.find((y) => y.id === p.id); if (x) x.archivedAt = new Date().toISOString(); }, "Product archived.", () => db.updatePosProduct(p.id, { archived_at: new Date().toISOString() }))}>Archive</button>
                  {state.role !== "cashier" && <button className="underline" aria-label={`Adjust stock for ${p.name}`} onClick={() => {
                    const v = window.prompt(`Set stock for ${p.name} to (current: ${p.stockQty === null ? "untracked" : p.stockQty}):`);
                    if (v === null || v.trim() === "") return;
                    const reason = window.prompt("Reason for stock adjustment (required, audited):");
                    if (!reason) return;
                    void run(async () => {
                      const resultingQty = Number(v);
                      const key = promptKey("adj", `stock:${p.id}`, `${v}:${reason}`);
                      if (SUPABASE_MODE) {
                        await db.rpcAdjustInventory({ workspaceId: ws, productId: p.id, resultingQty, reason, idempotencyKey: key });
                      } else {
                        const r = adjustInventory(state.pos, state.ledger, {
                          workspaceId: ws, productId: p.id, resultingQty, reason,
                          actorId: user.id, role: state.role as Role, idempotencyKey: key,
                        });
                        apply({ ...state, pos: r.pos, ledger: r.ledger });
                      }
                    }, "Stock adjusted (audited).");
                  }}>Stock</button>}
                </>}
              </td></tr>))}
          </tbody></table></div>
      </Card>
      {state.role !== "cashier" && (state.pos.inventoryAdjustments ?? []).length > 0 && (
        <Card>
          <h2 className="mb-2 font-semibold">Inventory history</h2>
          <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-800">
            {[...(state.pos.inventoryAdjustments ?? [])].reverse().slice(0, 20).map((a) => (
              <li key={a.id} className="flex flex-wrap justify-between gap-2 py-1">
                <span>{state.pos.products.find((x) => x.id === a.productId)?.name ?? a.productId}
                  <span className="block text-xs text-slate-500">{a.reason} · by {a.actorId}</span></span>
                <span className="font-semibold">{a.deltaQty >= 0 ? "+" : ""}{a.deltaQty} → {a.resultingQty}</span>
              </li>))}
          </ul>
        </Card>)}
      {canAdministerProducts(state.role as Role) && (
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <h2 className="mb-3 font-semibold">Add product</h2>
          <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
            <div><label htmlFor="pn">Name</label><input id="pn" required value={name} onChange={(e) => setName(e.target.value)} /></div>
            <div><label htmlFor="pp">Price (₹)</label><input id="pp" required inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} /></div>
            <div><label htmlFor="pc">Category</label>
              <select id="pc" value={catId} onChange={(e) => setCatId(e.target.value)}>
                <option value="">None</option>
                {state.pos.categories.filter((c) => !c.archivedAt).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select></div>
            <div><label htmlFor="pt">Tax %</label><input id="pt" inputMode="decimal" value={tax} onChange={(e) => setTax(e.target.value)} /></div>
            <div><label htmlFor="ps">Stock qty (blank = untracked)</label><input id="ps" type="number" min={0} value={stock} onChange={(e) => setStock(e.target.value)} /></div>
            <div><label htmlFor="pmode">Pricing mode</label>
              <select id="pmode" value={pricingMode} onChange={(e) => setPricingMode(e.target.value as PricingMode)}>
                <option value="tax_exclusive">Tax-exclusive</option>
                <option value="tax_inclusive">Tax-inclusive</option>
              </select></div>
            <div className="flex items-end"><button className="btn w-full justify-center">Add product</button></div>
          </form>
        </Card>
        <Card>
          <h2 className="mb-3 font-semibold">Categories</h2>
          <div className="flex gap-2">
            <input aria-label="New category" placeholder="New category" value={newCat} onChange={(e) => setNewCat(e.target.value)} />
            <button className="btn" onClick={() => { if (!newCat.trim()) return;
              mutate((n) => { n.pos.categories.push({ id: uid("pcat"), workspaceId: ws, name: newCat.trim(), archivedAt: null }); }, "Category added.", () => db.insertPosCategory(ws, newCat.trim())); setNewCat(""); }}>Add</button>
          </div>
          <p className="mt-2 text-sm text-slate-500">{state.pos.categories.filter((c) => !c.archivedAt).map((c) => c.name).join(" · ")}</p>
          <p className="mt-2 text-xs text-slate-500">Suppliers live in the Suppliers tab. Costing mode is set by the Inventory tab: recipe activation switches a product to recipe costing, and the legacy stock cutover switches tracked products to direct inventory stock. Costs/margins are manager-only and never shown to cashiers or on invoices.</p>
        </Card>
      </div>)}
    </div>
  );
}

function Expenses({ state, ws, user, apply, run, businessDate }: Ctx & { user: { id: string } }) {
  const [label, setLabel] = useState("Rent"); const [amount, setAmount] = useState("");
  const [vendor, setVendor] = useState(""); const [method, setMethod] = useState<"cash" | "upi" | "card">("cash");
  const [accountId, setAccountId] = useState(""); const [supplierId, setSupplierId] = useState("");
  const accounts = state.ledger.accounts.filter((a) => a.workspaceId === ws && !a.archivedAt && a.kind === "asset");
  const expenseKey = useFormIdempotencyKey("exp",
    JSON.stringify([label, amount, vendor, method, accountId, supplierId]));
  const expenses = state.ledger.transactions.filter((t) => t.workspaceId === ws && (t.type === "business_expense" || t.type === "expense"))
    .sort((a, b) => b.occurredOn.localeCompare(a.occurredOn));
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const settle = accountId || accounts[0]?.id;
      if (!settle) throw new Error("Add a business account first");
      const amountPaise = parseRupees(amount); const key = expenseKey;
      if (SUPABASE_MODE) {
        const expenseId = await db.rpcPosExpense({ workspaceId: ws, categoryLabel: label, amountPaise, expenseDate: businessDate, paymentMethod: method, accountId: settle, vendor, notes: "", idempotencyKey: key });
        if (supplierId && expenseId) await db.rpcLinkExpenseSupplier(expenseId, supplierId);
      }
      else {
        const cat = state.ledger.categories.find((c) => c.workspaceId === ws && c.kind === "expense" && c.name.toLowerCase().includes(label.toLowerCase()))
          ?? state.ledger.categories.find((c) => c.workspaceId === ws && c.name === "Other Expense");
        const r = postTransaction(state.ledger, { workspaceId: ws, type: "expense", accountId: settle, categoryId: cat?.id ?? null,
          amountPaise, occurredOn: businessDate, description: `${label}${vendor ? ` — ${vendor}` : ""}`,
          notes: supplierId ? `supplier:${supplierId}` : undefined,
          actorId: user.id, idempotencyKey: key });
        apply({ ...state, ledger: r.state });
      }
      setAmount(""); setVendor("");
    }, "Business expense recorded in the ledger.");
  };
  if (state.role === "cashier") return <EmptyState title="Cashiers cannot view or record business expenses" hint="Switch to owner role (demo) or sign in as owner/manager." />;
  return (
    <div className="space-y-4">
      <Card>
        <h2 className="mb-3 font-semibold">Record business expense</h2>
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div><label htmlFor="el">Category</label>
            <select id="el" value={label} onChange={(e) => setLabel(e.target.value)}>
              {["Rent", "Utilities", "Salaries", "Maintenance", "Transport", "Supplies", "Other"].map((c) => <option key={c}>{c}</option>)}
            </select></div>
          <div><label htmlFor="ea">Amount (₹)</label><input id="ea" required inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></div>
          <div><label htmlFor="ev">Vendor (optional)</label><input id="ev" value={vendor} onChange={(e) => setVendor(e.target.value)} /></div>
          <div><label htmlFor="em">Paid by</label>
            <select id="em" value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
              <option value="cash">Cash</option><option value="upi">UPI</option><option value="card">Card</option></select></div>
          <div><label htmlFor="eacc">From account</label>
            <select id="eacc" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">Default: {accounts[0]?.name ?? "none"}</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select></div>
          <div><label htmlFor="esup">Supplier (optional)</label>
            <select id="esup" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              <option value="">None</option>
              {state.pos.suppliers.filter((x) => !x.archivedAt).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select></div>
          <div className="flex items-end"><button className="btn w-full justify-center">Record expense</button></div>
        </form>
      </Card>
      <Card>
        <h2 className="mb-2 font-semibold">Recent expenses</h2>
        {expenses.length === 0 ? <EmptyState title="No expenses recorded" /> : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {expenses.slice(0, 20).map((t) => (
              <li key={t.id} className="flex justify-between py-2 text-sm"><span>{t.description}<span className="block text-xs text-slate-500">{t.occurredOn}</span></span>
                <span className="font-semibold">{formatINR(Math.abs(state.ledger.entries.filter((e) => e.transactionId === t.id).reduce((s, e) => s + e.amountPaise, 0)))}</span></li>))}
          </ul>)}
      </Card>
    </div>
  );
}

function Reports({ state, ws, businessDate }: { state: PosAppState; ws: string; businessDate: string }) {
  const timezone = state.pos.profile.timezone || "Asia/Kolkata";
  const month = businessDate.slice(0, 7);
  const flows = monthlyFlows(state.ledger, ws, month);
  const days = useMemo(() => state.role === "cashier" ? []
    : lastBusinessDatesEnding(businessDate, 7).map((iso) => {
      const s = dailySales(state.pos, ws, iso);
      return { label: iso.slice(5), value: s.netPaise, display: formatINR(s.netPaise) };
    }), [state.pos, state.role, ws, businessDate]);
  // Directive 014C defense-in-depth: nav already hides Reports for
  // cashiers; never render store aggregates/exports for them here.
  if (state.role === "cashier") return (
    <EmptyState title="Cashiers cannot access store reports or exports"
      hint="Your own sales for today are on the dashboard." />);
  const monthReport = posSalesReport(state.pos, ws, `${month}-01`, `${month}-31`);
  const taxRows = posTaxSummary(state.pos, ws, `${month}-01`, `${month}-31`);
  // Includes legacy full refunds so list/CSV match headline count+amount.
  const refundHistory = refundReportEntries(state.pos, ws, `${month}-01`, `${month}-31`);
  const exportRefundsCsv = () => {
    if (!canExportCsv(state.role as Role)) return;
    const rows: (string | number)[][] = [["credit_note", "invoice", "refund_date", "reason",
      "settlement_method", "authorized_by", "subtotal_paise", "discount_paise", "tax_paise", "total_paise"]];
    for (const r of refundHistory) rows.push([r.creditNoteNumber ?? "", r.invoiceNumber ?? "", r.businessDate,
      r.reason, r.settlementMethod, r.authorizedBy, r.subtotalPaise, r.discountPaise, r.taxPaise, r.totalPaise]);
    download("orbis-pos-refunds.csv", toCsv(rows), "text/csv");
  };
  const exportCsv = () => {
    if (!canExportCsv(state.role as Role)) return;
    const rows: (string | number)[][] = [["invoice", "date", "type", "status", "subtotal_paise", "discount_paise", "tax_paise", "total_paise"]];
    for (const o of state.pos.orders.filter((x) => x.workspaceId === ws)) {
      const inv = state.pos.invoices.find((i) => i.orderId === o.id);
      rows.push([inv?.invoiceNumber ?? "", o.businessDate, o.orderType, o.status, o.subtotalPaise, o.discountPaise, o.taxPaise, o.totalPaise]);
    }
    download("orbis-pos-orders.csv", toCsv(rows), "text/csv");
  };
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label={`Sales receipts ${month}`} value={formatINR(flows.incomePaise)} sub="Ledger sale entries" tone="pos" />
        <Stat label={`Expenses ${month}`} value={formatINR(flows.expensePaise)} tone="neg" />
        {canViewManagementPnl(state.role as Role)
          ? <Stat label="Cash result (simplified)" value={formatINR(flows.incomePaise - flows.expensePaise)} sub="Owner only · not statutory profit — no COGS/depreciation" />
          : <Stat label="Cash result" value="Owner only" sub="Management P&L is owner-only" />}
        <Stat label="Orders total" value={String(state.pos.orders.filter((o) => o.workspaceId === ws && o.status === "completed").length)} />
      </div>
      <Card><BarChart title={`Daily net sales, last 7 days (${timezone})`} data={days} /></Card>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label={`Gross sales ${month}`} value={formatINR(monthReport.grossPaise)} sub={`${monthReport.orderCount} order(s)`} />
        <Stat label={`Refunds ${month}`} value={formatINR(monthReport.refundsPaise)} sub={`${monthReport.refundCount} refund(s)`} tone={monthReport.refundsPaise ? "neg" : undefined} />
        <Stat label={`Net sales ${month}`} value={formatINR(monthReport.netPaise)} tone="pos" />
        <Stat label={`Net tax ${month}`} value={formatINR(monthReport.taxPaise)} sub={`Discounts ${formatINR(monthReport.discountPaise)}`} />
      </div>
      <Card>
        <h2 className="mb-2 font-semibold">Tax summary by rate ({month})</h2>
        {taxRows.length === 0 ? <p className="text-sm text-slate-500">No taxed sales this month.</p> : (
          <table className="w-full text-sm"><thead><tr className="text-left text-slate-500">
            <th className="py-1">Rate</th><th>Sale tax</th><th>Refund tax</th><th>Net tax</th></tr></thead>
            <tbody>{taxRows.map((t) => (
              <tr key={t.taxBps} className="border-t border-slate-100 dark:border-slate-800">
                <td className="py-1">{t.taxBps / 100}%</td><td>{formatINR(t.grossTaxPaise)}</td>
                <td>−{formatINR(t.refundTaxPaise)}</td><td className="font-semibold">{formatINR(t.netTaxPaise)}</td></tr>))}
            </tbody></table>)}
        <p className="mt-1 text-xs text-slate-500">Arithmetic summary only — GST compliance is not claimed.</p>
      </Card>
      <Card>
        <h2 className="mb-2 font-semibold">Refund report ({month})</h2>
        {refundHistory.length === 0 ? <p className="text-sm text-slate-500">No refunds this month.</p> : (
          <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-800">
            {refundHistory.map((r) => (
              <li key={r.id} className="flex flex-wrap justify-between gap-2 py-1">
                <span><strong>{r.creditNoteNumber ?? r.invoiceNumber ?? "Legacy refund"}</strong> · {r.businessDate} · {r.reason}
                  <span className="block text-xs text-slate-500">
                    {r.items.map((i) => `${i.productName} ×${i.quantity}`).join(", ")} · {r.settlementMethod.toUpperCase()}</span></span>
                <span className="font-semibold">−{formatINR(r.totalPaise)}</span></li>))}
          </ul>)}
        <button className="btn-ghost mt-2" onClick={exportRefundsCsv}>Export refunds CSV</button>
      </Card>
      <ProfitabilityCard state={state} ws={ws} businessDate={businessDate} />
      <Card>
        <h2 className="mb-2 font-semibold">Export</h2>
        <button className="btn" onClick={exportCsv}>Export orders CSV</button>
        <p className="mt-2 text-xs text-slate-500">Sales figures are only as complete as what staff record. No GST/statutory compliance is claimed — verify with official sources before real-world invoicing.</p>
      </Card>
    </div>
  );
}

function ProfitabilityCard({ state, ws, businessDate }: { state: PosAppState; ws: string; businessDate: string }) {
  const [kind, setKind] = useState<"daily" | "weekly" | "monthly" | "custom">("monthly");
  const today = businessDate;
  const [from, setFrom] = useState(`${today.slice(0, 7)}-01`);
  const [to, setTo] = useState(today);
  const [remote, setRemote] = useState<Record<string, unknown> | null>(null);
  const range = kind === "custom" ? { fromDate: from, toDate: to } : periodRange(kind, today);
  useEffect(() => {
    if (!SUPABASE_MODE || state.role === "cashier") return;
    let live = true;
    db.rpcProfitabilityReport(ws, range.fromDate, range.toDate)
      .then((r) => { if (live) setRemote(r); }).catch(() => { if (live) setRemote(null); });
    return () => { live = false; };
  }, [ws, range.fromDate, range.toDate, state.role]);
  if (state.role === "cashier") return (
    <Card><h2 className="mb-2 font-semibold">Profitability</h2>
      <p className="text-sm text-slate-500">Cashiers cannot access costs, margins or profitability.</p></Card>);
  const role = state.role as Role;
  const report = SUPABASE_MODE ? null : profitabilityReport(state.pos,
    { workspaceId: ws, fromDate: range.fromDate, toDate: range.toDate, role });
  const analytics = SUPABASE_MODE ? null : inventoryAnalytics(state.pos,
    { workspaceId: ws, fromDate: range.fromDate, toDate: range.toDate, role });
  const t = report?.total;
  const num = (k: string) => Number(remote?.[k] ?? 0);
  return (
    <Card>
      <h2 className="mb-2 font-semibold">Profitability (Stage C)</h2>
      <p className="mb-3 text-xs text-slate-500">Fully-costed profit uses fully-costed revenue and
        COGS only. Partially/uncosted revenue is separate — unknown cost is never zero.
        Management reporting only, not statutory/GST.</p>
      <div className="mb-3 flex flex-wrap gap-2">
        {(["daily", "weekly", "monthly", "custom"] as const).map((k) => (
          <button key={k} className={kind === k ? "btn" : "btn-ghost"} onClick={() => setKind(k)}>{k}</button>))}
        {kind === "custom" && (<>
          <input type="date" aria-label="From date" value={from} onChange={(e) => setFrom(e.target.value)} />
          <input type="date" aria-label="To date" value={to} onChange={(e) => setTo(e.target.value)} /></>)}
        <span className="self-center text-xs text-slate-500">{range.fromDate} → {range.toDate} ({state.pos.profile.timezone})</span>
      </div>
      {SUPABASE_MODE ? (remote ? (<>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Net revenue (ex-tax)" value={formatINR(num("total_net_revenue_paise"))} />
          <Stat label="Fully-costed net revenue" value={formatINR(num("fully_costed_net_revenue_paise"))}
            sub={`Partial ${formatINR(num("partially_costed_net_revenue_paise"))} · Uncosted ${formatINR(num("uncosted_net_revenue_paise"))}`} />
          <Stat label="Known COGS" value={formatINR(num("known_cogs_paise"))} />
          <Stat label="Fully-costed gross profit" value={formatINR(num("fully_costed_gross_profit_paise"))}
            sub={remote.fully_costed_gross_margin_bps == null ? `Margin N/A · ${String(remote.completeness ?? "")}`
              : `Margin ${(Number(remote.fully_costed_gross_margin_bps) / 100).toFixed(1)}% · ${String(remote.completeness ?? "")}`} />
        </div>
        {remote.completeness === "incomplete" && <p className="mt-2 text-xs text-amber-600">
          Incomplete cost coverage: fully-costed profit/margin apply to fully-costed sales only;
          partially/uncosted revenue shown separately. Unknown cost is not zero.</p>}
        {([["By product", remote.by_product], ["By category", remote.by_category]] as const).map(([title, rows]) => {
          const list = Array.isArray(rows) ? rows as Record<string, unknown>[] : [];
          return list.length > 0 && (
            <table key={title} className="mt-3 w-full text-sm"><thead><tr className="text-left text-slate-500">
              <th className="py-1">{title}</th><th>Qty</th><th>Net revenue</th><th>Known COGS</th><th>Margin</th></tr></thead>
              <tbody>{list.map((r) => (
                <tr key={String(r.key)} className="border-t border-slate-100 dark:border-slate-800">
                  <td className="py-1">{String(r.name ?? "")}</td><td>{Number(r.qty_sold ?? 0)}</td>
                  <td>{formatINR(Number(r.total_net_revenue_paise ?? 0))}</td>
                  <td>{formatINR(Number(r.known_cogs_paise ?? 0))}</td>
                  <td>{r.fully_costed_gross_margin_bps == null ? "N/A"
                    : `${(Number(r.fully_costed_gross_margin_bps) / 100).toFixed(1)}%`}</td></tr>))}
              </tbody></table>);
        })}
      </>) : <p className="text-sm text-slate-500">Loading profitability… (requires Stage C migration)</p>
      ) : t && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Net revenue (ex-tax)" value={formatINR(t.totalNetRevenuePaise)} />
            <Stat label="Fully-costed net revenue" value={formatINR(t.fullyCostedNetRevenuePaise)}
              sub={`Partial ${formatINR(t.partiallyCostedNetRevenuePaise)} · Uncosted ${formatINR(t.uncostedNetRevenuePaise)}`} />
            <Stat label="Known COGS" value={formatINR(t.knownCogsPaise)} />
            <Stat label="Fully-costed gross profit" value={formatINR(t.fullyCostedGrossProfitPaise)}
              sub={t.fullyCostedGrossMarginBps === null ? "Margin N/A" : `Margin ${(t.fullyCostedGrossMarginBps / 100).toFixed(1)}% · ${t.completeness}`} />
          </div>
          {report!.warnings.map((w) => <p key={w} className="mt-2 text-xs text-amber-600">{w}</p>)}
          {report!.byProduct.length > 0 && (
            <table className="mt-3 w-full text-sm"><thead><tr className="text-left text-slate-500">
              <th className="py-1">Product</th><th>Qty</th><th>Net revenue</th><th>Known COGS</th><th>Margin</th></tr></thead>
              <tbody>{report!.byProduct.map((r) => (
                <tr key={r.key} className="border-t border-slate-100 dark:border-slate-800">
                  <td className="py-1">{r.name}</td><td>{r.qtySold}</td>
                  <td>{formatINR(r.totalNetRevenuePaise)}</td><td>{formatINR(r.knownCogsPaise)}</td>
                  <td>{r.fullyCostedGrossMarginBps === null ? "N/A" : `${(r.fullyCostedGrossMarginBps / 100).toFixed(1)}%`}</td></tr>))}
              </tbody></table>)}
          {report!.byCategory.length > 0 && (
            <table className="mt-3 w-full text-sm"><thead><tr className="text-left text-slate-500">
              <th className="py-1">By category</th><th>Qty</th><th>Net revenue</th><th>Known COGS</th><th>Margin</th></tr></thead>
              <tbody>{report!.byCategory.map((r) => (
                <tr key={r.key} className="border-t border-slate-100 dark:border-slate-800">
                  <td className="py-1">{r.name}</td><td>{r.qtySold}</td>
                  <td>{formatINR(r.totalNetRevenuePaise)}</td><td>{formatINR(r.knownCogsPaise)}</td>
                  <td>{r.fullyCostedGrossMarginBps === null ? "N/A" : `${(r.fullyCostedGrossMarginBps / 100).toFixed(1)}%`}</td></tr>))}
              </tbody></table>)}
          {analytics && <p className="mt-2 text-xs text-slate-500">
            Inventory known value {formatINR(analytics.valuation.totalKnownValuePaise)} ·
            Turnover {analytics.turnover === null ? "N/A" : analytics.turnover} ({analytics.turnoverBasis}) ·
            Wastage {formatINR(analytics.wastage.totalKnownCostPaise)} ·
            Reorder suggestions {analytics.reorderSuggestions.length} (advisory only)</p>}
          <div className="mt-3 flex gap-2">
            <button className="btn-ghost" onClick={() =>
              download("orbis-profitability.csv", profitabilityCsv(report!, role), "text/csv")}>
              Export profitability CSV</button>
            <button className="btn-ghost" onClick={() =>
              download("orbis-supplier-ageing.csv",
                supplierAgeingCsv(state.pos, { workspaceId: ws, asOf: range.toDate, role }), "text/csv")}>
              Export supplier ageing CSV</button>
          </div>
        </>)}
    </Card>);
}

function Settings({ state, ws, user, apply, run, setLocal, businessDate }: { state: PosAppState; ws: string; user: { id: string; email: string }; apply: (s: PosAppState) => void;
  run: Ctx["run"]; setLocal: React.Dispatch<React.SetStateAction<PosAppState>>; businessDate: string }) {
  const [profile, setProfile] = useState(state.pos.profile);
  const [accName, setAccName] = useState(""); const [accOpening, setAccOpening] = useState("0");
  if (state.role === "cashier") return <EmptyState title="Cashiers cannot access business settings or staff management" />;
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      if (SUPABASE_MODE) {
        const ownerDaySettings = canChangeBusinessDaySettings(state.role as Role);
        await db.upsertBusinessProfile({ workspace_id: profile.workspaceId, display_name: profile.name.trim(),
          address: profile.address || null, phone: profile.phone || null, email: profile.email || null,
          tax_identifier: profile.taxId || null, receipt_footer: profile.receiptFooter || null,
          default_pricing_mode: profile.defaultPricingMode ?? "tax_exclusive",
          // ORB-110: cutoff is owner-only in the DB; admins save the
          // unchanged value, owners save their chosen cutoff.
          business_day_cutoff: ownerDaySettings
            ? (profile.businessDayCutoff || "00:00")
            : (state.pos.profile.businessDayCutoff || "00:00") });
        if (ownerDaySettings && profile.timezone !== state.pos.profile.timezone) {
          await db.updateWorkspaceTimezone(profile.workspaceId, profile.timezone);
        }
        return;
      }
      apply({ ...state, pos: { ...state.pos, profile } });
    }, "Business profile saved. Existing invoices keep their snapshot.");
  };
  const addAccount = () => void run(async () => {
    if (SUPABASE_MODE) {
      await db.rpcCreateBusinessAccount({ workspaceId: state.pos.profile.workspaceId, name: accName.trim(),
        openingPaise: parseRupees(accOpening || "0"), openedOn: businessDate,
        idempotencyKey: `pos-acc:${accName.trim().toLowerCase()}:${accOpening}` });
      setAccName(""); return;
    }
    const { createAccountWithOpening } = await import("@orbis/personal");
    const r = createAccountWithOpening(state.ledger, { workspaceId: state.pos.profile.workspaceId, name: accName, type: "bank",
      openingPaise: parseRupees(accOpening || "0"), openingOn: businessDate, actorId: "demo-owner", idempotencyKey: `pos-acc:${accName.trim().toLowerCase()}:${accOpening}` });
    apply({ ...state, ledger: r.state }); setAccName("");
  }, "Business account added.");
  return (
    <div className="space-y-4">
      <Card>
        <h2 className="mb-3 font-semibold">Business profile</h2>
        <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
          <div><label htmlFor="bn">Business name</label><input id="bn" value={profile.name} onChange={(e) => setProfile({ ...profile, name: e.target.value })} /></div>
          <div><label htmlFor="ba">Address</label><input id="ba" value={profile.address} onChange={(e) => setProfile({ ...profile, address: e.target.value })} /></div>
          <div><label htmlFor="bp">Phone</label><input id="bp" value={profile.phone} onChange={(e) => setProfile({ ...profile, phone: e.target.value })} /></div>
          <div><label htmlFor="be">Email</label><input id="be" type="email" value={profile.email} onChange={(e) => setProfile({ ...profile, email: e.target.value })} /></div>
          <div><label htmlFor="bt">Tax ID / GSTIN (only if you have one — never invented)</label><input id="bt" value={profile.taxId} onChange={(e) => setProfile({ ...profile, taxId: e.target.value })} /></div>
          <div><label htmlFor="bf">Receipt footer</label><input id="bf" value={profile.receiptFooter} onChange={(e) => setProfile({ ...profile, receiptFooter: e.target.value })} /></div>
          <div><label htmlFor="bpre">Invoice prefix</label><input id="bpre" value={profile.invoicePrefix} onChange={(e) => setProfile({ ...profile, invoicePrefix: e.target.value })} /></div>
          <div><label htmlFor="btz">Business timezone{canChangeBusinessDaySettings(state.role as Role) ? "" : " (owner only)"}</label>
            <select id="btz" value={profile.timezone}
              disabled={!canChangeBusinessDaySettings(state.role as Role)}
              onChange={(e) => setProfile({ ...profile, timezone: e.target.value })}>
              <option value="Asia/Kolkata">Asia/Kolkata (default)</option>
              <option value="UTC">UTC</option>
              <option value="Asia/Dubai">Asia/Dubai</option>
              <option value="Asia/Singapore">Asia/Singapore</option>
            </select></div>
          <div><label htmlFor="bcutoff">Business-day cutoff{canChangeBusinessDaySettings(state.role as Role) ? "" : " (owner only)"}</label>
            <input id="bcutoff" type="time" value={profile.businessDayCutoff ?? "00:00"}
              disabled={!canChangeBusinessDaySettings(state.role as Role)}
              onChange={(e) => setProfile({ ...profile, businessDayCutoff: e.target.value })} />
            <span className="block text-xs text-slate-500">
              Sales before the cutoff belong to the previous business day.
              Timezone/cutoff changes are owner-only, audited, and never
              rewrite existing orders.</span></div>
          <div><label htmlFor="bpricing">Default pricing mode</label>
            <select id="bpricing" value={profile.defaultPricingMode ?? "tax_exclusive"}
              onChange={(e) => setProfile({ ...profile, defaultPricingMode: e.target.value as PricingMode })}>
              <option value="tax_exclusive">Tax-exclusive (tax added)</option>
              <option value="tax_inclusive">Tax-inclusive (tax inside price)</option>
            </select></div>
          <div className="flex items-end"><button className="btn w-full justify-center">Save profile</button></div>
        </form>
      </Card>
      <Card>
        <h2 className="mb-2 font-semibold">Business accounts (ledger)</h2>
        <ul className="text-sm">{state.ledger.accounts.filter((a) => a.workspaceId === state.pos.profile.workspaceId).map((a) => (
          <li key={a.id} className="flex justify-between py-1"><span>{a.name} ({a.type})</span>
            {canViewBusinessBalances(state.role as Role)
              ? <span className="font-semibold">{formatINR(accountBalance(state.ledger, a.id))}</span>
              : <span className="text-xs text-slate-500">balance owner-only</span>}</li>))}</ul>
        {canViewBusinessBalances(state.role as Role) ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <input aria-label="Account name" placeholder="New account name" value={accName} onChange={(e) => setAccName(e.target.value)} className="w-56" />
          <input aria-label="Opening balance" placeholder="Opening ₹" value={accOpening} onChange={(e) => setAccOpening(e.target.value)} className="w-32" />
          <button className="btn" disabled={!accName.trim()} onClick={addAccount}>Add account</button>
        </div>) : <p className="mt-2 text-xs text-slate-500">
          Business balances and opening balances are owner-only (Directive 014C).</p>}
      </Card>
      <StaffPanel state={state} ws={ws} user={user} apply={apply} run={run} setLocal={setLocal} />
    </div>
  );
}

function Customers({ state, ws, user, apply, run }: Ctx & { user: { id: string } }) {
  const [query, setQuery] = useState("");
  const [name, setName] = useState(""); const [phone, setPhone] = useState("");
  const [email, setEmail] = useState(""); const [selectedId, setSelectedId] = useState<string | null>(null);
  const isCashier = state.role === "cashier";
  const [lookupResults, setLookupResults] = useState<{ id: string; name: string; phone: string }[]>([]);
  useEffect(() => {
    if (!SUPABASE_MODE || !isCashier
        || query.trim().length < CASHIER_CUSTOMER_LOOKUP_MIN_QUERY) {
      setLookupResults([]); return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      void db.rpcCustomerLookup(ws, query)
        .then((rows) => { if (live) setLookupResults(rows); })
        .catch(() => { if (live) setLookupResults([]); });
    }, 300);
    return () => { live = false; window.clearTimeout(timer); };
  }, [query, isCashier, ws]);
  // Directive 014C: cashier lookup is search-first, minimum/masked
  // (name + masked phone, no email/notes/history/totals, no bulk list).
  const customers = SUPABASE_MODE && isCashier
    ? lookupResults.map((c) => ({ ...c, email: "" }))
    : customerLookupForRole(state.pos.customers ?? [],
        { workspaceId: ws, role: state.role as Role, query });
  const add = () => void run(async () => {
    if (SUPABASE_MODE) {
      await db.rpcCreateCustomer({ workspaceId: ws, name: name.trim(),
        phone: phone.trim(), email: email.trim(), role: state.role });
    } else {
      const r = createCustomer(state.pos, state.ledger, { workspaceId: ws,
        name, phone, email: isCashier ? "" : email, actorId: user.id,
        role: state.role as Role });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
    setName(""); setPhone(""); setEmail("");
  }, "Customer saved. Attach at checkout (optional).");
  const selected = !isCashier && selectedId ? (() => {
    try { return customerHistory(state.pos, ws, selectedId, state.role as Role); } catch { return null; }
  })() : null;
  return (
    <div className="space-y-4">
      <Card>
        <h2 className="mb-2 font-semibold">Customers</h2>
        <p className="mb-3 text-xs text-slate-500">{isCashier
          ? "Lookup only: search by name or phone to attach a customer at checkout. Contact details are masked; history, totals and exports are manager/owner surfaces."
          : "Optional records, minimized: name plus optional phone/email. Workspace-isolated; invoices keep a snapshot as issued."}</p>
        <div className="grid gap-3 sm:grid-cols-4">
          <div><label htmlFor="cq">Search</label>
            <input id="cq" value={query} onChange={(e) => setQuery(e.target.value)}
              placeholder={isCashier ? `Name or phone (min. ${CASHIER_CUSTOMER_LOOKUP_MIN_QUERY} characters)` : "Name, phone or email"} /></div>
          <div><label htmlFor="cn-name">Name</label>
            <input id="cn-name" value={name} onChange={(e) => setName(e.target.value)} /></div>
          <div><label htmlFor="cn-phone">Phone (optional)</label>
            <input id="cn-phone" value={phone} onChange={(e) => setPhone(e.target.value)} /></div>
          {!isCashier && <div><label htmlFor="cn-email">Email (optional)</label>
            <input id="cn-email" value={email} onChange={(e) => setEmail(e.target.value)} /></div>}
        </div>
        <div className="mt-3 flex gap-2">
          <button className="btn" disabled={!name.trim()} onClick={add}>Add customer</button>
          {canExportCsv(state.role as Role) && (
            <button className="btn-ghost" onClick={() =>
              download("orbis-pos-customers.csv",
                exportCustomersCsv(state.pos, ws, state.role as Role), "text/csv")}>
              Export CSV</button>)}
        </div>
      </Card>
      <Card>
        {customers.length === 0
          ? <EmptyState title={isCashier && query.trim().length < CASHIER_CUSTOMER_LOOKUP_MIN_QUERY ? "Search to look up a customer" : "No customers match"}
              hint={isCashier ? "Cashiers do not see the full customer list." : "Add one above, or sell to walk-ins."} />
          : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {customers.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span><strong>{c.name}</strong>
                  <span className="block text-xs text-slate-500">
                    {[c.phone, c.email].filter(Boolean).join(" · ") || "No contact details"}</span></span>
                <span className="flex gap-2">
                  {!isCashier && <button className="btn-ghost" onClick={() =>
                    setSelectedId(selectedId === c.id ? null : c.id)}>History</button>}
                  {(state.role === "owner" || state.role === "admin") && (
                    <button className="btn-ghost" onClick={() => void run(async () => {
                      if (SUPABASE_MODE) await db.rpcDeleteCustomer(c.id);
                      else {
                        const r = deleteCustomer(state.pos, state.ledger,
                          { workspaceId: ws, customerId: c.id, actorId: user.id, role: state.role as Role });
                        apply({ ...state, pos: r.pos, ledger: r.ledger });
                      }
                    }, "Customer deleted/anonymized. Invoice snapshots preserved.")}>Delete</button>)}
                </span>
              </li>))}
          </ul>)}
        {selected && (
          <div className="mt-3 rounded-[4px] bg-slate-50 p-3 text-sm dark:bg-slate-800/50">
            <h3 className="font-semibold">{selected.customer.name} — history</h3>
            <p className="text-xs text-slate-500">Spent {formatINR(selected.totalSpentPaise)} ·
              Refunded {formatINR(selected.totalRefundedPaise)} · {selected.orders.length} order(s)</p>
            <ul className="mt-1 space-y-1 text-xs">
              {selected.orders.map((o) => (
                <li key={o.id}>{o.businessDate} · {formatINR(o.totalPaise)} · {o.status.replace(/_/g, " ")}</li>))}
            </ul>
          </div>)}
      </Card>
    </div>
  );
}

function Inventory({ state, ws, user, apply, run, businessDate }: Ctx & { user: { id: string } }) {
  const [form, setForm] = useState({ name: "", kind: "ingredient", baseUnit: "ml", reorder: "" });
  const [receipt, setReceipt] = useState({ supplierId: "", invoiceRef: "", lines: [{ itemId: "", qty: "", unit: "l", price: "" }] });
  const [cutoverResult, setCutoverResult] = useState("");
  const [recipeForm, setRecipeForm] = useState({ productId: "", yieldQty: "1",
    lines: [{ itemId: "", qty: "" }] as { itemId: string; qty: string }[] });
  const [waste, setWaste] = useState({ itemId: "", qty: "", kind: "spoilage" as WastageKind, reason: "" });
  const [count, setCount] = useState({ itemId: "", qty: "", reason: "", addedValue: "" });
  const [po, setPo] = useState({ supplierId: "", send: true, lines: [{ itemId: "", qty: "", unit: "l", price: "" }] });
  const [poReceive, setPoReceive] = useState({ poId: "", qtys: {} as Record<string, string>, price: "" });
  const [sret, setSret] = useState({ supplierId: "", receiptId: "", itemId: "", qty: "", reason: "" });
  if (state.role === "cashier") return <EmptyState title="Cashiers cannot access inventory costs" />;
  const role = state.role as Role;
  const valuation = inventoryValuation(state.pos, ws, role);
  const low = lowStockReport(state.pos, ws, role);
  const today = businessDate;
  const items = (state.pos.inventoryItems ?? []).filter((i) => i.workspaceId === ws && !i.archivedAt);
  const suppliers = state.pos.suppliers.filter((x) => x.workspaceId === ws && !x.archivedAt);
  const products = state.pos.products.filter((p) => p.workspaceId === ws && !p.archivedAt);
  const recipes = [...(state.pos.recipes ?? [])].filter((r) => r.workspaceId === ws)
    .sort((a, b) => a.productId.localeCompare(b.productId) || b.version - a.version);
  const purchaseOrders = [...(state.pos.purchaseOrders ?? [])]
    .filter((o) => o.workspaceId === ws).reverse();
  const goodsReceipts = (state.pos.goodsReceipts ?? [])
    .filter((r) => r.workspaceId === ws && r.status === "posted");
  const wastage = (() => {
    try { return wastageReport(state.pos, ws, "2000-01-01", "2999-12-31"); }
    catch { return { rows: [], totalQtyMilli: 0, totalCostPaise: 0 }; }
  })();
  const milli = (v: string, label: string) => {
    const n = Math.round(Number(v) * 1000);
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} must be a positive amount`);
    return n;
  };
  const itemOptions = items.map((i) => <option key={i.id} value={i.id}>{i.name} ({i.baseUnit})</option>);
  const supplierOptions = suppliers.map((x) => <option key={x.id} value={x.id}>{x.name}</option>);

  const addItem = () => void run(async () => {
    const reorderLevelMilli = form.reorder ? Math.round(Number(form.reorder) * 1000) : null;
    if (SUPABASE_MODE) {
      await db.insertInventoryItem({ workspace_id: ws, name: form.name.trim(), kind: form.kind,
        base_unit: form.baseUnit, reorder_level_milli: reorderLevelMilli, created_by: user.id });
    } else {
      const r = createInventoryItem(state.pos, state.ledger, { workspaceId: ws, name: form.name,
        kind: form.kind as InventoryKind, baseUnit: form.baseUnit as BaseUnit,
        reorderLevelMilli, actorId: user.id, role });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
    setForm({ name: "", kind: "ingredient", baseUnit: "ml", reorder: "" });
  }, "Inventory item added.");
  const receive = () => void run(async () => {
    const lines = receipt.lines.filter((l) => l.itemId && l.qty && l.price).map((l) => ({
      itemId: l.itemId, purchaseQtyMilli: milli(l.qty, "Quantity"),
      purchaseUnit: l.unit, unitPricePaisePerPurchaseUnit: parseRupees(l.price) }));
    if (!lines.length) throw new Error("Add at least one receipt line");
    if (SUPABASE_MODE) {
      await db.rpcPostGoodsReceipt({ p_workspace_id: ws, p_supplier_id: receipt.supplierId,
        p_purchase_order_id: null, p_supplier_invoice_ref: receipt.invoiceRef,
        p_received_on: today,
        p_lines: lines.map((l) => ({ item_id: l.itemId, purchase_qty_milli: l.purchaseQtyMilli,
          purchase_unit: l.purchaseUnit, unit_price_paise: l.unitPricePaisePerPurchaseUnit })),
        p_discount_paise: 0, p_delivery_charge_paise: 0, p_tax_treatment: "included_in_cost",
        p_direct_purchase_reason: "direct purchase", p_over_receipt_override_reason: null,
        p_idempotency_key: uid("gr") });
    } else {
      const r = postGoodsReceipt(state.pos, state.ledger, { workspaceId: ws,
        supplierId: receipt.supplierId, receivedOn: today, supplierInvoiceRef: receipt.invoiceRef,
        directPurchaseReason: "direct purchase", lines,
        actorId: user.id, role, idempotencyKey: uid("gr") });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
    setReceipt({ supplierId: "", invoiceRef: "", lines: [{ itemId: "", qty: "", unit: "l", price: "" }] });
  }, "Goods receipt posted; payable recorded (not an expense).");
  const paySupplier = (supplierId: string) => void run(async () => {
    const account = state.ledger.accounts.find((a) => a.workspaceId === ws && a.kind === "asset" && !a.archivedAt);
    if (!account) throw new Error("No business asset account");
    if (SUPABASE_MODE) {
      const outstanding = await db.rpcSupplierOutstanding(ws, supplierId);
      if (outstanding <= 0) throw new Error("Nothing outstanding");
      await db.rpcPostSupplierPayment({ p_workspace_id: ws, p_supplier_id: supplierId,
        p_paid_on: today, p_amount_paise: outstanding, p_method: "bank",
        p_account_id: account.id, p_reference_note: "", p_allocations: null,
        p_advance_approved_by_owner: false, p_idempotency_key: uid("spay") });
    } else {
      const outstanding = supplierOutstandingPaise(state.pos, ws, supplierId);
      if (outstanding <= 0) throw new Error("Nothing outstanding");
      const r = postSupplierPayment(state.pos, state.ledger, { workspaceId: ws, supplierId,
        paidOn: today, amountPaise: outstanding, method: "bank", accountId: account.id,
        actorId: user.id, role, idempotencyKey: uid("spay") });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
  }, "Supplier paid; payable settled.");

  const cutover = () => {
    if (!window.confirm("Migrate legacy product stock into the inventory subledger? "
      + "Tracked products become direct-costed finished goods at unknown (uncosted) value, "
      + "untracked products become untracked, recipe products are left alone. "
      + "This runs exactly once per product and cannot be undone here.")) return;
    void run(async () => {
      if (SUPABASE_MODE) {
        const r = await db.rpcMigrateProductStock({ workspaceId: ws, date: today,
          idempotencyKey: uid("cutover") });
        setCutoverResult(`Cutover: ${r.migrated_direct} direct, ${r.migrated_untracked} untracked, `
          + `${r.skipped_already_migrated} already migrated, ${r.total_units_migrated} units moved`
          + `${r.idempotent_replay ? " (idempotent replay)" : ""}.`);
      } else {
        const r = migrateProductStockToInventory(state.pos, state.ledger, { workspaceId: ws,
          actorId: user.id, role, businessDate: today, idempotencyKey: uid("cutover") });
        apply({ ...state, pos: r.pos, ledger: r.ledger });
        setCutoverResult(`Cutover: ${r.report.migratedCount} migrated, ${r.report.skippedCount} skipped, `
          + `balanced ${r.report.balanced ? "yes" : "NO — check reconciliation"}. `
          + r.report.products.filter((p) => !p.skipped)
            .map((p) => `${p.productName} → ${p.costingMode}`).join("; "));
      }
    }, "Stock cutover finished.");
  };

  const createDraft = () => void run(async () => {
    const lines = recipeForm.lines.filter((l) => l.itemId && l.qty)
      .map((l) => ({ itemId: l.itemId, qtyMilli: milli(l.qty, "Ingredient amount") }));
    if (!lines.length) throw new Error("Add at least one ingredient line");
    const yieldQtyMilli = milli(recipeForm.yieldQty || "1", "Yield");
    if (SUPABASE_MODE) {
      await db.rpcRecipeCreateDraft({ workspaceId: ws, productId: recipeForm.productId,
        yieldQtyMilli, lines: lines.map((l) => ({ item_id: l.itemId, qty_milli: l.qtyMilli })),
        idempotencyKey: uid("recipe") });
    } else {
      const r = createRecipeDraft(state.pos, state.ledger, { workspaceId: ws,
        productId: recipeForm.productId, lines, yieldQtyMilli, actorId: user.id, role });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
    setRecipeForm({ productId: "", yieldQty: "1", lines: [{ itemId: "", qty: "" }] });
  }, "Recipe draft created. Activate it to switch the product to recipe costing.");
  const activate = (recipeId: string) => void run(async () => {
    if (SUPABASE_MODE) await db.rpcRecipeActivate(recipeId);
    else {
      const r = activateRecipe(state.pos, state.ledger,
        { workspaceId: ws, recipeId, actorId: user.id, role });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
  }, "Recipe activated; product now consumes ingredients at checkout.");
  const archive = (recipeId: string) => void run(async () => {
    if (SUPABASE_MODE) await db.rpcRecipeArchive(recipeId);
    else {
      const r = archiveRecipe(state.pos, state.ledger,
        { workspaceId: ws, recipeId, actorId: user.id, role });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
  }, "Recipe archived.");

  const postWaste = () => void run(async () => {
    const qtyMilli = milli(waste.qty, "Wastage amount");
    if (SUPABASE_MODE) {
      // Wastage kinds unified domain/SQL in migration 14 — no mapping.
      await db.rpcWastagePost({ workspaceId: ws, itemId: waste.itemId, qtyMilli,
        kind: waste.kind, date: today, reason: waste.reason, idempotencyKey: uid("waste") });
    } else {
      const r = postWastage(state.pos, state.ledger, { workspaceId: ws, itemId: waste.itemId,
        qtyMilli, kind: waste.kind, businessDate: today, reason: waste.reason,
        actorId: user.id, role, idempotencyKey: uid("waste") });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
    setWaste({ itemId: "", qty: "", kind: "spoilage", reason: "" });
  }, "Wastage posted at weighted-average cost (reported separately from COGS).");

  const postCount = () => void run(async () => {
    const countedMilli = Math.round(Number(count.qty) * 1000);
    if (!Number.isSafeInteger(countedMilli) || countedMilli < 0) {
      throw new Error("Counted amount must be a non-negative amount");
    }
    if (SUPABASE_MODE) {
      const started = await db.rpcStockCountStart({ workspaceId: ws, businessDate: today,
        lines: [{ item_id: count.itemId, counted_qty_milli: countedMilli }],
        note: count.reason, idempotencyKey: uid("count") });
      await db.rpcStockCountObserve(started.stock_count_id as string,
        [{ item_id: count.itemId, counted_qty_milli: countedMilli }], new Date().toISOString());
      await db.rpcStockCountApprove(started.stock_count_id as string, uid("count-approve"));
    } else {
      const started = startStockCount(state.pos, state.ledger, { workspaceId: ws,
        itemId: count.itemId, actorId: user.id, role, idempotencyKey: uid("count") });
      const observed = recordStockCountObservation(started.pos, started.ledger, { workspaceId: ws,
        countId: started.session.id, countedMilli, observedAt: new Date().toISOString(),
        actorId: user.id, role });
      const approved = approveStockCount(observed.pos, observed.ledger, { workspaceId: ws,
        countId: started.session.id, countedMilli,
        addedValuePaise: count.addedValue ? parseRupees(count.addedValue) : undefined,
        businessDate: today, reason: count.reason, actorId: user.id, role,
        idempotencyKey: uid("count-approve") });
      apply({ ...state, pos: approved.pos, ledger: approved.ledger });
    }
    setCount({ itemId: "", qty: "", reason: "", addedValue: "" });
  }, "Stock count approved; variance posted against current on-hand.");

  const createPo = () => void run(async () => {
    const lines = po.lines.filter((l) => l.itemId && l.qty && l.price).map((l) => ({
      itemId: l.itemId, purchaseQtyMilli: milli(l.qty, "PO amount"),
      purchaseUnit: l.unit, unitPricePaisePerPurchaseUnit: parseRupees(l.price) }));
    if (!lines.length) throw new Error("Add at least one PO line");
    if (SUPABASE_MODE) {
      await db.rpcCreatePurchaseOrder({ p_workspace_id: ws, p_supplier_id: po.supplierId,
        p_ordered_on: today, p_expected_on: null, p_notes: "",
        p_lines: lines.map((l) => ({ item_id: l.itemId, purchase_qty_milli: l.purchaseQtyMilli,
          purchase_unit: l.purchaseUnit, unit_price_paise: l.unitPricePaisePerPurchaseUnit,
          tax_rate_basis_points: 0 })),
        p_send: po.send, p_idempotency_key: uid("po") });
    } else {
      const r = createPurchaseOrder(state.pos, state.ledger, { workspaceId: ws,
        supplierId: po.supplierId, orderedOn: today, lines, send: po.send,
        actorId: user.id, role, idempotencyKey: uid("po") });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
    setPo({ supplierId: "", send: true, lines: [{ itemId: "", qty: "", unit: "l", price: "" }] });
  }, po.send ? "Purchase order created and sent (commitment only — no stock or payable yet)."
    : "Purchase order draft created (commitment only — no stock or payable yet).");
  const sendPo = (orderId: string) => void run(async () => {
    if (SUPABASE_MODE) {
      await db.rpcSetPurchaseOrderStatus({ workspaceId: ws, orderId, status: "sent", reason: null });
    } else {
      const r = setPurchaseOrderStatus(state.pos, state.ledger,
        { workspaceId: ws, orderId, status: "sent", actorId: user.id, role });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
  }, "Purchase order sent.");
  const receiveAgainstPo = () => void run(async () => {
    const order = purchaseOrders.find((o) => o.id === poReceive.poId);
    if (!order) throw new Error("Select a purchase order");
    const lines = order.items
      .filter((i) => poReceive.qtys[i.id])
      .map((i) => ({ itemId: i.itemId, poItemId: i.id,
        purchaseQtyMilli: milli(poReceive.qtys[i.id], "Receipt amount"),
        purchaseUnit: i.purchaseUnit,
        unitPricePaisePerPurchaseUnit: poReceive.price
          ? parseRupees(poReceive.price) : i.unitPricePaisePerPurchaseUnit }));
    if (!lines.length) throw new Error("Enter a receipt quantity for at least one PO line");
    if (SUPABASE_MODE) {
      await db.rpcPostGoodsReceipt({ p_workspace_id: ws, p_supplier_id: order.supplierId,
        p_purchase_order_id: order.id, p_supplier_invoice_ref: "", p_received_on: today,
        p_lines: lines.map((l) => ({ item_id: l.itemId, purchase_order_item_id: l.poItemId,
          purchase_qty_milli: l.purchaseQtyMilli, purchase_unit: l.purchaseUnit,
          unit_price_paise: l.unitPricePaisePerPurchaseUnit })),
        p_discount_paise: 0, p_delivery_charge_paise: 0, p_tax_treatment: "included_in_cost",
        p_direct_purchase_reason: null, p_over_receipt_override_reason: null,
        p_idempotency_key: uid("gr") });
    } else {
      const r = postGoodsReceipt(state.pos, state.ledger, { workspaceId: ws,
        supplierId: order.supplierId, purchaseOrderId: order.id, receivedOn: today,
        lines, actorId: user.id, role, idempotencyKey: uid("gr") });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
    setPoReceive({ poId: "", qtys: {}, price: "" });
  }, "Receipt posted against purchase order (partial receipt leaves the PO open).");
  const postReturn = () => void run(async () => {
    const qtyMilli = milli(sret.qty, "Return amount");
    if (SUPABASE_MODE) {
      await db.rpcPostSupplierReturn({ workspaceId: ws, supplierId: sret.supplierId,
        receiptId: sret.receiptId || null, itemId: sret.itemId, qtyMilli,
        returnedOn: today, reason: sret.reason, idempotencyKey: uid("sret") });
    } else {
      const r = postSupplierReturn(state.pos, state.ledger, { workspaceId: ws,
        supplierId: sret.supplierId, receiptId: sret.receiptId || null, itemId: sret.itemId,
        qtyMilli, returnedOn: today, reason: sret.reason, actorId: user.id, role,
        idempotencyKey: uid("sret") });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
    setSret({ supplierId: "", receiptId: "", itemId: "", qty: "", reason: "" });
  }, "Supplier return posted; payable and stock reduced.");

  return (
    <div className="space-y-4">
      <nav className="section-nav no-print" aria-label="Inventory sections">
        {[["#inv-items","Items"],["#inv-recipes","Recipes"],["#inv-wastage","Wastage"],["#inv-count","Stock count"],["#inv-procurement","Procurement"],["#inv-valuation","Valuation"]].map(([h,l]) => <a key={h} href={h}>{l}</a>)}
      </nav>
      <Card>
        <h2 id="inv-items" className="section-head mb-2 font-semibold">Inventory (007B.2 Stage B)</h2>
        <p className="mb-3 text-xs text-slate-500">Weighted-average costing. Receipts capitalise
          stock + payable; supplier payments are not operating expenses. Checkout now consumes
          direct finished goods or recipe ingredients and snapshots COGS (manager-only; never on
          invoices, never visible to cashiers). Negative inventory is rejected.
          Total value {formatINR(valuation.totalValuePaise)}.</p>
        <div className="mb-4 rounded-[4px] bg-slate-50 p-3 dark:bg-slate-800/50">
          <button className="btn" onClick={cutover}>Migrate product stock to inventory</button>
          <p className="mt-2 text-xs text-slate-500">ORB-018 cutover, exactly once per product:
            legacy tracked stock becomes a direct finished-good item at unknown (uncosted) value;
            untracked products become untracked; recipe products are skipped. Run this before
            activating recipes for products that still carry legacy stock.</p>
          {cutoverResult && <p className="mt-2 text-sm" role="status">{cutoverResult}</p>}
        </div>
        <div className="grid gap-3 sm:grid-cols-4">
          <div><label htmlFor="inv-name">Item name</label>
            <input id="inv-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
          <div><label htmlFor="inv-kind">Kind</label>
            <select id="inv-kind" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
              <option value="ingredient">Ingredient</option><option value="finished_good">Finished good</option>
              <option value="packaging">Packaging</option><option value="consumable">Consumable</option></select></div>
          <div><label htmlFor="inv-unit">Base unit</label>
            <select id="inv-unit" value={form.baseUnit} onChange={(e) => setForm({ ...form, baseUnit: e.target.value })}>
              <option value="g">g</option><option value="ml">ml</option><option value="pcs">pcs</option></select></div>
          <div><label htmlFor="inv-reorder">Reorder level (base units)</label>
            <input id="inv-reorder" inputMode="decimal" value={form.reorder}
              onChange={(e) => setForm({ ...form, reorder: e.target.value })} /></div>
        </div>
        <button className="btn mt-3" disabled={!form.name.trim()} onClick={addItem}>Add item</button>
      </Card>

      <Card>
        <h2 id="inv-recipes" className="section-head mb-2 font-semibold">Recipes</h2>
        <p className="mb-3 text-xs text-slate-500">Versioned bill of materials. Drafts are editable
          by creating a new version; activation supersedes the previous active version and switches
          the product to recipe costing. Theoretical cost uses current weighted-average cost;
          margin is at list price, before tax/discount. Manager-only.</p>
        {recipes.length === 0 ? <EmptyState title="No recipes yet" /> : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {recipes.map((r) => {
              const product = products.find((p) => p.id === r.productId)
                ?? state.pos.products.find((p) => p.id === r.productId);
              const cost = (() => { try { return theoreticalRecipeCost(state.pos, r); } catch { return null; } })();
              const margin = product && cost
                ? (() => { try { return estimatedRecipeMargin(state.pos, r, product.pricePaise); } catch { return null; } })()
                : null;
              return (
                <li key={r.id} className="py-2 text-sm">
                  <span className="flex flex-wrap items-center justify-between gap-2">
                    <span><strong>{product?.name ?? r.productId}</strong> v{r.version}
                      <span className="chip ml-2 bg-slate-200 dark:bg-slate-800">{r.status}</span>
                      <span className="block text-xs text-slate-500">
                        yield {(r.yieldQtyMilli / 1000).toLocaleString("en-IN")} product unit(s)
                        {cost && <> · theoretical cost {formatINR(cost.costPerUnitPaise)}/unit
                          {cost.uncosted && " (uncosted ingredient — margin not exact)"}
                          {!cost.sufficientStock && " · insufficient ingredient stock"}</>}
                        {margin && <> · est. margin {formatINR(margin.grossProfitPaise)}
                          {margin.marginBps !== null && ` (${(margin.marginBps / 100).toFixed(1)}%)`}</>}
                      </span></span>
                    <span className="flex gap-2">
                      {r.status === "draft" && <button className="btn-ghost" onClick={() => activate(r.id)}>Activate</button>}
                      {r.status !== "archived" && <button className="btn-ghost" onClick={() => archive(r.id)}>Archive recipe</button>}
                    </span>
                  </span>
                  <span className="block text-xs text-slate-500">
                    {r.lines.map((l) => {
                      const it = items.find((i) => i.id === l.itemId);
                      const have = it ? `${(it.onHandMilli / 1000).toLocaleString("en-IN")} ${l.baseUnit} on hand` : "not loaded";
                      return `${l.itemNameSnapshot} ${(l.qtyMilli / 1000).toLocaleString("en-IN")} ${l.baseUnit} (${have})`;
                    }).join(" · ")}
                  </span>
                </li>);
            })}
          </ul>)}
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <div><label htmlFor="rcp-product">Recipe product</label>
            <select id="rcp-product" value={recipeForm.productId}
              onChange={(e) => setRecipeForm({ ...recipeForm, productId: e.target.value })}>
              <option value="">Select product</option>
              {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
          <div><label htmlFor="rcp-yield">Yield (product units per batch)</label>
            <input id="rcp-yield" inputMode="decimal" value={recipeForm.yieldQty}
              onChange={(e) => setRecipeForm({ ...recipeForm, yieldQty: e.target.value })} /></div>
        </div>
        {recipeForm.lines.map((l, idx) => (
          <div key={idx} className="mt-2 grid gap-3 sm:grid-cols-2">
            <div><label htmlFor={`rcp-ing-${idx}`}>Ingredient {idx + 1}</label>
              <select id={`rcp-ing-${idx}`} value={l.itemId} onChange={(e) => {
                const lines = [...recipeForm.lines]; lines[idx] = { ...l, itemId: e.target.value };
                setRecipeForm({ ...recipeForm, lines }); }}>
                <option value="">Select ingredient</option>{itemOptions}</select></div>
            <div><label htmlFor={`rcp-amt-${idx}`}>Ingredient {idx + 1} amount (base units)</label>
              <input id={`rcp-amt-${idx}`} inputMode="decimal" value={l.qty} onChange={(e) => {
                const lines = [...recipeForm.lines]; lines[idx] = { ...l, qty: e.target.value };
                setRecipeForm({ ...recipeForm, lines }); }} /></div>
          </div>))}
        <div className="mt-3 flex flex-wrap gap-2">
          <button className="btn-ghost" onClick={() => setRecipeForm({
            ...recipeForm, lines: [...recipeForm.lines, { itemId: "", qty: "" }] })}>
            Add ingredient line</button>
          <button className="btn" disabled={!recipeForm.productId} onClick={createDraft}>
            Create recipe draft</button>
        </div>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <h2 id="inv-wastage" className="section-head mb-2 font-semibold">Wastage</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label htmlFor="waste-ing">Wastage ingredient</label>
              <select id="waste-ing" value={waste.itemId}
                onChange={(e) => setWaste({ ...waste, itemId: e.target.value })}>
                <option value="">Select ingredient</option>{itemOptions}</select></div>
            <div><label htmlFor="waste-amt">Wastage amount (base units)</label>
              <input id="waste-amt" inputMode="decimal" value={waste.qty}
                onChange={(e) => setWaste({ ...waste, qty: e.target.value })} /></div>
            <div><label htmlFor="waste-type">Wastage type</label>
              <select id="waste-type" value={waste.kind}
                onChange={(e) => setWaste({ ...waste, kind: e.target.value as WastageKind })}>
                {WASTAGE_KINDS.map((k) => <option key={k} value={k}>{k.replace("_", " ")}</option>)}</select></div>
            <div><label htmlFor="waste-reason">Wastage reason</label>
              <input id="waste-reason" value={waste.reason}
                onChange={(e) => setWaste({ ...waste, reason: e.target.value })} /></div>
          </div>
          <button className="btn mt-3" disabled={!waste.itemId || !waste.qty || !waste.reason.trim()}
            onClick={postWaste}>Post wastage</button>
          <h3 className="mb-1 mt-4 font-semibold">Wastage report (all time, separate from COGS)</h3>
          {wastage.rows.length === 0 ? <p className="text-sm text-slate-500">No wastage recorded.</p> : (
            <ul className="text-sm">
              {wastage.rows.map((r) => (
                <li key={`${r.itemId}|${r.kind}`} className="flex justify-between py-1">
                  <span>{r.itemName} · {r.kind.replace("_", " ")} · {(r.qtyMilli / 1000).toLocaleString("en-IN")}</span>
                  <span>{formatINR(r.costPaise)}</span></li>))}
              <li className="flex justify-between border-t border-slate-100 py-1 font-semibold dark:border-slate-800">
                <span>Total wastage cost</span><span>{formatINR(wastage.totalCostPaise)}</span></li>
            </ul>)}
        </Card>
        <Card>
          <h2 id="inv-count" className="section-head mb-2 font-semibold">Stock count</h2>
          <p className="mb-3 text-xs text-slate-500">Starts a count and approves it in one step;
            variance is counted minus current on-hand at approval, so sales/receipts in between
            are not double-counted as shrinkage.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label htmlFor="count-ing">Count ingredient</label>
              <select id="count-ing" value={count.itemId}
                onChange={(e) => setCount({ ...count, itemId: e.target.value })}>
                <option value="">Select ingredient</option>{itemOptions}</select></div>
            <div><label htmlFor="count-amt">Counted amount (base units)</label>
              <input id="count-amt" inputMode="decimal" value={count.qty}
                onChange={(e) => setCount({ ...count, qty: e.target.value })} /></div>
            <div><label htmlFor="count-reason">Count reason</label>
              <input id="count-reason" value={count.reason}
                onChange={(e) => setCount({ ...count, reason: e.target.value })} /></div>
            <div><label htmlFor="count-added">Added value if counting into empty stock (₹, optional)</label>
              <input id="count-added" inputMode="decimal" value={count.addedValue}
                onChange={(e) => setCount({ ...count, addedValue: e.target.value })} /></div>
          </div>
          <button className="btn mt-3" disabled={!count.itemId || count.qty === "" || !count.reason.trim()}
            onClick={postCount}>Start and approve count</button>
          {(state.pos.stockCounts ?? []).filter((c) => c.workspaceId === ws).length > 0 && (
            <ul className="mt-3 text-sm">
              {[...(state.pos.stockCounts ?? [])].filter((c) => c.workspaceId === ws).reverse()
                .slice(0, 5).map((c, idx) => (
                  <li key={`${c.id}-${idx}`} className="py-1">
                    {items.find((i) => i.id === c.itemId)?.name ?? c.itemId}: {c.status}
                    {c.countedMilli !== null && c.countedMilli !== undefined
                      && ` · counted ${(c.countedMilli / 1000).toLocaleString("en-IN")}`}
                  </li>))}
            </ul>)}
        </Card>
      </div>

      <Card>
        <h2 id="inv-procurement" className="section-head mb-2 font-semibold">Procurement (purchase orders, returns, ageing)</h2>
        <p className="mb-3 text-xs text-slate-500">Purchase orders are commitments only — stock and
          payable arrive on goods receipt. Receiving less than ordered is a partial receipt and
          leaves the PO open. Overpayment creates a supplier advance and needs explicit owner
          approval (pay-in-full here never overpays).</p>
        <div className="grid gap-3 sm:grid-cols-3">
          <div><label htmlFor="po-vendor">PO vendor</label>
            <select id="po-vendor" value={po.supplierId} onChange={(e) => setPo({ ...po, supplierId: e.target.value })}>
              <option value="">Select vendor</option>{supplierOptions}</select></div>
          <label className="flex items-end gap-2 pb-2 text-sm">
            <input type="checkbox" checked={po.send}
              onChange={(e) => setPo({ ...po, send: e.target.checked })} /> Send immediately</label>
        </div>
        {po.lines.map((l, idx) => (
          <div key={idx} className="mt-2 grid gap-3 sm:grid-cols-4">
            <div><label htmlFor={`po-ing-${idx}`}>PO ingredient {idx + 1}</label>
              <select id={`po-ing-${idx}`} value={l.itemId} onChange={(e) => {
                const lines = [...po.lines]; lines[idx] = { ...l, itemId: e.target.value }; setPo({ ...po, lines }); }}>
                <option value="">Select ingredient</option>{itemOptions}</select></div>
            <div><label htmlFor={`po-amt-${idx}`}>PO amount</label>
              <input id={`po-amt-${idx}`} inputMode="decimal" value={l.qty} onChange={(e) => {
                const lines = [...po.lines]; lines[idx] = { ...l, qty: e.target.value }; setPo({ ...po, lines }); }} /></div>
            <div><label htmlFor={`po-unit-${idx}`}>PO unit</label>
              <input id={`po-unit-${idx}`} value={l.unit} onChange={(e) => {
                const lines = [...po.lines]; lines[idx] = { ...l, unit: e.target.value }; setPo({ ...po, lines }); }} /></div>
            <div><label htmlFor={`po-price-${idx}`}>PO price (₹ per PO unit)</label>
              <input id={`po-price-${idx}`} inputMode="decimal" value={l.price} onChange={(e) => {
                const lines = [...po.lines]; lines[idx] = { ...l, price: e.target.value }; setPo({ ...po, lines }); }} /></div>
          </div>))}
        <div className="mt-3 flex gap-2">
          <button className="btn-ghost" onClick={() =>
            setPo({ ...po, lines: [...po.lines, { itemId: "", qty: "", unit: "l", price: "" }] })}>Add PO line</button>
          <button className="btn" disabled={!po.supplierId || !po.lines.some((l) => l.itemId && l.qty && l.price)}
            onClick={createPo}>Create purchase order</button>
        </div>
        {purchaseOrders.length > 0 && (
          <ul className="mt-4 divide-y divide-slate-100 text-sm dark:divide-slate-800">
            {purchaseOrders.slice(0, 10).map((o) => (
              <li key={o.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span><strong>{o.poNumber}</strong> · {o.status} ·{" "}
                  {suppliers.find((x) => x.id === o.supplierId)?.name ?? o.supplierId}
                  <span className="block text-xs text-slate-500">
                    {o.items.map((i) => `${i.descriptionSnapshot}: received `
                      + `${(i.receivedQtyMilli / 1000).toLocaleString("en-IN")} of `
                      + `${(i.orderedQtyMilli / 1000).toLocaleString("en-IN")} base units`).join(" · ")}
                  </span></span>
                {o.status === "draft" && <button className="btn-ghost" onClick={() => sendPo(o.id)}>Send PO</button>}
              </li>))}
          </ul>)}
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <div><label htmlFor="por-po">Receive against PO</label>
            <select id="por-po" value={poReceive.poId}
              onChange={(e) => setPoReceive({ ...poReceive, poId: e.target.value, qtys: {} })}>
              <option value="">Select purchase order</option>
              {purchaseOrders.filter((o) => ["sent", "partially_received"].includes(o.status))
                .map((o) => <option key={o.id} value={o.id}>{o.poNumber} ({o.status})</option>)}</select></div>
          <div><label htmlFor="por-price">Receipt price (₹, blank = PO price)</label>
            <input id="por-price" inputMode="decimal" value={poReceive.price}
              onChange={(e) => setPoReceive({ ...poReceive, price: e.target.value })} /></div>
        </div>
        {purchaseOrders.find((o) => o.id === poReceive.poId)?.items.map((i) => (
          <div key={i.id} className="mt-2 flex flex-wrap items-center gap-2 text-sm">
            <span>{i.descriptionSnapshot}: received {(i.receivedQtyMilli / 1000).toLocaleString("en-IN")}
              {" "}of {(i.orderedQtyMilli / 1000).toLocaleString("en-IN")} base units</span>
            <input aria-label={`Receipt amount ${i.descriptionSnapshot}`} inputMode="decimal"
              placeholder={`Qty (${i.purchaseUnit})`} className="w-32"
              value={poReceive.qtys[i.id] ?? ""}
              onChange={(e) => setPoReceive({ ...poReceive, qtys: { ...poReceive.qtys, [i.id]: e.target.value } })} />
          </div>))}
        <button className="btn mt-3" disabled={!poReceive.poId || !Object.values(poReceive.qtys).some(Boolean)}
          onClick={receiveAgainstPo}>Receive against PO</button>
        <p className="mt-1 text-xs text-slate-500">Multi-line partial receipts supported;
          enter less than ordered to leave lines open. Over-receipt is blocked.</p>
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <div><label htmlFor="ret-vendor">Return vendor</label>
            <select id="ret-vendor" value={sret.supplierId}
              onChange={(e) => setSret({ ...sret, supplierId: e.target.value })}>
              <option value="">Select vendor</option>{supplierOptions}</select></div>
          <div><label htmlFor="ret-receipt">Return receipt (optional)</label>
            <select id="ret-receipt" value={sret.receiptId}
              onChange={(e) => setSret({ ...sret, receiptId: e.target.value })}>
              <option value="">No linked receipt</option>
              {goodsReceipts.filter((r) => !sret.supplierId || r.supplierId === sret.supplierId)
                .map((r) => <option key={r.id} value={r.id}>
                  {r.supplierInvoiceRef || r.id.slice(0, 8)} · {r.receivedOn} · {formatINR(r.totalPayablePaise)}</option>)}</select></div>
          <div><label htmlFor="ret-ing">Return ingredient</label>
            <select id="ret-ing" value={sret.itemId}
              onChange={(e) => setSret({ ...sret, itemId: e.target.value })}>
              <option value="">Select ingredient</option>{itemOptions}</select></div>
          <div><label htmlFor="ret-amt">Return amount (base units)</label>
            <input id="ret-amt" inputMode="decimal" value={sret.qty}
              onChange={(e) => setSret({ ...sret, qty: e.target.value })} /></div>
          <div><label htmlFor="ret-reason">Return reason</label>
            <input id="ret-reason" value={sret.reason}
              onChange={(e) => setSret({ ...sret, reason: e.target.value })} /></div>
        </div>
        <button className="btn mt-3"
          disabled={!sret.supplierId || !sret.itemId || !sret.qty || !sret.reason.trim()}
          onClick={postReturn}>Post supplier return</button>
        <h3 className="mb-1 mt-4 font-semibold">Supplier ageing &amp; advances</h3>
        {suppliers.length === 0 ? <p className="text-sm text-slate-500">No suppliers.</p> : (
          <ul className="text-sm">
            {suppliers.map((x) => {
              const ageing = (() => {
                try { return supplierAgeing(state.pos, ws, x.id, today); } catch { return null; }
              })();
              if (!ageing) return null;
              return (
                <li key={x.id} className="flex flex-wrap items-center justify-between gap-2 py-1">
                  <span>{x.name}: net outstanding {formatINR(ageing.outstandingPaise)}
                    <span className="block text-xs text-slate-500">
                      gross open {formatINR(ageing.grossOpenPaise)}: current {formatINR(ageing.currentPaise)}
                      {" "}· 1–30d {formatINR(ageing.days1To30Paise)}
                      {" "}· 31–60d {formatINR(ageing.days31To60Paise)} · 60d+ {formatINR(ageing.over60Paise)}
                      {ageing.unallocatedAdvancePaise > 0 && ` · unallocated advance ${formatINR(ageing.unallocatedAdvancePaise)}`}
                      {ageing.unlinkedReturnsPaise > 0 && ` · unlinked returns ${formatINR(ageing.unlinkedReturnsPaise)}`}
                    </span></span>
                  {ageing.outstandingPaise > 0
                    && <button className="btn-ghost" onClick={() => paySupplier(x.id)}>Pay in full</button>}
                </li>);
            })}
          </ul>)}
        <p className="mt-1 text-xs text-slate-500">Ageing buckets are by receipt due date
          (payment terms snapshotted on receipt). In Supabase mode they are derived from the
          loaded receipts/payments/returns; the supplier-outstanding RPC remains authoritative
          for payment.</p>
      </Card>

      <Card>
        <h2 className="mb-2 font-semibold">Receive goods (direct purchase)</h2>
        <div className="grid gap-3 sm:grid-cols-3">
          <div><label htmlFor="gr-supplier">Supplier</label>
            <select id="gr-supplier" value={receipt.supplierId} onChange={(e) => setReceipt({ ...receipt, supplierId: e.target.value })}>
              <option value="">Select supplier</option>
              {suppliers.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
          <div><label htmlFor="gr-ref">Supplier invoice ref</label>
            <input id="gr-ref" value={receipt.invoiceRef}
              onChange={(e) => setReceipt({ ...receipt, invoiceRef: e.target.value })} /></div>
        </div>
        {receipt.lines.map((l, idx) => (
          <div key={idx} className="mt-2 grid gap-3 sm:grid-cols-4">
            <div><label htmlFor={`gr-item-${idx}`}>Item {idx + 1}</label>
              <select id={`gr-item-${idx}`} value={l.itemId} onChange={(e) => {
                const lines = [...receipt.lines]; lines[idx] = { ...l, itemId: e.target.value }; setReceipt({ ...receipt, lines }); }}>
                <option value="">Select item</option>
                {valuation.rows.map((r) => <option key={r.itemId} value={r.itemId}>{r.name}</option>)}</select></div>
            <div><label htmlFor={`gr-qty-${idx}`}>Quantity</label>
              <input id={`gr-qty-${idx}`} inputMode="decimal" value={l.qty} onChange={(e) => {
                const lines = [...receipt.lines]; lines[idx] = { ...l, qty: e.target.value }; setReceipt({ ...receipt, lines }); }} /></div>
            <div><label htmlFor={`gr-unit-${idx}`}>Purchase unit</label>
              <input id={`gr-unit-${idx}`} value={l.unit} onChange={(e) => {
                const lines = [...receipt.lines]; lines[idx] = { ...l, unit: e.target.value }; setReceipt({ ...receipt, lines }); }} /></div>
            <div><label htmlFor={`gr-price-${idx}`}>Price per unit (₹)</label>
              <input id={`gr-price-${idx}`} inputMode="decimal" value={l.price} onChange={(e) => {
                const lines = [...receipt.lines]; lines[idx] = { ...l, price: e.target.value }; setReceipt({ ...receipt, lines }); }} /></div>
          </div>))}
        <div className="mt-3 flex gap-2">
          <button className="btn-ghost" onClick={() =>
            setReceipt({ ...receipt, lines: [...receipt.lines, { itemId: "", qty: "", unit: "l", price: "" }] })}>Add receipt line</button>
          <button className="btn" disabled={!receipt.supplierId || !receipt.lines.some((l) => l.itemId && l.qty && l.price)}
            onClick={receive}>Post goods receipt</button>
        </div>
      </Card>
      <Card>
        <h2 id="inv-valuation" className="section-head mb-2 font-semibold">Stock valuation{low.length ? ` · ${low.length} low` : ""}</h2>
        {valuation.rows.length === 0 ? <EmptyState title="No inventory items" /> : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {valuation.rows.map((r) => (
              <li key={r.itemId} className="flex flex-wrap justify-between gap-2 py-2 text-sm">
                <span><strong>{r.name}</strong> ({r.kind})
                  <span className="block text-xs text-slate-500">
                    {(r.onHandMilli / 1000).toLocaleString("en-IN")} {r.baseUnit}
                    {r.avgCostPaisePerBaseUnit !== null && ` · avg ${formatINR(r.avgCostPaisePerBaseUnit)}/${r.baseUnit}`}
                    {items.find((i) => i.id === r.itemId)?.uncosted && " · uncosted opening (cost unknown)"}
                    {low.some((l) => l.itemId === r.itemId) && " · LOW STOCK"}</span></span>
                <span>{formatINR(r.valuePaise)}</span>
              </li>))}
          </ul>)}
      </Card>
    </div>
  );
}

function Suppliers({ state, ws, user, apply, run }: Ctx & { user: { id: string } }) {
  const [query, setQuery] = useState(""); const [showArchived, setShowArchived] = useState(false);
  const [form, setForm] = useState({ name: "", contactPerson: "", phone: "", email: "", address: "", category: "", notes: "" });
  const [editId, setEditId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  if (state.role === "cashier") return <EmptyState title="Cashiers cannot access supplier information" />;
  const suppliers = searchSuppliers(state.pos, ws, query, { includeArchived: showArchived });
  const save = () => void run(async () => {
    if (SUPABASE_MODE) {
      const row = { workspace_id: ws, name: form.name.trim(),
        contact_person: form.contactPerson || null, phone: form.phone || null,
        email: form.email || null, address: form.address || null,
        category: form.category || null, notes: form.notes || null,
        updated_at: new Date().toISOString() };
      if (editId) await db.updateSupplier(editId, row);
      else await db.insertSupplier({ ...row, created_by: user.id });
    } else if (editId) {
      const r = updateSupplier(state.pos, state.ledger, { workspaceId: ws, supplierId: editId,
        ...form, actorId: user.id, role: state.role as Role });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    } else {
      const r = createSupplier(state.pos, state.ledger, { workspaceId: ws,
        ...form, actorId: user.id, role: state.role as Role });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
    setForm({ name: "", contactPerson: "", phone: "", email: "", address: "", category: "", notes: "" });
    setEditId(null);
  }, editId ? "Supplier updated." : "Supplier added.");
  const selected = selectedId ? (() => {
    try { return supplierHistory(state.pos, state.ledger, ws, selectedId); } catch { return null; }
  })() : null;
  const field = (label: string, key: keyof typeof form) => (
    <div><label htmlFor={`sup-${key}`}>{label}</label>
      <input id={`sup-${key}`} value={form[key]}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })} /></div>);
  return (
    <div className="space-y-4">
      <Card>
        <h2 className="mb-2 font-semibold">Suppliers</h2>
        <p className="mb-3 text-xs text-slate-500">Workspace-isolated; cashiers have no access.
          No balances are shown until purchase/payment records exist (007B.2).</p>
        <div className="grid gap-3 sm:grid-cols-3">
          <div><label htmlFor="sup-q">Search</label>
            <input id="sup-q" value={query} onChange={(e) => setQuery(e.target.value)}
              placeholder="Name, contact, category" /></div>
          {field("Name", "name")}{field("Contact person", "contactPerson")}
          {field("Phone", "phone")}{field("Email", "email")}{field("Category", "category")}
          {field("Address", "address")}{field("Notes", "notes")}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button className="btn" disabled={!form.name.trim()} onClick={save}>
            {editId ? "Save supplier" : "Add supplier"}</button>
          <button className="btn-ghost" onClick={() =>
            download("orbis-pos-suppliers.csv", exportSuppliersCsv(state.pos, ws, state.role as Role), "text/csv")}>
            Export CSV</button>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={showArchived}
              onChange={(e) => setShowArchived(e.target.checked)} /> Show archived</label>
        </div>
      </Card>
      <Card>
        {suppliers.length === 0 ? <EmptyState title="No suppliers" /> : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {suppliers.map((x) => (
              <li key={x.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span><strong>{x.name}</strong>{x.archivedAt ? " (archived)" : ""}
                  <span className="block text-xs text-slate-500">
                    {[x.contactPerson, x.phone, x.email, x.category].filter(Boolean).join(" · ") || "No contact details"}</span></span>
                <span className="flex gap-2">
                  <button className="btn-ghost" onClick={() =>
                    setSelectedId(selectedId === x.id ? null : x.id)}>History</button>
                  <button className="btn-ghost" onClick={() => { setEditId(x.id);
                    setForm({ name: x.name, contactPerson: x.contactPerson ?? "", phone: x.phone,
                      email: x.email ?? "", address: x.address ?? "", category: x.category ?? "",
                      notes: x.notes ?? "" }); }}>Edit</button>
                  <button className="btn-ghost" onClick={() => void run(async () => {
                    if (SUPABASE_MODE) await db.updateSupplier(x.id,
                      { archived_at: x.archivedAt ? null : new Date().toISOString(),
                        updated_at: new Date().toISOString() });
                    else {
                      const r = setSupplierArchived(state.pos, state.ledger, { workspaceId: ws,
                        supplierId: x.id, archived: !x.archivedAt, actorId: user.id,
                        role: state.role as Role });
                      apply({ ...state, pos: r.pos, ledger: r.ledger });
                    }
                  }, x.archivedAt ? "Supplier restored." : "Supplier archived.")}>
                    {x.archivedAt ? "Restore" : "Archive"}</button>
                </span>
              </li>))}
          </ul>)}
        {selected && (
          <div className="mt-3 rounded-[4px] bg-slate-50 p-3 text-sm dark:bg-slate-800/50">
            <h3 className="font-semibold">{selected.supplier.name} — history</h3>
            <p className="text-xs text-slate-500">Recorded expenses {formatINR(selected.recordedExpensePaise)}
              · {selected.transactions.length} expense(s). Outstanding balances need 007B.2 purchase records.</p>
            <ul className="mt-1 space-y-1 text-xs">
              {selected.transactions.map((t) => (
                <li key={t.id}>{t.occurredOn} · {t.description}</li>))}
            </ul>
          </div>)}
      </Card>
    </div>
  );
}

function StaffPanel({ state, ws, user, apply, run, setLocal }:
  { state: PosAppState; ws: string; user: { id: string; email: string };
    apply: (s: PosAppState) => void; run: Ctx["run"];
    setLocal: React.Dispatch<React.SetStateAction<PosAppState>> }) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Exclude<Role, "owner">>("cashier");
  const [inviteLink, setInviteLink] = useState("");
  const [acceptToken, setAcceptToken] = useState("");
  const members = state.pos.staffMembers ?? [];
  const invitations = (state.pos.staffInvitations ?? []).filter((i) => i.status === "pending");
  const invite = () => void run(async () => {
    if (!canInvite(state.role as Role, role)) throw new Error(`${state.role} cannot invite a ${role}`);
    const token = crypto.randomUUID() + crypto.randomUUID();
    const tokenHash = await hashInvitationToken(token);
    if (SUPABASE_MODE) {
      await db.rpcCreateStaffInvitation({ workspaceId: ws, email, role, tokenHash });
    } else {
      const r = createStaffInvitation(state.pos, state.ledger, { workspaceId: ws,
        email, role, tokenHash, actorId: user.id, actorRole: state.role as Role });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
    // Invitation-link workflow (no automated email delivery configured).
    setInviteLink(`${window.location.origin}${window.location.pathname}?invite=${token}`);
    setEmail("");
  }, "Invitation created. Share the link privately — it is shown once.");
  const accept = () => void run(async () => {
    const token = acceptToken.includes("invite=")
      ? acceptToken.split("invite=")[1].split("&")[0] : acceptToken.trim();
    const tokenHash = await hashInvitationToken(token);
    if (SUPABASE_MODE) await db.rpcAcceptStaffInvitation(tokenHash);
    else {
      const r = acceptStaffInvitation(state.pos, state.ledger,
        { tokenHash, userId: user.id, email: user.email });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
    setAcceptToken("");
  }, "Invitation accepted.");
  return (
    <Card>
      <h2 className="mb-2 font-semibold">Staff & roles</h2>
      <p className="mb-3 text-xs text-slate-500">Owner invites admin/manager/cashier; admin invites
        manager/cashier only; owner can never be granted by invitation. Invitations are
        single-use, email-bound, expire in 7 days, and only the token hash is stored.
        No automated email delivery — share the link privately.</p>
      <h3 className="font-semibold">Staff directory</h3>
      {members.length === 0
        ? <p className="text-sm text-slate-500">No staff records loaded.</p>
        : <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-800">
            {members.map((m) => (
              <li key={m.userId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>{m.email} <span className="text-xs text-slate-500">({m.role})</span></span>
                {m.role !== "owner" && (
                  <span className="flex gap-2">
                    <select aria-label={`Role for ${m.email}`} value={m.role}
                      onChange={(e) => void run(async () => {
                        const newRole = e.target.value as Role;
                        if (SUPABASE_MODE) await db.rpcChangeStaffRole(ws, m.userId, newRole);
                        else {
                          const r = changeStaffRole(state.pos, state.ledger, { workspaceId: ws,
                            userId: m.userId, newRole, actorId: user.id, actorRole: state.role as Role });
                          apply({ ...state, pos: r.pos, ledger: r.ledger });
                        }
                      }, "Role changed (audited).")}>
                      {(["admin", "manager", "cashier"] as const)
                        .filter((r) => canInvite(state.role as Role, r))
                        .map((r) => <option key={r} value={r}>{r}</option>)}
                    </select>
                    <button className="btn-ghost" onClick={() => void run(async () => {
                      if (SUPABASE_MODE) await db.rpcRevokeStaffMember(ws, m.userId);
                      else {
                        const r = revokeStaffMember(state.pos, state.ledger, { workspaceId: ws,
                          userId: m.userId, actorId: user.id, actorRole: state.role as Role });
                        apply({ ...state, pos: r.pos, ledger: r.ledger });
                      }
                    }, "Staff revoked (audited).")}>Revoke</button>
                  </span>)}
              </li>))}
          </ul>}
      <h3 className="mt-4 font-semibold">Invite staff</h3>
      <div className="mt-2 flex flex-wrap gap-2">
        <input aria-label="Invite email" placeholder="staff@example.com" value={email}
          onChange={(e) => setEmail(e.target.value)} className="w-64" />
        <select aria-label="Invite role" value={role}
          onChange={(e) => setRole(e.target.value as typeof role)}>
          {(["admin", "manager", "cashier"] as const)
            .filter((r) => canInvite(state.role as Role, r))
            .map((r) => <option key={r} value={r}>{r}</option>)}
        </select>
        <button className="btn" disabled={!email.trim()} onClick={invite}>Create invitation</button>
      </div>
      {inviteLink && <p className="mt-2 break-all rounded-[4px] bg-amber-50 p-3 text-xs dark:bg-amber-950">
        Invitation link (shown once, share privately): {inviteLink}</p>}
      {invitations.length > 0 && (<>
        <h3 className="mt-4 font-semibold">Pending invitations</h3>
        <ul className="text-sm">{invitations.map((i) => (
          <li key={i.id} className="flex flex-wrap justify-between gap-2 py-1">
            <span>{i.email} ({i.role}) · expires {i.expiresAt.slice(0, 10)}</span>
            <button className="underline" onClick={() => void run(async () => {
              if (SUPABASE_MODE) await db.rpcCancelStaffInvitation(i.id);
              else {
                const r = cancelStaffInvitation(state.pos, state.ledger, { workspaceId: ws,
                  invitationId: i.id, actorId: user.id, actorRole: state.role as Role });
                apply({ ...state, pos: r.pos, ledger: r.ledger });
              }
            }, "Invitation cancelled.")}>Cancel</button>
          </li>))}</ul></>)}
      <h3 className="mt-4 font-semibold">Accept an invitation</h3>
      <div className="mt-2 flex flex-wrap gap-2">
        <input aria-label="Invitation link or token" placeholder="Paste invitation link"
          value={acceptToken} onChange={(e) => setAcceptToken(e.target.value)} className="w-80" />
        <button className="btn" disabled={!acceptToken.trim()} onClick={accept}>Accept</button>
      </div>
      {!SUPABASE_MODE && <button className="btn-ghost mt-4 border-red-300 text-red-600" onClick={() => {
        if (window.confirm("Delete all POS demo data in this browser and reseed?")) {
          localStorage.removeItem("orbis-pos-demo-v1"); setLocal(demoSeed());
        }
      }}>Delete demo data & reseed</button>}
    </Card>
  );
}
