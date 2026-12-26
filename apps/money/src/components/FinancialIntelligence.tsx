"use client";
import React, { useEffect, useMemo, useState } from "react";
import { formatINR, parseRupees } from "@orbis/money";
import { accountBalance, calculateTrueBalance, todayIST, uid, type LedgerState, type TrueBalanceResult } from "@orbis/personal";
import { Card, Stat, EmptyState, NoticeBanner } from "@orbis/ui";
import { supabaseBrowserClient } from "@orbis/db";
import { SUPABASE_MODE, useLocalState } from "@/lib/shell";

/* Directive 028E.1 — Money Financial Intelligence.
   Demo: fictional local model, same definitions, engine = production
   calculateTrueBalance. Connected: migration-18 RPCs only, owner-only
   enforced server-side; snapshot via fi_truebalance_snapshot. */

export interface FIContact { id: string; name: string; phone?: string; archived?: boolean }
export interface FIObligation {
  id: string; contactId: string; direction: "payable" | "receivable";
  principalPaise: number; outstandingPaise: number; interestPaise: number;
  dueOn?: string; classification: string; status: "active" | "settled";
  createdOn: string; note?: string;
}
export interface FISettlement {
  id: string; obligationId: string; principalPaise: number; interestPaise: number;
  occurredOn: string; reversed?: boolean; idempotencyKey: string;
}
export interface FIReserve { id: string; amountPaise: number; purpose: string; status: "active" | "released"; obligationId?: string }
export interface FICommitment { id: string; label: string; amountPaise: number; dueOn: string; coveredPaise: number; coveredByReserveId?: string }
export interface FIPromise { id: string; obligationId: string; amountPaise: number; promisedOn: string; note?: string }
export interface FIState {
  contacts: FIContact[]; obligations: FIObligation[]; settlements: FISettlement[];
  reserves: FIReserve[]; commitments: FICommitment[]; promises: FIPromise[];
}

export function fiDemoSeed(): FIState {
  const today = todayIST();
  const plus = (d: number) => { const t = new Date(`${today}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + d); return t.toISOString().slice(0, 10); };
  return {
    contacts: [
      { id: "fic_asha", name: "Asha (demo)", phone: "98XXXXXX01" },
      { id: "fic_rohan", name: "Rohan (demo)", phone: "98XXXXXX02" },
    ],
    obligations: [
      { id: "fio_borrow", contactId: "fic_asha", direction: "payable", principalPaise: 3000000, outstandingPaise: 3000000, interestPaise: 0, dueOn: plus(20), classification: "personal_borrowing", status: "active", createdOn: today, note: "Fictional demo borrowing — protected in Safe-to-Spend" },
      { id: "fio_lend", contactId: "fic_rohan", direction: "receivable", principalPaise: 800000, outstandingPaise: 800000, interestPaise: 20000, dueOn: plus(10), classification: "personal_borrowing", status: "active", createdOn: today, note: "Fictional demo lending — never counted as spendable" },
    ],
    settlements: [],
    reserves: [{ id: "fir_emergency", amountPaise: 500000, purpose: "emergency", status: "active" }],
    commitments: [{ id: "fic_rent", label: "Rent (demo commitment)", amountPaise: 1500000, dueOn: plus(7), coveredPaise: 500000, coveredByReserveId: "fir_emergency" }],
    promises: [{ id: "fip_1", obligationId: "fio_borrow", amountPaise: 1000000, promisedOn: plus(14), note: "Demo promise" }],
  };
}

/** Pure demo calculation through the production engine. Exported for tests. */
export function computeDemoTrueBalance(ledger: LedgerState, ws: string, fi: FIState, asOf = todayIST()): TrueBalanceResult {
  const horizon = new Date(`${asOf}T00:00:00Z`); horizon.setUTCDate(horizon.getUTCDate() + 30);
  const accounts = ledger.accounts.filter((a) => a.workspaceId === ws && !a.archivedAt).map((a) => ({
    id: a.id, workspaceId: ws,
    kind: (a.type === "credit_card" ? "credit_card" : a.type === "loan" ? "loan" : a.type === "cash" ? "cash" : a.type === "wallet" ? "wallet" : "bank") as "cash" | "bank" | "wallet" | "credit_card" | "loan",
    grossPaise: accountBalance(ledger, a.id),
    eligible: a.kind === "asset" && a.type !== "credit_card",
  }));
  return calculateTrueBalance({
    workspaceId: ws, snapshotMode: "local_fixture", workspaceType: "personal",
    asOf, horizonEnd: horizon.toISOString().slice(0, 10), accounts,
    obligations: fi.obligations.filter((o) => o.direction === "payable" && o.status === "active").map((o) => ({
      id: o.id, workspaceId: ws, classification: "personal_borrowing" as const, protectionMode: "full" as const,
      outstandingPaise: o.outstandingPaise, interestPayablePaise: o.interestPaise,
    })),
    reserves: fi.reserves.map((r) => ({ id: r.id, workspaceId: ws, amountPaise: r.amountPaise, status: r.status, purpose: (r.purpose === "emergency" ? "emergency" : "other") as "emergency" | "other", obligationId: r.obligationId })),
    commitments: fi.commitments.map((c) => ({
      id: c.id, occurrenceId: c.id, workspaceId: ws, amountPaise: c.amountPaise, dueOn: c.dueOn,
      coveredByReserveId: c.coveredByReserveId, coveredPaise: c.coveredPaise || undefined,
    })),
    planning: { mode: "calendar_month" },
  });
}

const inr = (p: number) => formatINR(p);
const inputCls = "!min-h-[44px] w-full";

export function FinancialIntelligence({ state, ws, metrics }: {
  state: LedgerState; ws: string;
  metrics: { netWorthPaise: number; totalBalancePaise: number };
}) {
  const [fi, setFi, hydrated] = useLocalState<FIState>("orbis-money-fi-demo-v1", fiDemoSeed);
  const [tab, setTab] = useState<"overview" | "people" | "reserves">("overview");
  const [search, setSearch] = useState("");
  const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState<string>("");
  const [contactName, setContactName] = useState("");
  const [form, setForm] = useState({ direction: "payable", contactId: "", amount: "", interest: "", dueOn: "", note: "" });
  const [settle, setSettle] = useState<Record<string, { principal: string; interest: string }>>({});
  const [reserveAmt, setReserveAmt] = useState(""); const [commit, setCommit] = useState({ label: "", amount: "", dueOn: "" });

  // Connected mode: verify owner-only snapshot access; clear on ws change.
  useEffect(() => {
    setConnected("");
    if (!SUPABASE_MODE) return;
    let live = true;
    (async () => {
      try {
        const sb = supabaseBrowserClient(); if (!sb) throw new Error("Supabase not configured");
        const today = todayIST(); const h = new Date(`${today}T00:00:00Z`); h.setUTCDate(h.getUTCDate() + 30);
        const { error } = await sb.rpc("fi_truebalance_snapshot", { p_workspace_id: ws, p_as_of: today, p_horizon_end: h.toISOString().slice(0, 10) });
        if (!live) return;
        setConnected(error ? `Restricted: ${error.message}` : "Connected — owner-only Financial Intelligence snapshot verified via fi_truebalance_snapshot.");
      } catch (e) { if (live) setConnected(`Unavailable: ${e instanceof Error ? e.message : "error"}`); }
    })();
    return () => { live = false; };
  }, [ws]);

  const result = useMemo(() => {
    try { return { r: computeDemoTrueBalance(state, ws, fi), error: "" }; }
    catch (e) { return { r: null, error: e instanceof Error ? e.message : "Calculation unavailable" }; }
  }, [state, ws, fi]);

  if (!hydrated) return <Card><p className="text-sm">Loading Financial Intelligence…</p></Card>;

  const toReturn = fi.obligations.filter((o) => o.direction === "payable" && o.status === "active").reduce((s, o) => s + o.outstandingPaise + o.interestPaise, 0);
  const toReceive = fi.obligations.filter((o) => o.direction === "receivable" && o.status === "active").reduce((s, o) => s + o.outstandingPaise + o.interestPaise, 0);
  const contactNameOf = (id: string) => fi.contacts.find((c) => c.id === id)?.name ?? "Contact";
  const guard = (fn: () => void) => { setErr(""); setMsg(""); try { fn(); } catch (e) { setErr(e instanceof Error ? e.message : "Something went wrong"); } };

  const addContact = () => guard(() => {
    if (!contactName.trim()) throw new Error("Enter a contact name");
    setFi({ ...fi, contacts: [...fi.contacts, { id: uid("fic"), name: contactName.trim() }] });
    setContactName(""); setMsg("Contact added (demo).");
  });
  const addObligation = () => guard(() => {
    const amount = parseRupees(form.amount); const interest = form.interest ? parseRupees(form.interest) : 0;
    if (!form.contactId) throw new Error("Choose a contact");
    if (amount <= 0) throw new Error("Amount must be positive");
    if (busy) return; setBusy(true);
    const ob: FIObligation = { id: uid("fio"), contactId: form.contactId, direction: form.direction as "payable" | "receivable", principalPaise: amount, outstandingPaise: amount, interestPaise: interest, dueOn: form.dueOn || undefined, classification: "personal_borrowing", status: "active", createdOn: todayIST(), note: form.note || undefined };
    setFi({ ...fi, obligations: [...fi.obligations, ob] });
    setForm({ ...form, amount: "", interest: "", note: "" }); setBusy(false);
    setMsg(form.direction === "payable" ? "Borrowing recorded — principal is protected, never income." : "Lending recorded — receivable is not spendable, never an expense.");
  });
  const recordSettlement = (o: FIObligation) => guard(() => {
    const s = settle[o.id] ?? { principal: "", interest: "" };
    const principal = s.principal ? parseRupees(s.principal) : 0;
    const interest = s.interest ? parseRupees(s.interest) : 0;
    if (principal <= 0 && interest <= 0) throw new Error("Enter a settlement amount");
    if (principal > o.outstandingPaise) throw new Error("Principal exceeds outstanding — overpayment blocked");
    if (interest > o.interestPaise) throw new Error("Interest exceeds interest due");
    const key = `${o.id}:${principal}:${interest}:${todayIST()}`;
    if (fi.settlements.some((x) => x.idempotencyKey === key && !x.reversed)) throw new Error("Duplicate submission blocked (same settlement already recorded)");
    const outstanding = o.outstandingPaise - principal;
    setFi({
      ...fi,
      obligations: fi.obligations.map((x) => x.id === o.id ? { ...x, outstandingPaise: outstanding, interestPaise: x.interestPaise - interest, status: outstanding === 0 && x.interestPaise - interest === 0 ? "settled" as const : "active" as const } : x),
      settlements: [...fi.settlements, { id: uid("fis"), obligationId: o.id, principalPaise: principal, interestPaise: interest, occurredOn: todayIST(), idempotencyKey: key }],
    });
    setMsg(outstanding === 0 ? "Settled in full." : `Partial settlement recorded. Outstanding ${inr(outstanding)}.`);
  });
  const reverseSettlement = (s: FISettlement) => guard(() => {
    if (s.reversed) throw new Error("Already reversed");
    setFi({
      ...fi,
      settlements: fi.settlements.map((x) => x.id === s.id ? { ...x, reversed: true } : x),
      obligations: fi.obligations.map((o) => o.id === s.obligationId ? { ...o, outstandingPaise: o.outstandingPaise + s.principalPaise, interestPaise: o.interestPaise + s.interestPaise, status: "active" as const } : o),
    });
    setMsg("Settlement reversed — original record preserved.");
  });

  const r = result.r;
  return (
    <div className="space-y-4">
      {err && <NoticeBanner kind="error">{err}</NoticeBanner>}
      {msg && <NoticeBanner kind="notice">{msg}</NoticeBanner>}
      {SUPABASE_MODE && <NoticeBanner kind="notice">{connected || "Checking connected Financial Intelligence access…"}</NoticeBanner>}
      {!SUPABASE_MODE && <p className="text-xs text-slate-500">Demo mode — fictional Financial Intelligence data, stored only in this browser. Reset from Settings demo reset.</p>}

      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Financial Intelligence sections">
        {([["overview", "TrueBalance"], ["people", "People ledger"], ["reserves", "Reserves & commitments"]] as const).map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "btn !min-h-[44px]" : "btn-ghost !min-h-[44px]"} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>

      {tab === "overview" && (
        <>
          <section className="hero-panel p-4 sm:p-7" aria-label="Safe to spend">
            <p className="text-[11px] font-bold tracking-[.14em] text-emerald-300">SAFE-TO-SPEND · TRUEBALANCE</p>
            {r ? <>
              <p className="font-display mt-1 text-[40px] font-semibold leading-none sm:text-6xl">{inr(r.safeToSpendPaise)}</p>
              <p className="mt-3 text-sm text-slate-300">Eligible liquid {inr(r.eligibleLiquidityPaise)} − deductions {inr(r.totalDeductionsPaise)}
                {r.shortfallPaise > 0 && <strong className="text-red-300"> · Shortfall {inr(r.shortfallPaise)}</strong>}</p>
              <p className="mt-1 text-xs text-slate-400">Daily allowance {inr(r.dailyAllowancePaise)} over {r.remainingDays} remaining day(s) · Borrowed money protected · Receivables excluded · Nothing deducted twice</p>
            </> : <p className="mt-2 text-sm text-amber-200" role="alert">Unavailable — {result.error}. No optimistic figure is shown when information is incomplete.</p>}
          </section>
          <div className="obs-kpi-grid grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Net worth" value={inr(metrics.netWorthPaise)} />
            <Stat label="Total balance (assets)" value={inr(metrics.totalBalancePaise)} />
            <Stat label="Money to Return" value={inr(toReturn)} tone="neg" />
            <Stat label="Money to Receive" value={inr(toReceive)} tone="pos" />
          </div>
          {r && <Card>
            <h2 className="section-title mb-2">Calculation breakdown</h2>
            <dl className="grid gap-2 text-sm sm:grid-cols-2">
              <div className="flex justify-between"><dt>Eligible liquid balance</dt><dd className="font-semibold">{inr(r.eligibleLiquidityPaise)}</dd></div>
              <div className="flex justify-between"><dt>Protected borrowing / obligations</dt><dd className="font-semibold">−{inr(r.protectedObligationsPaise)}</dd></div>
              <div className="flex justify-between"><dt>Protected reserves</dt><dd className="font-semibold">−{inr(r.independentReservesPaise)}</dd></div>
              <div className="flex justify-between"><dt>Uncovered commitments</dt><dd className="font-semibold">−{inr(r.uncoveredCommitmentsPaise)}</dd></div>
              <div className="flex justify-between"><dt>Restricted overlap credited once</dt><dd className="font-semibold">{inr(r.restrictedOverlapCreditPaise)}</dd></div>
              <div className="flex justify-between"><dt>Safe-to-Spend</dt><dd className="font-semibold">{inr(r.safeToSpendPaise)}</dd></div>
            </dl>
            {r.warnings.length > 0 && <ul className="mt-3 list-disc pl-5 text-sm text-amber-700 dark:text-amber-300">{r.warnings.map((w, i) => <li key={i}>{w.message}</li>)}</ul>}
            <details className="mt-3"><summary className="min-h-[44px] cursor-pointer text-sm font-semibold">Why each amount is included or excluded</summary>
              <ul className="mt-2 space-y-1 text-sm">{r.breakdown.map((b, i) => <li key={i} className="flex justify-between gap-3"><span>{b.reason}</span><span>{inr(b.amountPaise)}</span></li>)}</ul>
            </details>
          </Card>}
        </>
      )}

      {tab === "people" && (
        <>
          <Card>
            <h2 className="section-title mb-2">People</h2>
            <label className="block text-sm">Search contacts<input aria-label="Search contacts" className={inputCls} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name" /></label>
            <div className="mt-3 flex flex-wrap gap-2">
              <input aria-label="New contact name" className="!min-h-[44px] flex-1" value={contactName} onChange={(e) => setContactName(e.target.value)} placeholder="New contact name" />
              <button className="btn !min-h-[44px]" onClick={addContact}>Add contact</button>
            </div>
            <ul className="mt-3 divide-y divide-slate-100 dark:divide-slate-800">
              {fi.contacts.filter((c) => c.name.toLowerCase().includes(search.toLowerCase())).map((c) => {
                const pay = fi.obligations.filter((o) => o.contactId === c.id && o.direction === "payable" && o.status === "active").reduce((s, o) => s + o.outstandingPaise, 0);
                const rec = fi.obligations.filter((o) => o.contactId === c.id && o.direction === "receivable" && o.status === "active").reduce((s, o) => s + o.outstandingPaise, 0);
                return <li key={c.id} className="flex flex-wrap justify-between gap-2 py-2.5 text-sm">
                  <span><strong>{c.name}</strong>{c.phone && <span className="block text-xs text-slate-500">{c.phone}</span>}</span>
                  <span className="text-right"><span className="block">To return {inr(pay)}</span><span className="block">To receive {inr(rec)}</span>
                  <span className="text-xs text-slate-500">Shown separately — never silently netted</span></span>
                </li>;
              })}
            </ul>
            {fi.contacts.length === 0 && <EmptyState title="No contacts yet" hint="Add a person to record borrowing or lending." />}
          </Card>

          <Card>
            <h2 className="section-title mb-2">Record borrowing or lending</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-sm">Type<select aria-label="Obligation type" className={inputCls} value={form.direction} onChange={(e) => setForm({ ...form, direction: e.target.value })}>
                <option value="payable">Money borrowed (to return)</option><option value="receivable">Money lent (to receive)</option></select></label>
              <label className="text-sm">Contact<select aria-label="Contact" className={inputCls} value={form.contactId} onChange={(e) => setForm({ ...form, contactId: e.target.value })}>
                <option value="">Choose contact</option>{fi.contacts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
              <label className="text-sm">Principal (₹)<input aria-label="Principal rupees" inputMode="decimal" className={inputCls} value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></label>
              <label className="text-sm">Interest due (₹, optional)<input aria-label="Interest rupees" inputMode="decimal" className={inputCls} value={form.interest} onChange={(e) => setForm({ ...form, interest: e.target.value })} /></label>
              <label className="text-sm">Due date<input aria-label="Due date" type="date" className={inputCls} value={form.dueOn} onChange={(e) => setForm({ ...form, dueOn: e.target.value })} /></label>
              <label className="text-sm">Note<input aria-label="Note" className={inputCls} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></label>
            </div>
            <p className="mt-2 text-xs text-slate-500">Confirmation: principal is never income or expense. Borrowing is protected in Safe-to-Spend; lending is excluded until collected.</p>
            <button className="btn mt-3 !min-h-[44px]" disabled={busy} onClick={addObligation}>Record obligation</button>
          </Card>

          <Card>
            <h2 className="section-title mb-2">Obligations, settlements & promises</h2>
            {fi.obligations.length === 0 && <EmptyState title="No obligations" hint="Borrowing and lending will appear here." />}
            <ul className="space-y-4">
              {fi.obligations.map((o) => {
                const overdue = o.dueOn && o.dueOn < todayIST() && o.status === "active";
                const history = fi.settlements.filter((s) => s.obligationId === o.id);
                const promises = fi.promises.filter((p) => p.obligationId === o.id);
                return <li key={o.id} className="border-b border-slate-100 pb-4 dark:border-slate-800">
                  <div className="flex flex-wrap justify-between gap-2 text-sm">
                    <span><strong>{o.direction === "payable" ? "To return" : "To receive"} · {contactNameOf(o.contactId)}</strong>
                      <span className="block text-xs text-slate-500">{o.createdOn}{o.dueOn ? ` · due ${o.dueOn}` : ""}{overdue ? " · OVERDUE" : ""} · {o.status}{o.note ? ` · ${o.note}` : ""}</span></span>
                    <span className="font-semibold">{inr(o.outstandingPaise)}{o.interestPaise > 0 ? ` + ${inr(o.interestPaise)} interest` : ""}</span>
                  </div>
                  {promises.map((p) => <p key={p.id} className="mt-1 text-xs text-slate-500">Promise: {inr(p.amountPaise)} by {p.promisedOn}{p.note ? ` — ${p.note}` : ""}</p>)}
                  {o.status === "active" && <div className="mt-2 flex flex-wrap items-end gap-2">
                    <label className="text-xs">Principal (₹)<input aria-label={`Settlement principal for ${contactNameOf(o.contactId)}`} inputMode="decimal" className="!min-h-[44px]" value={settle[o.id]?.principal ?? ""} onChange={(e) => setSettle({ ...settle, [o.id]: { principal: e.target.value, interest: settle[o.id]?.interest ?? "" } })} /></label>
                    <label className="text-xs">Interest (₹)<input aria-label={`Settlement interest for ${contactNameOf(o.contactId)}`} inputMode="decimal" className="!min-h-[44px]" value={settle[o.id]?.interest ?? ""} onChange={(e) => setSettle({ ...settle, [o.id]: { principal: settle[o.id]?.principal ?? "", interest: e.target.value } })} /></label>
                    <button className="btn-ghost !min-h-[44px]" onClick={() => recordSettlement(o)}>{o.direction === "payable" ? "Record repayment" : "Record collection"}</button>
                  </div>}
                  {history.length > 0 && <ul className="mt-2 space-y-1 text-xs text-slate-500">
                    {history.map((s) => <li key={s.id} className="flex flex-wrap items-center gap-2">
                      <span>{s.occurredOn} · principal {inr(s.principalPaise)} · interest {inr(s.interestPaise)}{s.reversed ? " · REVERSED" : ""}</span>
                      {!s.reversed && <button className="btn-ghost !min-h-[44px] !px-2" onClick={() => reverseSettlement(s)}>Reverse</button>}
                    </li>)}
                  </ul>}
                </li>;
              })}
            </ul>
          </Card>
        </>
      )}

      {tab === "reserves" && (
        <>
          <Card>
            <h2 className="section-title mb-2">Smart reserves</h2>
            <p className="text-sm text-slate-500">Reserving protects existing money — it never creates an artificial balance.</p>
            <ul className="mt-2 divide-y divide-slate-100 dark:divide-slate-800">
              {fi.reserves.map((x) => <li key={x.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm">
                <span><strong className="capitalize">{x.purpose} reserve</strong><span className="block text-xs text-slate-500">{x.status}</span></span>
                <span className="flex items-center gap-2"><strong>{inr(x.amountPaise)}</strong>
                {x.status === "active" && <button className="btn-ghost !min-h-[44px]" onClick={() => guard(() => { setFi({ ...fi, reserves: fi.reserves.map((y) => y.id === x.id ? { ...y, status: "released" as const } : y) }); setMsg("Reserve released."); })}>Release</button>}</span>
              </li>)}
            </ul>
            <div className="mt-3 flex flex-wrap gap-2">
              <input aria-label="Emergency reserve amount rupees" inputMode="decimal" className="!min-h-[44px] flex-1" value={reserveAmt} onChange={(e) => setReserveAmt(e.target.value)} placeholder="Emergency reserve amount (₹)" />
              <button className="btn !min-h-[44px]" onClick={() => guard(() => { const a = parseRupees(reserveAmt); if (a <= 0) throw new Error("Amount must be positive"); setFi({ ...fi, reserves: [...fi.reserves, { id: uid("fir"), amountPaise: a, purpose: "emergency", status: "active" }] }); setReserveAmt(""); setMsg("Emergency reserve protected."); })}>Add reserve</button>
            </div>
          </Card>
          <Card>
            <h2 className="section-title mb-2">Upcoming commitments</h2>
            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {fi.commitments.map((c) => <li key={c.id} className="flex flex-wrap justify-between gap-2 py-2.5 text-sm">
                <span><strong>{c.label}</strong><span className="block text-xs text-slate-500">Due {c.dueOn} · covered {inr(c.coveredPaise)} · uncovered {inr(Math.max(0, c.amountPaise - c.coveredPaise))}</span></span>
                <strong>{inr(c.amountPaise)}</strong>
              </li>)}
            </ul>
            {fi.commitments.length === 0 && <EmptyState title="No commitments" hint="Add an upcoming payment to protect it." />}
            <div className="mt-3 grid gap-2 sm:grid-cols-3">
              <input aria-label="Commitment label" className="!min-h-[44px]" value={commit.label} onChange={(e) => setCommit({ ...commit, label: e.target.value })} placeholder="Label" />
              <input aria-label="Commitment amount rupees" inputMode="decimal" className="!min-h-[44px]" value={commit.amount} onChange={(e) => setCommit({ ...commit, amount: e.target.value })} placeholder="Amount (₹)" />
              <input aria-label="Commitment due date" type="date" className="!min-h-[44px]" value={commit.dueOn} onChange={(e) => setCommit({ ...commit, dueOn: e.target.value })} />
            </div>
            <button className="btn mt-3 !min-h-[44px]" onClick={() => guard(() => { const a = parseRupees(commit.amount); if (!commit.label.trim() || a <= 0 || !commit.dueOn) throw new Error("Enter label, positive amount and due date"); setFi({ ...fi, commitments: [...fi.commitments, { id: uid("fic"), label: commit.label.trim(), amountPaise: a, dueOn: commit.dueOn, coveredPaise: 0 }] }); setCommit({ label: "", amount: "", dueOn: "" }); setMsg("Commitment added — uncovered part reduces Safe-to-Spend once."); })}>Add commitment</button>
          </Card>
        </>
      )}
    </div>
  );
}
