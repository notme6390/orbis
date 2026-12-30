"use client";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatINR, parseRupees } from "@orbis/money";
import { accountBalance, calculateTrueBalance, emptyFIState, fiAllocateCoverage, fiCreateCommitment, fiCreateObligation, fiCreatePromise, fiContactTotals, fiCreateReserve, fiObligationTotalPaise, fiOverviewTotals, FiSubmissionBlockedError, FiSubmissionGuard, fiExecuteGuardedSubmission, FiRefreshCoordinator, fiRecordSettlement, fiReleaseReserve, fiReverseSettlement, tryCalculateFromSnapshot, todayIST, uid, type FIState, type FIObligation, type FISettlement, type FiPendingSubmissionRef, type LedgerState, type TrueBalanceResult } from "@orbis/personal";
export type { FIContact, FICommitment, FIObligation, FIPromise, FIReserve, FISettlement, FIState } from "@orbis/personal";
import { Card, EmptyState, NoticeBanner } from "@orbis/ui";
import { supabaseBrowserClient } from "@orbis/db";
import { SUPABASE_MODE, useLocalState } from "@/lib/shell";

/* Directive 028E.5B (visual/usability corrections FI-14..FI-19, FI-20
   pending-submission recovery) on top of 028E.1 — Money Financial Intelligence.
   Demo: fictional local model, same definitions, engine = production
   calculateTrueBalance. Connected: migration-18 RPCs only, owner-only
   enforced server-side; snapshot via fi_truebalance_snapshot. */


/* FI-22: submission guards live at module level, one per workspace+user
   scope, so navigation/unmount/remount and workspace switches cannot drop
   confirmed-save protection. Only guard metadata (slot, idempotency key,
   payload HASH, saved flag) is persisted to localStorage — never amounts,
   names, payloads or tokens — so protection also survives reload and is
   shared across tabs of this browser. Server-side idempotency remains the
   authoritative duplicate defence where the RPC accepts a key. */
const fiGuardRegistry = new Map<string, FiSubmissionGuard>();
const FI_GUARD_STORAGE = "orbis-fi-submission-guard-v1";
const FI_GUARD_CHANNEL = "orbis-fi-submission-guard";
function fiGuardStorageKey(scope: string): string { return `${FI_GUARD_STORAGE}:${scope}`; }
function fiReadStoredGuard(scope: string): string | null {
  try { return window.localStorage.getItem(fiGuardStorageKey(scope)); } catch { return null; }
}
function fiGuardFor(scope: string): FiSubmissionGuard {
  let g = fiGuardRegistry.get(scope);
  if (!g) {
    g = FiSubmissionGuard.restore(scope, fiReadStoredGuard(scope));
    fiGuardRegistry.set(scope, g);
  }
  return g;
}
/* FI-23: revalidate against shared storage before every decision. A tab
   opened before another tab saved a submission merges that protection in
   instead of acting on its stale in-memory copy. */
function fiSyncGuard(g: FiSubmissionGuard): void { g.merge(fiReadStoredGuard(g.scope)); }
/* FI-23: merge-then-write — a stale tab can never overwrite (erase) a newer
   tab's protected record, because union merge happens before serializing.
   Other tabs are notified via BroadcastChannel; the storage event covers
   browsers/contexts where the channel is unavailable. Metadata only. */
function fiPersistGuard(g: FiSubmissionGuard): void {
  fiSyncGuard(g);
  try { window.localStorage.setItem(fiGuardStorageKey(g.scope), g.serialize()); } catch { /* best effort */ }
  try { const bc = new BroadcastChannel(FI_GUARD_CHANNEL); bc.postMessage({ scope: g.scope }); bc.close(); } catch { /* channel unavailable */ }
}
/* FI-23: serialize same-slot connected submissions across tabs with the Web
   Locks API where available; falls back to in-tab busy-slot protection plus
   storage revalidation. Server idempotency remains authoritative. */
async function fiWithSlotLock<T>(scope: string, slot: string, run: () => Promise<T>): Promise<T> {
  const locks = (typeof navigator !== "undefined" ? navigator.locks : undefined) as LockManager | undefined;
  if (locks?.request) return locks.request(`orbis-fi:${scope}:${slot}`, run);
  return run();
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
  // Contacts only: obligations must be created through fiCreateObligation so
  // every demo balance is backed by real ledger entries (028E.4 FI-02).
  return { ...emptyFIState(), contacts: [
    { id: "fic_asha", name: "Asha (demo)", phone: "98XXXXXX01" },
    { id: "fic_rohan", name: "Rohan (demo)", phone: "98XXXXXX02" },
  ] };
}

/** Pure demo calculation through the production engine. Exported for tests. */
export function computeDemoTrueBalance(ledger: LedgerState, ws: string, fi: FIState, asOf = todayIST()): TrueBalanceResult {
  const horizon = new Date(`${asOf}T00:00:00Z`); horizon.setUTCDate(horizon.getUTCDate() + 30);
  const accounts = ledger.accounts.filter((a) => a.workspaceId === ws && !a.archivedAt).map((a) => ({
    id: a.id, workspaceId: ws,
    kind: (a.type === "credit_card" ? "credit_card" : a.type === "loan" ? "loan" : a.type === "cash" ? "cash" : a.type === "wallet" ? "wallet" : "bank") as "cash" | "bank" | "wallet" | "credit_card" | "loan",
    grossPaise: accountBalance(ledger, a.id),
    eligible: a.kind === "asset" && a.type !== "credit_card" && !fi.obligations.some((o) => o.balanceAccountId === a.id),
  }));
  return calculateTrueBalance({
    workspaceId: ws, snapshotMode: "local_fixture", workspaceType: "personal",
    asOf, horizonEnd: horizon.toISOString().slice(0, 10), accounts,
    obligations: fi.obligations.filter((o) => o.direction === "payable" && o.status === "active").map((o) => ({
      id: o.id, workspaceId: ws, classification: "personal_borrowing" as const, protectionMode: "full" as const,
      outstandingPaise: o.outstandingPaise, interestPayablePaise: o.interestPaise + o.feePaise,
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
const inputCls = "!min-h-[44px] w-full min-w-0";
const fieldCls = "block min-w-0 text-sm";
const labelCls = "mb-1 block text-xs font-semibold";

/** FI-14/FI-15: a currency amount is one unbreakable unit — sign, ₹ and digits
 *  never wrap mid-number, never clip, never ellipsize. Inline styles override
 *  the global `.panel p.tnum,.hero-panel p{overflow-wrap:anywhere}` rule that
 *  caused the 1024px "₹1,01,3 / 01" and 320px orphan-minus defects. Responsive
 *  type + grid changes (below) make room instead of breaking the number. */
export function Amount({ paise, deduct = false, sign = false, className = "" }: { paise: number; deduct?: boolean; sign?: boolean; className?: string }) {
  const text = deduct && paise !== 0 ? `−${inr(Math.abs(paise))}` : formatINR(paise, { sign });
  return <span data-fi-amount="" className={`tnum ${className}`}
    style={{ whiteSpace: "nowrap", overflowWrap: "normal", wordBreak: "normal" }}>{text}</span>;
}

/** FI-17: summary KPI card. Label wraps; the amount never does. Type scales
 *  down before the grid would squeeze it (see grid breakpoints at call site). */
function KpiCard({ label, paise, tone }: { label: string; paise: number; tone?: "pos" | "neg" }) {
  return (
    <Card className="accent-top min-w-0">
      <p className="muted text-[11px] font-semibold uppercase tracking-widest">{label}</p>
      <p className={`font-display mt-1 font-semibold leading-tight ${tone === "pos" ? "text-[var(--pos)]" : tone === "neg" ? "text-[var(--neg)]" : ""}`}
        style={{ whiteSpace: "nowrap", overflowWrap: "normal", wordBreak: "normal", fontSize: "clamp(13.5px, 4vw, 24px)" }}>
        <Amount paise={paise} />
      </p>
    </Card>
  );
}

/** FI-15: breakdown row — label wraps freely, value stays one aligned unit
 *  with its minus sign attached, at every width. */
function BreakdownRow({ label, paise, deduct = false, strong = false }: { label: string; paise: number; deduct?: boolean; strong?: boolean }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3">
      <dt className="min-w-0">{label}</dt>
      <dd className={`shrink-0 text-right ${strong ? "font-bold" : "font-semibold"}`}><Amount paise={paise} deduct={deduct} /></dd>
    </div>
  );
}

export function FinancialIntelligence({ state, ws, metrics, applyLedger, onConnectedRefresh, actorId }: {
  state: LedgerState; ws: string;
  metrics: { netWorthPaise: number; totalBalancePaise: number };
  applyLedger: (next: LedgerState) => void;
  onConnectedRefresh: () => Promise<void>;
  actorId: string;
}) {
  const [fi, setFi, hydrated] = useLocalState<FIState>("orbis-money-fi-demo-v2", fiDemoSeed);
  const [tab, setTab] = useState<"overview" | "people" | "reserves">("overview");
  const [search, setSearch] = useState("");
  const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState<string>("");
  const [contactName, setContactName] = useState("");
  const [form, setForm] = useState({ direction: "payable", contactId: "", amount: "", interest: "", dueOn: "", note: "" });
  const [settle, setSettle] = useState<Record<string, { principal: string; interest: string; fee?: string }>>({});
  const [reserveAmt, setReserveAmt] = useState(""); const [commit, setCommit] = useState({ label: "", amount: "", dueOn: "" });
  const [remote, setRemote] = useState<FIState | null>(null);
  const [snapshot, setSnapshot] = useState<unknown>(null);
  const [accountId, setAccountId] = useState("");
  // FI-03: one stable key per logical operation, bound to its payload
  // fingerprint. Uncertain retries reuse it; a changed payload cannot reuse
  // an unresolved key (explicit reset required); success clears it so a
  // deliberate identical operation posts with a fresh key.
  // FI-20: pending-submission recovery lives in the pure, unit-tested
  // FiSubmissionGuard (@orbis/personal). A saved write whose refresh failed
  // locks its slot: equivalent resubmission is blocked until Refresh
  // reconciles; only then may the operation be entered again.
  const scopeSeed = `${ws}:${actorId}`; let scopeHash = 5381; for (let i = 0; i < scopeSeed.length; i++) scopeHash = ((scopeHash * 33) ^ scopeSeed.charCodeAt(i)) >>> 0;
  const submissions = fiGuardFor(`s${scopeHash.toString(36)}`); // hashed scope: no raw ids in storage
  // FI-22: saved-pending-refresh (confirmed write) shows Refresh only — no
  // reset exists for it. pendingReset is only for unresolved/ambiguous slots.
  // 028E.5E.1 Task B: it captures the complete submission identity
  // (scope+slot+key+token) when presented, never the slot alone, so a stale
  // reset cannot clear a newer record another tab substituted.
  const [pendingSaved, setPendingSaved] = useState<string[]>(() => submissions.savedSlots());
  const [pendingReset, setPendingReset] = useState<FiPendingSubmissionRef | null>(null);
  const syncGuardUi=()=>{ fiPersistGuard(submissions); setPendingSaved(submissions.savedSlots()); };
  // FI-24: every submission captures its initiating key AND token; completion,
  // failed-refresh locking and clearing are all token-bound so a stale async
  // response can never clear or modify a newer submission.
  const beginSubmission=(slot:string,payload:unknown):{key:string;token:string}=>{
    fiSyncGuard(submissions); // FI-23: another tab may have protected this slot
    try { const begun=submissions.begin(slot, payload, () => uid("fi")); fiPersistGuard(submissions); return begun; }
    catch (e) { if (e instanceof FiSubmissionBlockedError) { if (e.code==="saved_pending_refresh") setPendingSaved(submissions.savedSlots()); else setPendingReset(submissions.capturePending(slot)); } throw e; }
  };
  const clearKey=(slot:string,token:string,key?:string)=>{ fiSyncGuard(submissions); submissions.clear(slot, token, key); fiPersistGuard(submissions); };
  // FI-23: keep this tab's guard current when another tab persists protection.
  useEffect(() => {
    const onStorage=(e:StorageEvent)=>{ if(e.key===fiGuardStorageKey(submissions.scope)){ fiSyncGuard(submissions); setPendingSaved(submissions.savedSlots()); } };
    window.addEventListener("storage", onStorage);
    let bc: BroadcastChannel | null = null;
    try { bc = new BroadcastChannel(FI_GUARD_CHANNEL); bc.onmessage=(e:MessageEvent)=>{ if((e.data as {scope?:string})?.scope===submissions.scope){ fiSyncGuard(submissions); setPendingSaved(submissions.savedSlots()); } }; } catch { /* channel unavailable; storage event still applies */ }
    return () => { window.removeEventListener("storage", onStorage); bc?.close(); };
  }, [submissions]);
  const busySlots=useRef<Set<string>>(new Set());
  // FI-04: generation guard — stale async responses from a previous
  // workspace/session can never repopulate current financial state.
  const generationRef=useRef(0);
  const refreshCoordinatorRef=useRef<FiRefreshCoordinator | null>(null); if(!refreshCoordinatorRef.current) refreshCoordinatorRef.current=new FiRefreshCoordinator();
  // 028E.5E.1 Task A: unmount invalidates this component generation, so a
  // late completion cannot mutate UI after unmount/remount. Confirmed-save
  // protection is recorded by the coordinator regardless (original scope).
  useEffect(() => () => { generationRef.current += 1; refreshCoordinatorRef.current?.invalidate(); }, []);
  const [confirmReverse, setConfirmReverse] = useState<FISettlement | null>(null);
  const [promise, setPromise] = useState<Record<string,{amount:string;date:string}>>({});
  const [cover, setCover] = useState<Record<string,{reserveId:string;amount:string}>>({});
  const view: FIState = useMemo(
    () => SUPABASE_MODE ? (remote ?? {contacts:[],obligations:[],settlements:[],reserves:[],commitments:[],promises:[]}) : fi,
    [remote, fi],
  );
  const counterpartyIds = new Set(view.obligations.map(o=>o.balanceAccountId).filter(Boolean));
  const eligibleAccounts = state.accounts.filter(a=>a.workspaceId===ws && a.kind==="asset" && !a.archivedAt && !a.isCounterparty && ["cash","bank","wallet","savings"].includes(a.type) && !counterpartyIds.has(a.id));
  const cashAccountId = eligibleAccounts.some(a=>a.id===accountId) ? accountId : "";
  const rpc = async (name:string, args:Record<string,unknown>) => { const sb=supabaseBrowserClient(); if(!sb) throw new Error("Supabase not configured"); const {data,error}=await sb.rpc(name,args); if(error) throw new Error(error.message); return data; };
  const loadConnected = useCallback(async () => {
    const generation=generationRef.current; const forWs=ws;
    const sb=supabaseBrowserClient(); if(!sb) throw new Error("Supabase not configured");
    const today=todayIST(); const h=new Date(`${today}T00:00:00Z`); h.setUTCDate(h.getUTCDate()+30);
    const snap=await sb.rpc("fi_truebalance_snapshot",{p_workspace_id:ws,p_as_of:today,p_horizon_end:h.toISOString().slice(0,10)});
    if(generation!==generationRef.current) return;
    if(snap.error) throw new Error(snap.error.message);
    // FI-30: stage the snapshot locally and commit it together with the
    // dependent rows below, so partial success (snapshot ok, rows fail)
    // never leaves snapshot and People/reserves state from different reads.
    const q=async<T,>(t:string):Promise<T[]>=>{const {data,error}=await sb.from(t).select("*").eq("workspace_id",ws); if(error) throw new Error(error.message); return (data??[]) as T[];};
    const [contacts,obs,sets,reserves,commits,covs,proms]=await Promise.all([q<ContactRow>("personal_contacts"),q<ObligationRow>("financial_obligations"),q<SettlementRow>("settlement_events"),q<ReserveRow>("reserve_allocations"),q<CommitmentRow>("financial_commitments"),q<CoverageRow>("coverage_allocations"),q<PromiseRow>("payment_promises")]);
    if(generation!==generationRef.current || forWs!==ws) return;
    setSnapshot(snap.data);
    setRemote({
      contacts:contacts.map((c)=>({id:c.id,name:c.display_name,phone:c.phone??undefined,archived:!!c.archived_at})),
      obligations:obs.map((o)=>({id:o.id,contactId:o.contact_id??"",direction:o.direction,principalPaise:Number(o.principal_paise),outstandingPaise:Number(o.outstanding_principal_paise),interestPaise:Number(o.interest_payable_paise),feePaise:Number(o.fees_payable_paise),dueOn:o.due_on??undefined,classification:o.classification,status:o.status==="settled"?"settled":"active",createdOn:String(o.created_at).slice(0,10)})),
      settlements:sets.map((x)=>({id:x.id,obligationId:x.obligation_id,principalPaise:Number(x.principal_paise),interestPaise:Number(x.interest_paise),feePaise:Number(x.fee_paise),reversalOfId:x.reversal_of_id??undefined,occurredOn:x.occurred_on??String(x.created_at).slice(0,10),reversed:sets.some(y=>y.reversal_of_id===x.id),idempotencyKey:x.idempotency_key??x.id})),
      reserves:reserves.map((x)=>({id:x.id,amountPaise:Number(x.amount_paise)-Number(x.released_paise),purpose:x.purpose,status:x.status,obligationId:x.obligation_id??undefined})),
      commitments:commits.map((c)=>{const cov=covs.filter((v)=>v.commitment_id===c.id&&v.status==="active");return{id:c.id,label:c.label,amountPaise:Number(c.amount_paise),dueOn:c.due_on,coveredPaise:cov.reduce((a,v)=>a+Number(v.amount_paise),0),coveredByReserveId:cov[0]?.source_reserve_id??undefined};}),
      promises:proms.map((x)=>({id:x.id,obligationId:x.obligation_id,amountPaise:Number(x.amount_paise),promisedOn:x.promised_on,note:x.note??undefined})),
    });
  }, [ws]);

  // FI-28: all connected refreshes (initial, mutation, manual) coalesce
  // through one coordinator; a request during an in-flight refresh queues
  // exactly one trailing refresh, so post-write refresh always reads after
  // the committed write instead of failing "already running" or reading stale.
  const refreshFinancial = useCallback(async () => {
    const generation=generationRef.current;
    await refreshCoordinatorRef.current!.request(async () => {
      await loadConnected();
      if (generation!==generationRef.current) return;
      await onConnectedRefresh();
    });
  }, [loadConnected, onConnectedRefresh]);
  // Connected mode: verify owner-only snapshot access; clear on ws change.
  useEffect(() => {
    generationRef.current+=1; refreshCoordinatorRef.current?.invalidate();
    setConnected(""); setRemote(null); setSnapshot(null);
    setAccountId(""); setConfirmReverse(null); setSettle({}); setPromise({}); setCover({});
    setForm({ direction: "payable", contactId: "", amount: "", interest: "", dueOn: "", note: "" });
    setContactName(""); setReserveAmt(""); setCommit({ label: "", amount: "", dueOn: "" });
    busySlots.current.clear(); setPendingReset(null); setPendingSaved(submissions.savedSlots()); setBusy(false);
    if (!SUPABASE_MODE) return;
    let live = true;
    const generation = generationRef.current;
    // FI-30: initial loading uses the same coordinator as manual and
    // post-mutation refresh (no duplicate snapshot probe): an initial
    // load overlapping a confirmed mutation queues one trailing refresh
    // that reads after the write, and a scope change rejects queued
    // initial work while new-scope work proceeds in its own epoch.
    (async () => {
      try {
        await refreshCoordinatorRef.current!.request(async () => { await loadConnected(); });
        if (live && generation === generationRef.current) setConnected("Connected — owner-only Financial Intelligence via migration 18 RPCs. Changes refresh from the server.");
      } catch (e) {
        if (live && generation === generationRef.current) {
          const message = e instanceof Error ? e.message : "error";
          setRemote(null); setSnapshot(null);
          setConnected(/owner|permission|restricted|denied/i.test(message) ? `Restricted: ${message}` : `Unavailable: ${message}`);
        }
      }
    })();
    return () => { live = false; };
  }, [ws, actorId, loadConnected, submissions]);

  const result = useMemo(() => {
    if (SUPABASE_MODE) {
      if (!snapshot) return { r: null, error: "Connected snapshot unavailable or access restricted" };
      const c = tryCalculateFromSnapshot(snapshot, { planning: { mode: "calendar_month" } });
      return c.status==="ok" ? { r: c.result, error: "" } : { r: null, error: `${c.code}: ${c.message}` };
    }
    try { return { r: computeDemoTrueBalance(state, ws, view), error: "" }; }
    catch (e) { return { r: null, error: e instanceof Error ? e.message : "Calculation unavailable" }; }
  }, [state, ws, view, snapshot]);

  if (!hydrated) return <Card><p className="text-sm">Loading Financial Intelligence…</p></Card>;

  // FI-16: one shared definition (principal+interest+fees, active only,
  // never netted) for overview KPIs and every People contact row.
  const { toReturnPaise: toReturn, toReceivePaise: toReceive } = fiOverviewTotals(view.obligations);
  const contactNameOf = (id: string) => view.contacts.find((c) => c.id === id)?.name ?? "Contact";
  const guard = (fn: () => void) => { setErr(""); setMsg(""); try { fn(); } catch (e) { setErr(e instanceof Error ? e.message : "Something went wrong"); } };


  // Connected mutation: busy-slot duplicate protection, then refresh BOTH FI
  // state and the parent Money ledger (dashboard/accounts/history) without
  // manual navigation. A successful write followed by a failed refresh keeps
  // the slot locked as saved-pending-refresh so it cannot be resubmitted.
  const submitConnected = (slot: string, payload: unknown, run: (key: string) => Promise<unknown>, okMsg: string, clearForm?: () => void) => {
    if (busySlots.current.has(slot)) return;
    const { key, token } = beginSubmission(slot, payload);
    // FI-11: bind completion to initiating workspace/actor generation.
    const generation = generationRef.current; const forWs = ws; const forActor = actorId;
    const current = () => generation === generationRef.current && forWs === ws && forActor === actorId;
    busySlots.current.add(slot); setBusy(true);
    // FI-23/FI-24 (028E.5E): production coordinator re-reads shared storage
    // and revalidates slot+key+token+payload+generation INSIDE the lock,
    // immediately before the RPC — a queued duplicate cannot execute after
    // another tab saved/reconciled/superseded it.
    void fiExecuteGuardedSubmission({
      guard: submissions, slot, payload, key, token,
      sync: () => fiSyncGuard(submissions), persist: () => fiPersistGuard(submissions),
      withLock: (fn) => fiWithSlotLock(submissions.scope, slot, fn),
      isCurrent: current, run,
      refresh: async () => { await refreshFinancial(); if (!current()) throw new Error("stale"); },
      onRunSuccess: () => clearForm?.(),
    }).then((outcome) => {
      if (!current() || outcome.status === "stale") return;
      if (outcome.status === "saved") { syncGuardUi(); setMsg(okMsg); }
      else if (outcome.status === "saved_pending_refresh") { syncGuardUi(); setErr("Your transaction was saved successfully, but the latest financial information could not be loaded. Refresh to update your balance. Please do not submit the transaction again."); }
      else if (outcome.status === "blocked") { syncGuardUi(); setErr(outcome.reason === "saved_pending_refresh" ? "Your transaction was saved successfully, but the latest financial information could not be loaded. Refresh to update your balance. Please do not submit the transaction again." : "This submission was already completed or superseded in another tab, so it was not submitted again. Refresh to see the latest financial information."); }
      else if (outcome.status === "failed") setErr(outcome.error instanceof Error ? outcome.error.message : "Submission failed");
    }).finally(() => { if (current()) { busySlots.current.delete(slot); setBusy(false); } });
  };
  const refreshAll = () => guard(() => {
    const generation = generationRef.current;
    // FI-25: capture the exact saved submissions this refresh may reconcile,
    // before loading. Submissions saved after this point (here or in another
    // tab) are NOT released by this refresh; a failed/stale refresh releases
    // nothing. Release requires the record to still match slot+key+token.
    fiSyncGuard(submissions);
    const captured = submissions.captureSaved();
    void (async () => {
      await refreshFinancial(); if (generation !== generationRef.current) return;
      if (generation !== generationRef.current) return;
      fiSyncGuard(submissions);
      submissions.resolveAfterRefresh(captured); syncGuardUi();
      setPendingReset(null); setMsg("Financial data refreshed.");
    })().catch((e) => { if (generation === generationRef.current) setErr(e instanceof Error ? e.message : "Refresh failed"); });
  });
  const addContact = () => guard(() => {
    if (!contactName.trim()) throw new Error("Enter a contact name");
    if (SUPABASE_MODE) { submitConnected("contact", { name: contactName.trim() }, () => rpc("fi_create_contact", { p_workspace_id: ws, p_name: contactName.trim() }), "Contact added.", () => setContactName("")); return; }
    setFi({ ...fi, contacts: [...fi.contacts, { id: uid("fic"), name: contactName.trim() }] });
    setContactName(""); setMsg("Contact added (demo).");
  });
  const addObligation = () => guard(() => {
    const amount = parseRupees(form.amount); const interest = form.interest ? parseRupees(form.interest) : 0;
    if (!form.contactId) throw new Error("Choose a contact");
    if (!cashAccountId) throw new Error("Choose an eligible cash account");
    if (amount <= 0) throw new Error("Amount must be positive");
    const payload = { direction: form.direction, contactId: form.contactId, amount, cashAccountId, dueOn: form.dueOn };
    if (SUPABASE_MODE) {
      submitConnected("obligation", payload, (key) => rpc("fi_create_obligation", { p_workspace_id: ws, p_direction: form.direction, p_principal_paise: amount, p_contact_id: form.contactId, p_cash_account_id: cashAccountId, p_with_cash: true, p_occurred_on: todayIST(), p_idempotency_key: key, p_classification: form.direction === "payable" ? "personal_borrowing" : "personal_lending", p_due_on: form.dueOn || null }),
        "Obligation recorded via server RPC; dashboard and accounts refreshed.",
        () => setForm({ direction: "payable", contactId: "", amount: "", interest: "", dueOn: "", note: "" }));
      return;
    }
    const sub = beginSubmission("obligation", { ...payload, interest, note: form.note });
    const out = fiCreateObligation(state, fi, { workspaceId: ws, contactId: form.contactId, direction: form.direction as "payable" | "receivable", principalPaise: amount, interestPaise: interest, cashAccountId, dueOn: form.dueOn || undefined, note: form.note || undefined, occurredOn: todayIST(), actorId, idempotencyKey: sub.key });
    applyLedger(out.ledger); setFi(out.fi); clearKey("obligation", sub.token, sub.key);
    setForm({ direction: "payable", contactId: "", amount: "", interest: "", dueOn: "", note: "" });
    setMsg(out.duplicate ? "Already recorded — duplicate submission ignored." : form.direction === "payable" ? "Borrowing recorded in the ledger — principal protected, never income." : "Lending recorded in the ledger — receivable is not spendable, never an expense.");
  });
  const recordSettlement = (o: FIObligation) => guard(() => {
    const s = settle[o.id] ?? { principal: "", interest: "", fee: "" };
    const principal = s.principal ? parseRupees(s.principal) : 0;
    const interest = s.interest ? parseRupees(s.interest) : 0;
    const fee = s.fee ? parseRupees(s.fee) : 0;
    if (principal <= 0 && interest <= 0 && fee <= 0) throw new Error("Enter a settlement amount");
    if (principal > o.outstandingPaise) throw new Error("Principal exceeds outstanding — overpayment blocked");
    // Interest/fees beyond recorded amounts are additional settlement charges
    // (connected parity); only the recorded portion is deducted/restored.
    if (!cashAccountId) throw new Error("Choose an eligible cash account (settlement account above)");
    const payload = { obligationId: o.id, principal, interest, fee, cashAccountId };
    const clearForm = () => setSettle((prev) => ({ ...prev, [o.id]: { principal: "", interest: "", fee: "" } }));
    if (SUPABASE_MODE) {
      submitConnected("settle:" + o.id, payload, (key) => rpc("fi_record_settlement", { p_workspace_id: ws, p_obligation_id: o.id, p_cash_account_id: cashAccountId, p_principal_paise: principal, p_interest_paise: interest, p_fee_paise: fee, p_occurred_on: todayIST(), p_idempotency_key: key }),
        "Settlement recorded via server RPC; dashboard and accounts refreshed.", clearForm);
      return;
    }
    const sub = beginSubmission("settle:" + o.id, payload);
    const out = fiRecordSettlement(state, fi, { workspaceId: ws, obligationId: o.id, cashAccountId, principalPaise: principal, interestPaise: interest, feePaise: fee, occurredOn: todayIST(), actorId, idempotencyKey: sub.key });
    applyLedger(out.ledger); setFi(out.fi); clearKey("settle:" + o.id, sub.token, sub.key); clearForm();
    const remaining = out.fi.obligations.find((x) => x.id === o.id)?.outstandingPaise ?? 0;
    setMsg(out.duplicate ? "Already recorded — duplicate submission ignored." : remaining === 0 ? "Settled in full; ledger and dashboard updated." : `Partial settlement recorded. Outstanding ${inr(remaining)}.`);
  });
  const reverseSettlement = (s: FISettlement) => guard(() => {
    if (s.reversalOfId) throw new Error("A reversal entry cannot be reversed");
    if (s.reversed) throw new Error("Already reversed");
    if (SUPABASE_MODE) {
      submitConnected("reverse:" + s.id, { settlementId: s.id }, (key) => rpc("fi_reverse_settlement", { p_workspace_id: ws, p_settlement_id: s.id, p_occurred_on: todayIST(), p_idempotency_key: key }),
        "Reversal recorded; original preserved and balances refreshed.", () => setConfirmReverse(null));
      return;
    }
    const sub = beginSubmission("reverse:" + s.id, { settlementId: s.id });
    const out = fiReverseSettlement(state, fi, { workspaceId: ws, settlementId: s.id, occurredOn: todayIST(), actorId, idempotencyKey: sub.key });
    applyLedger(out.ledger); setFi(out.fi); clearKey("reverse:" + s.id, sub.token, sub.key);
    setMsg("Settlement reversed — original preserved, balances restored."); setConfirmReverse(null);
  });

  const r = result.r;
  return (
    <div className="space-y-4">
      {err && <NoticeBanner kind="error">{err}</NoticeBanner>}
      {msg && <NoticeBanner kind="notice">{msg}</NoticeBanner>}
      {SUPABASE_MODE && <NoticeBanner kind="notice">{connected || "Checking connected Financial Intelligence access…"}</NoticeBanner>}
      {pendingSaved.length > 0 && <div className="space-y-2" role="alert"><p className="text-sm">Your transaction was saved successfully, but the latest financial information could not be loaded. Refresh to update your balance. Please do not submit the transaction again.</p><button className="btn !min-h-[44px]" onClick={refreshAll}>Refresh financial data</button></div>}
      {pendingReset && !submissions.isSavedPendingRefresh(pendingReset.slot) && <div className="space-y-2"><p className="text-sm">A previous submission outcome is uncertain. Refresh to reconcile, retry the original values (the same idempotency key is reused), or reset only if you have confirmed it did not save.</p><div className="flex flex-wrap gap-2"><button className="btn-ghost !min-h-[44px]" onClick={refreshAll}>Refresh financial data</button><button className="btn-ghost !min-h-[44px]" onClick={() => { fiSyncGuard(submissions); if (submissions.resetIdentity(pendingReset)) { syncGuardUi(); setPendingReset(null); setErr(""); setMsg("Pending submission reset. Only resubmit if you have confirmed the original did not save."); } else { syncGuardUi(); setPendingReset(submissions.capturePending(pendingReset.slot)); setErr("That pending submission has changed since this option was shown, so it was not reset. Refresh to reconcile before resubmitting."); } }}>Reset pending submission</button></div></div>}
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
              {/* FI-19 hierarchy: 1 Safe-to-Spend, 2 daily allowance + days,
                  3 eligible liquid + total deductions, 4 expandable detail. */}
              <p className="font-display mt-1 font-semibold leading-none"
                style={{ whiteSpace: "nowrap", overflowWrap: "normal", wordBreak: "normal", fontSize: "clamp(26px, 8.5vw, 60px)" }}>
                <Amount paise={r.safeToSpendPaise} /></p>
              {r.shortfallPaise > 0 && <p className="mt-2 text-sm font-semibold text-red-300" role="alert">Shortfall <Amount paise={r.shortfallPaise} /> — protected amounts exceed eligible liquid money.</p>}
              <p className="mt-3 text-base text-slate-100">Daily allowance <Amount paise={r.dailyAllowancePaise} className="font-semibold" /> over {r.remainingDays} remaining day(s)</p>
              <p className="mt-1 text-sm text-slate-300">Eligible liquid <Amount paise={r.eligibleLiquidityPaise} /> − total deductions <Amount paise={r.totalDeductionsPaise} /></p>
              <details className="mt-2">
                <summary className="min-h-[44px] cursor-pointer text-sm font-semibold text-emerald-200">How Safe-to-Spend is calculated</summary>
                <p className="mt-1 text-xs text-slate-400">Borrowed money protected · Receivables excluded until collected · Reserves and uncovered commitments deducted once · Nothing deducted twice. Full line-by-line detail is in the calculation breakdown below.</p>
              </details>
            </> : <p className="mt-2 text-sm text-amber-200" role="alert">Unavailable — {result.error}. No optimistic figure is shown when information is incomplete.</p>}
          </section>
          {/* FI-17: balanced 2x2 on mobile/tablet (no half-width orphan),
              1-column fallback on very narrow screens, 4 across only when
              each card can hold a large amount on one line (xl). */}
          <div className="grid grid-cols-1 gap-3 min-[360px]:grid-cols-2 xl:grid-cols-4">
            <KpiCard label="Net worth" paise={metrics.netWorthPaise} />
            <KpiCard label="Total balance (assets)" paise={metrics.totalBalancePaise} />
            <KpiCard label="Money to Return" paise={toReturn} tone="neg" />
            <KpiCard label="Money to Receive" paise={toReceive} tone="pos" />
          </div>
          {r && <Card>
            <h2 className="section-title mb-2">Calculation breakdown</h2>
            <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
              <BreakdownRow label="Eligible liquid balance" paise={r.eligibleLiquidityPaise} />
              <BreakdownRow label="Protected borrowing / obligations" paise={r.protectedObligationsPaise} deduct />
              <BreakdownRow label="Protected reserves" paise={r.independentReservesPaise} deduct />
              <BreakdownRow label="Uncovered commitments" paise={r.uncoveredCommitmentsPaise} deduct />
              <BreakdownRow label="Restricted overlap credited once" paise={r.restrictedOverlapCreditPaise} />
              <BreakdownRow label="Safe-to-Spend" paise={r.safeToSpendPaise} strong />
            </dl>
            {r.warnings.length > 0 && <ul className="mt-3 list-disc pl-5 text-sm text-amber-700 dark:text-amber-300">{r.warnings.map((w, i) => <li key={i}>{w.message}</li>)}</ul>}
            <details className="mt-3"><summary className="min-h-[44px] cursor-pointer text-sm font-semibold">Why each amount is included or excluded</summary>
              <ul className="mt-2 space-y-1 text-sm">{r.breakdown.map((b, i) => <li key={i} className="flex min-w-0 items-baseline justify-between gap-3"><span className="min-w-0">{b.reason}</span><Amount paise={b.amountPaise} className="shrink-0 text-right" /></li>)}</ul>
            </details>
          </Card>}
        </>
      )}

      {tab === "people" && (
        <>
          <Card>
            <h2 className="section-title mb-2">People</h2>
            <label className={fieldCls}><span className={labelCls}>Search contacts</span><input aria-label="Search contacts" className={inputCls} value={search} onChange={(e) => setSearch(e.target.value)} /></label>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
              <label className={`${fieldCls} flex-1`}><span className={labelCls}>New contact name</span><input aria-label="New contact name" className={inputCls} value={contactName} onChange={(e) => setContactName(e.target.value)} /></label>
              <button className="btn !min-h-[44px] w-full sm:w-auto" disabled={busy} onClick={addContact}>Add contact</button>
            </div>
            <ul className="mt-3 divide-y divide-slate-100 dark:divide-slate-800">
              {view.contacts.filter((c) => c.name.toLowerCase().includes(search.toLowerCase())).map((c) => {
                // FI-16: totals include principal + interest + fees, exactly
                // matching the overview Money to Return / Receive definition.
                const totals = fiContactTotals(view.obligations, c.id);
                const detail = (d: typeof totals.payable) => d.totalPaise > 0
                  ? <span className="block text-xs text-slate-500">Principal <Amount paise={d.principalPaise} /> · Interest <Amount paise={d.interestPaise} /> · Fees <Amount paise={d.feePaise} /></span> : null;
                return <li key={c.id} className="flex flex-col gap-1 py-2.5 text-sm min-[560px]:flex-row min-[560px]:justify-between min-[560px]:gap-4">
                  <span className="min-w-0" style={{ overflowWrap: "anywhere" }}><strong>{c.name}</strong>{c.phone && <span className="block text-xs text-slate-500">{c.phone}</span>}</span>
                  <span className="shrink-0 min-[560px]:text-right">
                    <span className="block">To return <Amount paise={totals.payable.totalPaise} className="font-semibold" /></span>{detail(totals.payable)}
                    <span className="block">To receive <Amount paise={totals.receivable.totalPaise} className="font-semibold" /></span>{detail(totals.receivable)}
                    <span className="text-xs text-slate-500">Shown separately — never silently netted</span></span>
                </li>;
              })}
            </ul>
            {view.contacts.length === 0 && <EmptyState title="No contacts yet" hint="Add a person to record borrowing or lending." />}
          </Card>

          <Card>
            <h2 className="section-title mb-2">Record borrowing or lending</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className={fieldCls}><span className={labelCls}>Obligation type</span><select aria-label="Obligation type" className={inputCls} value={form.direction} onChange={(e) => setForm({ ...form, direction: e.target.value })}>
                <option value="payable">Money borrowed (to return)</option><option value="receivable">Money lent (to receive)</option></select></label>
              <label className={fieldCls}><span className={labelCls}>Contact</span><select aria-label="Contact" className={inputCls} value={form.contactId} onChange={(e) => setForm({ ...form, contactId: e.target.value })}>
                <option value="">Choose contact</option>{view.contacts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
              <label className={fieldCls}><span className={labelCls}>Cash account</span><select aria-label="Cash account" className={inputCls} value={cashAccountId} onChange={(e)=>setAccountId(e.target.value)}><option value="">Choose eligible account</option>{eligibleAccounts.map(a=><option key={a.id} value={a.id}>{a.name} ({a.type})</option>)}</select></label>
              <label className={fieldCls}><span className={labelCls}>Principal rupees</span><input aria-label="Principal rupees" inputMode="decimal" className={inputCls} value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></label>
              {!SUPABASE_MODE && <label className={fieldCls}><span className={labelCls}>Interest rupees (optional)</span><input aria-label="Interest rupees (optional)" inputMode="decimal" className={inputCls} value={form.interest} onChange={(e) => setForm({ ...form, interest: e.target.value })} /></label>}
              <label className={fieldCls}><span className={labelCls}>Due date</span><input aria-label="Due date" type="date" className={inputCls} value={form.dueOn} onChange={(e) => setForm({ ...form, dueOn: e.target.value })} /></label>
              {!SUPABASE_MODE && <label className={fieldCls}><span className={labelCls}>Note</span><input aria-label="Note" className={inputCls} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></label>}
              {SUPABASE_MODE && <p className="text-xs text-slate-500">Connected mode: interest, fees and notes cannot be stored at obligation creation by the current server contract, so those fields are hidden rather than silently dropped. Interest/fees are recorded at settlement.</p>}
            </div>
            <p className="mt-2 text-xs text-slate-500">Confirmation: principal is never income or expense. Borrowing is protected in Safe-to-Spend; lending is excluded until collected.</p>
            <button className="btn mt-3 !min-h-[44px] w-full sm:w-auto" disabled={busy} onClick={addObligation}>Record obligation</button>
          </Card>

          <Card>
            <h2 className="section-title mb-2">Obligations, settlements & promises</h2>
            <label className={`${fieldCls} mb-3 max-w-sm`}><span className={labelCls}>Settlement account</span><select aria-label="Settlement account" className={inputCls} value={cashAccountId} onChange={(e) => setAccountId(e.target.value)}><option value="">Choose eligible account</option>{eligibleAccounts.map(a => <option key={a.id} value={a.id}>{a.name} ({a.type})</option>)}</select></label>
            {view.obligations.length === 0 && <EmptyState title="No obligations" hint="Borrowing and lending will appear here." />}
            <ul className="space-y-4">
              {view.obligations.map((o) => {
                const overdue = o.dueOn && o.dueOn < todayIST() && o.status === "active";
                const history = view.settlements.filter((s) => s.obligationId === o.id);
                const promises = view.promises.filter((p) => p.obligationId === o.id);
                return <li key={o.id} className="border-b border-slate-100 pb-4 dark:border-slate-800">
                  <div className="flex flex-wrap justify-between gap-2 text-sm">
                    <span className="min-w-0" style={{ overflowWrap: "anywhere" }}><strong>{o.direction === "payable" ? "To return" : "To receive"} · {contactNameOf(o.contactId)}</strong>
                      <span className="block text-xs text-slate-500">{o.createdOn}{o.dueOn ? ` · due ${o.dueOn}` : ""}{overdue ? " · OVERDUE" : ""} · {o.status}{o.note ? ` · ${o.note}` : ""}</span></span>
                    <span className="shrink-0 text-right"><Amount paise={fiObligationTotalPaise(o)} className="font-semibold" />
                      <span className="block text-xs font-normal text-slate-500">Principal <Amount paise={o.outstandingPaise} /> · Interest <Amount paise={o.interestPaise} /> · Fees <Amount paise={o.feePaise} /></span></span>
                  </div>
                  {o.status==="active" && <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end"><label className={fieldCls}><span className={labelCls}>Promise amount</span><input aria-label="Promise amount" inputMode="decimal" className={inputCls} value={promise[o.id]?.amount??""} onChange={e=>setPromise({...promise,[o.id]:{amount:e.target.value,date:promise[o.id]?.date??""}})} /></label><label className={fieldCls}><span className={labelCls}>Promise date</span><input aria-label="Promise date" type="date" className={inputCls} value={promise[o.id]?.date??""} onChange={e=>setPromise({...promise,[o.id]:{amount:promise[o.id]?.amount??"",date:e.target.value}})} /></label><button className="btn-ghost !min-h-[44px] w-full sm:w-auto" onClick={()=>guard(()=>{const a=parseRupees(promise[o.id]?.amount??""); if(a<=0||!promise[o.id]?.date) throw new Error("Enter promise amount and date"); if(SUPABASE_MODE){submitConnected("promise:"+o.id,{obligationId:o.id,amount:a,date:promise[o.id].date},()=>rpc("fi_record_promise",{p_workspace_id:ws,p_obligation_id:o.id,p_amount_paise:a,p_promised_on:promise[o.id].date}),"Promise recorded.",()=>setPromise(prev=>({...prev,[o.id]:{amount:"",date:""}}))); return;} const sub=beginSubmission("promise:"+o.id,{obligationId:o.id,amount:a,date:promise[o.id].date}); const out=fiCreatePromise(fi,{obligationId:o.id,amountPaise:a,promisedOn:promise[o.id].date,idempotencyKey:sub.key}); setFi(out.fi); clearKey("promise:"+o.id,sub.token,sub.key); setPromise(prev=>({...prev,[o.id]:{amount:"",date:""}})); setMsg(out.duplicate?"Already recorded — duplicate ignored.":"Promise recorded.");})}>Add promise</button></div>}
                  {promises.map((p) => <p key={p.id} className="mt-1 text-xs text-slate-500">Promise: <Amount paise={p.amountPaise} /> by {p.promisedOn}{p.note ? ` — ${p.note}` : ""}</p>)}
                  {o.status === "active" && <div className="mt-2 grid gap-2 sm:grid-cols-3 lg:grid-cols-[1fr_1fr_1fr_auto] lg:items-end">
                    <label className={fieldCls}><span className={labelCls}>Settlement principal</span><input aria-label={`Settlement principal for ${contactNameOf(o.contactId)}`} inputMode="decimal" className={inputCls} value={settle[o.id]?.principal ?? ""} onChange={(e) => setSettle({ ...settle, [o.id]: { principal: e.target.value, interest: settle[o.id]?.interest ?? "", fee: settle[o.id]?.fee ?? "" } })} /></label>
                    <label className={fieldCls}><span className={labelCls}>Settlement interest</span><input aria-label={`Settlement interest for ${contactNameOf(o.contactId)}`} inputMode="decimal" className={inputCls} value={settle[o.id]?.interest ?? ""} onChange={(e) => setSettle({ ...settle, [o.id]: { principal: settle[o.id]?.principal ?? "", interest: e.target.value, fee: settle[o.id]?.fee ?? "" } })} /></label>
                    <label className={fieldCls}><span className={labelCls}>Settlement fee</span><input aria-label={`Settlement fee for ${contactNameOf(o.contactId)}`} inputMode="decimal" className={inputCls} value={settle[o.id]?.fee ?? ""} onChange={(e) => setSettle({ ...settle, [o.id]: { principal: settle[o.id]?.principal ?? "", interest: settle[o.id]?.interest ?? "", fee: e.target.value } })} /></label>
                    <button className="btn-ghost !min-h-[44px] w-full sm:col-span-3 lg:col-span-1 lg:w-auto" disabled={busy} onClick={() => recordSettlement(o)}>{o.direction === "payable" ? "Record repayment" : "Record collection"}</button>
                  </div>}
                  {history.length > 0 && <ul className="mt-2 space-y-1 text-xs text-slate-500">
                    {history.map((s) => {
                      const signedTotal = (o.direction === "payable" ? -1 : 1) * (s.reversalOfId ? -1 : 1) * (s.principalPaise + s.interestPaise + s.feePaise);
                      const kindLabel = s.reversalOfId
                        ? (o.direction === "payable" ? "Reversal of repayment" : "Reversal of collection")
                        : s.reversed ? "Original (reversed)" : "Original";
                      return <li key={s.id} className="flex flex-wrap items-center gap-2">
                        <span>{kindLabel} · {s.occurredOn} · total <Amount paise={signedTotal} sign={true} /> · principal <Amount paise={s.principalPaise} /> · interest <Amount paise={s.interestPaise} /> · fee <Amount paise={s.feePaise} /></span>
                        {!s.reversed && !s.reversalOfId && <button className="btn-ghost !min-h-[44px] !px-2" onClick={() => setConfirmReverse(s)}>Reverse</button>}
                      </li>;
                    })}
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
                <span className="flex shrink-0 items-center gap-2"><strong><Amount paise={x.amountPaise} /></strong>
                {x.status === "active" && <button className="btn-ghost !min-h-[44px]" onClick={() => guard(() => { if(SUPABASE_MODE){submitConnected("release:"+x.id,{reserveId:x.id},()=>rpc("fi_release_reserve",{p_workspace_id:ws,p_reserve_id:x.id}),"Reserve released."); return;} setFi(fiReleaseReserve(fi,x.id)); setMsg("Reserve released."); })}>Release</button>}</span>
              </li>)}
            </ul>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
              <label className={`${fieldCls} flex-1`}><span className={labelCls}>Emergency reserve amount rupees</span><input aria-label="Emergency reserve amount rupees" inputMode="decimal" className={inputCls} value={reserveAmt} onChange={(e) => setReserveAmt(e.target.value)} /></label>
              <button className="btn !min-h-[44px] w-full sm:w-auto" onClick={() => guard(() => { const a = parseRupees(reserveAmt); if (a <= 0) throw new Error("Amount must be positive"); if(SUPABASE_MODE){submitConnected("reserve",{amount:a,purpose:"emergency"},(key)=>rpc("fi_create_reserve",{p_workspace_id:ws,p_amount_paise:a,p_purpose:"emergency",p_obligation_id:null,p_restricted_account_id:null,p_restricted_overlap_paise:0,p_idempotency_key:key}),"Reserve protected.",()=>setReserveAmt("")); return;} const sub=beginSubmission("reserve",{amount:a,purpose:"emergency"}); const out=fiCreateReserve(fi,{amountPaise:a,purpose:"emergency",idempotencyKey:sub.key}); setFi(out.fi); clearKey("reserve",sub.token,sub.key); setReserveAmt(""); setMsg(out.duplicate?"Already recorded — duplicate ignored.":"Emergency reserve protected."); })}>Add reserve</button>
            </div>
          </Card>
          <Card>
            <h2 className="section-title mb-2">Upcoming commitments</h2>
            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {view.commitments.map((c) => <li key={c.id} className="flex flex-wrap justify-between gap-2 py-2.5 text-sm">
                <span className="min-w-0" style={{ overflowWrap: "anywhere" }}><strong>{c.label}</strong><span className="block text-xs text-slate-500">Due {c.dueOn} · covered <Amount paise={c.coveredPaise} /> · uncovered <Amount paise={Math.max(0, c.amountPaise - c.coveredPaise)} /></span></span>
                <strong className="shrink-0"><Amount paise={c.amountPaise} /></strong>
              </li>)}
            </ul>
            {view.commitments.map(c=><div key={"cov"+c.id} className="mt-2 grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end"><label className={fieldCls}><span className={labelCls}>{`Cover ${c.label} from reserve`}</span><select aria-label={`Cover ${c.label} from reserve`} className={inputCls} value={cover[c.id]?.reserveId??""} onChange={e=>setCover({...cover,[c.id]:{reserveId:e.target.value,amount:cover[c.id]?.amount??""}})}><option value="">Cover from reserve…</option>{view.reserves.filter(x=>x.status==="active").map(x=><option key={x.id} value={x.id}>{x.purpose} {inr(x.amountPaise)}</option>)}</select></label><label className={fieldCls}><span className={labelCls}>Coverage amount</span><input aria-label="Coverage amount" inputMode="decimal" className={inputCls} value={cover[c.id]?.amount??""} onChange={e=>setCover({...cover,[c.id]:{reserveId:cover[c.id]?.reserveId??"",amount:e.target.value}})} /></label><button className="btn-ghost !min-h-[44px] w-full sm:w-auto" onClick={()=>guard(()=>{const a=parseRupees(cover[c.id]?.amount??""); const rid=cover[c.id]?.reserveId; if(!rid||a<=0) throw new Error("Choose reserve and amount"); if(a>c.amountPaise-c.coveredPaise) throw new Error("Coverage exceeds uncovered amount"); if(SUPABASE_MODE){submitConnected("coverage:"+c.id,{commitmentId:c.id,reserveId:rid,amount:a},()=>rpc("fi_allocate_coverage",{p_workspace_id:ws,p_commitment_id:c.id,p_source_obligation_id:null,p_source_reserve_id:rid,p_amount_paise:a}),"Coverage allocated — no duplicate deduction.",()=>setCover(prev=>({...prev,[c.id]:{reserveId:"",amount:""}}))); return;} const sub=beginSubmission("coverage:"+c.id,{commitmentId:c.id,reserveId:rid,amount:a}); setFi(fiAllocateCoverage(fi,{commitmentId:c.id,reserveId:rid,amountPaise:a,idempotencyKey:sub.key})); clearKey("coverage:"+c.id,sub.token,sub.key); setCover(prev=>({...prev,[c.id]:{reserveId:"",amount:""}})); setMsg("Coverage allocated — no duplicate deduction.");})}>Allocate coverage</button></div>)}
            {view.commitments.length === 0 && <EmptyState title="No commitments" hint="Add an upcoming payment to protect it." />}
            <div className="mt-3 grid gap-2 sm:grid-cols-3">
              <label className={fieldCls}><span className={labelCls}>Commitment label</span><input aria-label="Commitment label" className={inputCls} value={commit.label} onChange={(e) => setCommit({ ...commit, label: e.target.value })} /></label>
              <label className={fieldCls}><span className={labelCls}>Commitment amount rupees</span><input aria-label="Commitment amount rupees" inputMode="decimal" className={inputCls} value={commit.amount} onChange={(e) => setCommit({ ...commit, amount: e.target.value })} /></label>
              <label className={fieldCls}><span className={labelCls}>Commitment due date</span><input aria-label="Commitment due date" type="date" className={inputCls} value={commit.dueOn} onChange={(e) => setCommit({ ...commit, dueOn: e.target.value })} /></label>
            </div>
            <button className="btn mt-3 !min-h-[44px] w-full sm:w-auto" onClick={() => guard(() => { const a = parseRupees(commit.amount); if (!commit.label.trim() || a <= 0 || !commit.dueOn) throw new Error("Enter label, positive amount and due date"); const payload={label:commit.label.trim(),amount:a,dueOn:commit.dueOn}; if(SUPABASE_MODE){submitConnected("commitment",payload,(key)=>rpc("fi_record_commitment",{p_workspace_id:ws,p_occurrence_key:key,p_label:commit.label.trim(),p_amount_paise:a,p_due_on:commit.dueOn,p_obligation_id:null}),"Commitment added.",()=>setCommit({label:"",amount:"",dueOn:""})); return;} const sub=beginSubmission("commitment",payload); const out=fiCreateCommitment(fi,{label:commit.label,amountPaise:a,dueOn:commit.dueOn,occurrenceKey:sub.key}); setFi(out.fi); clearKey("commitment",sub.token,sub.key); setCommit({ label: "", amount: "", dueOn: "" }); setMsg(out.duplicate?"Already recorded — duplicate ignored.":"Commitment added — uncovered part reduces Safe-to-Spend once."); })}>Add commitment</button>
          </Card>
        </>
      )}
      {confirmReverse && <div role="dialog" aria-modal="true" aria-label="Confirm reversal" className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"><Card><h2 className="section-title">Confirm reversal</h2><p className="mt-2 text-sm">Original {confirmReverse.occurredOn} · principal <Amount paise={confirmReverse.principalPaise} /> · interest <Amount paise={confirmReverse.interestPaise} /> · fee <Amount paise={confirmReverse.feePaise} /> · total <Amount paise={confirmReverse.principalPaise+confirmReverse.interestPaise+confirmReverse.feePaise} />. Outstanding will increase by the principal. Original record is preserved.</p><div className="mt-4 flex flex-col gap-2 sm:flex-row"><button className="btn !min-h-[44px]" onClick={()=>reverseSettlement(confirmReverse)}>Confirm reversal</button><button className="btn-ghost !min-h-[44px]" onClick={()=>setConfirmReverse(null)}>Cancel</button></div></Card></div>}
    </div>
  );
}
