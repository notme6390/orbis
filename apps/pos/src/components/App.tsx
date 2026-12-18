"use client";
import React, { useEffect, useMemo, useState } from "react";
import { formatINR, parseRupees, toCsv } from "@orbis/money";
import {
  computeCheckout, checkout, refundPartial, computePartialRefund, remainingRefundable,
  dailySales, posSalesReport, posTaxSummary, refundReportEntries, adjustInventory,
  priorRefundsFor, reverseCreditNote, createCustomer, searchCustomers, customerHistory,
  deleteCustomer, exportCustomersCsv, invoicePdf, creditNotePdf,
  createSupplier, updateSupplier, setSupplierArchived, searchSuppliers,
  exportSuppliersCsv, supplierHistory, canInvite, createStaffInvitation,
  acceptStaffInvitation, cancelStaffInvitation, changeStaffRole,
  revokeStaffMember, hashInvitationToken,
  createInventoryItem, postGoodsReceipt, postSupplierPayment,
  inventoryValuation, lowStockReport, supplierOutstandingPaise,
  type BaseUnit, type InventoryKind,
  type CartLine, type PosInvoice, type PosOrder, type CreditNote,
  type RefundCondition, type RefundSelection, type Role, type CreditNoteReversalMode, type PricingMode,
} from "@orbis/business";
import {
  accountBalance, postTransaction, uid, monthlyFlows,
  dateInTimezone, currentMonthInTimezone, lastBusinessDates, emptyLedger,
  type LedgerState,
} from "@orbis/personal";
import { Card, Stat, EmptyState, BarChart } from "@orbis/ui";
import { Shell, AuthGate, useLocalState, useFormIdempotencyKey, usePromptIdempotencyKeys, download, signOut, SUPABASE_MODE } from "@/lib/shell";
import { demoSeed, BIZ_WS, type PosAppState } from "@/lib/seed";
import * as db from "@/lib/supabase-data";

const VIEWS = [
  { id: "dashboard", label: "Dashboard" }, { id: "checkout", label: "Checkout" },
  { id: "orders", label: "Orders & Invoices" }, { id: "products", label: "Products" },
  { id: "customers", label: "Customers" }, { id: "suppliers", label: "Suppliers" }, { id: "inventory", label: "Inventory" }, { id: "expenses", label: "Expenses" }, { id: "reports", label: "Reports" },
  { id: "settings", label: "Settings & Staff" },
];

function downloadPdf(filename: string, bytes: Uint8Array) {
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a"); a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}
export default function App() {
  return <AuthGate appName="Orbis POS">{(user) => <PosApp user={user} />}</AuthGate>;
}

function PosApp({ user }: { user: { id: string; email: string } }) {
  const [view, setView] = useState("checkout");
  const [local, setLocal, hydrated] = useLocalState<PosAppState>("orbis-pos-demo-v1", demoSeed);
  const [remote, setRemote] = useState<PosAppState | null>(null);
  const [workspaceId, setWorkspaceId] = useState(BIZ_WS);
  const [error, setError] = useState(""); const [notice, setNotice] = useState("");
  const state = SUPABASE_MODE ? remote : local;

  const reload = async () => {
    if (!SUPABASE_MODE) return;
    try {
      const { workspaceId: wsId, role, timezone, archivedAt } = await db.loadBusinessWorkspace();
      setWorkspaceId(wsId);
      const t = await db.fetchPosTables(wsId);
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
        } : { ...base.pos.profile, workspaceId: wsId, name: "My Business", timezone },
        categories: (t.categories as Record<string, unknown>[]).map((c) => ({ id: c.id as string, workspaceId: wsId, name: c.name as string, archivedAt: (c.archived_at as string | null) ?? null })),
        products: (t.products as Record<string, unknown>[]).map((p) => ({
          id: p.id as string, workspaceId: wsId, categoryId: (p.category_id as string | null) ?? null,
          name: p.name as string, sku: (p.sku as string) ?? "", pricePaise: Number(p.price_paise),
          taxBps: Number(p.tax_rate_basis_points ?? 500),
          stockQty: p.stock_quantity === null || p.stock_quantity === undefined ? null : Number(p.stock_quantity),
          isAvailable: Boolean(p.is_available), archivedAt: (p.archived_at as string | null) ?? null,
          pricingMode: (p.pricing_mode as PricingMode | null) ?? undefined,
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
          customerSnapshot: (o.customer_snapshot as { name: string; phone: string; email: string } | null) ?? null,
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
          archivedAt: (x.archived_at as string) ?? null, createdBy: x.created_by as string,
          createdAt: x.created_at as string, updatedAt: x.updated_at as string,
        })),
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
      // Preserve the real membership role (Decision 04): admin/manager must
      // never be presented as owner.
      const safeRole: Role = (["owner", "admin", "manager", "cashier"] as const)
        .includes(role as Role) ? role as Role : "cashier";
      setRemote({ pos, ledger, role: safeRole });
    } catch (e) { setError(e instanceof Error ? e.message : "Failed to load business data"); }
  };
  useEffect(() => { void reload(); }, []);
  // Re-fetch when entering a data view so Orders/Reports never show the
  // pre-sale/pre-refund snapshot if a mutation reload raced navigation.
  useEffect(() => {
    if (["orders", "reports", "dashboard"].includes(view)) void reload();
  }, [view]);

  const run = async (fn: () => Promise<void> | void, ok?: string) => {
    setError(""); setNotice("");
    try { await fn(); if (ok) setNotice(ok); }
    catch (e) { setError(e instanceof Error ? e.message : (e as {message?:string})?.message ?? "Something went wrong"); window.scrollTo({ top: 0, behavior: "smooth" }); }
    finally { if (SUPABASE_MODE) await reload(); }
  };
  const apply = (next: PosAppState) => { if (!SUPABASE_MODE) setLocal(next); };

  if (!hydrated || !state) return <main className="p-8 text-center text-slate-500">Loading Orbis POS…</main>;
  const ws = workspaceId;
  const isCashier = state.role === "cashier";
  const visibleViews = isCashier
    ? VIEWS.filter((v) => ["dashboard", "checkout", "orders", "products", "customers"].includes(v.id))
    : VIEWS;
  const effectiveView = visibleViews.some((v) => v.id === view) ? view : "checkout";
  const today = dailySales(state.pos, ws, dateInTimezone(state.pos.profile.timezone));
  const accounts = state.ledger.accounts.filter((a) => a.workspaceId === ws && !a.archivedAt);

  return (
    <Shell appName="Orbis POS" tagline="Smart Business Management" accent="#B45309" views={visibleViews} view={effectiveView} setView={setView}
      userLabel={`${user.email} (${state.role})`} onSignOut={signOut}>
      {error && <p className="mb-4 rounded-xl bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950 dark:text-red-200" role="alert">{error}</p>}
      {notice && <p className="mb-4 rounded-xl bg-emerald-50 p-3 text-sm text-emerald-700 dark:bg-emerald-950 dark:text-emerald-200" role="status">{notice}</p>}
      <div className="no-print mb-4 flex flex-wrap items-center gap-2 text-sm">
        <span className="chip bg-slate-200 dark:bg-slate-800">{state.pos.profile.name}</span>
        <span>Acting role:</span>
        {(["owner", "cashier"] as const).map((r) => (
          <button key={r} disabled={SUPABASE_MODE} onClick={() => apply({ ...state, role: r })}
            className={`chip capitalize ${state.role === r ? "bg-emerald-500 text-slate-900" : "bg-slate-200 dark:bg-slate-800"}`}>{r}</button>
        ))}
        <span className="text-xs text-slate-500">{SUPABASE_MODE ? "Role from workspace membership." : "Demo role switch — cashier limits apply (10% discount cap, no refunds/expenses/settings edits)."}</span>
      </div>

      {effectiveView === "dashboard" && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Today's sales (net)" value={formatINR(today.netPaise)} sub={`${today.orderCount} order(s), gross ${formatINR(today.grossPaise)}`} tone="pos" />
            <Stat label="Refunds today" value={formatINR(today.refundsPaise)} sub={`${today.refundCount} refund(s)`} tone={today.refundsPaise ? "neg" : undefined} />
            <Stat label="Tax collected today" value={formatINR(today.taxPaise)} sub="Inside sale totals" />
            <Stat label="Discounts today" value={formatINR(today.discountPaise)} />
            {!isCashier && <Stat label="Business cash + bank" value={formatINR(accounts.reduce((s, a) => s + accountBalance(state.ledger, a.id), 0))} sub="Ledger-derived" />}
          </div>
          <Card><BarChart title="Today by payment method (recorded only)"
            data={Object.entries(today.byMethod).map(([k, v]) => ({ label: k.toUpperCase(), value: v, display: formatINR(v) }))} />
            <p className="mt-2 text-xs text-slate-500">Cash/UPI/card are recorded, never processed or verified by Orbis POS.</p></Card>
          <Card>
            <h2 className="mb-2 font-semibold">Low stock</h2>
            {state.pos.products.filter((p) => p.stockQty !== null && p.stockQty <= 5 && !p.archivedAt).length === 0
              ? <p className="text-sm text-slate-500">Nothing at or below 5 units.</p>
              : <ul className="text-sm">{state.pos.products.filter((p) => p.stockQty !== null && p.stockQty <= 5 && !p.archivedAt)
                .map((p) => <li key={p.id} className="py-1">{p.name}: <strong>{p.stockQty}</strong> left</li>)}</ul>}
          </Card>
        </div>
      )}
      {effectiveView === "checkout" && <Checkout state={state} ws={ws} user={user} apply={apply} run={run} />}
      {effectiveView === "orders" && <Orders state={state} ws={ws} user={user} apply={apply} run={run} />}
      {effectiveView === "products" && <Products state={state} ws={ws} user={user} apply={apply} run={run} />}
      {effectiveView === "customers" && <Customers state={state} ws={ws} user={user} apply={apply} run={run} />}
      {effectiveView === "inventory" && <Inventory state={state} ws={ws} user={user} apply={apply} run={run} />}
      {effectiveView === "suppliers" && <Suppliers state={state} ws={ws} user={user} apply={apply} run={run} />}
      {effectiveView === "expenses" && <Expenses state={state} ws={ws} user={user} apply={apply} run={run} />}
      {effectiveView === "reports" && <Reports state={state} ws={ws} />}
      {effectiveView === "settings" && <Settings state={state} ws={ws} user={user} apply={apply} run={run} setLocal={setLocal} />}
    </Shell>
  );
}

type Ctx = { state: PosAppState; ws: string; apply: (s: PosAppState) => void;
  run: (fn: () => Promise<void> | void, ok?: string) => Promise<void> };

function Checkout({ state, ws, user, apply, run }: Ctx & { user: { id: string } }) {
  const [cart, setCart] = useState<CartLine[]>([]);
  const [search, setSearch] = useState(""); const [catFilter, setCatFilter] = useState("all");
  const [discount, setDiscount] = useState("0"); const [orderType, setOrderType] = useState<"dine_in" | "takeaway">("dine_in");
  const [method, setMethod] = useState<"cash" | "upi" | "card">("cash");
  const [tendered, setTendered] = useState(""); const [accountId, setAccountId] = useState("");
  const [lastInvoice, setLastInvoice] = useState<PosInvoice | null>(null);
  const [customerId, setCustomerId] = useState("");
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

  const hold = () => {
    if (!cart.length) return;
    const label = window.prompt("Hold label (e.g. Table 4):", `Order ${state.pos.held.length + 1}`);
    if (!label) return;
    const next = JSON.parse(JSON.stringify(state)) as PosAppState;
    next.pos.held.push({ id: uid("held"), label, lines: cart, orderType, createdAt: new Date().toISOString() });
    apply(next); setCart([]);
  };
  const resume = (id: string) => {
    const held = state.pos.held.find((h) => h.id === id); if (!held) return;
    setCart(held.lines); setOrderType(held.orderType);
    const next = JSON.parse(JSON.stringify(state)) as PosAppState;
    next.pos.held = next.pos.held.filter((h) => h.id !== id); apply(next);
  };

  const checkoutKey = useFormIdempotencyKey("checkout",
    JSON.stringify([cart, discount, orderType, method, tendered, accountId, customerId]));
  const complete = () => void run(async () => {
    if (!totals) throw new Error("Cart is empty or invalid");
    const settle = accountId || accounts[0]?.id;
    if (!settle) throw new Error("Add a business cash/bank account in Settings first");
    const key = checkoutKey;
    if (SUPABASE_MODE) {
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
        businessDate: dateInTimezone(state.pos.profile.timezone), actorId: user.id, role: state.role as Role,
        idempotencyKey: key, ledgerAccountId: settle, customerId: customerId || null,
      });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
      setLastInvoice(r.invoice);
    }
    setCart([]); setDiscount("0"); setTendered("");
  }, "Sale recorded. Invoice issued (immutable snapshot).");

  return (
    <div className="grid gap-4 lg:grid-cols-5">
      <div className="space-y-3 lg:col-span-3">
        <div className="no-print flex gap-2">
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
                className="rounded-2xl border border-slate-200 bg-white p-3 text-left shadow-sm hover:border-emerald-400 dark:border-slate-800 dark:bg-slate-900">
                <span className="block font-medium">{p.name}</span>
                <span className="text-sm text-slate-500">{formatINR(p.pricePaise)} {(p.pricingMode ?? state.pos.profile.defaultPricingMode ?? "tax_exclusive") === "tax_inclusive" ? "incl." : "+"} {(p.taxBps / 100).toFixed(p.taxBps % 100 ? 2 : 0)}% tax</span>
                {p.stockQty !== null && <span className={`block text-xs ${p.stockQty <= 5 ? "font-semibold text-red-600" : "text-slate-500"}`}>Stock: {p.stockQty}</span>}
              </button>))}
          </div>)}
        {state.pos.held.length > 0 && (
          <Card><h3 className="mb-2 font-semibold">Held orders</h3>
            <div className="flex flex-wrap gap-2">{state.pos.held.map((h) => (
              <button key={h.id} className="btn-ghost" onClick={() => resume(h.id)}>Resume {h.label} ({h.lines.length} lines)</button>))}</div></Card>
        )}
      </div>
      <Card className="lg:col-span-2">
        <h2 className="mb-3 font-semibold">Cart</h2>
        {cart.length === 0 ? <EmptyState title="Cart is empty" hint="Tap products to add them." /> : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {cart.map((l) => { const p = state.pos.products.find((x) => x.id === l.productId)!; return (
              <li key={l.productId} className="flex items-center justify-between py-2 text-sm">
                <span>{p.name}<span className="block text-xs text-slate-500">{formatINR(p.pricePaise)} each</span></span>
                <span className="flex items-center gap-1">
                  <button className="btn-ghost px-2" aria-label={`Decrease ${p.name}`} onClick={() => setQty(l.productId, l.quantity - 1)}>−</button>
                  <span className="w-8 text-center font-semibold">{l.quantity}</span>
                  <button className="btn-ghost px-2" aria-label={`Increase ${p.name}`} onClick={() => setQty(l.productId, l.quantity + 1)}>+</button>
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
            <select id="cust" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
              <option value="">Walk-in / no customer</option>
              {searchCustomers(state.pos, ws, "").map((c) => (
                <option key={c.id} value={c.id}>{c.name}{c.phone ? ` · ${c.phone}` : ""}</option>))}
            </select></div>
          <div><label htmlFor="settle">Settlement account (ledger)</label>
            <select id="settle" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">Default: {accounts[0]?.name ?? "none"}</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select></div>
        </div>
        {totals && (
          <dl className="mt-4 space-y-1 border-t border-slate-200 pt-3 text-sm dark:border-slate-800">
            <div className="flex justify-between"><dt>Subtotal</dt><dd>{formatINR(totals.subtotalPaise)}</dd></div>
            <div className="flex justify-between"><dt>Discount</dt><dd>−{formatINR(totals.discountPaise)}</dd></div>
            <div className="flex justify-between"><dt>Tax</dt><dd>{formatINR(totals.taxPaise)}</dd></div>
            <div className="flex justify-between text-lg font-bold"><dt>Total</dt><dd>{formatINR(totals.totalPaise)}</dd></div>
            {method === "cash" && tendered && (() => { try { const ch = parseRupees(tendered) - totals.totalPaise;
              return <div className="flex justify-between"><dt>Change</dt><dd>{ch >= 0 ? formatINR(ch) : "Insufficient"}</dd></div>; } catch { return null; } })()}
          </dl>)}
        <div className="mt-4 flex gap-2">
          <button className="btn flex-1 justify-center" disabled={!cart.length} onClick={complete}>Complete sale</button>
          <button className="btn-ghost" disabled={!cart.length} onClick={hold}>Hold</button>
          <button className="btn-ghost" disabled={!cart.length} onClick={() => setCart([])}>Clear</button>
        </div>
        <p className="mt-2 text-xs text-slate-500">Prices/tax are recalculated from product records at checkout — client totals are never trusted in Supabase mode (pos_checkout RPC).</p>
        {lastInvoice && <InvoiceView invoice={lastInvoice} />}
      </Card>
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
          <button key={w} className={`chip ${width === w ? "bg-emerald-500 text-slate-900" : "bg-slate-200 dark:bg-slate-800"}`} onClick={() => setWidth(w)}>
            {w === "a4" ? "A4 / PDF" : `${w}mm`}</button>))}
        <button className="btn-ghost" onClick={() => window.print()}>Print</button>
        <button className="btn-ghost" onClick={() => downloadPdf(
          `${invoice.invoiceNumber}-${width}.pdf`,
          invoicePdf(invoice, width === "a4" ? "a4" : width === "58" ? "receipt58" : "receipt80",
            { customerName }))}>Download PDF</button>
      </div>
      <div className="mx-auto rounded-xl border border-dashed border-slate-300 bg-white p-4 font-mono text-sm text-slate-900"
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
      <div className="mx-auto max-w-md rounded-xl border border-dashed border-slate-300 bg-white p-4 font-mono text-sm text-slate-900">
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

function Orders({ state, ws, user, apply, run }: Ctx & { user: { id: string } }) {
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
  const submitReversal = (refundId: string) => {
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
          businessDate: dateInTimezone(state.pos.profile.timezone),
          idempotencyKey: key, settlementAccountId: settle?.id,
          removeRestockedStock: reversalRemoveStock });
        apply({ ...state, pos: r.pos, ledger: r.ledger });
      }
      setReversingId(null); setReversalReason("");
    }, "Credit note reversal recorded. Original refund/credit note preserved.");
  };
  const accounts = state.ledger.accounts.filter((a) => a.workspaceId === ws && !a.archivedAt && a.kind === "asset")
    .sort((x, y) => (x.type === "cash" ? 0 : 1) - (y.type === "cash" ? 0 : 1));
  const orders = state.pos.orders.filter((o) => o.workspaceId === ws)
    .filter((o) => !date || o.businessDate === date)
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
          role: state.role as Role, businessDate: dateInTimezone(state.pos.profile.timezone),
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
        <div><label htmlFor="od">Business date</label><input id="od" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
      </div>
      {lastCreditNote && <CreditNoteView creditNote={lastCreditNote} />}
      {orders.length === 0 ? <EmptyState title="No orders yet" hint="Complete a sale in Checkout." /> : (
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
                  {history.length > 0 && <button className="btn-ghost"
                    onClick={() => setHistoryOrderId(historyOrderId === o.id ? null : o.id)}>
                    Refunds ({history.length})</button>}
                  {canRefund && state.role !== "cashier" && refundingId !== o.id &&
                    <button className="btn-ghost" onClick={() => openRefund(o.id)}>Refund</button>}
                </span>
              </div>
              {historyOrderId === o.id && (
                <div className="mt-2 rounded-xl bg-slate-50 p-3 dark:bg-slate-800/50">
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
                        {reversingId === r.id && !reversal && (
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
              {refundingId === o.id && (() => {
                const selections = selectionsFor(o);
                let calc: ReturnType<typeof computePartialRefund> | null = null;
                let calcError = "";
                try { calc = selections.length ? computePartialRefund(o, priorRefundsFor(state.pos, o.id), selections) : null; }
                catch (e) { calcError = e instanceof Error ? e.message : "Invalid refund"; }
                return (
                <form className="mt-2 space-y-3 rounded-xl border border-slate-200 p-3 dark:border-slate-800"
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
                          <button type="button" className="btn-ghost px-2" aria-label={`Decrease refund ${item.productName}`}
                            onClick={() => setLine({ quantity: Math.max(0, d.quantity - 1) })}>−</button>
                          <input aria-label={`Refund quantity ${item.productName}`} type="number" min={0}
                            max={remainingQuantity} value={d.quantity} className="w-16 text-center"
                            onChange={(e) => setLine({ quantity: Math.max(0,
                              Math.min(remainingQuantity, Number(e.target.value) || 0)) })} />
                          <button type="button" className="btn-ghost px-2" aria-label={`Increase refund ${item.productName}`}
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
        <div className="overflow-x-auto"><table className="w-full text-sm">
          <thead><tr className="text-left text-slate-500"><th className="py-1">Name</th><th>Category</th><th>Price</th><th>Tax</th><th>Stock</th><th>Available</th><th></th></tr></thead>
          <tbody>{state.pos.products.filter((p) => p.workspaceId === ws).map((p) => (
            <tr key={p.id} className={`border-t border-slate-100 dark:border-slate-800 ${p.archivedAt ? "opacity-50" : ""}`}>
              <td className="py-1 font-medium">{p.name}{p.archivedAt ? " (archived)" : ""}</td>
              <td>{state.pos.categories.find((c) => c.id === p.categoryId)?.name ?? "—"}</td>
              <td>{formatINR(p.pricePaise)}</td><td>{(p.taxBps / 100)}% {(p.pricingMode ?? state.pos.profile.defaultPricingMode ?? "tax_exclusive") === "tax_inclusive" ? "incl." : "excl."}</td>
              <td>{p.stockQty === null ? "untracked" : p.stockQty}</td>
              <td>{p.isAvailable ? "Yes" : "No"}</td>
              <td className="space-x-2 text-right">
                {!p.archivedAt && <>
                  <button className="underline" onClick={() => mutate((n) => { const x = n.pos.products.find((y) => y.id === p.id); if (x) x.isAvailable = !x.isAvailable; }, "Availability updated.", () => db.updatePosProduct(p.id, { is_available: !p.isAvailable }))}>
                    {p.isAvailable ? "Hide" : "Show"}</button>
                  <button className="underline" onClick={() => { const v = window.prompt(`New price for ${p.name} in ₹:`, String(p.pricePaise / 100));
                    if (v) mutate((n) => { const x = n.pos.products.find((y) => y.id === p.id); if (x) x.pricePaise = parseRupees(v); }, "Price updated. Past invoices keep their snapshot.", () => db.updatePosProduct(p.id, { price_paise: parseRupees(v) })); }}>Price</button>
                  <button className="underline" onClick={() => mutate((n) => { const x = n.pos.products.find((y) => y.id === p.id); if (x) x.archivedAt = new Date().toISOString(); }, "Product archived.", () => db.updatePosProduct(p.id, { archived_at: new Date().toISOString() }))}>Archive</button>
                  {state.role !== "cashier" && <button className="underline" onClick={() => {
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
      {(state.pos.inventoryAdjustments ?? []).length > 0 && (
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
          <p className="mt-2 text-xs text-slate-500">Suppliers live in the Suppliers tab. Inventory is basic stock counting with deduction on sale. Inventory subledger (007B.2 Stage A) is in the Inventory tab; recipes/COGS at checkout are Stage B — no fake profit numbers.</p>
        </Card>
      </div>
    </div>
  );
}

function Expenses({ state, ws, user, apply, run }: Ctx & { user: { id: string } }) {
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
        const expenseId = await db.rpcPosExpense({ workspaceId: ws, categoryLabel: label, amountPaise, expenseDate: dateInTimezone(state.pos.profile.timezone), paymentMethod: method, accountId: settle, vendor, notes: "", idempotencyKey: key });
        if (supplierId && expenseId) await db.rpcLinkExpenseSupplier(expenseId, supplierId);
      }
      else {
        const cat = state.ledger.categories.find((c) => c.workspaceId === ws && c.kind === "expense" && c.name.toLowerCase().includes(label.toLowerCase()))
          ?? state.ledger.categories.find((c) => c.workspaceId === ws && c.name === "Other Expense");
        const r = postTransaction(state.ledger, { workspaceId: ws, type: "expense", accountId: settle, categoryId: cat?.id ?? null,
          amountPaise, occurredOn: dateInTimezone(state.pos.profile.timezone), description: `${label}${vendor ? ` — ${vendor}` : ""}`,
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

function Reports({ state, ws }: { state: PosAppState; ws: string }) {
  const timezone = state.pos.profile.timezone || "Asia/Kolkata";
  const month = currentMonthInTimezone(timezone);
  const flows = monthlyFlows(state.ledger, ws, month);
  const days = useMemo(() => lastBusinessDates(7, timezone).map((iso) => {
    const s = dailySales(state.pos, ws, iso);
    return { label: iso.slice(5), value: s.netPaise, display: formatINR(s.netPaise) };
  }), [state.pos, ws, timezone]);
  const monthReport = posSalesReport(state.pos, ws, `${month}-01`, `${month}-31`);
  const taxRows = posTaxSummary(state.pos, ws, `${month}-01`, `${month}-31`);
  // Includes legacy full refunds so list/CSV match headline count+amount.
  const refundHistory = refundReportEntries(state.pos, ws, `${month}-01`, `${month}-31`);
  const exportRefundsCsv = () => {
    const rows: (string | number)[][] = [["credit_note", "invoice", "refund_date", "reason",
      "settlement_method", "authorized_by", "subtotal_paise", "discount_paise", "tax_paise", "total_paise"]];
    for (const r of refundHistory) rows.push([r.creditNoteNumber ?? "", r.invoiceNumber ?? "", r.businessDate,
      r.reason, r.settlementMethod, r.authorizedBy, r.subtotalPaise, r.discountPaise, r.taxPaise, r.totalPaise]);
    download("orbis-pos-refunds.csv", toCsv(rows), "text/csv");
  };
  const exportCsv = () => {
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
        <Stat label="Cash result (simplified)" value={formatINR(flows.incomePaise - flows.expensePaise)} sub="Not statutory profit — no COGS/depreciation" />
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
      <Card>
        <h2 className="mb-2 font-semibold">Export</h2>
        <button className="btn" onClick={exportCsv}>Export orders CSV</button>
        <p className="mt-2 text-xs text-slate-500">Sales figures are only as complete as what staff record. No GST/statutory compliance is claimed — verify with official sources before real-world invoicing.</p>
      </Card>
    </div>
  );
}

function Settings({ state, ws, user, apply, run, setLocal }: { state: PosAppState; ws: string; user: { id: string; email: string }; apply: (s: PosAppState) => void;
  run: Ctx["run"]; setLocal: React.Dispatch<React.SetStateAction<PosAppState>> }) {
  const [profile, setProfile] = useState(state.pos.profile);
  const [accName, setAccName] = useState(""); const [accOpening, setAccOpening] = useState("0");
  if (state.role === "cashier") return <EmptyState title="Cashiers cannot access business settings or staff management" />;
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      if (SUPABASE_MODE) {
        await db.upsertBusinessProfile({ workspace_id: profile.workspaceId, display_name: profile.name.trim(),
          address: profile.address || null, phone: profile.phone || null, email: profile.email || null,
          tax_identifier: profile.taxId || null, receipt_footer: profile.receiptFooter || null,
          default_pricing_mode: profile.defaultPricingMode ?? "tax_exclusive" });
        return;
      }
      apply({ ...state, pos: { ...state.pos, profile } });
    }, "Business profile saved. Existing invoices keep their snapshot.");
  };
  const addAccount = () => void run(async () => {
    if (SUPABASE_MODE) {
      await db.rpcCreateBusinessAccount({ workspaceId: state.pos.profile.workspaceId, name: accName.trim(),
        openingPaise: parseRupees(accOpening || "0"), openedOn: dateInTimezone(state.pos.profile.timezone),
        idempotencyKey: `pos-acc:${accName.trim().toLowerCase()}:${accOpening}` });
      setAccName(""); return;
    }
    const { createAccountWithOpening } = await import("@orbis/personal");
    const r = createAccountWithOpening(state.ledger, { workspaceId: state.pos.profile.workspaceId, name: accName, type: "bank",
      openingPaise: parseRupees(accOpening || "0"), openingOn: dateInTimezone(state.pos.profile.timezone), actorId: "demo-owner", idempotencyKey: `pos-acc:${accName.trim().toLowerCase()}:${accOpening}` });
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
          <div><label htmlFor="btz">Business timezone (reports)</label>
            <select id="btz" value={profile.timezone} onChange={(e) => setProfile({ ...profile, timezone: e.target.value })}>
              <option value="Asia/Kolkata">Asia/Kolkata (default)</option>
              <option value="UTC">UTC</option>
              <option value="Asia/Dubai">Asia/Dubai</option>
              <option value="Asia/Singapore">Asia/Singapore</option>
            </select></div>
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
          <li key={a.id} className="flex justify-between py-1"><span>{a.name} ({a.type})</span><span className="font-semibold">{formatINR(accountBalance(state.ledger, a.id))}</span></li>))}</ul>
        <div className="mt-3 flex flex-wrap gap-2">
          <input aria-label="Account name" placeholder="New account name" value={accName} onChange={(e) => setAccName(e.target.value)} className="w-56" />
          <input aria-label="Opening balance" placeholder="Opening ₹" value={accOpening} onChange={(e) => setAccOpening(e.target.value)} className="w-32" />
          <button className="btn" disabled={!accName.trim()} onClick={addAccount}>Add account</button>
        </div>
      </Card>
      <StaffPanel state={state} ws={ws} user={user} apply={apply} run={run} setLocal={setLocal} />
    </div>
  );
}

function Customers({ state, ws, user, apply, run }: Ctx & { user: { id: string } }) {
  const [query, setQuery] = useState("");
  const [name, setName] = useState(""); const [phone, setPhone] = useState("");
  const [email, setEmail] = useState(""); const [selectedId, setSelectedId] = useState<string | null>(null);
  const customers = searchCustomers(state.pos, ws, query);
  const add = () => void run(async () => {
    if (SUPABASE_MODE) {
      await db.insertCustomer({ workspace_id: ws, name: name.trim(),
        phone: phone.trim(), email: email.trim() });
    } else {
      const r = createCustomer(state.pos, state.ledger, { workspaceId: ws,
        name, phone, email, actorId: user.id });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
    setName(""); setPhone(""); setEmail("");
  }, "Customer saved. Attach at checkout (optional).");
  const selected = selectedId ? (() => {
    try { return customerHistory(state.pos, ws, selectedId); } catch { return null; }
  })() : null;
  return (
    <div className="space-y-4">
      <Card>
        <h2 className="mb-2 font-semibold">Customers</h2>
        <p className="mb-3 text-xs text-slate-500">Optional records, minimized: name plus optional
          phone/email. Workspace-isolated; invoices keep a snapshot as issued.</p>
        <div className="grid gap-3 sm:grid-cols-4">
          <div><label htmlFor="cq">Search</label>
            <input id="cq" value={query} onChange={(e) => setQuery(e.target.value)}
              placeholder="Name, phone or email" /></div>
          <div><label htmlFor="cn-name">Name</label>
            <input id="cn-name" value={name} onChange={(e) => setName(e.target.value)} /></div>
          <div><label htmlFor="cn-phone">Phone (optional)</label>
            <input id="cn-phone" value={phone} onChange={(e) => setPhone(e.target.value)} /></div>
          <div><label htmlFor="cn-email">Email (optional)</label>
            <input id="cn-email" value={email} onChange={(e) => setEmail(e.target.value)} /></div>
        </div>
        <div className="mt-3 flex gap-2">
          <button className="btn" disabled={!name.trim()} onClick={add}>Add customer</button>
          <button className="btn-ghost" onClick={() =>
            download("orbis-pos-customers.csv", exportCustomersCsv(state.pos, ws), "text/csv")}>
            Export CSV</button>
        </div>
      </Card>
      <Card>
        {customers.length === 0 ? <EmptyState title="No customers" hint="Add one above, or sell to walk-ins." /> : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {customers.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span><strong>{c.name}</strong>
                  <span className="block text-xs text-slate-500">
                    {[c.phone, c.email].filter(Boolean).join(" · ") || "No contact details"}</span></span>
                <span className="flex gap-2">
                  <button className="btn-ghost" onClick={() =>
                    setSelectedId(selectedId === c.id ? null : c.id)}>History</button>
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
          <div className="mt-3 rounded-xl bg-slate-50 p-3 text-sm dark:bg-slate-800/50">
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

function Inventory({ state, ws, user, apply, run }: Ctx & { user: { id: string } }) {
  const [form, setForm] = useState({ name: "", kind: "ingredient", baseUnit: "ml", reorder: "" });
  const [receipt, setReceipt] = useState({ itemId: "", supplierId: "", qty: "", unit: "l", price: "", invoiceRef: "" });
  if (state.role === "cashier") return <EmptyState title="Cashiers cannot access inventory costs" />;
  const valuation = inventoryValuation(state.pos, ws, state.role as Role);
  const low = lowStockReport(state.pos, ws, state.role as Role);
  const today = dateInTimezone(state.pos.profile.timezone);
  const addItem = () => void run(async () => {
    const reorderLevelMilli = form.reorder ? Math.round(Number(form.reorder) * 1000) : null;
    if (SUPABASE_MODE) {
      await db.insertInventoryItem({ workspace_id: ws, name: form.name.trim(), kind: form.kind,
        base_unit: form.baseUnit, reorder_level_milli: reorderLevelMilli, created_by: user.id });
    } else {
      const r = createInventoryItem(state.pos, state.ledger, { workspaceId: ws, name: form.name,
        kind: form.kind as InventoryKind, baseUnit: form.baseUnit as BaseUnit,
        reorderLevelMilli, actorId: user.id, role: state.role as Role });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
    setForm({ name: "", kind: "ingredient", baseUnit: "ml", reorder: "" });
  }, "Inventory item added.");
  const receive = () => void run(async () => {
    const line = { itemId: receipt.itemId, purchaseQtyMilli: Math.round(Number(receipt.qty) * 1000),
      purchaseUnit: receipt.unit, unitPricePaisePerPurchaseUnit: parseRupees(receipt.price) };
    if (SUPABASE_MODE) {
      await db.rpcPostGoodsReceipt({ p_workspace_id: ws, p_supplier_id: receipt.supplierId,
        p_purchase_order_id: null, p_supplier_invoice_ref: receipt.invoiceRef,
        p_received_on: today,
        p_lines: [{ item_id: line.itemId, purchase_qty_milli: line.purchaseQtyMilli,
          purchase_unit: line.purchaseUnit, unit_price_paise: line.unitPricePaisePerPurchaseUnit }],
        p_discount_paise: 0, p_delivery_charge_paise: 0, p_tax_treatment: "included_in_cost",
        p_direct_purchase_reason: "direct purchase", p_over_receipt_override_reason: null,
        p_idempotency_key: uid("gr") });
    } else {
      const r = postGoodsReceipt(state.pos, state.ledger, { workspaceId: ws,
        supplierId: receipt.supplierId, receivedOn: today, supplierInvoiceRef: receipt.invoiceRef,
        directPurchaseReason: "direct purchase", lines: [line],
        actorId: user.id, role: state.role as Role, idempotencyKey: uid("gr") });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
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
        actorId: user.id, role: state.role as Role, idempotencyKey: uid("spay") });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }
  }, "Supplier paid; payable settled.");
  return (
    <div className="space-y-4">
      <Card>
        <h2 className="mb-2 font-semibold">Inventory (007B.2 Stage A)</h2>
        <p className="mb-3 text-xs text-slate-500">Weighted-average costing. Receipts capitalise
          stock + payable; supplier payments are not operating expenses. Checkout consumption
          and recipes are Stage B. Total value {formatINR(valuation.totalValuePaise)}.</p>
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
        <h2 className="mb-2 font-semibold">Receive goods (direct purchase)</h2>
        <div className="grid gap-3 sm:grid-cols-3">
          <div><label htmlFor="gr-item">Item</label>
            <select id="gr-item" value={receipt.itemId} onChange={(e) => setReceipt({ ...receipt, itemId: e.target.value })}>
              <option value="">Select item</option>
              {valuation.rows.map((r) => <option key={r.itemId} value={r.itemId}>{r.name}</option>)}</select></div>
          <div><label htmlFor="gr-supplier">Supplier</label>
            <select id="gr-supplier" value={receipt.supplierId} onChange={(e) => setReceipt({ ...receipt, supplierId: e.target.value })}>
              <option value="">Select supplier</option>
              {state.pos.suppliers.filter((x) => x.workspaceId === ws && !x.archivedAt)
                .map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
          <div><label htmlFor="gr-qty">Quantity</label>
            <input id="gr-qty" inputMode="decimal" value={receipt.qty}
              onChange={(e) => setReceipt({ ...receipt, qty: e.target.value })} /></div>
          <div><label htmlFor="gr-unit">Purchase unit</label>
            <input id="gr-unit" value={receipt.unit} onChange={(e) => setReceipt({ ...receipt, unit: e.target.value })} /></div>
          <div><label htmlFor="gr-price">Price per unit (₹)</label>
            <input id="gr-price" inputMode="decimal" value={receipt.price}
              onChange={(e) => setReceipt({ ...receipt, price: e.target.value })} /></div>
          <div><label htmlFor="gr-ref">Supplier invoice ref</label>
            <input id="gr-ref" value={receipt.invoiceRef}
              onChange={(e) => setReceipt({ ...receipt, invoiceRef: e.target.value })} /></div>
        </div>
        <button className="btn mt-3" disabled={!receipt.itemId || !receipt.supplierId || !receipt.qty || !receipt.price}
          onClick={receive}>Post goods receipt</button>
      </Card>
      <Card>
        <h2 className="mb-2 font-semibold">Stock valuation{low.length ? ` · ${low.length} low` : ""}</h2>
        {valuation.rows.length === 0 ? <EmptyState title="No inventory items" /> : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {valuation.rows.map((r) => (
              <li key={r.itemId} className="flex flex-wrap justify-between gap-2 py-2 text-sm">
                <span><strong>{r.name}</strong> ({r.kind})
                  <span className="block text-xs text-slate-500">
                    {(r.onHandMilli / 1000).toLocaleString("en-IN")} {r.baseUnit}
                    {r.avgCostPaisePerBaseUnit !== null && ` · avg ${formatINR(r.avgCostPaisePerBaseUnit)}/${r.baseUnit}`}
                    {low.some((l) => l.itemId === r.itemId) && " · LOW STOCK"}</span></span>
                <span>{formatINR(r.valuePaise)}</span>
              </li>))}
          </ul>)}
        {!SUPABASE_MODE && state.pos.suppliers.filter((x) => x.workspaceId === ws && !x.archivedAt).map((x) => {
          const outstanding = supplierOutstandingPaise(state.pos, ws, x.id);
          return outstanding !== 0 ? (
            <p key={x.id} className="mt-2 flex flex-wrap items-center justify-between text-sm">
              <span>{x.name}: outstanding {formatINR(outstanding)}</span>
              {outstanding > 0 && <button className="btn-ghost" onClick={() => paySupplier(x.id)}>Pay in full</button>}
            </p>) : null;
        })}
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
          <div className="mt-3 rounded-xl bg-slate-50 p-3 text-sm dark:bg-slate-800/50">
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
      {inviteLink && <p className="mt-2 break-all rounded-xl bg-amber-50 p-3 text-xs dark:bg-amber-950">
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
