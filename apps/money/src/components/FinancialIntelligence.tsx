"use client";
import React, { useCallback, useEffect, useMemo, useState } from "react";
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

/* Migration-18 row shapes (connected mode). bigint paise columns may arrive
   as number or string from PostgREST, hence PaiseValue. */
type PaiseValue = number | string;
interface ContactRow { id: string; display_name: string; phone: string | null; archived_at: string | null }
interface ObligationRow {
  id: string; contact_id: string | null; direction: "payable" | "receivable";
  principal_paise: PaiseValue; outstanding_principal_paise: PaiseValue;
  interest_payable_paise: PaiseValue; fees_payable_paise: PaiseValue;
  due_on: string | null; classification: string;
  status: "active" | "settled" | "archived"; created_at: string;
}
interface SettlementRow {
  id: string; obligation_id: string; principal_paise: PaiseValue;
  interest_paise: PaiseValue; fee_paise: PaiseValue; occurred_on: string;
  reversal_of_id: string | null; idempotency_key: string; created_at: string;
}
interface ReserveRow {
  id: string; amount_paise: PaiseValue; released_paise: PaiseValue;
  purpose: string; status: "active" | "released"; obligation_id: string | null;
}
interface CommitmentRow { id: string; label: string; amount_paise: PaiseValue; due_on: string }
interface CoverageRow {
  commitment_id: string; status: "active" | "released";
  amount_paise: PaiseValue; source_reserve_id: string | null;
}
interface PromiseRow {
  id: string; obligation_id: string; amount_paise: PaiseValue;
  promised_on: string; note: string | null;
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
  const [remote, setRemote] = useState<FIState | null>(null);
  const [confirmReverse, setConfirmReverse] = useState<FISettlement | null>(null);
  const [promise, setPromise] = useState<Record<string,{amount:string;date:string}>>({});
  const [cover, setCover] = useState<Record<string,{reserveId:string;amount:string}>>({});
  const cashAccountId = state.accounts.find(a=>a.workspaceId===ws && a.kind==="asset" && !a.archivedAt)?.id ?? "";
  const view: FIState = useMemo(
    () => SUPABASE_MODE ? (remote ?? {contacts:[],obligations:[],settlements:[],reserves:[],commitments:[],promises:[]}) : fi,
    [remote, fi],
  );
  const rpc = async (name:string, args:Record<string,unknown>) => { const sb=supabaseBrowserClient(); if(!sb) throw new Error("Supabase not configured"); const {data,error}=await sb.rpc(name,args); if(error) throw new Error(error.message); return data; };
  const loadConnected = useCallback(async () => {
    const sb=supabaseBrowserClient(); if(!sb) throw new Error("Supabase not configured");
    const q=async<T,>(t:string):Promise<T[]>=>{const {data,error}=await sb.from(t).select("*").eq("workspace_id",ws); if(error) throw new Error(error.message); return (data??[]) as T[];};
    const [contacts,obs,sets,reserves,commits,covs,proms]=await Promise.all([q<ContactRow>("personal_contacts"),q<ObligationRow>("financial_obligations"),q<SettlementRow>("settlement_events"),q<ReserveRow>("reserve_allocations"),q<CommitmentRow>("financial_commitments"),q<CoverageRow>("coverage_allocations"),q<PromiseRow>("payment_promises")]);
    setRemote({
      contacts:contacts.map((c)=>({id:c.id,name:c.display_name,phone:c.phone??undefined,archived:!!c.archived_at})),
      obligations:obs.map((o)=>({id:o.id,contactId:o.contact_id??"",direction:o.direction,principalPaise:Number(o.principal_paise),outstandingPaise:Number(o.outstanding_principal_paise),interestPaise:Number(o.interest_payable_paise)+Number(o.fees_payable_paise),dueOn:o.due_on??undefined,classification:o.classification,status:o.status==="settled"?"settled":"active",createdOn:String(o.created_at).slice(0,10)})),
      settlements:sets.map((x)=>({id:x.id,obligationId:x.obligation_id,principalPaise:Number(x.principal_paise),interestPaise:Number(x.interest_paise)+Number(x.fee_paise),occurredOn:x.occurred_on??String(x.created_at).slice(0,10),reversed:!!x.reversal_of_id,idempotencyKey:x.idempotency_key??x.id})),
      reserves:reserves.map((x)=>({id:x.id,amountPaise:Number(x.amount_paise)-Number(x.released_paise),purpose:x.purpose,status:x.status,obligationId:x.obligation_id??undefined})),
      commitments:commits.map((c)=>{const cov=covs.filter((v)=>v.commitment_id===c.id&&v.status==="active");return{id:c.id,label:c.label,amountPaise:Number(c.amount_paise),dueOn:c.due_on,coveredPaise:cov.reduce((a,v)=>a+Number(v.amount_paise),0),coveredByReserveId:cov[0]?.source_reserve_id??undefined};}),
      promises:proms.map((x)=>({id:x.id,obligationId:x.obligation_id,amountPaise:Number(x.amount_paise),promisedOn:x.promised_on,note:x.note??undefined})),
    });
  }, [ws]);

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
        if(error){setConnected(`Restricted: ${error.message}`); setRemote(null);} else { await loadConnected(); if(live) setConnected("Connected — owner-only Financial Intelligence via migration 18 RPCs. Changes refresh from the server."); }
      } catch (e) { if (live) setConnected(`Unavailable: ${e instanceof Error ? e.message : "error"}`); }
    })();
    return () => { live = false; };
  }, [ws, loadConnected]);

  const result = useMemo(() => {
    try { return { r: computeDemoTrueBalance(state, ws, view), error: "" }; }
    catch (e) { return { r: null, error: e instanceof Error ? e.message : "Calculation unavailable" }; }
  }, [state, ws, view]);

  if (!hydrated) return <Card><p className="text-sm">Loading Financial Intelligence…</p></Card>;

  const toReturn = view.obligations.filter((o) => o.direction === "payable" && o.status === "active").reduce((s, o) => s + o.outstandingPaise + o.interestPaise, 0);
  const toReceive = view.obligations.filter((o) => o.direction === "receivable" && o.status === "active").reduce((s, o) => s + o.outstandingPaise + o.interestPaise, 0);
  const contactNameOf = (id: string) => view.contacts.find((c) => c.id === id)?.name ?? "Contact";
  const guard = (fn: () => void) => { setErr(""); setMsg(""); try { fn(); } catch (e) { setErr(e instanceof Error ? e.message : "Something went wrong"); } };

  const addContact = () => guard(() => {
    if (!contactName.trim()) throw new Error("Enter a contact name");
    if (SUPABASE_MODE) { void rpc("fi_create_contact",{p_workspace_id:ws,p_name:contactName.trim()}).then(loadConnected).then(()=>setMsg("Contact added.")).catch(e=>setErr(e.message)); setContactName(""); return; }
    setFi({ ...fi, contacts: [...view.contacts, { id: uid("fic"), name: contactName.trim() }] });
    setContactName(""); setMsg("Contact added (demo).");
  });
  const addObligation = () => guard(() => {
    const amount = parseRupees(form.amount); const interest = form.interest ? parseRupees(form.interest) : 0;
    if (!form.contactId) throw new Error("Choose a contact");
    if (amount <= 0) throw new Error("Amount must be positive");
    if (busy) return; setBusy(true);
    if (SUPABASE_MODE) { void rpc("fi_create_obligation",{p_workspace_id:ws,p_direction:form.direction,p_principal_paise:amount,p_contact_id:form.contactId,p_cash_account_id:cashAccountId,p_with_cash:true,p_occurred_on:todayIST(),p_idempotency_key:uid("fi"),p_classification:form.direction==="payable"?"personal_borrowing":"personal_lending",p_due_on:form.dueOn||null}).then(loadConnected).then(()=>setMsg("Obligation recorded via server RPC.")).catch(e=>setErr(e.message)).finally(()=>setBusy(false)); return; }
    const ob: FIObligation = { id: uid("fio"), contactId: form.contactId, direction: form.direction as "payable" | "receivable", principalPaise: amount, outstandingPaise: amount, interestPaise: interest, dueOn: form.dueOn || undefined, classification: "personal_borrowing", status: "active", createdOn: todayIST(), note: form.note || undefined };
    setFi({ ...fi, obligations: [...view.obligations, ob] });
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
    if (SUPABASE_MODE) { void rpc("fi_record_settlement",{p_workspace_id:ws,p_obligation_id:o.id,p_cash_account_id:cashAccountId,p_principal_paise:principal,p_interest_paise:interest,p_fee_paise:0,p_occurred_on:todayIST(),p_idempotency_key:uid("fis")}).then(loadConnected).then(()=>setMsg("Settlement recorded via server RPC.")).catch(e=>setErr(e.message)); return; }
    const key = `${o.id}:${principal}:${interest}:${todayIST()}`;
    if (view.settlements.some((x) => x.idempotencyKey === key && !x.reversed)) throw new Error("Duplicate submission blocked (same settlement already recorded)");
    const outstanding = o.outstandingPaise - principal;
    setFi({
      ...fi,
      obligations: fi.obligations.map((x) => x.id === o.id ? { ...x, outstandingPaise: outstanding, interestPaise: x.interestPaise - interest, status: outstanding === 0 && x.interestPaise - interest === 0 ? "settled" as const : "active" as const } : x),
      settlements: [...view.settlements, { id: uid("fis"), obligationId: o.id, principalPaise: principal, interestPaise: interest, occurredOn: todayIST(), idempotencyKey: key }],
    });
    setMsg(outstanding === 0 ? "Settled in full." : `Partial settlement recorded. Outstanding ${inr(outstanding)}.`);
  });
  const reverseSettlement = (s: FISettlement) => guard(() => {
    if (s.reversed) throw new Error("Already reversed");
    if (SUPABASE_MODE) { void rpc("fi_reverse_settlement",{p_workspace_id:ws,p_settlement_id:s.id,p_occurred_on:todayIST(),p_idempotency_key:uid("fir")}).then(loadConnected).then(()=>setMsg("Reversal recorded; original preserved.")).catch(e=>setErr(e.message)); setConfirmReverse(null); return; }
    setFi({
      ...fi,
      settlements: view.settlements.map((x) => x.id === s.id ? { ...x, reversed: true } : x),
      obligations: fi.obligations.map((o) => o.id === s.obligationId ? { ...o, outstandingPaise: o.outstandingPaise + s.principalPaise, interestPaise: o.interestPaise + s.interestPaise, status: "active" as const } : o),
    });
    setMsg("Settlement reversed — original record preserved."); setConfirmReverse(null);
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
              {view.contacts.filter((c) => c.name.toLowerCase().includes(search.toLowerCase())).map((c) => {
                const pay = view.obligations.filter((o) => o.contactId === c.id && o.direction === "payable" && o.status === "active").reduce((s, o) => s + o.outstandingPaise, 0);
                const rec = view.obligations.filter((o) => o.contactId === c.id && o.direction === "receivable" && o.status === "active").reduce((s, o) => s + o.outstandingPaise, 0);
                return <li key={c.id} className="flex flex-wrap justify-between gap-2 py-2.5 text-sm">
                  <span><strong>{c.name}</strong>{c.phone && <span className="block text-xs text-slate-500">{c.phone}</span>}</span>
                  <span className="text-right"><span className="block">To return {inr(pay)}</span><span className="block">To receive {inr(rec)}</span>
                  <span className="text-xs text-slate-500">Shown separately — never silently netted</span></span>
                </li>;
              })}
            </ul>
            {view.contacts.length === 0 && <EmptyState title="No contacts yet" hint="Add a person to record borrowing or lending." />}
          </Card>

          <Card>
            <h2 className="section-title mb-2">Record borrowing or lending</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-sm">Type<select aria-label="Obligation type" className={inputCls} value={form.direction} onChange={(e) => setForm({ ...form, direction: e.target.value })}>
                <option value="payable">Money borrowed (to return)</option><option value="receivable">Money lent (to receive)</option></select></label>
              <label className="text-sm">Contact<select aria-label="Contact" className={inputCls} value={form.contactId} onChange={(e) => setForm({ ...form, contactId: e.target.value })}>
                <option value="">Choose contact</option>{view.contacts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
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
            {view.obligations.length === 0 && <EmptyState title="No obligations" hint="Borrowing and lending will appear here." />}
            <ul className="space-y-4">
              {view.obligations.map((o) => {
                const overdue = o.dueOn && o.dueOn < todayIST() && o.status === "active";
                const history = view.settlements.filter((s) => s.obligationId === o.id);
                const promises = view.promises.filter((p) => p.obligationId === o.id);
                return <li key={o.id} className="border-b border-slate-100 pb-4 dark:border-slate-800">
                  <div className="flex flex-wrap justify-between gap-2 text-sm">
                    <span><strong>{o.direction === "payable" ? "To return" : "To receive"} · {contactNameOf(o.contactId)}</strong>
                      <span className="block text-xs text-slate-500">{o.createdOn}{o.dueOn ? ` · due ${o.dueOn}` : ""}{overdue ? " · OVERDUE" : ""} · {o.status}{o.note ? ` · ${o.note}` : ""}</span></span>
                    <span className="font-semibold">{inr(o.outstandingPaise)}{o.interestPaise > 0 ? ` + ${inr(o.interestPaise)} interest` : ""}</span>
                  </div>
                  {o.status==="active" && <div className="mt-2 flex flex-wrap gap-2"><input aria-label="Promise amount" placeholder="Promise ₹" className="!min-h-[44px]" value={promise[o.id]?.amount??""} onChange={e=>setPromise({...promise,[o.id]:{amount:e.target.value,date:promise[o.id]?.date??""}})} /><input aria-label="Promise date" type="date" className="!min-h-[44px]" value={promise[o.id]?.date??""} onChange={e=>setPromise({...promise,[o.id]:{amount:promise[o.id]?.amount??"",date:e.target.value}})} /><button className="btn-ghost !min-h-[44px]" onClick={()=>guard(()=>{const a=parseRupees(promise[o.id]?.amount??""); if(a<=0||!promise[o.id]?.date) throw new Error("Enter promise amount and date"); if(SUPABASE_MODE){void rpc("fi_record_promise",{p_workspace_id:ws,p_obligation_id:o.id,p_amount_paise:a,p_promised_on:promise[o.id].date}).then(loadConnected).catch(e=>setErr(e.message)); return;} setFi({...fi,promises:[...fi.promises,{id:uid("fip"),obligationId:o.id,amountPaise:a,promisedOn:promise[o.id].date}]}); setMsg("Promise recorded.");})}>Add promise</button></div>}
                  {promises.map((p) => <p key={p.id} className="mt-1 text-xs text-slate-500">Promise: {inr(p.amountPaise)} by {p.promisedOn}{p.note ? ` — ${p.note}` : ""}</p>)}
                  {o.status === "active" && <div className="mt-2 flex flex-wrap items-end gap-2">
                    <label className="text-xs">Principal (₹)<input aria-label={`Settlement principal for ${contactNameOf(o.contactId)}`} inputMode="decimal" className="!min-h-[44px]" value={settle[o.id]?.principal ?? ""} onChange={(e) => setSettle({ ...settle, [o.id]: { principal: e.target.value, interest: settle[o.id]?.interest ?? "" } })} /></label>
                    <label className="text-xs">Interest (₹)<input aria-label={`Settlement interest for ${contactNameOf(o.contactId)}`} inputMode="decimal" className="!min-h-[44px]" value={settle[o.id]?.interest ?? ""} onChange={(e) => setSettle({ ...settle, [o.id]: { principal: settle[o.id]?.principal ?? "", interest: e.target.value } })} /></label>
                    <button className="btn-ghost !min-h-[44px]" onClick={() => recordSettlement(o)}>{o.direction === "payable" ? "Record repayment" : "Record collection"}</button>
                  </div>}
                  {history.length > 0 && <ul className="mt-2 space-y-1 text-xs text-slate-500">
                    {history.map((s) => <li key={s.id} className="flex flex-wrap items-center gap-2">
                      <span>{s.occurredOn} · principal {inr(s.principalPaise)} · interest {inr(s.interestPaise)}{s.reversed ? " · REVERSED" : ""}</span>
                      {!s.reversed && <button className="btn-ghost !min-h-[44px] !px-2" onClick={() => setConfirmReverse(s)}>Reverse</button>}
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
              {view.reserves.map((x) => <li key={x.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm">
                <span><strong className="capitalize">{x.purpose} reserve</strong><span className="block text-xs text-slate-500">{x.status}</span></span>
                <span className="flex items-center gap-2"><strong>{inr(x.amountPaise)}</strong>
                {x.status === "active" && <button className="btn-ghost !min-h-[44px]" onClick={() => guard(() => { if(SUPABASE_MODE){void rpc("fi_release_reserve",{p_workspace_id:ws,p_reserve_id:x.id}).then(loadConnected).catch(e=>setErr(e.message)); return;} setFi({ ...fi, reserves: fi.reserves.map((y) => y.id === x.id ? { ...y, status: "released" as const } : y) }); setMsg("Reserve released."); })}>Release</button>}</span>
              </li>)}
            </ul>
            <div className="mt-3 flex flex-wrap gap-2">
              <input aria-label="Emergency reserve amount rupees" inputMode="decimal" className="!min-h-[44px] flex-1" value={reserveAmt} onChange={(e) => setReserveAmt(e.target.value)} placeholder="Emergency reserve amount (₹)" />
              <button className="btn !min-h-[44px]" onClick={() => guard(() => { const a = parseRupees(reserveAmt); if(SUPABASE_MODE){void rpc("fi_create_reserve",{p_workspace_id:ws,p_amount_paise:a,p_purpose:"emergency",p_obligation_id:null,p_restricted_account_id:null,p_restricted_overlap_paise:0,p_idempotency_key:uid("fir")}).then(loadConnected).then(()=>setMsg("Reserve protected.")).catch(e=>setErr(e.message)); setReserveAmt(""); return;} if (a <= 0) throw new Error("Amount must be positive"); setFi({ ...fi, reserves: [...view.reserves, { id: uid("fir"), amountPaise: a, purpose: "emergency", status: "active" }] }); setReserveAmt(""); setMsg("Emergency reserve protected."); })}>Add reserve</button>
            </div>
          </Card>
          <Card>
            <h2 className="section-title mb-2">Upcoming commitments</h2>
            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {view.commitments.map((c) => <li key={c.id} className="flex flex-wrap justify-between gap-2 py-2.5 text-sm">
                <span><strong>{c.label}</strong><span className="block text-xs text-slate-500">Due {c.dueOn} · covered {inr(c.coveredPaise)} · uncovered {inr(Math.max(0, c.amountPaise - c.coveredPaise))}</span></span>
                <strong>{inr(c.amountPaise)}</strong>
              </li>)}
            </ul>
            {view.commitments.map(c=><div key={"cov"+c.id} className="mt-2 flex flex-wrap gap-2"><select aria-label={`Cover ${c.label} from reserve`} className="!min-h-[44px]" value={cover[c.id]?.reserveId??""} onChange={e=>setCover({...cover,[c.id]:{reserveId:e.target.value,amount:cover[c.id]?.amount??""}})}><option value="">Cover from reserve…</option>{view.reserves.filter(x=>x.status==="active").map(x=><option key={x.id} value={x.id}>{x.purpose} {inr(x.amountPaise)}</option>)}</select><input aria-label="Coverage amount" placeholder="₹" className="!min-h-[44px]" value={cover[c.id]?.amount??""} onChange={e=>setCover({...cover,[c.id]:{reserveId:cover[c.id]?.reserveId??"",amount:e.target.value}})} /><button className="btn-ghost !min-h-[44px]" onClick={()=>guard(()=>{const a=parseRupees(cover[c.id]?.amount??""); const rid=cover[c.id]?.reserveId; if(!rid||a<=0) throw new Error("Choose reserve and amount"); if(a>c.amountPaise-c.coveredPaise) throw new Error("Coverage exceeds uncovered amount"); if(SUPABASE_MODE){void rpc("fi_allocate_coverage",{p_workspace_id:ws,p_commitment_id:c.id,p_source_obligation_id:null,p_source_reserve_id:rid,p_amount_paise:a}).then(loadConnected).catch(e=>setErr(e.message)); return;} setFi({...fi,commitments:fi.commitments.map(x=>x.id===c.id?{...x,coveredPaise:x.coveredPaise+a,coveredByReserveId:rid}:x)}); setMsg("Coverage allocated — no duplicate deduction.");})}>Allocate coverage</button></div>)}
            {view.commitments.length === 0 && <EmptyState title="No commitments" hint="Add an upcoming payment to protect it." />}
            <div className="mt-3 grid gap-2 sm:grid-cols-3">
              <input aria-label="Commitment label" className="!min-h-[44px]" value={commit.label} onChange={(e) => setCommit({ ...commit, label: e.target.value })} placeholder="Label" />
              <input aria-label="Commitment amount rupees" inputMode="decimal" className="!min-h-[44px]" value={commit.amount} onChange={(e) => setCommit({ ...commit, amount: e.target.value })} placeholder="Amount (₹)" />
              <input aria-label="Commitment due date" type="date" className="!min-h-[44px]" value={commit.dueOn} onChange={(e) => setCommit({ ...commit, dueOn: e.target.value })} />
            </div>
            <button className="btn mt-3 !min-h-[44px]" onClick={() => guard(() => { const a = parseRupees(commit.amount); if(SUPABASE_MODE){void rpc("fi_record_commitment",{p_workspace_id:ws,p_occurrence_key:uid("fic"),p_label:commit.label.trim(),p_amount_paise:a,p_due_on:commit.dueOn,p_obligation_id:null}).then(loadConnected).then(()=>setMsg("Commitment added.")).catch(e=>setErr(e.message)); return;} if (!commit.label.trim() || a <= 0 || !commit.dueOn) throw new Error("Enter label, positive amount and due date"); setFi({ ...fi, commitments: [...view.commitments, { id: uid("fic"), label: commit.label.trim(), amountPaise: a, dueOn: commit.dueOn, coveredPaise: 0 }] }); setCommit({ label: "", amount: "", dueOn: "" }); setMsg("Commitment added — uncovered part reduces Safe-to-Spend once."); })}>Add commitment</button>
          </Card>
        </>
      )}
      {confirmReverse && <div role="dialog" aria-modal="true" aria-label="Confirm reversal" className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"><Card><h2 className="section-title">Confirm reversal</h2><p className="mt-2 text-sm">Original {confirmReverse.occurredOn} · principal {inr(confirmReverse.principalPaise)} · interest {inr(confirmReverse.interestPaise)} · total {inr(confirmReverse.principalPaise+confirmReverse.interestPaise)}. Outstanding will increase by the principal. Original record is preserved.</p><div className="mt-4 flex gap-2"><button className="btn !min-h-[44px]" onClick={()=>reverseSettlement(confirmReverse)}>Confirm reversal</button><button className="btn-ghost !min-h-[44px]" onClick={()=>setConfirmReverse(null)}>Cancel</button></div></Card></div>}
    </div>
  );
}
