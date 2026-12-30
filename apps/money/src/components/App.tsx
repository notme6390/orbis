"use client";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { formatINR, parseRupees, formatPercent, toCsv, parseCsv } from "@orbis/money";
import {
  type LedgerState, type AccountType, accountBalance, dashboardMetrics, categorySpending,
  budgetUtilization, goalProgress, insights, postTransaction, postTransfer, reverseTransaction,
  createAccountWithOpening, currentMonthIST, todayIST, uid, prevMonth, nextMonth,
  monthlyFlows, refundableRemainingPaise, createDebtWithLiability, recordDebtPayment,
  upsertBudget, createGoal, addGoalContribution, createRecurringItem, markRecurringPaid,
  migrateLegacyDebts, monthlyEquivalentPaise, parseTransactionImportRow, planTransactionImport,
  type RecurringFrequency, isFIManagedTransaction, isCounterpartyAccount, isCounterpartyUnresolved, isTransactionUnresolvedAccount, assertAccountMutable, FiRefreshCoordinator, debtReconciliation, transactionPresentation,
  type OptionalMetadataStatus,
} from "@orbis/personal";
import { Card, Stat, EmptyState, ProgressBar, BarChart, Skeleton, StatusStamp, NoticeBanner } from "@orbis/ui";
import { LayoutDashboard, ArrowLeftRight, Landmark, Wallet, Target, Receipt, CreditCard, TrendingUp, ArrowUpDown, Settings as SettingsIcon } from "lucide-react";
import { Shell, AuthGate, useLocalState, useFormIdempotencyKey, usePromptIdempotencyKeys, download, signOut, SUPABASE_MODE } from "@/lib/shell";
import { demoSeed, WORKSPACE_ID } from "@/lib/seed";
import * as db from "@/lib/supabase-data";
import { FinancialIntelligence } from "@/components/FinancialIntelligence";
import { ShieldCheck } from "lucide-react";

const VIEWS = [
  { id: "dashboard", label: "Dashboard" }, { id: "transactions", label: "Transactions", mobileLabel: "Ledger" },
  { id: "accounts", label: "Accounts" }, { id: "budgets", label: "Budgets" },
  { id: "goals", label: "Goals" }, { id: "recurring", label: "Bills & Subs" },
  { id: "debts", label: "Debts" }, { id: "intelligence", label: "TrueBalance", mobileLabel: "TrueBal." }, { id: "reports", label: "Reports" },
  { id: "import", label: "Import / Export" }, { id: "settings", label: "Settings" },
];

const VIEW_ICONS: Record<string, React.ReactNode> = {
  dashboard: <LayoutDashboard size={18} />, transactions: <ArrowLeftRight size={18} />,
  accounts: <Landmark size={18} />, budgets: <Wallet size={18} />, goals: <Target size={18} />,
  recurring: <Receipt size={18} />, debts: <CreditCard size={18} />, intelligence: <ShieldCheck size={18} />, reports: <TrendingUp size={18} />,
  import: <ArrowUpDown size={18} />, settings: <SettingsIcon size={18} />,
};
const VIEW_META: Record<string, { title: string; hint: string }> = {
  dashboard: { title: "Your money, at a glance", hint: "Balances, cash flow and budgets from your own records." },
  transactions: { title: "Ledger", hint: "Every entry preserved — corrections by reversal, never deletion." },
  accounts: { title: "Accounts", hint: "User-recorded balances across bank, cash, wallet and cards." },
  budgets: { title: "Budgets", hint: "Monthly category limits. No rollover — each month stands alone." },
  goals: { title: "Savings goals", hint: "Earmarked inside your accounts, never double-counted as spending." },
  recurring: { title: "Bills & subscriptions", hint: "Upcoming commitments and one-tap mark-paid recording." },
  debts: { title: "Debts & loans", hint: "Liabilities included in net worth. Not a lender statement." },
  intelligence: { title: "Financial Intelligence", hint: "Safe-to-Spend, people ledger, reserves and commitments — protected money explained." },
  reports: { title: "Reports", hint: "Actual records only — no forecasts mixed in." },
  import: { title: "Import / Export", hint: "Your data, portable. Duplicates detected and skipped." },
  settings: { title: "Settings", hint: "Profile, workspace, categories and audit history." },
};

export default function App() {
  return <AuthGate appName="Orbis Money">{(user) => <MoneyApp user={user} />}</AuthGate>;
}

function MoneyApp({ user }: { user: { id: string; email: string } }) {
  const [view, setView] = useState("dashboard");
  const [month, setMonth] = useState(currentMonthIST());
  const [local, setLocal, hydrated] = useLocalState<LedgerState>("orbis-money-demo-v1", demoSeed);
  const [remote, setRemote] = useState<LedgerState | null>(null);
  const [workspaceId, setWorkspaceId] = useState(WORKSPACE_ID);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [metadataWarnings, setMetadataWarnings] = useState<OptionalMetadataStatus[]>([]);
  // Directive 016.1 shell-first (POS ORB-088 model): once session +
  // personal membership are known, the shell/nav renders and ledger
  // tables load behind a skeleton. Keyed by user id so a previous
  // account's shell never renders for a new account. Access-revoked
  // (no personal membership) never sets this — error screen, no nav.
  const [shellScope, setShellScope] = useState<{ userId: string; workspaceId: string } | null>(null);

  const state = SUPABASE_MODE ? remote : local;
  // FI-28: coalesce overlapping ledger reloads; a reload requested during
  // one queues a trailing reload so it never applies a pre-write snapshot
  // over post-write state and never fails as "already running".
  const reloadCoordinatorRef = useRef<FiRefreshCoordinator | null>(null);
  if (!reloadCoordinatorRef.current) reloadCoordinatorRef.current = new FiRefreshCoordinator();
  // FI-30: scope generation for ledger loads. User/workspace/session
  // changes and unmount invalidate the coordinator epoch and bump this
  // generation, so a late loadPersonalLedger callback, result or error
  // from a previous scope can never update the current user's state.
  const reloadGenerationRef = useRef(0);
  const currentUserIdRef = useRef(user.id);
  currentUserIdRef.current = user.id;
  const reload = async () => {
    if (!SUPABASE_MODE) return;
    const forUserId = user.id;
    const generation = reloadGenerationRef.current;
    const current = () => generation === reloadGenerationRef.current && forUserId === currentUserIdRef.current;
    if (!current()) throw new Error("stale refresh scope");
    await reloadCoordinatorRef.current!.request(async () => {
      try {
        const r = await db.loadPersonalLedger(user.id, (wsId) => {
          if (!current()) return;
          setWorkspaceId(wsId);
          setShellScope({ userId: user.id, workspaceId: wsId });
        });
        if (!current()) return;
        setWorkspaceId(r.workspaceId); setRemote(r.state); setMetadataWarnings(r.metadataWarnings ?? []);
      } catch (e) {
        if (current()) setError(e instanceof Error ? e.message : "Failed to load data");
        throw e;
      }
    });
  };
  useEffect(() => {
    reloadGenerationRef.current += 1;
    reloadCoordinatorRef.current?.invalidate();
    setRemote(null); setShellScope(null); setError(""); setMetadataWarnings([]);
    void reload().catch(() => undefined);
    return () => {
      reloadGenerationRef.current += 1;
      reloadCoordinatorRef.current?.invalidate();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user.id]);
  const handleSignOut = async () => {
    reloadGenerationRef.current += 1;
    reloadCoordinatorRef.current?.invalidate();
    setRemote(null); setShellScope(null); setMetadataWarnings([]);
    await signOut();
  };

  const apply = (next: LedgerState) => { if (!SUPABASE_MODE) setLocal(next); };
  const run = async (fn: () => Promise<void> | void, okMsg?: string) => {
    setError(""); setNotice("");
    try { await fn(); if (SUPABASE_MODE) await reload(); if (okMsg) setNotice(okMsg); }
    catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); }
  };

  if (!hydrated || !state) {
    // Shell-first: membership confirmed for THIS user — render nav with
    // a loading skeleton (or the load error + Retry inside the shell).
    if (hydrated && SUPABASE_MODE && shellScope?.userId === user.id) {
      return (
        <Shell appName="Orbis Money" tagline="Intelligent Personal Finance" views={VIEWS} view={view} setView={setView}
          userLabel={user.email} onSignOut={handleSignOut} layout="sidebar" icons={VIEW_ICONS}>
          <p className="eyebrow mb-3">Loading Orbis Money…</p>
          {error ? (
            <div role="alert" className="rounded-[4px] border border-red-500/40 bg-red-500/10 p-4">
              <p className="text-sm font-semibold">Could not load your workspace.</p>
              <p className="mt-1 text-sm">{error}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" className="btn" onClick={() => { setError(""); void reload(); }}>Retry</button>
                <button type="button" className="btn-ghost" onClick={() => void handleSignOut()}>Sign out</button>
              </div>
            </div>
          ) : <Skeleton label="Loading Orbis Money" rows={4} />}
        </Shell>);
    }
    return (
      <main className="mx-auto max-w-3xl p-8">
        <p className="eyebrow mb-3">Loading Orbis Money…</p>
        {error ? (
          <div role="alert" className="rounded-[4px] border border-red-500/40 bg-red-500/10 p-4">
            <p className="text-sm font-semibold">Could not load your workspace.</p>
            <p className="mt-1 text-sm">{error}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" className="btn" onClick={() => { setError(""); void reload(); }}>Retry</button>
              <button type="button" className="btn-ghost" onClick={() => void handleSignOut()}>Sign out</button>
            </div>
          </div>
        ) : (<>
          <Skeleton label="Loading Orbis Money" rows={4} />
          <button type="button" className="btn-ghost mt-4" onClick={() => void handleSignOut()}>Sign out</button>
        </>)}
      </main>);
  }
  const ws = workspaceId;
  const metrics = dashboardMetrics(state, ws, month);
  const accounts = state.accounts.filter((a) => a.workspaceId === ws);
  const categories = state.categories.filter((c) => c.workspaceId === ws);
  const catName = (id: string | null) => id === "__uncategorised__" ? "Uncategorised" : categories.find((c) => c.id === id)?.name ?? "—";
  const accName = (id: string) => accounts.find((a) => a.id === id)?.name ?? "Account";

  return (
    <Shell appName="Orbis Money" tagline="Intelligent Personal Finance" views={VIEWS} view={view} setView={setView}
      userLabel={user.email} onSignOut={handleSignOut} layout="sidebar" icons={VIEW_ICONS}>
      {error && <NoticeBanner kind="error">{error}</NoticeBanner>}
      {notice && <NoticeBanner kind="notice">{notice}</NoticeBanner>}
      {metadataWarnings.length > 0 && (
        <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1 [&>p]:mb-0">
            <NoticeBanner kind={metadataWarnings.some((w) => w.status === "network_error" || w.status === "permission_denied") ? "error" : "notice"}>
              {metadataWarnings.map((w) => {
                if (w.table === "financial_obligations") {
                  const reason = w.status === "missing_schema"
                    ? "unavailable on this schema version"
                    : w.status === "permission_denied"
                      ? "could not be loaded (permission denied)"
                      : w.status === "network_error"
                        ? "could not be loaded due to a network or server error"
                        : "could not be loaded";
                  return `Connected financial_obligations metadata ${reason}. Unlinked loan accounts are temporarily protected from generic transactions, transfers, recurring assignments, CSV imports, and archiving until classification recovers.`;
                }
                if (w.status === "missing_schema") return `Connected ${w.table} metadata is unavailable on this schema version. Combined interest & fees are shown where exact fee breakdown is unavailable.`;
                if (w.status === "permission_denied") return `Could not load ${w.table} metadata (permission denied). Combined interest & fees are shown where exact fee breakdown is unavailable.`;
                if (w.status === "network_error") return `Could not load ${w.table} metadata due to a network or server error. Refresh to retry; exact fee breakdown may be unavailable.`;
                return w.message || `Could not load ${w.table} metadata. Combined interest & fees are shown where exact fee breakdown is unavailable.`;
              }).join(" ")}
            </NoticeBanner>
          </div>
          {SUPABASE_MODE && (
            <button type="button" className="btn-ghost !min-h-[44px] shrink-0" onClick={() => { setError(""); void reload().catch(() => undefined); }}>
              Retry metadata
            </button>
          )}
        </div>
      )}

      <div className="obs-page-head mb-3 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <p className="eyebrow">Orbis Money · {month}</p>
          <h2 className="font-display mt-0.5 text-[26px] font-semibold leading-tight sm:text-4xl">{VIEW_META[view]?.title}</h2>
          <p className="muted mt-0.5 max-w-xl text-[13px] leading-snug sm:text-sm">{VIEW_META[view]?.hint}</p>
        </div>
        <div className="panel no-print flex items-center gap-1.5 px-2 py-1.5">
          <button className="btn-ghost !min-h-[44px] !px-2.5" onClick={() => setMonth(prevMonth(month))} aria-label="Previous month">‹</button>
          <label className="sr-only" htmlFor="month">Month</label>
          <input id="month" type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="!min-h-[44px] !w-[11.25rem] !px-2.5" />
          <button className="btn-ghost !min-h-[44px] !px-2.5" onClick={() => setMonth(nextMonth(month))} aria-label="Next month">›</button>
          <span className="hidden pr-1 text-xs text-slate-500 md:inline">Reporting month<br />(Asia/Kolkata dates)</span>
        </div>
      </div>

      {view === "dashboard" && (
        <Dashboard state={state} ws={ws} month={month} metrics={metrics} catName={catName} go={setView} />
      )}
      {view === "transactions" && (
        <Transactions state={state} ws={ws} month={month} accounts={accounts} categories={categories}
          catName={catName} accName={accName} user={user} apply={apply} run={run} />
      )}
      {view === "accounts" && (
        <Accounts state={state} ws={ws} accounts={accounts} user={user} apply={apply} run={run} />
      )}
      {view === "budgets" && (
        <Budgets state={state} ws={ws} month={month} categories={categories} catName={catName} apply={apply} run={run} />
      )}
      {view === "goals" && <Goals state={state} ws={ws} user={user} apply={apply} run={run} />}
      {view === "recurring" && (
        <Recurring state={state} ws={ws} accounts={accounts} categories={categories} user={user} apply={apply} run={run} />
      )}
      {view === "debts" && <Debts state={state} ws={ws} accounts={accounts} user={user} apply={apply} run={run} />}
      {view === "intelligence" && <FinancialIntelligence state={state} ws={ws} metrics={metrics} applyLedger={apply} onConnectedRefresh={reload} actorId={user.id} />}
      {view === "reports" && <Reports state={state} ws={ws} month={month} catName={catName} metrics={metrics} />}
      {view === "import" && (
        <ImportExport state={state} ws={ws} accounts={accounts} categories={categories} user={user} apply={apply} run={run} catName={catName} accName={accName} />
      )}
      {view === "settings" && (
        <Settings state={state} ws={ws} categories={categories} user={user} apply={apply} run={run} setLocal={setLocal} />
      )}
    </Shell>
  );
}

type Ctx = {
  state: LedgerState; ws: string; apply: (s: LedgerState) => void;
  run: (fn: () => Promise<void> | void, ok?: string) => Promise<void>;
};

/** FI-62 / FI-71: one signed presentation for every Money surface.
 *  Visible and screen-reader sign/description agree (unsigned magnitude for
 *  internal transfers), and visual breakdown/non-cash labels are aria-hidden
 *  so assistive tech announces the single sr-only summary exactly once. */
function TxnAmount({ state, t, className = "", align = "right" }: {
  state: LedgerState; t: LedgerState["transactions"][0]; className?: string; align?: "right" | "left";
}) {
  const p = transactionPresentation(state, t);
  const alignCls = align === "left" ? "text-left" : "text-right";
  if (p.amountPaise === null) {
    return (
      <span className={`${alignCls} ${className}`}>
        <span className="sr-only">Amount unavailable: {p.unknownReason ?? "unknown"}</span>
        <span aria-hidden="true">Amount unavailable</span>
      </span>
    );
  }
  const tone = p.amountPaise > 0 && !p.isTransfer ? "text-[var(--pos)]" : p.amountPaise < 0 ? "text-[var(--neg)]" : "";
  const formatted = formatINR(p.amountPaise, { sign: !p.isTransfer });
  const breakdown = p.breakdown.map((b) => `${b.label} ${formatINR(b.amountPaise)}`).join(" · ");
  const srParts = [`${p.label} ${formatted}`];
  if (breakdown) srParts.push(breakdown);
  if (p.isNonCash) srParts.push("Non-cash");
  return (
    <span className={`${alignCls} ${className}`}>
      <span className="sr-only">{srParts.join(". ")}</span>
      <span aria-hidden="true" className={`tnum whitespace-nowrap font-semibold ${tone}`}>
        {formatted}
      </span>
      {breakdown && (
        <span aria-hidden="true" className="block text-xs font-normal text-slate-600 dark:text-slate-400">
          {breakdown}{p.isNonCash ? " · non-cash" : ""}
        </span>
      )}
      {!breakdown && p.isNonCash && (
        <span aria-hidden="true" className="block text-xs font-normal text-slate-600 dark:text-slate-400">
          non-cash
        </span>
      )}
    </span>
  );
}

function Dashboard({ state, ws, month, metrics, catName, go }: {
  state: LedgerState; ws: string; month: string;
  metrics: ReturnType<typeof dashboardMetrics>; catName: (id: string | null) => string; go: (v: string) => void;
}) {
  const spending = categorySpending(state, ws, month);
  const recent = [...state.transactions].filter((t) => t.workspaceId === ws)
    .sort((a, b) => b.occurredOn.localeCompare(a.occurredOn) || b.createdAt.localeCompare(a.createdAt)).slice(0, 8);
  const budgets = state.budgets.filter((b) => b.workspaceId === ws && b.month === month);
  const cashflow = useMemo(() => {
    const months: string[] = []; let m = month;
    for (let i = 0; i < 6; i++) { months.unshift(m); m = prevMonth(m); }
    return months.map((mm) => { const f = monthlyFlows(state, ws, mm); return { label: new Date(`${mm}-02T00:00:00`).toLocaleDateString("en-IN", { month: "short", year: "2-digit" }), value: f.incomePaise - f.expensePaise, display: `${f.incomePaise - f.expensePaise >= 0 ? "+" : "−"}${formatINR(Math.abs(f.incomePaise - f.expensePaise))}` }; });
  }, [state, ws, month]);
  return (
    <div className="space-y-4">
      <section className="hero-panel p-4 sm:p-7" aria-label="Net worth summary">
        <div className="relative z-10 flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="obs-networth-label text-[11px] font-bold tracking-[.14em] text-emerald-300">Net worth</p>
            <p className="font-display mt-1 text-[40px] font-semibold leading-none sm:text-6xl">{formatINR(metrics.netWorthPaise)}</p>
            <p className="mt-3 text-sm text-slate-300">Assets minus liabilities · Total balance (assets) <strong className="text-white">{formatINR(metrics.totalBalancePaise)}</strong></p>
            <p className="mt-1 text-xs text-slate-400">User-recorded, not live bank balance · {month} (Asia/Kolkata)</p>
            <dl className="obs-hero-breakdown"><div><dt>Assets</dt><dd>{formatINR(metrics.totalBalancePaise)}</dd></div><div><dt>Liabilities</dt><dd>{formatINR(metrics.totalBalancePaise - metrics.netWorthPaise)}</dd></div></dl>
          </div>
          <div className="border-t border-slate-700 pt-3 sm:border-l sm:border-t-0 sm:pl-4 sm:pt-0">
            <p className="text-[11px] font-bold uppercase tracking-widest text-slate-400">Savings rate</p>
            <p className="font-display mt-1 text-3xl font-semibold">{formatPercent(metrics.savingsRatePercent)}</p>
            <p className="text-xs text-slate-400">{metrics.incomePaise === 0 ? "No income recorded this month" : "Savings ÷ income"}</p>
          </div>
        </div>
      </section>
      <div className="obs-kpi-grid grid grid-cols-2 gap-3 lg:grid-cols-3">
        <Stat label="Income this month" value={formatINR(metrics.incomePaise)} tone="pos" />
        <Stat label="Expenses this month" value={formatINR(metrics.expensePaise)} tone="neg" />
        <Stat label="Savings this month" value={formatINR(metrics.savingsPaise)} tone={metrics.savingsPaise >= 0 ? "pos" : "neg"} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card><BarChart title="Spending by category" data={[...spending].sort((a, b) => b.spentPaise - a.spentPaise).map((s) => { const total = spending.reduce((sum, x) => sum + x.spentPaise, 0); return { label: catName(s.categoryId), value: s.spentPaise, display: total > 0 ? `${formatINR(s.spentPaise)} · ${Math.round((s.spentPaise / total) * 100)}%` : formatINR(s.spentPaise) }; })} /></Card>
        <Card><BarChart title="Monthly cash flow (income − expenses), last 6 months" data={cashflow} /><p className="obs-chart-note">Net per month (income − expenses). Zero-activity months shown as ₹0. Exact values in bar labels.</p></Card>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <h2 className="section-title mb-2">Budget utilization</h2>
          {budgets.length === 0 ? <EmptyState title="No budgets for this month" hint="Add one in Budgets." /> :
            budgets.map((b) => { const u = budgetUtilization(state, b); return (
              <div key={b.id} className="mb-3">
                <div className="mb-1 flex justify-between text-sm"><span>{catName(b.categoryId)}</span>
                  <span>{formatINR(u.spentPaise)} / {formatINR(b.limitPaise)} ({formatPercent(u.percent)})</span></div>
                <ProgressBar percent={u.percent} label={`${catName(b.categoryId)} budget`} />
              </div>); })}
          <button className="btn-ghost mt-2" onClick={() => go("budgets")}>Manage budgets</button>
        </Card>
        <Card>
          <h2 className="section-title mb-2">Insights (from your records)</h2>
          <ul className="list-disc space-y-1 pl-5 text-sm">{insights(state, ws, month).map((i) => <li key={i}>{i}</li>)}</ul>
          <p className="mt-2 text-xs text-slate-500">Explainable rules only — no AI, no data leaves this app.</p>
        </Card>
      </div>
      <Card>
        <h2 className="section-title mb-2">Recent transactions</h2>
        {recent.length === 0 ? <EmptyState title="No transactions yet" hint="Add your first income or expense." /> : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {recent.map((t) => (
              <li key={t.id} className="ledger-row flex flex-col gap-1.5 px-2 py-2.5 text-sm sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                <span className="min-w-0 sm:flex-1" style={{ overflowWrap: "break-word" }}><span className="mr-2"><StatusStamp status={t.type} /></span>{t.description}
                  <span className="block text-xs text-slate-600 dark:text-slate-400">{t.occurredOn} · {catName(t.categoryId)}{t.status === "reversed" ? " · reversed" : ""}</span></span>
                <TxnAmount state={state} t={t} className="self-end sm:self-auto sm:shrink-0 sm:max-w-[48%]" />
              </li>))}
          </ul>)}
        <button className="btn mt-3" onClick={() => go("transactions")}>Add / view transactions</button>
      </Card>
    </div>
  );
}

// FI-08 / FI-70 / FI-81: single authoritative counterparty classifier from @orbis/personal
// (explicit flag / migration-18 financial_obligations / account_type='receivable').
// isAccountRestricted also excludes loan accounts whose classification is temporarily
// unresolved during an obligation metadata failure (fail-closed without permanent mislabelling).
const isCounterparty = (a: LedgerState["accounts"][0]) => isCounterpartyAccount(a);
const isAccountRestricted = (a: LedgerState["accounts"][0]) => isCounterpartyAccount(a) || isCounterpartyUnresolved(a);

/** FI-33: accessible Observatory dialog replacing native prompt() in financial
 * workflows. Focus trapped, Escape cancels (no mutation), focus restored. */
type DialogField = { name: string; label: string; initial?: string; inputMode?: "decimal" | "text"; required?: boolean; options?: { value: string; label: string }[] };
function useFinancialDialog() {
  const [req, setReq] = useState<{ title: string; fields: DialogField[]; resolve: (v: Record<string,string> | null) => void } | null>(null);
  const [values, setValues] = useState<Record<string,string>>({});
  const boxRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<Element | null>(null);
  const ask = (title: string, fields: DialogField[]) => new Promise<Record<string,string> | null>((resolve) => {
    returnFocus.current = document.activeElement;
    setValues(Object.fromEntries(fields.map((f) => [f.name, f.initial ?? ""])));
    setReq({ title, fields, resolve });
  });
  const close = (v: Record<string,string> | null) => { req?.resolve(v); setReq(null); (returnFocus.current as HTMLElement | null)?.focus?.(); };
  useEffect(() => { if (req) boxRef.current?.querySelector<HTMLElement>("input,select")?.focus(); }, [req]);
  const node = req ? (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => close(null)}>
      <div ref={boxRef} role="dialog" aria-modal="true" aria-label={req.title}
        className="w-full max-w-md rounded-[6px] border border-[var(--border)] bg-[var(--surface)] p-5 text-[var(--text)]"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") close(null);
          if (e.key === "Tab") {
            const els = Array.from(boxRef.current?.querySelectorAll<HTMLElement>("input,select,button") ?? []);
            if (!els.length) return;
            const first = els[0], last = els[els.length - 1];
            if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
            else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
          }
        }}>
        <h2 className="mb-3 font-semibold">{req.title}</h2>
        <form onSubmit={(e) => { e.preventDefault(); close(values); }} className="grid gap-3">
          {req.fields.map((f) => (
            <div key={f.name}><label htmlFor={`fd-${f.name}`}>{f.label}</label>
              {f.options ? (
                <select id={`fd-${f.name}`} className="min-h-[44px] w-full" value={values[f.name] ?? ""}
                  onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}>
                  {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              ) : (
                <input id={`fd-${f.name}`} required={f.required !== false} inputMode={f.inputMode ?? "decimal"}
                  value={values[f.name] ?? ""} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })} />
              )}</div>
          ))}
          <div className="flex gap-2">
            <button type="button" className="btn-ghost min-h-[44px] flex-1" onClick={() => close(null)}>Cancel</button>
            <button type="submit" className="btn min-h-[44px] flex-1 justify-center">Confirm</button>
          </div>
        </form>
      </div>
    </div>) : null;
  return { node, ask };
}

function Transactions({ state, ws, month, accounts, categories, catName, accName, user, apply, run }: Ctx & {
  month: string; accounts: LedgerState["accounts"]; categories: LedgerState["categories"];
  catName: (id: string | null) => string; accName: (id: string) => string; user: { id: string };
}) {
  const [type, setType] = useState<"income" | "expense" | "transfer">("expense");
  const [amount, setAmount] = useState(""); const [desc, setDesc] = useState("");
  const [date, setDate] = useState(todayIST());
  const [accountId, setAccountId] = useState(""); const [toAccountId, setToAccountId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [search, setSearch] = useState(""); const [filterType, setFilterType] = useState("all");
  const [filterMonth, setFilterMonth] = useState(month);
  const [detail, setDetail] = useState<string | null>(null);
  const activeAccounts = accounts.filter((a) => !a.archivedAt && !isAccountRestricted(a));
  const cats = categories.filter((c) => !c.archivedAt && c.kind === (type === "income" ? "income" : "expense"));
  const formKey = useFormIdempotencyKey("idem",
    JSON.stringify([type, amount, desc, date, accountId, toAccountId, categoryId]));
  const promptKey = usePromptIdempotencyKeys();
  const dialog = useFinancialDialog();

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const key = formKey;
    void run(async () => {
      const amountPaise = parseRupees(amount);
      if (type === "transfer") {
        if (SUPABASE_MODE) await db.rpcPostTransfer({ workspaceId: ws, fromAccountId: accountId, toAccountId, amountPaise, occurredOn: date, description: desc, idempotencyKey: key });
        else apply(postTransfer(state, { workspaceId: ws, fromAccountId: accountId, toAccountId, amountPaise, occurredOn: date, description: desc, actorId: user.id, idempotencyKey: key }).state);
      } else {
        if (SUPABASE_MODE) await db.rpcPostTransaction({ workspaceId: ws, type, accountId, categoryId: categoryId || null, amountPaise, occurredOn: date, description: desc, idempotencyKey: key });
        else apply(postTransaction(state, { workspaceId: ws, type, accountId, categoryId: categoryId || null, amountPaise, occurredOn: date, description: desc, actorId: user.id, idempotencyKey: key }).state);
      }
      setAmount(""); setDesc("");
    }, "Transaction recorded.");
  };

  const refund = async (txnId: string) => {
    const original = state.transactions.find((t) => t.id === txnId); if (!original) return;
    const entry = state.entries.find((e) => e.transactionId === txnId); if (!entry) return;
    const remaining = refundableRemainingPaise(state, txnId);
    if (remaining <= 0) { window.alert("This expense is already fully refunded."); return; }
    const ans = await dialog.ask("Record refund", [{ name: "amt", label: `Refund amount in ₹ (max ${remaining / 100} remaining; reduces expenses in the refund month)`, initial: String(remaining / 100) }]);
    if (!ans) return; const amt = ans.amt;
    void run(async () => {
      const amountPaise = parseRupees(amt); const key = promptKey("idem", `refund:${txnId}`, amt);
      if (SUPABASE_MODE) await db.rpcPostTransaction({ workspaceId: ws, type: "refund", accountId: entry.accountId, categoryId: original.categoryId, amountPaise, occurredOn: todayIST(), description: `Refund: ${original.description}`, idempotencyKey: key, refundOfId: txnId });
      else apply(postTransaction(state, { workspaceId: ws, type: "refund", accountId: entry.accountId, categoryId: original.categoryId, amountPaise, occurredOn: todayIST(), description: `Refund: ${original.description}`, refundOfId: txnId, actorId: user.id, idempotencyKey: key }).state);
    }, "Refund recorded.");
  };
  const reverse = async (txnId: string) => {
    const ans = await dialog.ask("Reverse transaction", [{ name: "reason", label: "Reason for reversal (original stays in history)", inputMode: "text" }]);
    if (!ans?.reason) return; const reason = ans.reason;
    void run(async () => {
      const key = promptKey("idem", `reverse:${txnId}`, reason);
      if (SUPABASE_MODE) await db.rpcReverseTransaction({ workspaceId: ws, transactionId: txnId, reason, idempotencyKey: key });
      else apply(reverseTransaction(state, { workspaceId: ws, transactionId: txnId, occurredOn: todayIST(), reason, actorId: user.id, idempotencyKey: key }).state);
    }, "Reversal posted.");
  };

  const list = state.transactions.filter((t) => t.workspaceId === ws)
    .filter((t) => filterType === "all" || t.type === filterType)
    .filter((t) => !filterMonth || t.occurredOn.startsWith(filterMonth))
    .filter((t) => !search || `${t.description} ${catName(t.categoryId)}`.toLowerCase().includes(search.toLowerCase()))
    .sort((a, b) => b.occurredOn.localeCompare(a.occurredOn) || b.createdAt.localeCompare(a.createdAt));

  return (
    <div className="space-y-4">
      {dialog.node}
      <Card>
        <h2 className="section-title mb-3">Add transaction</h2>
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div><label htmlFor="tt">Type</label>
            <select id="tt" value={type} onChange={(e) => setType(e.target.value as typeof type)}>
              <option value="expense">Expense</option><option value="income">Income</option><option value="transfer">Transfer between accounts</option>
            </select></div>
          <div><label htmlFor="ta">Amount (₹)</label><input id="ta" required inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="500.00" className="font-display !text-xl font-semibold" /></div>
          <div><label htmlFor="td">Date</label><input id="td" type="date" required value={date} onChange={(e) => setDate(e.target.value)} /></div>
          <div><label htmlFor="tacc">{type === "transfer" ? "From account" : "Account"}</label>
            <select id="tacc" required value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">Select account</option>
              {activeAccounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({formatINR(accountBalance(state, a.id))})</option>)}
            </select></div>
          {type === "transfer" ? (
            <div><label htmlFor="tto">To account</label>
              <select id="tto" required value={toAccountId} onChange={(e) => setToAccountId(e.target.value)}>
                <option value="">Select account</option>
                {activeAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
              <p className="mt-1 text-xs text-slate-500">Recorded movement only — does not move bank funds. Excluded from income/expenses.</p></div>
          ) : (
            <div><label htmlFor="tcat">Category</label>
              <select id="tcat" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
                <option value="">Uncategorised</option>
                {cats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select></div>
          )}
          <div><label htmlFor="tdesc">Description</label><input id="tdesc" value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="What was this for?" /></div>
          <div className="flex items-end sm:col-span-2 lg:col-span-1"><button className="btn w-full justify-center">Record {type}</button></div>
        </form>
      </Card>
      <Card>
        <div className="mb-3 grid gap-3 sm:grid-cols-3">
          <div><label htmlFor="search">Search</label><input id="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Description or category" /></div>
          <div><label htmlFor="ft">Type filter</label>
            <select id="ft" value={filterType} onChange={(e) => setFilterType(e.target.value)}>
              <option value="all">All types</option>
              {["income", "expense", "transfer", "refund", "opening", "reversal"].map((t) => <option key={t} value={t}>{t}</option>)}
            </select></div>
          <div><label htmlFor="fm">Month (blank = all)</label><input id="fm" type="month" value={filterMonth} onChange={(e) => setFilterMonth(e.target.value)} /></div>
        </div>
        <div className="mb-1 flex items-baseline justify-between border-b-2 pb-2" style={{ borderColor: "var(--border)" }}>
          <h3 className="section-title !text-lg">Entries</h3>
          <p className="muted text-xs">{list.length} {list.length === 1 ? "entry" : "entries"}{filterMonth ? ` · ${filterMonth}` : " · all months"}</p>
        </div>
        {list.length === 0 ? <EmptyState title="No transactions match" /> : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {list.map((t) => {
              const fiManaged = isFIManagedTransaction(state, t);
              const unresolvedAcct = !fiManaged && isTransactionUnresolvedAccount(state, t);
              return (
              <li key={t.id} className="ledger-row px-2 py-2.5 text-sm">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                  <span className="min-w-0 sm:flex-1" style={{ overflowWrap: "break-word" }}><span className="mr-2"><StatusStamp status={t.type} /></span>
                    <button className="font-medium underline-offset-2 hover:underline text-left" onClick={() => setDetail(detail === t.id ? null : t.id)}>{t.description}</button>
                    <span className="block text-xs text-slate-600 dark:text-slate-400">{t.occurredOn} · {catName(t.categoryId)}{t.status === "reversed" ? " · reversed" : ""}</span>
                    {fiManaged && t.status === "posted" && <span className="mt-0.5 block text-xs text-slate-600 dark:text-slate-400">Financial Intelligence — manage in TrueBalance / People ledger</span>}
                    {unresolvedAcct && t.status === "posted" && <span className="mt-0.5 block text-xs text-amber-800 dark:text-amber-300">Classification temporarily unavailable — retry metadata before refunding or reversing</span>}
                  </span>
                  <span className="flex flex-wrap items-center justify-end gap-2 sm:shrink-0 sm:max-w-[52%]">
                    <TxnAmount state={state} t={t} className="min-w-[5.5rem] font-display text-lg" />
                    {t.type === "expense" && t.status === "posted" && !fiManaged && !unresolvedAcct && <button className="btn-ghost" onClick={() => refund(t.id)}>Refund</button>}
                    {t.status === "posted" && t.type !== "reversal" && !fiManaged && !unresolvedAcct && <button className="btn-ghost" onClick={() => reverse(t.id)}>Reverse</button>}
                  </span>
                </div>
                {detail === t.id && (
                  <div className="mt-2 rounded-[4px] border bg-[var(--surface-2)] p-3 text-xs dark:bg-slate-800">
                    <div className="flex flex-wrap items-start gap-2"><span className="font-semibold">Summary:</span><TxnAmount state={state} t={t} align="left" /></div>
                    <p className="mt-1">Entries: {state.entries.filter((e) => e.transactionId === t.id).map((e) => `${accName(e.accountId)} ${formatINR(e.amountPaise, { sign: true })}`).join(" · ")}</p>
                    {t.notes && <p className="mt-1">Notes: {t.notes}</p>}
                    <p className="mt-1">Idempotency key: {t.idempotencyKey} · Created: {new Date(t.createdAt).toLocaleString("en-IN")}</p>
                    <p className="mt-1">Posted transactions cannot be edited or deleted — corrections use reversal, preserving history.</p>
                  </div>)}
              </li>);
            })}
          </ul>)}
      </Card>
    </div>
  );
}

function Accounts({ state, ws, accounts, user, apply, run }: Ctx & { accounts: LedgerState["accounts"]; user: { id: string } }) {
  const [name, setName] = useState(""); const [type, setType] = useState<AccountType>("bank");
  const [opening, setOpening] = useState("0"); const [limit, setLimit] = useState(""); const [dueDay, setDueDay] = useState("");
  const formKey = useFormIdempotencyKey("idem",
    JSON.stringify([name, type, opening, limit, dueDay]));
  const submit = (e: React.FormEvent) => {
    e.preventDefault(); const key = formKey;
    void run(async () => {
      const openingPaise = parseRupees(opening || "0");
      if (SUPABASE_MODE) await db.rpcCreateAccount({ workspaceId: ws, name, type, openingPaise, idempotencyKey: key });
      else apply(createAccountWithOpening(state, { workspaceId: ws, name, type, openingPaise, openingOn: todayIST(), actorId: user.id, idempotencyKey: key, creditLimitPaise: limit ? parseRupees(limit) : undefined, dueDay: dueDay ? Number(dueDay) : undefined }).state);
      setName(""); setOpening("0");
    }, "Account created. Opening balance is excluded from income.");
  };
  const archive = (id: string) => void run(async () => {
    const target = accounts.find((a) => a.id === id);
    if (target && isCounterparty(target)) throw new Error("Financial Intelligence counterparty accounts cannot be archived — manage them in the People ledger");
    if (target && isCounterpartyUnresolved(target)) throw new Error("Account classification is temporarily unavailable — retry loading obligation metadata before archiving");
    if (!SUPABASE_MODE) assertAccountMutable(state, ws, id);
    if (SUPABASE_MODE) await db.updateRow("financial_accounts", id, { archived_at: new Date().toISOString() });
    else { const next = JSON.parse(JSON.stringify(state)) as LedgerState; const a = next.accounts.find((x) => x.id === id); if (a) a.archivedAt = new Date().toISOString(); apply(next); }
  }, "Account archived (history preserved).");
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {accounts.map((a) => { const bal = accountBalance(state, a.id); return (
          <Card key={a.id} className={`accent-top ${a.archivedAt ? "opacity-60" : ""}`}>
            <p className="text-xs uppercase tracking-wide text-slate-500">{a.type.replace("_", " ")} · {a.kind}{a.archivedAt ? " · archived" : ""}{isCounterparty(a) ? " · Financial Intelligence counterparty (People ledger only)" : isCounterpartyUnresolved(a) ? " · Classification temporarily unavailable (retry to verify)" : ""}</p>
            <h3 className="font-semibold">{a.name}</h3>
            <p className={`font-display mt-1 text-3xl font-semibold ${bal < 0 ? "text-[var(--neg)]" : ""}`}>{formatINR(bal)}</p>
            {a.kind === "liability" && <p className="text-xs text-slate-500">{formatINR(Math.abs(bal))} owed{a.creditLimitPaise ? ` of ${formatINR(a.creditLimitPaise)} limit` : ""}{a.dueDay ? ` · due day ${a.dueDay}` : ""}. Repay via Transfer to this card — repayment is not an expense; interest is.</p>}
            {!a.archivedAt && !isAccountRestricted(a) && <button className="btn-ghost mt-3" onClick={() => archive(a.id)}>Archive</button>}
          </Card>); })}
      </div>
      <Card>
        <h2 className="section-title mb-3">Add account</h2>
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div><label htmlFor="an">Name</label><input id="an" required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. HDFC Savings" /></div>
          <div><label htmlFor="at">Type</label>
            <select id="at" value={type} onChange={(e) => setType(e.target.value as AccountType)}>
              <option value="bank">Bank</option><option value="cash">Cash</option><option value="wallet">Wallet</option>
              <option value="savings">Savings</option><option value="credit_card">Credit card (liability)</option>
            </select></div>
          <div><label htmlFor="ao">{type === "credit_card" ? "Amount currently owed (₹)" : "Opening balance (₹)"}</label>
            <input id="ao" inputMode="decimal" value={opening} onChange={(e) => setOpening(e.target.value)} /></div>
          {type === "credit_card" && <>
            <div><label htmlFor="al">Credit limit (₹, optional)</label><input id="al" inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} /></div>
            <div><label htmlFor="ad">Due day of month</label><input id="ad" type="number" min={1} max={31} value={dueDay} onChange={(e) => setDueDay(e.target.value)} /></div>
          </>}
          <div className="flex items-end"><button className="btn w-full justify-center">Create account</button></div>
        </form>
        <p className="mt-2 text-xs text-slate-500">Balances are user-recorded. Never enter bank passwords or card numbers — Orbis Money never asks for them.</p>
      </Card>
    </div>
  );
}

function Budgets({ state, ws, month, categories, catName, apply, run }: Ctx & {
  month: string; categories: LedgerState["categories"]; catName: (id: string | null) => string;
}) {
  const [categoryId, setCategoryId] = useState(""); const [limit, setLimit] = useState("");
  const budgets = state.budgets.filter((b) => b.workspaceId === ws && b.month === month);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const limitPaise = parseRupees(limit);
      if (limitPaise <= 0) throw new Error("Budget limit must be greater than zero");
      if (SUPABASE_MODE) await db.upsertRow("budgets",
        { workspace_id: ws, category_id: categoryId, month: `${month}-01`, limit_paise: limitPaise },
        "workspace_id,category_id,month");
      else apply(upsertBudget(state, {
        workspaceId: ws, categoryId, month, limitPaise, actorId: "demo-user",
      }).state);
      setLimit("");
    }, "Budget saved. No rollover — each month stands alone.");
  };
  return (
    <div className="space-y-4">
      <Card>
        <h2 className="section-title mb-3">Budgets for {month}</h2>
        {budgets.length === 0 ? <EmptyState title="No budgets this month" /> : budgets.map((b) => {
          const u = budgetUtilization(state, b); const over = (u.percent ?? 0) >= 100;
          return (
            <div key={b.id} className="mb-4">
              <div className="mb-1 flex justify-between text-sm"><span className="font-medium">{catName(b.categoryId)}</span>
                <span className={over ? "font-semibold text-red-600" : ""}>{formatINR(u.spentPaise)} / {formatINR(b.limitPaise)} ({formatPercent(u.percent)}){over ? " — over budget" : ""}</span></div>
              <ProgressBar percent={u.percent} label={`${catName(b.categoryId)} budget`} />
            </div>); })}
      </Card>
      <Card>
        <h2 className="section-title mb-3">Set category budget</h2>
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-3">
          <div><label htmlFor="bc">Category</label>
            <select id="bc" required value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
              <option value="">Select category</option>
              {categories.filter((c) => c.kind === "expense" && !c.archivedAt).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select></div>
          <div><label htmlFor="bl">Monthly limit (₹)</label><input id="bl" required inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} /></div>
          <div className="flex items-end"><button className="btn w-full justify-center">Save budget</button></div>
        </form>
        <p className="mt-2 text-xs text-slate-500">Refunds reduce spending in the month received. Setting an existing category updates its limit.</p>
      </Card>
    </div>
  );
}

function Goals({ state, ws, user, apply, run }: Ctx & { user: { id: string } }) {
  const dialog = useFinancialDialog();
  const [name, setName] = useState(""); const [target, setTarget] = useState(""); const [deadline, setDeadline] = useState("");
  const goals = state.goals.filter((g) => g.workspaceId === ws && !g.archivedAt);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      if (SUPABASE_MODE) {
        const targetPaise = parseRupees(target);
        if (targetPaise <= 0) throw new Error("Goal target must be greater than zero");
        await db.insertRow("goals", { workspace_id: ws, name, target_paise: targetPaise, deadline: deadline || null, target_date: deadline || null });
      } else apply(createGoal(state, {
        workspaceId: ws, name, targetPaise: parseRupees(target),
        deadline: deadline || null, actorId: user.id,
      }).state);
      setName(""); setTarget("");
    }, "Goal created.");
  };
  const contribute = async (goalId: string) => {
    const ans = await dialog.ask("Goal contribution", [{ name: "amt", label: "Contribution amount in ₹ (earmark only — not counted as an expense; negative withdraws)" }]);
    if (!ans) return; const amt = ans.amt;
    void run(async () => {
      const goal = state.goals.find((g) => g.id === goalId);
      if (goal && goalProgress(state, goal).savedPaise + parseRupees(amt) < 0) {
        throw new Error("Withdrawal exceeds amount saved toward this goal");
      }
      if (SUPABASE_MODE) await db.insertRow("goal_contributions", {
        workspace_id: ws, goal_id: goalId, amount_paise: parseRupees(amt),
        occurred_on: todayIST(), created_by: user.id,
      });
      else apply(addGoalContribution(state, {
        workspaceId: ws, goalId, amountPaise: parseRupees(amt),
        occurredOn: todayIST(), actorId: user.id,
      }).state);
    }, "Contribution recorded.");
  };
  return (
    <div className="space-y-4">
      {dialog.node}
      <div className="grid gap-3 sm:grid-cols-2">
        {goals.map((g) => { const p = goalProgress(state, g); return (
          <Card key={g.id} className="accent-top">
            <h3 className="font-semibold">{g.name}</h3>
            <p className="text-sm text-slate-500">{formatINR(p.savedPaise)} of {formatINR(g.targetPaise)} ({formatPercent(p.percent)}){g.deadline ? ` · by ${g.deadline}` : ""}</p>
            <div className="my-2"><ProgressBar percent={p.percent} label={`${g.name} progress`} /></div>
            {p.monthlyNeededPaise !== null && <p className="text-sm">Save about <strong>{formatINR(p.monthlyNeededPaise)}/month</strong> to reach it on time (informational estimate).</p>}
            <button className="btn-ghost mt-3" onClick={() => contribute(g.id)}>Add contribution</button>
          </Card>); })}
        {goals.length === 0 && <EmptyState title="No savings goals yet" hint="Emergency fund, travel, education…" />}
      </div>
      <Card>
        <h2 className="section-title mb-3">New goal</h2>
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-3">
          <div><label htmlFor="gn">Name</label><input id="gn" required value={name} onChange={(e) => setName(e.target.value)} /></div>
          <div><label htmlFor="gt">Target (₹)</label><input id="gt" required inputMode="decimal" value={target} onChange={(e) => setTarget(e.target.value)} /></div>
          <div><label htmlFor="gd">Deadline (optional)</label><input id="gd" type="date" value={deadline} onChange={(e) => setDeadline(e.target.value)} /></div>
          <button className="btn justify-center sm:col-span-3">Create goal</button>
        </form>
        <p className="mt-2 text-xs text-slate-500">Contributions earmark money inside your accounts; they are never double-counted as spending.</p>
      </Card>
    </div>
  );
}

function Recurring({ state, ws, accounts, categories, user, apply, run }: Ctx & {
  accounts: LedgerState["accounts"]; categories: LedgerState["categories"]; user: { id: string };
}) {
  const [name, setName] = useState(""); const [amount, setAmount] = useState("");
  const [kind, setKind] = useState<"bill" | "subscription" | "income">("bill");
  const [frequency, setFrequency] = useState<RecurringFrequency>("monthly");
  const [due, setDue] = useState(todayIST()); const [accountId, setAccountId] = useState(""); const [categoryId, setCategoryId] = useState("");
  const items = state.recurring.filter((r) => r.workspaceId === ws && !r.archivedAt)
    .sort((a, b) => a.nextDueOn.localeCompare(b.nextDueOn));
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      if (!name.trim()) throw new Error("Recurring item name is required");
      if (parseRupees(amount) <= 0) throw new Error("Recurring amount must be greater than zero");
      if (SUPABASE_MODE) await db.insertRow("recurring_items", { workspace_id: ws, name: name.trim(), kind, amount_paise: parseRupees(amount), category_id: categoryId || null, account_id: accountId || null, frequency, next_due_on: due, anchor_day: Number(due.slice(8, 10)) });
      else apply(createRecurringItem(state, {
        workspaceId: ws, name, kind, amountPaise: parseRupees(amount),
        categoryId: categoryId || null, accountId: accountId || null,
        frequency, nextDueOn: due, actorId: user.id,
      }).state);
      setName(""); setAmount("");
    }, "Recurring item saved. Reminders are in-app only — no push notifications are claimed.");
  };
  const markPaid = (id: string) => {
    const item = items.find((r) => r.id === id); if (!item) return;
    if (!item.accountId) { window.alert("Set an account on this item first (recreate it with an account)."); return; }
    void run(async () => {
      // Atomic in both modes: posting + schedule advance together or not at all.
      if (SUPABASE_MODE) await db.rpcMarkRecurringPaid({ itemId: item.id, paidOn: todayIST() });
      else apply(markRecurringPaid(state, {
        workspaceId: ws, itemId: item.id, paidOn: todayIST(), actorId: user.id,
      }).state);
    }, "Marked paid and transaction recorded (once per due date).");
  };
  return (
    <div className="space-y-4">
      <Card>
        <h2 className="section-title mb-3">Upcoming bills & subscriptions</h2>
        {items.length === 0 ? <EmptyState title="Nothing recurring yet" /> : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {items.map((r) => { const overdue = r.nextDueOn < todayIST(); return (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span><span className="mr-2"><StatusStamp status={r.kind} /></span><strong>{r.name}</strong>
                  <span className={`block text-xs ${overdue ? "font-semibold text-red-600" : "text-slate-500"}`}>Due {r.nextDueOn}{overdue ? " — overdue" : ""} · {r.frequency}{r.lastPaidOn ? ` · last paid ${r.lastPaidOn}` : ""}</span></span>
                <span className="flex items-center gap-2"><span className="font-semibold">{formatINR(r.amountPaise)}{r.frequency !== "monthly" && <span className="block text-xs font-normal text-slate-500">≈ {formatINR(monthlyEquivalentPaise(r.amountPaise, r.frequency))}/month</span>}</span>
                  <button className="btn-ghost" onClick={() => markPaid(r.id)}>Mark paid</button></span>
              </li>); })}
          </ul>)}
      </Card>
      <Card>
        <h2 className="section-title mb-3">Add recurring item</h2>
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div><label htmlFor="rn">Name</label><input id="rn" required value={name} onChange={(e) => setName(e.target.value)} /></div>
          <div><label htmlFor="ra">Amount (₹)</label><input id="ra" required inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></div>
          <div><label htmlFor="rk">Kind</label>
            <select id="rk" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
              <option value="bill">Bill</option><option value="subscription">Subscription</option><option value="income">Recurring income</option>
            </select></div>
          <div><label htmlFor="rf">Frequency</label>
            <select id="rf" value={frequency} onChange={(e) => setFrequency(e.target.value as typeof frequency)}>
              <option value="monthly">Monthly</option><option value="weekly">Weekly</option><option value="quarterly">Quarterly</option><option value="yearly">Yearly</option>
            </select></div>
          <div><label htmlFor="rd">Next due</label><input id="rd" type="date" required value={due} onChange={(e) => setDue(e.target.value)} /></div>
          <div><label htmlFor="racc">Account</label>
            <select id="racc" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">Select account</option>
              {accounts.filter((a) => !a.archivedAt && !isAccountRestricted(a)).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select></div>
          <div><label htmlFor="rcat">Category</label>
            <select id="rcat" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
              <option value="">Uncategorised</option>
              {categories.filter((c) => !c.archivedAt && c.kind === (kind === "income" ? "income" : "expense")).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select></div>
          <div className="flex items-end"><button className="btn w-full justify-center">Save recurring item</button></div>
        </form>
      </Card>
    </div>
  );
}

function Debts({ state, ws, accounts, user, apply, run }: Ctx & { accounts: LedgerState["accounts"]; user: { id: string } }) {
  const dialog = useFinancialDialog();
  const [name, setName] = useState(""); const [lender, setLender] = useState("");
  const [principal, setPrincipal] = useState(""); const [outstanding, setOutstanding] = useState("");
  const [rate, setRate] = useState(""); const [emi, setEmi] = useState(""); const [dueDay, setDueDay] = useState("5");
  const [isNewLoan, setIsNewLoan] = useState(false); const [proceedsAccountId, setProceedsAccountId] = useState("");
  const debts = state.debts.filter((d) => d.workspaceId === ws && !d.archivedAt);
  const legacyDebts = debts.filter((d) => !d.accountId);
  const assetAccounts = accounts.filter((a) => a.kind === "asset" && !a.archivedAt && !isAccountRestricted(a));
  const formKey = useFormIdempotencyKey("idem",
    JSON.stringify([name, lender, principal, outstanding, rate, emi, dueDay, isNewLoan, proceedsAccountId]));
  const promptKey = usePromptIdempotencyKeys();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      if (rate && (!Number.isFinite(Number(rate)) || Number(rate) < 0)) throw new Error("Interest rate must be a non-negative number");
      const row = { name, lender, principalPaise: parseRupees(principal), outstandingPaise: parseRupees(outstanding), interestRateBps: Math.round(Number(rate || 0) * 100), emiPaise: parseRupees(emi || "0"), dueDay: Number(dueDay) };
      // Loan proceeds (Decision 05): new borrowing credits the chosen asset
      // account and the liability equally — neither income nor expense.
      const proceeds = isNewLoan
        ? { proceedsAccountId: proceedsAccountId || assetAccounts[0]?.id || null, proceedsPaise: row.outstandingPaise }
        : { proceedsAccountId: null, proceedsPaise: 0 };
      if (isNewLoan && !proceeds.proceedsAccountId) throw new Error("Choose the account that received the loan proceeds");
      if (SUPABASE_MODE) await db.rpcCreateDebt({ workspaceId: ws, ...row, ...proceeds, idempotencyKey: formKey });
      else apply(createDebtWithLiability(state, { workspaceId: ws, ...row, ...proceeds, openedOn: todayIST(), actorId: user.id, idempotencyKey: formKey }).state);
      setName(""); setPrincipal(""); setOutstanding("");
    }, "Debt recorded as a liability — net worth now includes it.");
  };
  const repay = async (debtId: string) => {
    const debt = debts.find((d) => d.id === debtId); if (!debt) return;
    const rec = debtReconciliation(state, debt);
    if (debt.accountId && !rec.consistent) { window.alert("Reconciliation required before recording a new payment. Review the warning on this debt; no records were changed."); return; }
    const assets = accounts.filter((a) => a.kind === "asset" && !a.archivedAt && !isAccountRestricted(a));
    if (!assets.length) { window.alert("Add an asset account first."); return; }
    const ans = await dialog.ask("Record Payment", [
      { name: "source", label: "Pay from account (name · type · current balance)", initial: assets[0].id,
        options: assets.map((a) => ({ value: a.id, label: `${a.name} · ${a.type} · ${formatINR(accountBalance(state, a.id))}` })) },
      { name: "total", label: `Total payment in ₹ (principal + interest; outstanding ${formatINR(debt.outstandingPaise)})`, initial: String(debt.emiPaise / 100) },
      { name: "interest", label: "Of that, interest portion in ₹ (expense; remainder is principal reducing outstanding)", initial: "0" },
    ]);
    if (!ans) return;
    const asset = assets.find((a) => a.id === ans.source && a.workspaceId === ws);
    if (!asset) { window.alert("Selected payment account is no longer available. Please select a valid account; no payment was recorded."); return; }
    let totalPaise: number; let interestPaise: number;
    try { totalPaise = parseRupees(ans.total); interestPaise = parseRupees(ans.interest || "0"); }
    catch { window.alert("Enter valid payment and interest amounts; no payment was recorded."); return; }
    if (totalPaise <= 0) { window.alert("Total payment must be greater than zero; no payment was recorded."); return; }
    if (interestPaise < 0 || interestPaise > totalPaise) { window.alert("Interest must be between zero and the total payment; no payment was recorded."); return; }
    const principalPaise = totalPaise - interestPaise;
    if (principalPaise > debt.outstandingPaise) { window.alert("Principal portion exceeds outstanding; no payment was recorded."); return; }
    const confirm = await dialog.ask("Confirm payment", [
      { name: "summary", label: `From ${asset.name} (${asset.type}, balance ${formatINR(accountBalance(state, asset.id))}): total ${formatINR(totalPaise)}, interest ${formatINR(interestPaise)}, principal ${formatINR(principalPaise)}, remaining outstanding after payment ${formatINR(debt.outstandingPaise - principalPaise)}. Type CONFIRM to proceed.`, inputMode: "text", initial: "" },
    ]);
    if (!confirm || confirm.summary.trim().toUpperCase() !== "CONFIRM") return;
    void run(async () => {
      const cat = state.categories.find((c) => c.workspaceId === ws && c.name === "Other Expense");
      const key = promptKey("idem", `emi:${debtId}`, `${asset.id}:${ans.total}:${ans.interest}`);
      if (SUPABASE_MODE) {
        await db.rpcRecordDebtPayment({ workspaceId: ws, debtId, fromAccountId: asset.id, totalPaise, interestPaise, categoryId: cat?.id ?? null, occurredOn: todayIST(), idempotencyKey: key });
      } else {
        apply(recordDebtPayment(state, { workspaceId: ws, debtId, fromAccountId: asset.id, totalPaise, interestPaise, categoryId: cat?.id ?? null, occurredOn: todayIST(), actorId: user.id, idempotencyKey: key }).state);
      }
    }, "Repayment recorded: cash out, outstanding reduced by principal, interest expensed.");
  };
  const migrateLegacy = () => void run(async () => {
    if (SUPABASE_MODE) throw new Error("Legacy debt migration runs via the migrate_legacy_debts RPC after live verification.");
    const { state: next, report } = migrateLegacyDebts(state, {
      workspaceId: ws, actorId: user.id, migratedOn: todayIST(),
    });
    // Backup/export first: original records + manual-correction list.
    download("orbis-legacy-debt-migration-report.json",
      JSON.stringify({ exportedAt: new Date().toISOString(), ...report }, null, 2),
      "application/json");
    apply(next);
    window.alert(
      `Migrated ${report.migratedDebtIds.length} legacy debt(s); ` +
      `${report.manualCorrection.length} need manual correction (see downloaded report). ` +
      `Net worth unchanged.`);
  }, "Legacy debts migrated.");
  return (
    <div className="space-y-4">
      {dialog.node}
      {!SUPABASE_MODE && legacyDebts.length > 0 && (
        <Card>
          <h2 className="mb-1 font-semibold">Legacy debts need migration</h2>
          <p className="mb-3 text-sm text-slate-500">
            {legacyDebts.length} debt(s) predate linked liability accounts. Migration links each
            to a loan account with an excluded opening entry — balances and net worth stay
            exactly the same, originals are preserved, and a backup report downloads first.
          </p>
          <button className="btn" onClick={migrateLegacy}>Download backup & migrate legacy debts</button>
        </Card>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        {debts.map((d) => (
          <Card key={d.id} className="accent-top">
            <h3 className="font-semibold">{d.name}</h3>
            <p className="text-sm text-slate-500">{d.lender} · {(d.interestRateBps / 100).toFixed(2)}% p.a. · EMI {formatINR(d.emiPaise)} · due day {d.dueDay}</p>
            <p className="font-display mt-1 text-3xl font-semibold text-[var(--neg)]">{formatINR(d.outstandingPaise)}</p>
            <p className="text-xs text-slate-500">outstanding of {formatINR(d.principalPaise)} principal. Included in net worth. Not a lender statement.</p>
            {(() => { const r = debtReconciliation(state, d); return d.accountId && !r.consistent ? (
              <p role="alert" className="mt-2 text-sm text-[var(--neg)]">
                Reconciliation warning: debt outstanding is {formatINR(r.outstandingPaise)} but the linked
                liability account balance is {formatINR(r.liabilityBalancePaise ?? 0)}. These should match.
                Difference: {formatINR(Math.abs(r.discrepancyPaise ?? 0))}. History is preserved and
                nothing was changed automatically. New payments are paused until this is resolved:
                review the linked account history, identify the incorrect entry, and use the supported
                reversal/recovery workflow for that specific entry — do not reverse transactions blindly.
              </p>) : null; })()}
            <button className="btn-ghost mt-3 min-h-[44px]" disabled={!!d.accountId && !debtReconciliation(state, d).consistent}
              onClick={() => void repay(d.id)}>Record Payment</button>
          </Card>))}
        {debts.length === 0 && <EmptyState title="No debts tracked" hint="Loans and EMIs appear here. Credit cards live in Accounts." />}
      </div>
      <Card>
        <h2 className="section-title mb-3">Add debt / loan</h2>
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div><label htmlFor="dn">Name</label><input id="dn" required value={name} onChange={(e) => setName(e.target.value)} /></div>
          <div><label htmlFor="dl">Lender</label><input id="dl" value={lender} onChange={(e) => setLender(e.target.value)} /></div>
          <div><label htmlFor="dp">Principal (₹)</label><input id="dp" required inputMode="decimal" value={principal} onChange={(e) => setPrincipal(e.target.value)} /></div>
          <div><label htmlFor="do">Outstanding (₹)</label><input id="do" required inputMode="decimal" value={outstanding} onChange={(e) => setOutstanding(e.target.value)} /></div>
          <div><label htmlFor="dr">Interest rate % p.a.</label><input id="dr" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} /></div>
          <div><label htmlFor="de">EMI (₹)</label><input id="de" inputMode="decimal" value={emi} onChange={(e) => setEmi(e.target.value)} /></div>
          <div><label htmlFor="dd">Due day</label><input id="dd" type="number" min={1} max={31} value={dueDay} onChange={(e) => setDueDay(e.target.value)} /></div>
          <div>
            <label htmlFor="dnew">Loan type</label>
            <select id="dnew" value={isNewLoan ? "new" : "existing"} onChange={(e) => setIsNewLoan(e.target.value === "new")}>
              <option value="existing">Pre-existing debt (already owed)</option>
              <option value="new">New borrowing — proceeds received now</option>
            </select>
          </div>
          {isNewLoan && (
            <div><label htmlFor="dproc">Proceeds received into</label>
              <select id="dproc" value={proceedsAccountId} onChange={(e) => setProceedsAccountId(e.target.value)}>
                <option value="">Default: {assetAccounts[0]?.name ?? "none"}</option>
                {assetAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
              <p className="mt-1 text-xs text-slate-500">Proceeds must equal the outstanding amount. Cash and liability rise together — not income.</p>
            </div>
          )}
          <div className="flex items-end"><button className="btn w-full justify-center">Save debt</button></div>
        </form>
      </Card>
    </div>
  );
}

function Reports({ state, ws, month, catName, metrics }: {
  state: LedgerState; ws: string; month: string; catName: (id: string | null) => string;
  metrics: ReturnType<typeof dashboardMetrics>;
}) {
  const year = month.slice(0, 4);
  const months = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);
  const spending = categorySpending(state, ws, month);
  const budgets = state.budgets.filter((b) => b.workspaceId === ws && b.month === month);
  return (
    <div className="space-y-4">
      <Card>
        <div className="flex items-center justify-between">
          <h2 className="section-title">Monthly report — {month}</h2>
          <button className="btn-ghost no-print" onClick={() => window.print()}>Print / save PDF</button>
        </div>
        <dl className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
          <div><dt className="text-slate-500">Income</dt><dd className="font-display text-xl font-semibold">{formatINR(metrics.incomePaise)}</dd></div>
          <div><dt className="text-slate-500">Expenses</dt><dd className="font-display text-xl font-semibold">{formatINR(metrics.expensePaise)}</dd></div>
          <div><dt className="text-slate-500">Savings</dt><dd className="font-display text-xl font-semibold">{formatINR(metrics.savingsPaise)}</dd></div>
          <div><dt className="text-slate-500">Savings rate</dt><dd className="font-display text-xl font-semibold">{formatPercent(metrics.savingsRatePercent)}</dd></div>
          <div><dt className="text-slate-500">Total balance</dt><dd className="font-display text-xl font-semibold">{formatINR(metrics.totalBalancePaise)}</dd></div>
          <div><dt className="text-slate-500">Net worth</dt><dd className="font-display text-xl font-semibold">{formatINR(metrics.netWorthPaise)}</dd></div>
        </dl>
        <p className="mt-2 text-xs text-slate-500">Formulas: savings = income − expenses; savings rate = savings ÷ income (“—” at zero income). Transfers, openings and owner transfers are excluded. Actual records only — no forecasts mixed in.</p>
      </Card>
      <Card>
        <h2 className="section-title mb-2">Income vs expenses — {year}</h2>
        <div className="table-scroll overflow-x-auto" tabIndex={0} role="region" aria-label="Income versus expenses by month, scrollable"><table className="w-full text-sm">
          <thead><tr><th className="py-1">Month</th><th className="num">Income</th><th className="num">Expenses</th><th className="num">Savings</th><th className="num">Rate</th></tr></thead>
          <tbody>{months.map((m) => { const f = monthlyFlows(state, ws, m); const sav = f.incomePaise - f.expensePaise;
            return <tr key={m} className="border-t border-slate-100 dark:border-slate-800">
              <td className="py-1">{m}</td><td className="num">{formatINR(f.incomePaise)}</td><td className="num">{formatINR(f.expensePaise)}</td>
              <td className="num">{formatINR(sav)}</td><td className="num">{f.incomePaise === 0 ? "—" : formatPercent((sav / f.incomePaise) * 100)}</td></tr>; })}
          </tbody></table></div>
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card><BarChart title="Category breakdown" data={spending.map((s) => ({ label: catName(s.categoryId), value: s.spentPaise, display: formatINR(s.spentPaise) }))} /></Card>
        <Card>
          <h2 className="section-title mb-2">Budget performance</h2>
          {budgets.length === 0 ? <EmptyState title="No budgets this month" /> : budgets.map((b) => {
            const u = budgetUtilization(state, b);
            return <div key={b.id} className="mb-3"><div className="mb-1 flex justify-between text-sm">
              <span>{catName(b.categoryId)}</span><span>{formatINR(u.spentPaise)} / {formatINR(b.limitPaise)} ({formatPercent(u.percent)})</span></div>
              <ProgressBar percent={u.percent} label={`${catName(b.categoryId)} budget`} /></div>; })}
        </Card>
      </div>
    </div>
  );
}

function ImportExport({ state, ws, accounts, categories, user, apply, run, catName, accName }: Ctx & {
  accounts: LedgerState["accounts"]; categories: LedgerState["categories"]; user: { id: string };
  catName: (id: string | null) => string; accName: (id: string) => string;
}) {
  const [rows, setRows] = useState<string[][]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [importAccount, setImportAccount] = useState("");
  const exportCsv = () => {
    const out: (string | number)[][] = [["date", "type", "description", "category", "account", "amount_paise", "amount_rupees", "status"]];
    for (const t of state.transactions.filter((x) => x.workspaceId === ws)) {
      for (const e of state.entries.filter((x) => x.transactionId === t.id)) {
        out.push([t.occurredOn, t.type, t.description, catName(t.categoryId), accName(e.accountId), e.amountPaise, (e.amountPaise / 100).toFixed(2), t.status]);
      }
    }
    download("orbis-money-transactions.csv", toCsv(out), "text/csv");
  };
  const exportJson = () => {
    // Scope the dump to this workspace only — never export other workspaces
    // that happen to share the in-memory ledger.
    const txnIds = new Set(state.transactions.filter((t) => t.workspaceId === ws).map((t) => t.id));
    const goalIds = new Set(state.goals.filter((g) => g.workspaceId === ws).map((g) => g.id));
    const scoped: LedgerState = {
      accounts: state.accounts.filter((a) => a.workspaceId === ws),
      categories: state.categories.filter((c) => c.workspaceId === ws),
      transactions: state.transactions.filter((t) => t.workspaceId === ws),
      entries: state.entries.filter((e) => txnIds.has(e.transactionId)),
      budgets: state.budgets.filter((b) => b.workspaceId === ws),
      goals: state.goals.filter((g) => g.workspaceId === ws),
      goalContributions: state.goalContributions.filter((c) => goalIds.has(c.goalId)),
      recurring: state.recurring.filter((r) => r.workspaceId === ws),
      debts: state.debts.filter((d) => d.workspaceId === ws),
      audit: state.audit.filter((a) => a.workspaceId === ws),
      idempotencyRecords: (state.idempotencyRecords ?? []).filter((r) => r.workspaceId === ws),
      workspaces: (state.workspaces ?? []).filter((w) => w.id === ws),
    };
    download("orbis-money-export.json", JSON.stringify({ exportedAt: new Date().toISOString(), workspaceId: ws, state: scoped }, null, 2), "application/json");
  };
  const onFile = async (f: File) => {
    try {
      const text = await f.text();
      setRows(parseCsv(text)); setErrors([]);
    } catch (e) {
      setRows([]);
      setErrors([e instanceof Error ? e.message : "Could not parse CSV file"]);
    }
  };
  // Expected columns (header row optional): date,type,description,category,amount_rupees
  const doImport = () => void run(async () => {
    if (!importAccount) throw new Error("Choose the account these rows belong to");
    { const ia = accounts.find((a) => a.id === importAccount); if (ia && isCounterparty(ia)) throw new Error("CSV imports cannot post into a Financial Intelligence counterparty account"); if (ia && isCounterpartyUnresolved(ia)) throw new Error("Account classification is temporarily unavailable — retry loading obligation metadata before importing"); }
    const errs: string[] = []; let next = state; let imported = 0; let duplicates = 0;
    const dataRows = rows.filter((r) => !/^date$/i.test(r[0]?.trim() ?? ""));
    // Parse every row first, then plan occurrence-aware against the keys
    // already posted (ORB-010): identical rows in one file all import the
    // first time, a re-import skips them as duplicates, and legacy
    // pre-007A keys count as already imported. Planning up front gives
    // Supabase mode real duplicate counting too (duplicates are skipped
    // without an RPC instead of silently counted as imported).
    const parsed: { rowNo: number; row: ReturnType<typeof parseTransactionImportRow>; rawDescription?: string }[] = [];
    for (let i = 0; i < dataRows.length; i++) {
      try {
        parsed.push({ rowNo: i + 1, row: parseTransactionImportRow(dataRows[i]), rawDescription: dataRows[i][2] });
      } catch (e) { errs.push(`Row ${i + 1}: ${e instanceof Error ? e.message : "invalid"}`); }
    }
    const plan = planTransactionImport(
      state.transactions.filter((t) => t.workspaceId === ws).map((t) => t.idempotencyKey),
      importAccount,
      parsed.map((p) => ({ ...p.row, rawDescription: p.rawDescription })),
    );
    for (let i = 0; i < parsed.length; i++) {
      const { date, type, description, category, amountPaise } = parsed[i].row;
      const entry = plan[i];
      if (entry.duplicate || !entry.key) { duplicates++; continue; }
      try {
        const cat = categories.find((c) => !c.archivedAt && c.name.toLowerCase() === category.toLowerCase() && c.kind === type);
        if (SUPABASE_MODE) {
          await db.rpcPostTransaction({ workspaceId: ws, type, accountId: importAccount, categoryId: cat?.id ?? null, amountPaise, occurredOn: date, description, idempotencyKey: entry.key });
          imported++;
        } else {
          const before = next.transactions.length;
          const r = postTransaction(next, { workspaceId: ws, type, accountId: importAccount, categoryId: cat?.id ?? null, amountPaise, occurredOn: date, description, actorId: user.id, idempotencyKey: entry.key });
          next = r.state;
          if (r.duplicate || next.transactions.length === before) duplicates++; else imported++;
        }
      } catch (e) { errs.push(`Row ${parsed[i].rowNo}: ${e instanceof Error ? e.message : "invalid"}`); }
    }
    if (!SUPABASE_MODE) apply(next);
    setErrors(errs);
    // A re-import that only finds duplicates (plus any invalid rows) is a
    // completed import with a summary, not a failure — throwing here would
    // suppress the summary alert. Only a file where nothing imported and
    // nothing was recognised as a duplicate is a hard failure.
    if (errs.length && imported === 0 && duplicates === 0) throw new Error(`Import failed: ${errs[0]}`);
    window.alert(`Imported ${imported} row(s)${duplicates ? `, skipped ${duplicates} duplicate(s)` : ""}${errs.length ? `, ${errs.length} error(s) listed below` : ""}.`);
  });
  return (
    <div className="space-y-4">
      <Card>
        <h2 className="section-title mb-2">Export your data</h2>
        <p className="mb-3 text-sm text-slate-500">Only your workspace. CSV cells are formula-injection escaped.</p>
        <div className="flex gap-2"><button className="btn" onClick={exportCsv}>Export CSV</button>
          <button className="btn-ghost" onClick={exportJson}>Export JSON (full)</button></div>
      </Card>
      <Card>
        <h2 className="section-title mb-2">Import CSV</h2>
        <p className="mb-3 text-sm text-slate-500">Columns: <code>date,type,description,category,amount_rupees</code> — date as YYYY-MM-DD, type income/expense. Duplicates already imported (including older imports) are detected and skipped; identical rows within one file each import once.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div><label htmlFor="imp-acc">Import into account</label>
            <select id="imp-acc" value={importAccount} onChange={(e) => setImportAccount(e.target.value)}>
              <option value="">Select account</option>
              {accounts.filter((a) => !a.archivedAt && !isAccountRestricted(a)).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select></div>
          <div><label htmlFor="imp-file">CSV file</label>
            <input id="imp-file" type="file" accept=".csv,text/csv" onChange={(e) => { const f = e.target.files?.[0]; if (f) void onFile(f); }} /></div>
        </div>
        {rows.length > 0 && (
          <>
            <div className="mt-3 max-h-56 overflow-auto rounded-[4px] border border-slate-200 dark:border-slate-800">
              <table className="w-full text-xs"><tbody>
                {rows.slice(0, 50).map((r, i) => <tr key={i} className="border-b border-slate-100 dark:border-slate-800">{r.map((c, j) => <td key={j} className="px-2 py-1">{c}</td>)}</tr>)}
              </tbody></table>
            </div>
            <p className="mt-1 text-xs text-slate-500">Preview: {rows.length} row(s){rows.length > 50 ? " (first 50 shown)" : ""}</p>
            <button className="btn mt-3" onClick={doImport}>Import these rows</button>
          </>)}
        {errors.length > 0 && <ul className="mt-3 list-disc pl-5 text-sm text-red-600">{errors.map((e) => <li key={e}>{e}</li>)}</ul>}
      </Card>
    </div>
  );
}

function Settings({ state, ws, categories, user, apply, run, setLocal }: Ctx & {
  categories: LedgerState["categories"]; user: { id: string; email: string };
  setLocal: React.Dispatch<React.SetStateAction<LedgerState>>;
}) {
  const [catNameInput, setCatNameInput] = useState(""); const [catKind, setCatKind] = useState<"income" | "expense">("expense");
  const addCategory = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      if (SUPABASE_MODE) await db.insertRow("categories", { workspace_id: ws, name: catNameInput, kind: catKind, is_system: false });
      else { const next = JSON.parse(JSON.stringify(state)) as LedgerState;
        if (next.categories.some((c) => c.workspaceId === ws && c.kind === catKind && c.name.toLowerCase() === catNameInput.toLowerCase() && !c.archivedAt)) throw new Error("Category already exists");
        next.categories.push({ id: uid("cat"), workspaceId: ws, name: catNameInput, kind: catKind, isSystem: false, archivedAt: null }); apply(next); }
      setCatNameInput("");
    }, "Category added.");
  };
  const archiveCategory = (id: string) => void run(async () => {
    if (SUPABASE_MODE) await db.updateRow("categories", id, { archived_at: new Date().toISOString() });
    else { const next = JSON.parse(JSON.stringify(state)) as LedgerState; const c = next.categories.find((x) => x.id === id); if (c) c.archivedAt = new Date().toISOString(); apply(next); }
  }, "Category archived.");
  const wipeDemo = () => {
    if (!window.confirm("Delete all demo data in this browser and reseed fictional demo data?")) return;
    localStorage.removeItem("orbis-money-demo-v1");
    localStorage.removeItem("orbis-money-fi-demo-v2");
    setLocal(demoSeed());
    window.alert("Demo data reset.");
  };
  return (
    <div className="space-y-4">
      <Card>
        <h2 className="section-title mb-2">Profile & workspace</h2>
        <p className="text-sm">Signed in as <strong>{user.email}</strong> · Private personal workspace · Currency INR · Timezone Asia/Kolkata</p>
        <p className="mt-1 text-sm text-slate-500">{SUPABASE_MODE
          ? "Supabase mode: data is protected by Row Level Security scoped to your workspace membership."
          : "Demo mode: local profile only, data stays in this browser. Configure Supabase env vars for real authentication."}</p>
      </Card>
      <Card>
        <h2 className="section-title mb-3">Categories</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          {(["income", "expense"] as const).map((kind) => (
            <div key={kind}><h3 className="mb-1 text-sm font-semibold capitalize">{kind}</h3>
              <ul className="text-sm">{categories.filter((c) => c.kind === kind).map((c) => (
                <li key={c.id} className={`flex items-center justify-between py-1 ${c.archivedAt ? "opacity-50" : ""}`}>
                  <span>{c.name}{c.isSystem ? " (system)" : ""}{c.archivedAt ? " — archived" : ""}</span>
                  {!c.archivedAt && <button className="inline-flex min-h-[44px] items-center px-2 text-xs underline" onClick={() => archiveCategory(c.id)}>Archive</button>}
                </li>))}</ul></div>))}
        </div>
        <form onSubmit={addCategory} className="mt-4 grid gap-3 sm:grid-cols-3">
          <div><label htmlFor="cn">New category</label><input id="cn" required value={catNameInput} onChange={(e) => setCatNameInput(e.target.value)} /></div>
          <div><label htmlFor="ck">Kind</label>
            <select id="ck" value={catKind} onChange={(e) => setCatKind(e.target.value as typeof catKind)}>
              <option value="expense">Expense</option><option value="income">Income</option></select></div>
          <div className="flex items-end"><button className="btn w-full justify-center">Add category</button></div>
        </form>
      </Card>
      <Card>
        <h2 className="section-title mb-2">Your data</h2>
        <p className="mb-3 text-sm text-slate-500">Export anytime from Import / Export. {SUPABASE_MODE
          ? "Account deletion in Supabase mode: export first, then request deletion — documented retention policy in docs/SECURITY.md. (Self-service deletion endpoint is an audit item before public launch.)"
          : "Demo mode: wiping removes everything stored in this browser for Orbis Money."}</p>
        {!SUPABASE_MODE && <button className="btn-ghost border-red-300 text-red-600" onClick={wipeDemo}>Delete demo data & reseed</button>}
      </Card>
      <Card>
        <h2 className="section-title mb-2">Audit history (latest)</h2>
        {state.audit.length === 0 ? <EmptyState title="No audit records yet" /> : (
          <ul className="text-sm">{[...state.audit].slice(-10).reverse().map((a) => (
            <li key={a.id} className="py-1">{new Date(a.createdAt).toLocaleString("en-IN")} — {a.action}: {a.detail}</li>))}</ul>)}
      </Card>
    </div>
  );
}
