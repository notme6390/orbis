"use client";
import React, { useEffect, useMemo, useState } from "react";
import { formatINR, parseRupees, toCsv } from "@orbis/money";
import {
  computeCheckout, checkout, refundOrder, dailySales, adjustInventory,
  type CartLine, type PosInvoice, type Role,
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
  { id: "expenses", label: "Expenses" }, { id: "reports", label: "Reports" },
  { id: "settings", label: "Settings & Staff" },
];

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
        } : { ...base.pos.profile, workspaceId: wsId, name: "My Business", timezone },
        categories: (t.categories as Record<string, unknown>[]).map((c) => ({ id: c.id as string, workspaceId: wsId, name: c.name as string, archivedAt: (c.archived_at as string | null) ?? null })),
        products: (t.products as Record<string, unknown>[]).map((p) => ({
          id: p.id as string, workspaceId: wsId, categoryId: (p.category_id as string | null) ?? null,
          name: p.name as string, sku: (p.sku as string) ?? "", pricePaise: Number(p.price_paise),
          taxBps: Number(p.tax_rate_basis_points ?? 500),
          stockQty: p.stock_quantity === null || p.stock_quantity === undefined ? null : Number(p.stock_quantity),
          isAvailable: Boolean(p.is_available), archivedAt: (p.archived_at as string | null) ?? null,
        })),
        orders: (t.orders as Record<string, unknown>[]).map((o) => ({
          id: o.id as string, workspaceId: wsId, status: o.status === "refunded" ? "refunded" as const : "completed" as const,
          orderType: o.order_type as "dine_in" | "takeaway",
          items: (t.orderItems as Record<string, unknown>[])
            .filter((i) => i.order_id === o.id)
            .map((i) => ({
              productId: i.product_id as string, productName: i.product_name as string,
              unitPricePaise: Number(i.unit_price_paise), quantity: Number(i.quantity),
              lineSubtotalPaise: Number(i.line_subtotal_paise),
              discountAllocatedPaise: Number(i.discount_allocated_paise),
              taxBps: Number(i.tax_rate_basis_points), taxPaise: Number(i.tax_paise),
              lineTotalPaise: Number(i.line_total_paise),
            })),
          subtotalPaise: Number(o.subtotal_paise), discountPaise: Number(o.discount_paise),
          taxablePaise: Number(o.taxable_paise), taxPaise: Number(o.tax_paise), totalPaise: Number(o.total_paise),
          idempotencyKey: o.idempotency_key as string, createdBy: o.created_by as string,
          businessDate: o.business_date as string, createdAt: o.created_at as string,
          refundReason: (o.refund_reason as string | null) ?? null,
          refundBusinessDate: (o.refund_business_date as string | null) ?? null,
          refundedPaise: Number(o.refunded_paise ?? 0),
          payloadHash: (o.payload_hash as string | null) ?? undefined,
        })),
        invoices: (t.invoices as Record<string, unknown>[]).map((i) => {
          // SQL snapshot keys are snake_case; map to the domain snapshot shape.
          const snap = (i.snapshot ?? {}) as Record<string, unknown>;
          const biz = (snap.business ?? {}) as Record<string, unknown>;
          return {
            id: i.id as string, workspaceId: wsId, orderId: i.order_id as string,
            invoiceNumber: i.invoice_number as string, sequenceValue: Number(i.sequence_value),
            issuedAt: i.issued_at as string, status: i.status === "credited" ? "credited" as const : "issued" as const,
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
                lineTotalPaise: Number(x.line_subtotal_paise) - Number(x.discount_allocated_paise) + Number(x.tax_paise),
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
          status: pay.status === "refunded" ? "refunded" as const : "recorded" as const,
        })),
        suppliers: [], held: [], nextInvoiceSeq: (t.invoices as unknown[]).length + 1,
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

  const run = async (fn: () => Promise<void> | void, ok?: string) => {
    setError(""); setNotice("");
    try { await fn(); if (SUPABASE_MODE) await reload(); if (ok) setNotice(ok); }
    catch (e) { setError(e instanceof Error ? e.message : (e as {message?:string})?.message ?? "Something went wrong"); window.scrollTo({ top: 0, behavior: "smooth" }); }
  };
  const apply = (next: PosAppState) => { if (!SUPABASE_MODE) setLocal(next); };

  if (!hydrated || !state) return <main className="p-8 text-center text-slate-500">Loading Orbis POS…</main>;
  const ws = workspaceId;
  const isCashier = state.role === "cashier";
  const visibleViews = isCashier
    ? VIEWS.filter((v) => ["dashboard", "checkout", "orders", "products"].includes(v.id))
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
            <Stat label="Today's sales" value={formatINR(today.netPaise)} sub={`${today.orderCount} order(s)`} tone="pos" />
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
      {effectiveView === "expenses" && <Expenses state={state} ws={ws} user={user} apply={apply} run={run} />}
      {effectiveView === "reports" && <Reports state={state} ws={ws} />}
      {effectiveView === "settings" && <Settings state={state} apply={apply} run={run} setLocal={setLocal} />}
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
  const accounts = state.ledger.accounts.filter((a) => a.workspaceId === ws && !a.archivedAt && a.kind === "asset")
    .sort((x, y) => (x.type === "cash" ? 0 : 1) - (y.type === "cash" ? 0 : 1));
  const products = state.pos.products.filter((p) => !p.archivedAt && p.isAvailable)
    .filter((p) => catFilter === "all" || p.categoryId === catFilter)
    .filter((p) => p.name.toLowerCase().includes(search.toLowerCase()));
  const discountPaise = (() => { try { return parseRupees(discount || "0"); } catch { return 0; } })();
  const totals = useMemo(() => {
    if (!cart.length) return null;
    try { return computeCheckout(state.pos.products, cart, discountPaise); } catch { return null; }
  }, [cart, discountPaise, state.pos.products]);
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
    JSON.stringify([cart, discount, orderType, method, tendered, accountId]));
  const complete = () => void run(async () => {
    if (!totals) throw new Error("Cart is empty or invalid");
    const settle = accountId || accounts[0]?.id;
    if (!settle) throw new Error("Add a business cash/bank account in Settings first");
    const key = checkoutKey;
    if (SUPABASE_MODE) {
      await db.rpcCheckout({ workspaceId: ws, items: cart.map((l) => ({ product_id: l.productId, quantity: l.quantity })),
        discountPaise, orderType, paymentMethod: method,
        tenderedPaise: method === "cash" ? (tendered.trim() ? parseRupees(tendered) : totals.totalPaise) : null,
        settlementAccountId: settle, idempotencyKey: key });
      setLastInvoice(null);
    } else {
      const r = checkout(state.pos, state.ledger, {
        workspaceId: ws, lines: cart, discountPaise, orderType, paymentMethod: method,
        tenderedPaise: method === "cash" ? (tendered.trim() ? parseRupees(tendered) : totals.totalPaise) : null,
        businessDate: dateInTimezone(state.pos.profile.timezone), actorId: user.id, role: state.role as Role,
        idempotencyKey: key, ledgerAccountId: settle,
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
                <span className="text-sm text-slate-500">{formatINR(p.pricePaise)} + {(p.taxBps / 100).toFixed(p.taxBps % 100 ? 2 : 0)}% tax</span>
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
            <div className="flex justify-between"><dt>Tax (exclusive)</dt><dd>{formatINR(totals.taxPaise)}</dd></div>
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

export function InvoiceView({ invoice }: { invoice: PosInvoice }) {
  const [width, setWidth] = useState<"80" | "58" | "a4">("80");
  const s = invoice.snapshot;
  return (
    <div className="mt-4">
      <div className="no-print mb-2 flex gap-2">
        {(["80", "58", "a4"] as const).map((w) => (
          <button key={w} className={`chip ${width === w ? "bg-emerald-500 text-slate-900" : "bg-slate-200 dark:bg-slate-800"}`} onClick={() => setWidth(w)}>
            {w === "a4" ? "A4 / PDF" : `${w}mm`}</button>))}
        <button className="btn-ghost" onClick={() => window.print()}>Print</button>
      </div>
      <div className="mx-auto rounded-xl border border-dashed border-slate-300 bg-white p-4 font-mono text-sm text-slate-900"
        style={{ maxWidth: width === "58" ? 220 : width === "80" ? 300 : 560 }}>
        <p className="text-center font-bold">{s.businessName}</p>
        {s.address && <p className="text-center text-xs">{s.address}</p>}
        {s.taxId && <p className="text-center text-xs">Tax ID: {s.taxId}</p>}
        <p className="mt-2 text-center text-xs">Invoice {invoice.invoiceNumber} · {new Date(invoice.issuedAt).toLocaleString("en-IN")}{invoice.status === "credited" ? " · CREDITED/REFUNDED" : ""}</p>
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
      <p className="no-print mt-1 text-center text-xs text-slate-500">Browser print layout — direct thermal-printer support is unverified until hardware testing. PDF via Print → Save as PDF.</p>
    </div>
  );
}

function Orders({ state, ws, user, apply, run }: Ctx & { user: { id: string } }) {
  const promptKey = usePromptIdempotencyKeys();
  const [search, setSearch] = useState(""); const [date, setDate] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [refundingId, setRefundingId] = useState<string | null>(null);
  const [refundReason, setRefundReason] = useState("");
  const orders = state.pos.orders.filter((o) => o.workspaceId === ws)
    .filter((o) => !date || o.businessDate === date)
    .filter((o) => {
      const inv = state.pos.invoices.find((i) => i.orderId === o.id);
      return !search || (inv?.invoiceNumber ?? "").toLowerCase().includes(search.toLowerCase());
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const refund = (orderId: string) => {
    const reason = refundReason.trim();
    if (!reason) return;
    setRefundingId(null); setRefundReason("");
    void run(async () => {
      const settle = state.ledger.accounts.filter((a) => a.workspaceId === ws && !a.archivedAt && a.kind === "asset")
        .sort((x, y) => (x.type === "cash" ? 0 : 1) - (y.type === "cash" ? 0 : 1))[0];
      if (!settle) throw new Error("No settlement account");
      if (SUPABASE_MODE) {
        await db.rpcPosRefund({ orderId, reason, accountId: settle.id, idempotencyKey: promptKey("idem", `pos-refund:${orderId}`, reason) });
        return;
      }
      const r = refundOrder(state.pos, state.ledger, { orderId, reason, actorId: user.id, role: state.role as Role, businessDate: dateInTimezone(state.pos.profile.timezone), ledgerAccountId: settle.id });
      apply({ ...state, pos: r.pos, ledger: r.ledger });
    }, "Refund recorded; stock and ledger restored.");
  };
  return (
    <Card>
      <div className="mb-3 grid gap-3 sm:grid-cols-2">
        <div><label htmlFor="os">Search invoice number</label><input id="os" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        <div><label htmlFor="od">Business date</label><input id="od" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
      </div>
      {orders.length === 0 ? <EmptyState title="No orders yet" hint="Complete a sale in Checkout." /> : (
        <ul className="divide-y divide-slate-100 dark:divide-slate-800">
          {orders.map((o) => { const inv = state.pos.invoices.find((i) => i.orderId === o.id);
            const pay = state.pos.payments.find((p) => p.orderId === o.id); return (
            <li key={o.id} className="py-2 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span><strong>{inv?.invoiceNumber ?? o.id}</strong> · {o.businessDate} · {o.orderType.replace("_", "-")}
                  <span className="block text-xs text-slate-500">{o.items.map((i) => `${i.productName} ×${i.quantity}`).join(", ") || "Items in invoice snapshot"}
                    {pay ? ` · ${pay.method.toUpperCase()}` : ""}{o.status === "refunded" ? ` · REFUNDED (${o.refundReason ?? ""})` : ""}</span></span>
                <span className="flex items-center gap-2"><span className="font-semibold">{formatINR(o.totalPaise)}</span>
                  {inv && <button className="btn-ghost" onClick={() => setSelected(selected === inv.id ? null : inv.id)}>Invoice</button>}
                  {o.status === "completed" && state.role !== "cashier" && refundingId !== o.id && <button className="btn-ghost" onClick={() => { setRefundingId(o.id); setRefundReason(""); }}>Refund</button>}
                </span>
              </div>
              {refundingId === o.id && (
                <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); refund(o.id); }}>
                  <div className="min-w-56 flex-1"><label htmlFor={`refund-reason-${o.id}`}>Refund reason (original invoice is preserved, marked credited)</label>
                    <input id={`refund-reason-${o.id}`} value={refundReason} onChange={(e) => setRefundReason(e.target.value)} required autoFocus placeholder="e.g. Wrong item served" /></div>
                  <button className="btn-primary" type="submit" disabled={!refundReason.trim()}>Confirm refund</button>
                  <button className="btn-ghost" type="button" onClick={() => { setRefundingId(null); setRefundReason(""); }}>Cancel</button>
                </form>
              )}
              {inv && selected === inv.id && <InvoiceView invoice={inv} />}
            </li>); })}
        </ul>)}
      <p className="mt-2 text-xs text-slate-500">Finalized invoices are immutable snapshots. Corrections happen via refund/credit, never by editing history.</p>
    </Card>
  );
}

function Products({ state, ws, user, apply, run }: Ctx & { user: { id: string } }) {
  const [name, setName] = useState(""); const [price, setPrice] = useState("");
  const [catId, setCatId] = useState(""); const [tax, setTax] = useState("5");
  const [stock, setStock] = useState(""); const [newCat, setNewCat] = useState("");
  const [supplier, setSupplier] = useState("");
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
        pricePaise, taxBps, stockQty, isAvailable: true, archivedAt: null,
      });
    }, "Product added.", async () => {
      const pricePaise = parseRupees(price);
      if (pricePaise < 0) throw new Error("Price cannot be negative");
      const taxBps = Math.round(Number(tax) * 100);
      if (!Number.isFinite(taxBps) || taxBps < 0 || taxBps > 10000) throw new Error("Tax must be between 0% and 100%");
      const stockQty = stock === "" ? null : Number(stock);
      if (stockQty !== null && (!Number.isSafeInteger(stockQty) || stockQty < 0)) throw new Error("Stock must be a non-negative integer (blank = untracked)");
      await db.insertPosProduct({ workspace_id: ws, category_id: catId || null, name: name.trim(),
        price_paise: pricePaise, tax_rate_basis_points: taxBps, stock_quantity: stockQty, is_available: true });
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
              <td>{formatINR(p.pricePaise)}</td><td>{(p.taxBps / 100)}%</td>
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
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <h2 className="mb-3 font-semibold">Add product</h2>
          <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
            <div><label htmlFor="pn">Name</label><input id="pn" required value={name} onChange={(e) => setName(e.target.value)} /></div>
            <div><label htmlFor="pp">Price excl. tax (₹)</label><input id="pp" required inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} /></div>
            <div><label htmlFor="pc">Category</label>
              <select id="pc" value={catId} onChange={(e) => setCatId(e.target.value)}>
                <option value="">None</option>
                {state.pos.categories.filter((c) => !c.archivedAt).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select></div>
            <div><label htmlFor="pt">Tax %</label><input id="pt" inputMode="decimal" value={tax} onChange={(e) => setTax(e.target.value)} /></div>
            <div><label htmlFor="ps">Stock qty (blank = untracked)</label><input id="ps" type="number" min={0} value={stock} onChange={(e) => setStock(e.target.value)} /></div>
            <div className="flex items-end"><button className="btn w-full justify-center">Add product</button></div>
          </form>
        </Card>
        <Card>
          <h2 className="mb-3 font-semibold">Categories & suppliers</h2>
          <div className="flex gap-2">
            <input aria-label="New category" placeholder="New category" value={newCat} onChange={(e) => setNewCat(e.target.value)} />
            <button className="btn" onClick={() => { if (!newCat.trim()) return;
              mutate((n) => { n.pos.categories.push({ id: uid("pcat"), workspaceId: ws, name: newCat.trim(), archivedAt: null }); }, "Category added.", () => db.insertPosCategory(ws, newCat.trim())); setNewCat(""); }}>Add</button>
          </div>
          <p className="mt-2 text-sm text-slate-500">{state.pos.categories.filter((c) => !c.archivedAt).map((c) => c.name).join(" · ")}</p>
          <div className="mt-4 flex gap-2">
            <input aria-label="New supplier" placeholder="New supplier" value={supplier} onChange={(e) => setSupplier(e.target.value)} />
            <button className="btn" onClick={() => { if (!supplier.trim()) return;
              mutate((n) => { n.pos.suppliers.push({ id: uid("sup"), workspaceId: ws, name: supplier.trim(), phone: "", archivedAt: null }); }, "Supplier added."); setSupplier(""); }}>Add</button>
          </div>
          <p className="mt-2 text-sm text-slate-500">{state.pos.suppliers.filter((s) => !s.archivedAt).map((s) => s.name).join(" · ") || "No suppliers"}</p>
          <p className="mt-2 text-xs text-slate-500">Inventory is basic stock counting with deduction on sale. Recipes/ingredients/COGS are deferred — no fake profit numbers.</p>
        </Card>
      </div>
    </div>
  );
}

function Expenses({ state, ws, user, apply, run }: Ctx & { user: { id: string } }) {
  const [label, setLabel] = useState("Rent"); const [amount, setAmount] = useState("");
  const [vendor, setVendor] = useState(""); const [method, setMethod] = useState<"cash" | "upi" | "card">("cash");
  const [accountId, setAccountId] = useState("");
  const accounts = state.ledger.accounts.filter((a) => a.workspaceId === ws && !a.archivedAt && a.kind === "asset");
  const expenseKey = useFormIdempotencyKey("exp",
    JSON.stringify([label, amount, vendor, method, accountId]));
  const expenses = state.ledger.transactions.filter((t) => t.workspaceId === ws && (t.type === "business_expense" || t.type === "expense"))
    .sort((a, b) => b.occurredOn.localeCompare(a.occurredOn));
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const settle = accountId || accounts[0]?.id;
      if (!settle) throw new Error("Add a business account first");
      const amountPaise = parseRupees(amount); const key = expenseKey;
      if (SUPABASE_MODE) await db.rpcPosExpense({ workspaceId: ws, categoryLabel: label, amountPaise, expenseDate: dateInTimezone(state.pos.profile.timezone), paymentMethod: method, accountId: settle, vendor, notes: "", idempotencyKey: key });
      else {
        const cat = state.ledger.categories.find((c) => c.workspaceId === ws && c.kind === "expense" && c.name.toLowerCase().includes(label.toLowerCase()))
          ?? state.ledger.categories.find((c) => c.workspaceId === ws && c.name === "Other Expense");
        const r = postTransaction(state.ledger, { workspaceId: ws, type: "expense", accountId: settle, categoryId: cat?.id ?? null,
          amountPaise, occurredOn: dateInTimezone(state.pos.profile.timezone), description: `${label}${vendor ? ` — ${vendor}` : ""}`, actorId: user.id, idempotencyKey: key });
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
      <Card>
        <h2 className="mb-2 font-semibold">Export</h2>
        <button className="btn" onClick={exportCsv}>Export orders CSV</button>
        <p className="mt-2 text-xs text-slate-500">Sales figures are only as complete as what staff record. No GST/statutory compliance is claimed — verify with official sources before real-world invoicing.</p>
      </Card>
    </div>
  );
}

function Settings({ state, apply, run, setLocal }: { state: PosAppState; apply: (s: PosAppState) => void;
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
          tax_identifier: profile.taxId || null, receipt_footer: profile.receiptFooter || null });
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
      <Card>
        <h2 className="mb-2 font-semibold">Staff & roles</h2>
        <p className="text-sm text-slate-500">Roles: <strong>owner</strong> and <strong>cashier</strong> are active. Admin/manager exist in the database schema only, pending a separately tested milestone.
          Cashiers can bill (10% discount cap) but cannot refund, record expenses, edit products/settings, or see any personal-finance data.
          In Supabase mode the owner manages memberships via <code>set_workspace_member</code>; staff sign in with their own accounts.</p>
        {!SUPABASE_MODE && <button className="btn-ghost mt-3 border-red-300 text-red-600" onClick={() => {
          if (window.confirm("Delete all POS demo data in this browser and reseed?")) { localStorage.removeItem("orbis-pos-demo-v1"); setLocal(demoSeed()); }
        }}>Delete demo data & reseed</button>}
      </Card>
    </div>
  );
}
