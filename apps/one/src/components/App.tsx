"use client";
import React, { useEffect, useRef, useState } from "react";
import { formatINR, parseRupees, toCsv } from "@orbis/money";
import { postOwnerTransfer, reverseOwnerTransfer, consolidatedExternalFlows, reconciliationSummary, managementPnl, canExportCsv, canViewBusinessBalances, canViewManagementPnl, type OwnerTransferGroup, type Role, type PosState } from "@orbis/business";
import {
  accountBalance, totalBalance, netWorth, monthlyFlows, currentMonthIST, todayIST,
  prevMonth, nextMonth, emptyLedger, isEligibleOwnerTransferAccount,
  type LedgerState, type OptionalMetadataStatus,
} from "@orbis/personal";
import { Card, Stat, EmptyState, BarChart, Skeleton, StatusStamp, NoticeBanner } from "@orbis/ui";
import { Orbit, Wallet, BriefcaseBusiness, ArrowLeftRight, History as HistoryIcon, Scale, Settings as SettingsIcon } from "lucide-react";
import { Shell, AuthGate, useLocalState, useFormIdempotencyKey, usePromptIdempotencyKeys, download, signOut, SUPABASE_MODE } from "@/lib/shell";
import { demoSeed, BIZ_WS, PER_WS, type OneAppState } from "@/lib/seed";
import * as db from "@/lib/supabase-data";

const VIEWS = [
  { id: "overview", label: "Consolidated Overview", mobileLabel: "Overview" }, { id: "personal", label: "Personal" },
  { id: "business", label: "Business" }, { id: "transfers", label: "Owner Transfers", mobileLabel: "Transfers" },
  { id: "history", label: "Unified History" }, { id: "reconcile", label: "Reconciliation" },
  { id: "settings", label: "Settings" },
];
const VIEW_ICONS: Record<string, React.ReactNode> = {
  overview: <Orbit size={18} />, personal: <Wallet size={18} />,
  business: <BriefcaseBusiness size={18} />, transfers: <ArrowLeftRight size={18} />,
  history: <HistoryIcon size={18} />, reconcile: <Scale size={18} />,
  settings: <SettingsIcon size={18} />,
};
const VIEW_META: Record<string, { title: string; hint: string }> = {
  overview: { title: "One financial universe", hint: "Personal and business together — owner transfers eliminated, never counted as income." },
  personal: { title: "Personal workspace", hint: "Emerald side of One: your own cash, liabilities and external flows." },
  business: { title: "Business performance", hint: "Amber side of One: café cash, flows and management reporting." },
  transfers: { title: "Owner transfers", hint: "Draws and contributions move recorded cash between workspaces — atomically, both sides." },
  history: { title: "Unified history", hint: "Both workspaces in one ledger view, clearly stamped Business or Personal." },
  reconcile: { title: "Reconciliation", hint: "The identity must balance per workspace, and owner transfers must cancel consolidated." },
  settings: { title: "Settings & privacy", hint: "One account, two workspaces, strict separation enforced by role and RLS." },
};

export default function App() {
  return <AuthGate appName="Orbis One">{(user) => <OneApp user={user} />}</AuthGate>;
}

function OneApp({ user }: { user: { id: string; email: string } }) {
  const [view, setView] = useState("overview");
  const [month, setMonth] = useState(currentMonthIST());
  const [local, setLocal, hydrated] = useLocalState<OneAppState>("orbis-one-demo-v1", demoSeed);
  const [remote, setRemote] = useState<OneAppState | null>(null);
  const [bizWs, setBizWs] = useState(BIZ_WS); const [perWs, setPerWs] = useState(PER_WS);
  const [error, setError] = useState(""); const [notice, setNotice] = useState("");
  const [metadataWarnings, setMetadataWarnings] = useState<OptionalMetadataStatus[]>([]);
  const state = SUPABASE_MODE ? remote : local;
  // Directive 014C: clear the previous (user, workspaces, role) scope
  // before refetching so broader data never renders under a narrower role.
  const loadedScopeRef = useRef<string | null>(null);

  const reload = async () => {
    if (!SUPABASE_MODE) return;
    try {
      const memberships = await db.loadMemberships();
      const biz = memberships.find((m) => m.type === "business");
      const per = memberships.find((m) => m.type === "personal");
      if (!biz) throw new Error("Access revoked or no workspace: this account is not a member of a business workspace. If your access was removed, contact the workspace owner. No new workspace has been created for you. New owners create the business explicitly in Orbis POS first.");
      // Preserve the real role (Decision 04): only an actual owner gets the
      // owner views; admin/manager/cashier are staff here.
      const safeRole: Role = (["owner", "admin", "manager", "cashier"] as const)
        .includes(biz.role as Role) ? biz.role as Role : "cashier";
      const isOwnerRole = safeRole === "owner";
      if (isOwnerRole && !per) throw new Error("Orbis One needs both a personal and a business workspace. Create the business in Orbis POS first.");
      const nextScope = `${user.id}:${biz.workspaceId}:${isOwnerRole ? per!.workspaceId : "-"}:${safeRole}`;
      if (loadedScopeRef.current !== null && loadedScopeRef.current !== nextScope) {
        setRemote(null); setError(""); setNotice(""); setMetadataWarnings([]);
      }
      loadedScopeRef.current = nextScope;
      setBizWs(biz.workspaceId); if (per) setPerWs(per.workspaceId);
      const ledger = emptyLedger();
      const nextMetadataWarnings: OptionalMetadataStatus[] = [];
      // Directive 014C loader scoping: staff (admin/manager/cashier) never
      // fetch the personal ledger or owner-transfer groups — that data
      // does not reach the client at all, not merely hidden in the UI.
      ledger.workspaces = [
        { id: biz.workspaceId, type: "business", name: biz.name || "Business", timezone: biz.timezone, archivedAt: biz.archivedAt },
        ...(isOwnerRole && per
          ? [{ id: per.workspaceId, type: "personal" as const, name: per.name || "Personal", timezone: per.timezone, archivedAt: per.archivedAt }]
          : []),
      ];
      const targets: { wsId: string; wsType: "business" | "personal"; wsRole: string }[] = [
        { wsId: biz.workspaceId, wsType: "business", wsRole: safeRole },
        ...(isOwnerRole && per ? [{ wsId: per.workspaceId, wsType: "personal" as const, wsRole: per.role || "unknown" }] : []),
      ];
      for (const { wsId, wsType, wsRole } of targets) {
        const t = await db.fetchWorkspaceLedger(wsId, {
          ledgerRows: safeRole !== "cashier",
          workspaceType: wsType,
          workspaceRole: wsRole,
        });
        const obStatus = t.obligationsStatus;
        if (obStatus && obStatus.status !== "ok" && obStatus.status !== "empty") {
          nextMetadataWarnings.push(obStatus);
        }
        const obligationsLoaded = wsType === "personal" && !!obStatus && (obStatus.status === "ok" || obStatus.status === "empty");
        const cpSet = new Set(t.counterpartyAccountIds);
        const debtSet = new Set(t.debtAccountIds);
        ledger.accounts.push(...t.accounts.map((a) => {
          const id = a.id as string;
          const accountType = a.account_type as string;
          let isCounterparty: boolean | undefined;
          let counterpartyStatus: "confirmed_counterparty" | "confirmed_ordinary" | "unresolved";
          if (accountType === "receivable") {
            isCounterparty = true;
            counterpartyStatus = "confirmed_counterparty";
          } else if (wsType !== "personal") {
            isCounterparty = false;
            counterpartyStatus = "confirmed_ordinary";
          } else if (obligationsLoaded) {
            const confirmedCp = cpSet.has(id);
            isCounterparty = confirmedCp;
            counterpartyStatus = confirmedCp ? "confirmed_counterparty" : "confirmed_ordinary";
          } else if (accountType === "loan" && !debtSet.has(id)) {
            isCounterparty = undefined;
            counterpartyStatus = "unresolved";
          } else {
            isCounterparty = false;
            counterpartyStatus = "confirmed_ordinary";
          }
          return {
            id, workspaceId: wsId, name: a.name as string,
            type: accountType as LedgerState["accounts"][0]["type"],
            kind: a.kind as "asset" | "liability", currency: "INR" as const,
            archivedAt: (a.archived_at as string | null) ?? null,
            isCounterparty,
            counterpartyStatus,
          };
        }));
        if (wsType === "personal" && t.debts.length > 0) {
          ledger.debts.push(...t.debts
            .filter((d) => typeof d.account_id === "string" && d.account_id)
            .map((d) => ({
              id: d.id as string, workspaceId: wsId,
              name: (d.name as string) ?? "", lender: (d.lender as string) ?? "",
              accountId: d.account_id as string,
              principalPaise: Number(d.principal_paise ?? 0),
              outstandingPaise: Number(d.outstanding_paise ?? 0),
              interestRateBps: Number(d.interest_rate_bps ?? 0),
              emiPaise: Number(d.emi_paise ?? 0),
              dueDay: Number(d.due_day ?? 1),
              archivedAt: (d.archived_at as string | null) ?? null,
            })));
        }
        ledger.categories.push(...t.categories.map((c) => ({
          id: c.id as string, workspaceId: wsId, name: c.name as string,
          kind: c.kind as "income" | "expense", isSystem: Boolean(c.is_system),
          archivedAt: (c.archived_at as string | null) ?? null,
        })));
        ledger.transactions.push(...t.transactions.map((x) => ({
          id: x.id as string, workspaceId: wsId, type: x.type as LedgerState["transactions"][0]["type"],
          categoryId: (x.category_id as string | null) ?? null, occurredOn: x.occurred_on as string,
          description: x.description as string, notes: (x.notes as string) ?? "",
          status: x.status as "posted" | "reversed",
          reversalOfId: (x.reversal_of_id as string | null) ?? null,
          refundOfId: (x.related_transaction_id as string | null) ?? null,
          transferGroupId: (x.transfer_group_id as string | null) ?? null,
          idempotencyKey: x.idempotency_key as string, createdBy: x.created_by as string,
          createdAt: x.created_at as string,
          debtId: (x.debt_id as string | null) ?? null,
          principalPaise: x.principal_paise != null ? Number(x.principal_paise) : undefined,
          interestPaise: x.interest_paise != null ? Number(x.interest_paise) : undefined,
        })));
        ledger.entries.push(...t.entries.map((e) => ({
          id: e.id as string, transactionId: e.transaction_id as string,
          accountId: e.account_id as string, amountPaise: Number(e.amount_paise),
        })));
      }
      const groups = (!isOwnerRole ? [] : await db.fetchOwnerGroups() as Record<string, unknown>[]).map((g): OwnerTransferGroup => ({
        id: g.id as string, kind: g.kind as "draw" | "contribution",
        classification: g.classification as "drawings" | "capital_introduced",
        actorId: g.actor_id as string,
        businessWorkspaceId: g.kind === "draw" ? g.source_workspace_id as string : g.destination_workspace_id as string,
        personalWorkspaceId: g.kind === "draw" ? g.destination_workspace_id as string : g.source_workspace_id as string,
        businessAccountId: g.kind === "draw" ? g.source_account_id as string : g.destination_account_id as string,
        personalAccountId: g.kind === "draw" ? g.destination_account_id as string : g.source_account_id as string,
        amountPaise: Number(g.amount_paise), occurredOn: g.occurred_on as string,
        status: g.status as "posted" | "reversed",
        reversalOfGroupId: (g.reversal_of_group_id as string | null) ?? null,
        idempotencyKey: g.idempotency_key as string, createdAt: g.created_at as string,
      }));
      setMetadataWarnings(isOwnerRole ? nextMetadataWarnings : []);
      setRemote({ ledger, groups, role: safeRole, businessName: biz.name || "Business" });
    } catch (e) { setError(e instanceof Error ? e.message : "Failed to load Orbis One data"); }
  };
  useEffect(() => { setRemote(null); setMetadataWarnings([]); loadedScopeRef.current = null; void reload(); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user.id]);

  const run = async (fn: () => Promise<void> | void, ok?: string) => {
    setError(""); setNotice("");
    try { await fn(); if (SUPABASE_MODE) await reload(); if (ok) setNotice(ok); }
    catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); }
  };
  const apply = (next: OneAppState) => { if (!SUPABASE_MODE) setLocal(next); };

  if (!hydrated || !state) return (
      <main className="mx-auto max-w-3xl p-8">
        <p className="eyebrow mb-3">Loading Orbis One…</p>
        {error ? (
          <div role="alert" className="rounded-[4px] border border-red-500/40 bg-red-500/10 p-4">
            <p className="text-sm font-semibold">Could not load your workspace.</p>
            <p className="mt-1 text-sm">{error}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" className="btn" onClick={() => { setError(""); void reload(); }}>Retry</button>
              <button type="button" className="btn-ghost" onClick={() => void signOut()}>Sign out</button>
            </div>
          </div>
        ) : (<>
          <Skeleton label="Loading Orbis One" rows={4} />
          <button type="button" className="btn-ghost mt-4" onClick={() => void signOut()}>Sign out</button>
        </>)}
      </main>);
  const isOwner = state.role === "owner";
  const bizCash = totalBalance(state.ledger, bizWs);
  const perCash = totalBalance(state.ledger, perWs);
  const consolidated = consolidatedExternalFlows(state.ledger, bizWs, perWs, month);
  const bizFlows = consolidated.business;
  const perFlows = consolidated.personal;
  const extIn = consolidated.incomePaise;
  const extOut = consolidated.expensePaise;
  const scopeKey = `${bizWs}:${isOwner ? perWs : "-"}:${state.role}:${user.id}`;
  const views = isOwner ? VIEWS : VIEWS.filter((v) => ["business", "settings"].includes(v.id));
  const effectiveView = views.some((v) => v.id === view) ? view : "business";

  return (
    <Shell appName="Orbis One" tagline="Unified Financial Ecosystem" accent="#1D4ED8" views={views}
      view={effectiveView} setView={setView} userLabel={`${user.email} (${state.role})`} onSignOut={signOut}
      layout="sidebar" icons={VIEW_ICONS}>
      {error && <NoticeBanner kind="error">{error}</NoticeBanner>}
      {notice && <NoticeBanner kind="notice">{notice}</NoticeBanner>}
      <div className="obs-one-head mb-2 flex flex-wrap items-end justify-between gap-x-4 gap-y-1.5 sm:mb-3">
        <div className="min-w-0">
          <p className="eyebrow">Orbis One · {month}</p>
          <h2 className="font-display mt-0.5 text-[22px] font-semibold leading-tight sm:text-4xl">{VIEW_META[effectiveView]?.title}</h2>
          <p className="muted mt-0.5 hidden max-w-xl text-sm leading-snug sm:block">{VIEW_META[effectiveView]?.hint}</p>
        </div>
        <div className="panel no-print flex items-center gap-1 px-1.5 py-1">
          <button className="btn-ghost !min-h-[44px] !px-2.5" onClick={() => setMonth(prevMonth(month))} aria-label="Previous month">‹</button>
          <label className="sr-only" htmlFor="month">Month</label>
          <input id="month" type="month" aria-label="Month" value={month} onChange={(e) => setMonth(e.target.value)} className="!min-h-[44px] !w-[11.25rem] !px-2.5" />
          <button className="btn-ghost !min-h-[44px] !px-2.5" onClick={() => setMonth(nextMonth(month))} aria-label="Next month">›</button>
          <span className="hidden pr-1 text-xs text-slate-500 md:inline">Reporting month<br />(Asia/Kolkata dates)</span>
        </div>
      </div>
      <div className="no-print -mx-1 mb-3 flex flex-wrap items-center gap-1.5 px-1 pb-1 text-xs sm:mb-4 sm:gap-2 sm:text-sm" role="group" aria-label="Workspace and acting role">
        <span className="chip min-w-0 max-w-full break-words" title={state.businessName} style={{ borderTop: "3px solid #9A5B13" }}>{state.businessName}</span>
        {isOwner && <>
          <span aria-hidden="true" className="font-display text-base">+</span>
          <span className="chip shrink-0" style={{ borderTop: "3px solid #0B7A55" }}>Personal</span>
        </>}
        <span className="inline-flex shrink-0 flex-nowrap items-center gap-1.5"><span className="font-semibold">Acting role:</span>
        {(["owner", "cashier"] as const).map((r) => (
          <button key={r} disabled={SUPABASE_MODE} aria-pressed={state.role === r} onClick={() => {
            setError(""); setNotice("");
            if (r === "cashier" && !["business", "settings"].includes(view)) setView("business");
            apply({ ...state, role: r });
          }}
            className={`chip min-h-[44px] shrink-0 whitespace-nowrap px-3 capitalize ${state.role === r ? "" : "bg-slate-200 dark:bg-slate-800"}`}
            style={state.role === r ? { background: "var(--accent)", color: "var(--accent-ink)" } : undefined}>{r}</button>
        ))}
        </span>
        {!isOwner && <span className="min-w-0 basis-full break-words text-xs font-medium leading-snug text-red-600 sm:basis-auto">Staff view: personal data, owner transfers, consolidated totals, balances and P&amp;L are hidden.</span>}
        {isOwner && <span className="hidden text-xs text-slate-500 sm:inline">Owner view: personal data visible to you only.</span>}
      </div>

      {effectiveView === "overview" && isOwner && (
        <div className="space-y-4">
          <section className="hero-panel p-4 sm:p-7" aria-label="Combined net position summary">
            <div className="relative z-10">
              <p className="text-[11px] font-bold uppercase tracking-[.14em] text-blue-300">Combined net position</p>
              <p className="font-display mt-1 text-[40px] font-semibold leading-none tabular-nums sm:text-6xl">{formatINR(netWorth(state.ledger, bizWs) + netWorth(state.ledger, perWs))}</p>
              <p className="mt-2 text-xs text-slate-400">Assets minus liabilities across both workspaces · user-recorded, not live bank balances · {month} (Asia/Kolkata)</p>
              <div className="mt-4 grid gap-3 border-t border-slate-700 pt-4 sm:grid-cols-2">
                <div className="border-l-[3px] pl-3" style={{ borderColor: "#E8A44C" }}>
                  <p className="text-[11px] font-bold uppercase tracking-widest text-amber-300">Business cash</p>
                  <p className="font-display mt-0.5 text-2xl font-semibold tabular-nums sm:text-3xl">{formatINR(bizCash)}</p>
                  <p className="text-xs text-slate-400">{state.businessName} · net {formatINR(netWorth(state.ledger, bizWs))} incl. liabilities</p>
                </div>
                <div className="border-l-[3px] pl-3" style={{ borderColor: "#2FBF8F" }}>
                  <p className="text-[11px] font-bold uppercase tracking-widest text-emerald-300">Personal cash</p>
                  <p className="font-display mt-0.5 text-2xl font-semibold tabular-nums sm:text-3xl">{formatINR(perCash)}</p>
                  <p className="text-xs text-slate-400">Personal · net {formatINR(netWorth(state.ledger, perWs))} incl. liabilities</p>
                </div>
              </div>
            </div>
          </section>
          <p className="panel flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs sm:text-sm" role="note">
            <span className="font-bold uppercase tracking-wider" style={{ color: "var(--accent)" }}>Owner transfers ≠ income</span>
            <span>Draws <strong className="tabular-nums">{formatINR(state.groups.filter((g) => g.kind === "draw" && g.status === "posted").reduce((a, g) => a + g.amountPaise, 0))}</strong></span>
            <span>Contributions <strong className="tabular-nums">{formatINR(state.groups.filter((g) => g.kind === "contribution" && g.status === "posted").reduce((a, g) => a + g.amountPaise, 0))}</strong></span>
            <span className="muted">eliminated from external receipts/outflows below — consolidated cash changes only from external flows.</span>
          </p>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Combined cash" value={formatINR(bizCash + perCash)} sub="Cash only — not net worth" />
            <Stat label={`External receipts ${month}`} value={formatINR(extIn)} sub="Owner transfers eliminated" tone="pos" />
            <Stat label={`External outflows ${month}`} value={formatINR(extOut)} tone="neg" />
            <Stat label="External net" value={formatINR(extIn - extOut)} tone={extIn - extOut >= 0 ? "pos" : "neg"} />
          </div>
          {(() => { const rb = reconciliationSummary(state.ledger, bizWs); const rp = reconciliationSummary(state.ledger, perWs);
            const recent = [...state.ledger.transactions].sort((a, b) => b.occurredOn.localeCompare(a.occurredOn) || b.createdAt.localeCompare(a.createdAt)).slice(0, 5);
            return (<>
          <p className="panel obs-one-status px-3 py-2 text-xs sm:text-sm" role="note">
            <span className="font-bold uppercase tracking-wider" style={{ color: "var(--accent)" }}>Reconciliation status</span>
            <span>{rb.balanced && rp.balanced ? "✓ Both workspaces balance" : "⚠ A workspace needs checking"}</span>
            <span className="muted">Owner-transfer net consolidated <strong className="tabular-nums">{formatINR(rb.ownerNetPaise + rp.ownerNetPaise, { sign: true })}</strong> — elimination holds when this is ₹0.</span>
          </p>
          <Card>
            <h2 className="section-head mb-2 font-semibold">Latest movement across both workspaces</h2>
            {recent.length === 0 ? <EmptyState title="No transactions yet" /> : (
            <ul className="obs-one-recent divide-y divide-slate-100 dark:divide-slate-800">
              {recent.map((t) => (
                <li key={t.id} className="ledger-row flex justify-between gap-3 px-1 py-2 text-sm" style={{ borderLeft: `3px solid ${t.workspaceId === bizWs ? "#9A5B13" : "#0B7A55"}` }}>
                  <span className="min-w-0 pl-2"><span className={`chip mr-2 ${t.workspaceId === bizWs ? "bg-amber-100 text-amber-900" : "bg-emerald-100 text-emerald-900"}`}>{t.workspaceId === bizWs ? "◆ Business side" : "● Personal side"}</span>{t.description}
                    <span className="block text-xs text-slate-500">{t.occurredOn} · {t.type.replaceAll("_", " ")}</span></span>
                  <span className="shrink-0 text-right font-semibold tabular-nums">{state.ledger.entries.filter((e) => e.transactionId === t.id).map((e) => formatINR(e.amountPaise, { sign: true })).join(" · ")}</span>
                </li>))}
            </ul>)}
          </Card>
            </>); })()}
          <Card><div className="max-w-[560px]"><BarChart title="External flows by workspace (owner transfers excluded)" data={[
            { label: "Business in", value: bizFlows.incomePaise, display: formatINR(bizFlows.incomePaise) },
            { label: "Business out", value: -bizFlows.expensePaise, display: formatINR(bizFlows.expensePaise) },
            { label: "Personal in", value: perFlows.incomePaise, display: formatINR(perFlows.incomePaise) },
            { label: "Personal out", value: -perFlows.expensePaise, display: formatINR(perFlows.expensePaise) },
          ]} />
          </div><p className="mt-2 text-xs text-slate-500">Consolidated view is an analytical convenience, not a statutory statement. An owner draw moves cash between workspaces; it is neither business expense nor personal income (sole-proprietor drawings).</p></Card>
          <ManagementPnlCard key={scopeKey} state={state} bizWs={bizWs} month={month} />
        </div>
      )}
      {effectiveView === "personal" && isOwner && (
        <WorkspaceSummary key={scopeKey} state={state} ws={perWs} month={month} title="Personal workspace" tone="#0B7A55"
          note="Full personal module lives in Orbis Money; One shows the summary and transfers." />
      )}
      {effectiveView === "business" && (
        <WorkspaceSummary key={scopeKey} state={state} ws={bizWs} month={month} title={`${state.businessName} (business)`} tone="#9A5B13"
          note="Billing/checkout lives in Orbis POS (deep-link model); One shows business summary, reports and owner transfers." hideFlows={!isOwner} />
      )}
      {effectiveView === "transfers" && isOwner && (
        <Transfers key={scopeKey} state={state} bizWs={bizWs} perWs={perWs} user={user} apply={apply} run={run}
          metadataWarnings={metadataWarnings} onRetryMetadata={() => { setError(""); void reload(); }} />
      )}
      {effectiveView === "history" && isOwner && (
        <History key={scopeKey} state={state} bizWs={bizWs} perWs={perWs} />
      )}
      {effectiveView === "reconcile" && isOwner && (
        <Reconcile key={scopeKey} state={state} bizWs={bizWs} perWs={perWs} month={month} />
      )}
      {effectiveView === "settings" && (
        <Card className="max-w-3xl">
          <h2 className="section-head mb-2 font-semibold">Separation & privacy controls</h2>
          <p className="text-sm text-slate-500">
            One account, two workspaces, strict separation. Staff (admin/manager/cashier) can never see personal balances,
            business balances, management P&amp;L, owner draws, consolidated aggregates or personal exports — enforced by RLS in Supabase mode
            (owner_transfer_groups requires membership in both workspaces) and by role-gated views here.
            Classification scope: sole proprietor only (drawings / capital introduced). Partnership/company
            treatment, owner loans with interest, salary and distributions are out of scope until separately reviewed.
          </p>
          <ul className="mt-3 space-y-1.5 text-sm">
            <li className="ledger-row px-1 py-1.5"><strong>Owner</strong> <span className="muted">— consolidated overview, both workspaces, owner transfers, reconciliation and exports.</span></li>
            <li className="ledger-row px-1 py-1.5"><strong>Admin / manager</strong> <span className="muted">— business summary without balances, management P&amp;L or any personal-side data.</span></li>
            <li className="ledger-row px-1 py-1.5"><strong>Cashier</strong> <span className="muted">— restricted business presentation only; no recent activity, balances, transfers or exports in One.</span></li>
          </ul>
          {!SUPABASE_MODE && isOwner && <button className="btn-ghost mt-3 border-red-300 text-red-600" onClick={() => {
            if (window.confirm("Delete all Orbis One demo data in this browser and reseed?")) { localStorage.removeItem("orbis-one-demo-v1"); setLocal(demoSeed()); }
          }}>Delete demo data & reseed</button>}
        </Card>
      )}
    </Shell>
  );
}

function ManagementPnlCard({ state, bizWs, month }: { state: OneAppState; bizWs: string; month: string }) {
  const [remote, setRemote] = useState<Record<string, unknown> | null>(null);
  const fromDate = `${month}-01`;
  const toDate = `${month}-31`;
  useEffect(() => {
    if (!SUPABASE_MODE || !canViewManagementPnl(state.role)) return;
    let live = true;
    db.rpcManagementPnl(bizWs, fromDate, toDate)
      .then((r) => { if (live) setRemote(r); }).catch(() => { if (live) setRemote(null); });
    return () => { live = false; };
  }, [bizWs, fromDate, toDate, state.role]);
  if (!canViewManagementPnl(state.role)) return null;
  const emptyPos: PosState = { profile: { workspaceId: bizWs, name: state.businessName, address: "",
      phone: "", email: "", taxId: "", currency: "INR", timezone: "Asia/Kolkata",
      receiptFooter: "", invoicePrefix: "INV-", defaultTaxBps: 0 },
    categories: [], products: [], orders: [], payments: [], invoices: [],
    suppliers: [], held: [], nextInvoiceSeq: 1 };
  const demo = SUPABASE_MODE ? null : managementPnl(emptyPos, state.ledger,
    { businessWorkspaceId: bizWs, fromDate, toDate, role: state.role });
  const prof = (remote?.profitability ?? {}) as Record<string, unknown>;
  const cash = (remote?.cash_flow ?? {}) as Record<string, unknown>;
  const bal = (remote?.balance_sheet_items ?? {}) as Record<string, unknown>;
  const rows: [string, number | null][] = SUPABASE_MODE ? [
    ["Net revenue (ex-tax)", Number(prof.total_net_revenue_paise ?? 0)],
    ["Known COGS", Number(prof.known_cogs_paise ?? 0)],
    ["Fully-costed gross profit", Number(prof.fully_costed_gross_profit_paise ?? 0)],
    ["Wastage (known)", Number(remote?.wastage_known_cost_paise ?? 0)],
    ["Operating expenses", Number(remote?.operating_expenses_paise ?? 0)],
    ["Net operating profit (fully-costed basis)",
      remote?.net_operating_profit_fully_costed_basis_paise == null ? null
        : Number(remote.net_operating_profit_fully_costed_basis_paise)],
    ["Supplier payments (cash, not expense)", Number(cash.supplier_payments_paise ?? 0)],
    ["Inventory known value", Number(bal.inventory_known_value_paise ?? 0)],
    ["Supplier liabilities", Number(bal.supplier_liabilities_paise ?? 0)],
  ] : demo ? [
    ["Net revenue (ex-tax)", demo.netRevenuePaise],
    ["Known COGS", demo.knownCogsPaise],
    ["Fully-costed gross profit", demo.grossProfitFullyCostedPaise],
    ["Wastage (known)", demo.wastageKnownCostPaise],
    ["Operating expenses", demo.operatingExpensesPaise],
    ["Net operating profit (fully-costed basis)", demo.netOperatingProfitFullyCostedBasisPaise],
    ["Supplier payments (cash, not expense)", demo.cashFlow.supplierPaymentsPaise],
    ["Inventory known value", demo.balanceSheetItems.inventoryKnownValuePaise],
    ["Supplier liabilities", demo.balanceSheetItems.supplierLiabilitiesPaise],
  ] : [];
  return (
    <Card>
      <h2 className="section-head mb-2 font-semibold">Management P&amp;L ({month})</h2>
      <p className="mb-3 text-xs text-slate-500">Owner only (Directive 014C; profitability and supplier ageing remain manager+ in POS). Supplier payments settle
        liabilities (cash flow, not expense); owner flows are not revenue/opex. Incomplete
        cost coverage propagates — fully-costed profit only. Not statutory/GST.</p>
      {SUPABASE_MODE && !remote
        ? <p className="text-sm text-slate-500">Loading P&amp;L… (requires Stage C migration)</p>
        : <><ul className="text-sm">{rows.map(([label, v]) => (
            <li key={label} className="ledger-row flex justify-between gap-3 border-t border-slate-100 px-1 py-1.5 dark:border-slate-800">
              <span>{label}</span><span className={`font-semibold tabular-nums ${v === null ? "muted italic" : ""}`} title={v === null ? "Not available — incomplete cost data, never shown as ₹0" : undefined}>{v === null ? "N/A" : formatINR(v)}</span></li>))}</ul>
          <p className="mt-2 text-xs text-amber-600">{SUPABASE_MODE
            ? String(remote?.net_operating_profit_basis ?? "")
            : demo?.netOperatingProfitBasis ?? ""}</p></>}
    </Card>);
}

function WorkspaceSummary({ state, ws, month, title, note, hideFlows, tone }: {
  state: OneAppState; ws: string; month: string; title: string; note: string; hideFlows?: boolean; tone: string;
}) {
  const flows = monthlyFlows(state.ledger, ws, month);
  const accounts = state.ledger.accounts.filter((a) => a.workspaceId === ws);
  // Decision 04: staff (admin/manager/cashier) never see owner-draw rows.
  // Directive 014C: cashiers do not see recent business activity at all;
  // manager/admin see descriptions/dates without amounts or balances.
  const recent = state.role === "cashier" ? [] : state.ledger.transactions
    .filter((t) => t.workspaceId === ws)
    .filter((t) => !hideFlows || !t.type.startsWith("owner_"))
    .sort((a, b) => b.occurredOn.localeCompare(a.occurredOn)).slice(0, 8);
  const isPersonal = tone === "#0B7A55";
  return (
    <div className="space-y-4">
      <p className="flex flex-wrap items-center gap-2 text-xs font-bold uppercase tracking-widest" style={{ color: tone }}>
        <span aria-hidden="true" className="inline-block h-3 w-3 rounded-[2px]" style={{ background: tone }} />
        {isPersonal ? "Personal · emerald workspace" : "Business · amber workspace"}
        <span className="muted font-medium normal-case tracking-normal">{isPersonal ? "Owner-only in One" : "Café operations workspace"}</span>
      </p>
      {!hideFlows && canViewBusinessBalances(state.role) ? (
      <section className="hero-panel p-4 sm:p-6" aria-label={`${title} summary`}>
        <div className="relative z-10">
          <p className="text-[11px] font-bold uppercase tracking-[.14em]" style={{ color: isPersonal ? "#6EE7B7" : "#FCD34D" }}>{isPersonal ? "Personal net position" : "Business net position"}</p>
          <p className="font-display mt-1 text-4xl font-semibold leading-none tabular-nums sm:text-5xl">{formatINR(netWorth(state.ledger, ws))}</p>
          <p className="mt-2 text-xs text-slate-400">Assets minus liabilities in this workspace only — never merged into the other side · {month} flows below (Asia/Kolkata)</p>
        </div>
      </section>) : (
      <p className="panel px-3 py-2 text-sm" role="note"><strong>Restricted presentation.</strong> <span className="muted">Balances, flows and owner movements for this workspace are owner-only; nothing here is estimated or partially shown.</span></p>)}
      {/* 023: hero already shows net position; KPI row must not repeat it.
          Cash (assets) stays — it differs from net when liabilities exist. */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        {!hideFlows && canViewBusinessBalances(state.role) && <Stat label="Cash (assets)" value={formatINR(totalBalance(state.ledger, ws))} sub="Assets only — net incl. liabilities is in the hero above" />}
        {!hideFlows && <Stat label={`External in ${month}`} value={formatINR(flows.incomePaise)} tone="pos" />}
        {!hideFlows && <Stat label={`External out ${month}`} value={formatINR(flows.expensePaise)} tone="neg" />}
      </div>
      <Card className="!border-t-[3px]" >
        <h2 className="mb-2 font-semibold" style={{ borderLeft: `3px solid ${tone}`, paddingLeft: 8 }}>{title} — accounts</h2>
        <ul className="text-sm">{accounts.map((a) => (
          <li key={a.id} className="ledger-row flex justify-between gap-3 px-1 py-1.5"><span>{a.name} ({a.type})</span>
            {!hideFlows && canViewBusinessBalances(state.role)
              ? <span className="font-display text-lg font-semibold tabular-nums">{formatINR(accountBalance(state.ledger, a.id))}</span>
              : <span className="text-xs text-slate-500">balance owner-only</span>}</li>))}</ul>
        <p className="mt-2 text-xs text-slate-500">{note}</p>
      </Card>
      <Card>
        <h2 className="section-head mb-2 font-semibold">Recent activity</h2>
        {recent.length === 0 ? <EmptyState title={state.role === "cashier" ? "Recent activity is a manager/owner surface" : "No transactions yet"} /> : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {recent.map((t) => (
              <li key={t.id} className="ledger-row flex justify-between gap-3 px-1 py-2 text-sm">
                <span><span className="mr-2"><StatusStamp status={t.type} /></span>{t.description}
                  <span className="block text-xs text-slate-500">{t.occurredOn}</span></span>
                {!hideFlows && <span className="text-right font-semibold tabular-nums">{state.ledger.entries.filter((e) => e.transactionId === t.id).map((e) => formatINR(e.amountPaise, { sign: true })).join(" · ")}</span>}
              </li>))}
          </ul>)}
      </Card>
    </div>
  );
}

function Transfers({ state, bizWs, perWs, user, apply, run, metadataWarnings = [], onRetryMetadata }: {
  state: OneAppState; bizWs: string; perWs: string; user: { id: string };
  apply: (s: OneAppState) => void; run: (fn: () => Promise<void> | void, ok?: string) => Promise<void>;
  metadataWarnings?: OptionalMetadataStatus[]; onRetryMetadata?: () => void;
}) {
  const [kind, setKind] = useState<"draw" | "contribution">("draw");
  const [amount, setAmount] = useState(""); const [date, setDate] = useState(todayIST());
  const [bizAcc, setBizAcc] = useState(""); const [perAcc, setPerAcc] = useState("");
  const allActiveBiz = state.ledger.accounts.filter((a) => a.workspaceId === bizWs && !a.archivedAt);
  const allActivePer = state.ledger.accounts.filter((a) => a.workspaceId === perWs && !a.archivedAt);
  // FI-87: filter strictly to eligible active liquid assets BEFORE picking any default.
  const bizAccounts = allActiveBiz.filter((a) => isEligibleOwnerTransferAccount(state.ledger, bizWs, a));
  const perAccounts = allActivePer.filter((a) => isEligibleOwnerTransferAccount(state.ledger, perWs, a));
  const excludedBizCount = allActiveBiz.length - bizAccounts.length;
  const excludedPerCount = allActivePer.length - perAccounts.length;
  const effectiveBizAcc = bizAccounts.some((a) => a.id === bizAcc) ? bizAcc : (bizAccounts[0]?.id ?? "");
  const effectivePerAcc = perAccounts.some((a) => a.id === perAcc) ? perAcc : (perAccounts[0]?.id ?? "");
  const missingEligible = bizAccounts.length === 0 || perAccounts.length === 0;
  const hasMetadataWarning = metadataWarnings.length > 0;
  const formKey = useFormIdempotencyKey("owner-transfer",
    JSON.stringify([kind, amount, date, effectiveBizAcc, effectivePerAcc]));
  const promptKey = usePromptIdempotencyKeys();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      if (!effectiveBizAcc || !effectivePerAcc) {
        throw new Error("Both workspaces need an eligible active cash, bank, wallet, or savings account");
      }
      const amountPaise = parseRupees(amount); const key = formKey;
      if (SUPABASE_MODE) await db.rpcOwnerTransfer({ kind, businessWorkspaceId: bizWs, personalWorkspaceId: perWs, businessAccountId: effectiveBizAcc, personalAccountId: effectivePerAcc, amountPaise, occurredOn: date, idempotencyKey: key });
      else {
        const r = postOwnerTransfer(state.ledger, state.groups, {
          kind, businessWorkspaceId: bizWs, personalWorkspaceId: perWs,
          businessAccountId: effectiveBizAcc, personalAccountId: effectivePerAcc, amountPaise,
          occurredOn: date, actorId: user.id, idempotencyKey: key,
          actorRole: state.role,
        });
        apply({ ...state, ledger: r.ledger, groups: r.groups });
      }
      setAmount("");
    }, kind === "draw" ? "Owner draw recorded (drawings — not expense/income)." : "Owner contribution recorded (capital introduced — not revenue/expense).");
  };
  const reverse = (group: OwnerTransferGroup) => {
    const reason = window.prompt("Reversal reason (required; originals are preserved):");
    if (!reason) return;
    void run(async () => {
      if (SUPABASE_MODE) { await db.rpcReverseOwnerTransfer(group.id, reason, promptKey("rev", `owner-rev:${group.id}`, reason)); return; }
      const r = reverseOwnerTransfer(state.ledger, state.groups, {
        groupId: group.id, occurredOn: todayIST(), reason, actorId: user.id,
        actorRole: state.role,
        idempotencyKey: promptKey("rev", `owner-rev:${group.id}`, reason),
      });
      apply({ ...state, ledger: r.ledger, groups: r.groups });
    }, "Owner transfer reversed.");
  };
  return (
    <div className="max-w-5xl space-y-4">
      {hasMetadataWarning && (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1 [&>p]:mb-0">
            <NoticeBanner kind={metadataWarnings.some((w) => w.status === "network_error" || w.status === "permission_denied") ? "error" : "notice"}>
              {metadataWarnings.map((w) => {
                const reason = w.status === "missing_schema"
                  ? "unavailable on this schema version"
                  : w.status === "permission_denied"
                    ? "could not be loaded (permission denied)"
                    : w.status === "network_error"
                      ? "could not be loaded due to a network or server error"
                      : "could not be loaded";
                return `Personal financial_obligations metadata ${reason}. Unlinked loan accounts are temporarily excluded from owner transfers until classification recovers.`;
              }).join(" ")}
            </NoticeBanner>
          </div>
          {onRetryMetadata && (
            <button type="button" className="btn-ghost !min-h-[44px] shrink-0" onClick={onRetryMetadata}>
              Retry metadata
            </button>
          )}
        </div>
      )}
      <Card>
        <h2 className="section-head mb-3 font-semibold">New owner transfer (owner only, atomic both sides)</h2>
        <p className="mb-3 flex flex-wrap items-center gap-2 rounded-[4px] border px-3 py-2 text-sm" style={{ borderColor: kind === "draw" ? "#9A5B13" : "#0B7A55" }} role="note">
          <strong>{kind === "draw" ? "Owner draw — drawings" : "Owner contribution — capital introduced"}</strong>
          <span aria-hidden="true">{kind === "draw" ? "Business → Personal" : "Personal → Business"}</span>
          <span className="muted text-xs">Not external income, revenue or expense; eliminated in consolidation.</span>
        </p>
        <p className="obs-transfer-route mb-3 text-sm">
          <span className="obs-route-acc" style={{ borderTop: `3px solid ${kind === "draw" ? "#9A5B13" : "#0B7A55"}` }}>{kind === "draw" ? (bizAccounts.find((a) => a.id === effectiveBizAcc)?.name ?? "No eligible business account") : (perAccounts.find((a) => a.id === effectivePerAcc)?.name ?? "No eligible personal account")}</span>
          <span aria-hidden="true" className="font-display text-lg">→</span>
          <span className="obs-route-acc" style={{ borderTop: `3px solid ${kind === "draw" ? "#0B7A55" : "#9A5B13"}` }}>{kind === "draw" ? (perAccounts.find((a) => a.id === effectivePerAcc)?.name ?? "No eligible personal account") : (bizAccounts.find((a) => a.id === effectiveBizAcc)?.name ?? "No eligible business account")}</span>
          <span className="muted text-xs">Source and destination post together, or not at all.</span>
        </p>
        {missingEligible && (
          <div className="mb-3" role="note">
            <EmptyState
              title="No eligible liquid account available"
              hint={`${bizAccounts.length === 0 && perAccounts.length === 0 ? "Your business and personal workspaces have" : bizAccounts.length === 0 ? "Your business workspace has" : "Your personal workspace has"} no active cash, bank, wallet, or savings account eligible for owner transfers. Receivable, loan, credit card, managed debt, Financial Intelligence counterparty, and unresolved accounts are excluded.`}
            />
          </div>
        )}
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div><label htmlFor="ok">Kind</label>
            <select id="ok" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
              <option value="draw">Business → Personal (owner draw)</option>
              <option value="contribution">Personal → Business (contribution)</option>
            </select></div>
          <div><label htmlFor="oa">Amount (₹)</label><input id="oa" required inputMode="decimal" className="font-display !text-xl font-semibold" placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={missingEligible} /></div>
          <div><label htmlFor="od">Date</label><input id="od" type="date" required value={date} onChange={(e) => setDate(e.target.value)} disabled={missingEligible} /></div>
          <div><label htmlFor="ob">Business account</label>
            <select id="ob" value={bizAccounts.some((a) => a.id === bizAcc) ? bizAcc : ""} onChange={(e) => setBizAcc(e.target.value)} disabled={bizAccounts.length === 0}>
              {bizAccounts.length === 0
                ? <option value="">No eligible business account</option>
                : <>
                    <option value="">Default: {bizAccounts[0].name}</option>
                    {bizAccounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({formatINR(accountBalance(state.ledger, a.id))})</option>)}
                  </>}
            </select></div>
          <div><label htmlFor="op">Personal account</label>
            <select id="op" value={perAccounts.some((a) => a.id === perAcc) ? perAcc : ""} onChange={(e) => setPerAcc(e.target.value)} disabled={perAccounts.length === 0}>
              {perAccounts.length === 0
                ? <option value="">No eligible personal account</option>
                : <>
                    <option value="">Default: {perAccounts[0].name}</option>
                    {perAccounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({formatINR(accountBalance(state.ledger, a.id))})</option>)}
                  </>}
            </select></div>
          <div className="flex items-end"><button className="btn w-full justify-center" disabled={missingEligible}>Post {kind}</button></div>
        </form>
        {(excludedBizCount > 0 || excludedPerCount > 0) && (
          <p className="mt-2 rounded-[4px] border border-slate-200 px-3 py-1.5 text-xs text-slate-600 dark:border-slate-700 dark:text-slate-300" role="note">
            Restricted accounts excluded from transfer selection ({excludedBizCount} business, {excludedPerCount} personal): only active cash, bank, wallet, and savings accounts are eligible. Receivables, loans, credit cards, managed debts, Financial Intelligence counterparties, and unresolved accounts cannot be selected.
          </p>
        )}
        <p className="mt-2 text-xs text-slate-500">Recorded movement only — this does not move bank funds. Both sides post together or not at all; duplicate submissions post once.</p>
      </Card>
      <Card>
        <h2 className="section-head mb-2 font-semibold">Transfer history</h2>
        {state.groups.length === 0 ? <EmptyState title="No owner transfers yet" /> : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {[...state.groups].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((g) => (
              <li key={g.id} className="ledger-row flex flex-wrap items-center justify-between gap-2 px-1 py-2 text-sm">
                <span><span className="mr-2"><StatusStamp status={g.kind === "draw" ? "draw · drawings" : "contribution · capital introduced"} /></span>
                  {g.kind === "draw" ? "Business → Personal" : "Personal → Business"} · {g.occurredOn}
                  <span className="block text-xs text-slate-500">{g.status}{g.reversalOfGroupId ? " · reversal of earlier group" : ""}</span></span>
                <span className="flex items-center gap-2"><span className="font-display text-lg font-semibold tabular-nums">{formatINR(g.amountPaise)}</span>
                  {g.status === "posted" && !g.reversalOfGroupId && <button className="btn-ghost" onClick={() => reverse(g)}>Reverse</button>}</span>
              </li>))}
          </ul>)}
      </Card>
    </div>
  );
}

function History({ state, bizWs, perWs }: { state: OneAppState; bizWs: string; perWs: string }) {
  const [wsFilter, setWsFilter] = useState("all"); const [search, setSearch] = useState("");
  const list = state.ledger.transactions
    .filter((t) => wsFilter === "all" || t.workspaceId === wsFilter)
    .filter((t) => !search || t.description.toLowerCase().includes(search.toLowerCase()))
    .sort((a, b) => b.occurredOn.localeCompare(a.occurredOn) || b.createdAt.localeCompare(a.createdAt));
  const accName = (id: string) => state.ledger.accounts.find((a) => a.id === id)?.name ?? "Account";
  const exportCsv = () => {
    if (state.role !== "owner" || !canExportCsv(state.role)) return;
    // One row per ledger entry: summing entries per transaction would
    // export internal transfers / loan proceeds as 0 and an EMI payment
    // as interest-only, hiding the actual account movements.
    const rows: (string | number)[][] = [["date", "workspace", "type", "description", "account", "amount_paise", "amount_rupees", "status"]];
    for (const t of list) {
      for (const e of state.ledger.entries.filter((x) => x.transactionId === t.id)) {
        rows.push([t.occurredOn, t.workspaceId === bizWs ? "business" : "personal", t.type, t.description,
          accName(e.accountId), e.amountPaise, (e.amountPaise / 100).toFixed(2), t.status]);
      }
    }
    download("orbis-one-history.csv", toCsv(rows), "text/csv");
  };
  return (
    <Card>
      <h2 className="section-head mb-3 font-semibold">Unified ledger — both workspaces</h2>
      <div className="mb-3 grid gap-3 sm:grid-cols-3">
        <div><label htmlFor="hw">Workspace</label>
          <select id="hw" value={wsFilter} onChange={(e) => setWsFilter(e.target.value)}>
            <option value="all">Both</option><option value={bizWs}>Business</option><option value={perWs}>Personal</option>
          </select></div>
        <div><label htmlFor="hs">Search</label><input id="hs" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        <div className="flex items-end"><button className="btn w-full justify-center" onClick={exportCsv}>Export CSV</button></div>
      </div>
      <p className="panel obs-one-status mb-3 px-3 py-2 text-xs sm:text-sm" role="note">
        <span><strong className="tabular-nums">{list.length}</strong> matching entries shown (max 100)</span>
        <span><strong className="tabular-nums">{list.filter((t) => t.type.startsWith("owner_")).length}</strong> owner-transfer rows · eliminated in consolidation</span>
        <span className="muted">Amber edge = business side · emerald edge = personal side · signed amounts per account.</span>
      </p>
      {list.length === 0 ? <EmptyState title="No transactions match" /> : (
        <ul className="divide-y divide-slate-100 dark:divide-slate-800">
          {list.slice(0, 100).map((t) => {
            const isBiz = t.workspaceId === bizWs;
            const isOwnerFlow = t.type.startsWith("owner_");
            const typeLabel = t.type.replaceAll("_", " ");
            return (
            <li key={t.id} className="ledger-row flex justify-between gap-3 px-1 py-2 text-sm" style={{ borderLeft: `3px solid ${isBiz ? "#9A5B13" : "#0B7A55"}` }}>
              <span className="min-w-0 pl-2"><span className={`chip mr-2 ${isBiz ? "bg-amber-100 text-amber-900" : "bg-emerald-100 text-emerald-900"}`}>
                {isBiz ? "◆ Business" : "● Personal"}</span>
                <span className="mr-2"><StatusStamp status={typeLabel} /></span>{t.description}
                {isOwnerFlow && <span className="ml-2 text-[11px] font-bold uppercase tracking-wider" style={{ color: "var(--accent)" }}>owner transfer · eliminated</span>}
                <span className="block text-xs text-slate-500">{t.occurredOn}{t.status === "reversed" ? " · reversed" : ""}</span></span>
              <span className="min-w-0 max-w-[55%] break-words text-right font-semibold tabular-nums">{state.ledger.entries.filter((e) => e.transactionId === t.id)
                .map((e) => <span key={e.id} className="block" style={{ color: e.amountPaise < 0 ? "var(--neg)" : "var(--pos)" }}>{accName(e.accountId)} {formatINR(e.amountPaise, { sign: true })}</span>)}</span>
            </li>); })}
        </ul>)}
      <p className="mt-2 text-xs text-slate-500">Owner-only export of the workspaces you may access. Staff have no CSV export in Orbis One.</p>
    </Card>
  );
}

function Reconcile({ state, bizWs, perWs, month }: { state: OneAppState; bizWs: string; perWs: string; month: string }) {
  void month;
  // All-time identity per workspace (see reconciliationSummary): monthly
  // flows against an all-time closing balance cannot reconcile.
  const biz = reconciliationSummary(state.ledger, bizWs);
  const per = reconciliationSummary(state.ledger, perWs);
  const orphanGroups = state.groups.filter((g) => g.status === "posted"
    && state.ledger.transactions.filter((t) => t.transferGroupId === g.id).length !== 2);
  const rows = [
    { label: "Business", r: biz }, { label: "Personal", r: per },
  ];
  const consolidatedOwnerNet = biz.ownerNetPaise + per.ownerNetPaise;
  return (
    <div className="space-y-4">
      <p className="panel obs-one-status px-3 py-2 text-sm" role="note">
        <span className="font-bold uppercase tracking-wider" style={{ color: "var(--accent)" }}>Identity check</span>
        <span>{biz.balanced && per.balanced && consolidatedOwnerNet === 0 ? "✓ Balanced — owner transfers cancel consolidated" : "⚠ Discrepancy present — investigate, never auto-fixed"}</span>
      </p>
      <Card>
        <h2 className="section-head mb-2 font-semibold">Reconciliation (all-time)</h2>
        <p className="mb-3 text-sm text-slate-500">Identity per workspace: opening + external receipts − external outflows ± owner transfers − unlinked-debt outstanding = closing net position. Consolidated, the owner-transfer term cancels to zero — that cancellation is the elimination check.</p>
        <p className="muted mb-1 text-xs sm:hidden">Scroll sideways — all columns preserved; workspace column stays pinned.</p><div className="recon-scroll table-scroll overflow-x-auto" tabIndex={0} role="region" aria-label="Reconciliation table, scrollable"><table className="recon-table w-full text-sm">
          <thead><tr className="text-left text-slate-500"><th className="py-1">Workspace</th><th>Opening</th><th>External in</th><th>External out</th><th>Owner transfers net</th><th>Unlinked debt</th><th>Closing net position</th><th>Balanced</th></tr></thead>
          <tbody>{rows.map(({ label, r }) => (
            <tr key={label} className="border-t border-slate-100 dark:border-slate-800">
              <td className="py-1 font-medium"><span aria-hidden="true" className="mr-1.5 inline-block h-2.5 w-2.5 rounded-[2px]" style={{ background: label === "Business" ? "#9A5B13" : "#0B7A55" }} />{label}</td><td>{formatINR(r.openingPaise)}</td>
              <td>{formatINR(r.externalInPaise)}</td><td>{formatINR(r.externalOutPaise)}</td>
              <td>{formatINR(r.ownerNetPaise, { sign: true })}</td><td>{formatINR(r.unlinkedDebtPaise)}</td>
              <td className="font-semibold">{formatINR(r.closingNetWorthPaise)}</td>
              <td><StatusStamp status={r.balanced ? "✓ balanced" : "⚠ check"} /></td></tr>))}
            <tr className="border-t-2 border-slate-300 font-semibold dark:border-slate-700">
              <td className="py-1">Consolidated</td><td>{formatINR(biz.openingPaise + per.openingPaise)}</td>
              <td>{formatINR(biz.externalInPaise + per.externalInPaise)}</td>
              <td>{formatINR(biz.externalOutPaise + per.externalOutPaise)}</td>
              <td>{formatINR(consolidatedOwnerNet, { sign: true })}</td>
              <td>{formatINR(biz.unlinkedDebtPaise + per.unlinkedDebtPaise)}</td>
              <td>{formatINR(biz.closingNetWorthPaise + per.closingNetWorthPaise)}</td>
              <td><StatusStamp status={biz.balanced && per.balanced ? "✓ balanced" : "⚠ check"} /></td></tr>
          </tbody></table></div>
        <p className="mt-2 text-sm">{consolidatedOwnerNet === 0
          ? "✓ Owner transfers eliminate in consolidation."
          : "⚠ Owner-transfer net is non-zero — check for a half-posted transfer."}</p>
        {(!biz.balanced || !per.balanced) && (
          <p className="mt-1 text-sm text-red-600">⚠ A workspace does not reconcile — investigate before relying on these totals; never auto-fixed.</p>)}
      </Card>
      <Card>
        <h2 className="section-head mb-2 font-semibold">Link integrity</h2>
        {orphanGroups.length === 0
          ? <p className="text-sm">✓ Every posted owner-transfer group has exactly two transaction headers.</p>
          : <p className="text-sm text-red-600">⚠ {orphanGroups.length} group(s) without exactly two headers — defect to investigate, never auto-fixed.</p>}
        <p className="mt-1 text-xs text-slate-500">In Supabase mode this check runs against RLS-scoped rows; the RPC guarantees atomicity, this view verifies it.</p>
      </Card>
    </div>
  );
}
