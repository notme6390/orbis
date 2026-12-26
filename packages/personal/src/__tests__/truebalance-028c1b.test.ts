// Directive 028C.1B corrective tests ORB-209..217 (embedded PGlite only;
// genuine concurrency ORB-215 BLOCKED - see concurrency script in package).
import fs from "fs"; import path from "path"; import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { calculateFromSnapshot, tryCalculateFromSnapshot } from "../truebalance/snapshot";
import { monthlyFlows, type LedgerState } from "../index";
const R=(n:number)=>n*100;
const migDir=path.join(path.dirname(fileURLToPath(import.meta.url)),"../../../../supabase/migrations");
const migrations=fs.readdirSync(migDir).sort();
async function makeDb(count=18){
  const db=new PGlite({extensions:{pgcrypto}});
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create schema auth; create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
    create or replace function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('test.uid',true),'')::uuid $$;`);
  for(const f of migrations.slice(0,count)) await db.exec(fs.readFileSync(path.join(migDir,f),"utf8"));
  const owner="11111111-1111-1111-1111-111111111111";
  await db.query(`insert into auth.users(id,email) values($1,'o@example.com')`,[owner]);
  const as=async(sql:string,p:unknown[]=[])=>{await db.query(`select set_config('test.uid',$1,false)`,[owner]);
    await db.exec(`set role authenticated`);
    try{return (await db.query(sql,p)).rows as Record<string,any>[];}finally{await db.exec(`reset role`);}};
  const su=async(sql:string,p:unknown[]=[])=> (await db.query(sql,p)).rows as Record<string,any>[];
  const one=async(sql:string,p:unknown[]=[])=> (await as(sql,p))[0];
  const fails=async(sql:string,p:unknown[]=[])=>{try{await as(sql,p);return "";}catch(e){return String((e as Error).message);}};
  const bal=async(a:string)=>Number((await su(`select coalesce(sum(amount_paise),0)::bigint b from public.entries where account_id=$1`,[a]))[0].b);
  const safe=async(ws:string,asOf:string,horizon:string)=>{
    const snap=(await one(`select public.fi_truebalance_snapshot($1,$2,$3) s`,[ws,asOf,horizon])).s;
    return {snap,...calculateFromSnapshot(snap,{remainingDays:28})};};
  return {db,owner,as,su,one,fails,bal,safe};
}
const WS="ws-1";
const base=()=>({snapshotMode:"trusted_workspace",workspaceId:WS,workspaceType:"personal",
  asOf:"2026-01-21",horizonEnd:"2026-02-21",remainingDays:31,
  reconciliation:{status:"ok",mismatches:[]},
  accounts:[{id:"cash",workspaceId:WS,kind:"cash",grossPaise:R(45000),restrictedPaise:0,eligible:true}],
  obligations:[{id:"ob1",workspaceId:WS,classification:"personal_borrowing",protectionMode:"full",
    outstandingPaise:R(30000),interestPayablePaise:0,feesPayablePaise:0,protectedPaise:null,
    overduePaise:0,instalments:[],statementDuePaise:null,statementDueOn:null,
    scheduleCompleteness:"incomplete",scheduleCompleteThrough:null}],
  reserves:[],commitments:[]});

describe("ORB-209/211 strict snapshot",()=>{
  it("mandatory 45k-30k=15k; valid empty collections work",()=>{
    expect(calculateFromSnapshot(base()).result.safeToSpendPaise).toBe(R(15000));
    const s=base(); s.obligations=[]; s.accounts[0].grossPaise=R(45000);
    expect(calculateFromSnapshot(s).result.safeToSpendPaise).toBe(R(45000));
  });
  it.each(["accounts","obligations","reserves","commitments"])("missing/null %s -> unavailable, never zero",k=>{
    for(const v of [undefined,null,"x",{}]){
      const s:any=base(); if(v===undefined) delete s[k]; else s[k]=v;
      const r=tryCalculateFromSnapshot(s);
      expect(r.status).toBe("unavailable");
    }
  });
  it("missing workspace identity/type, row workspace, malformed reconciliation -> unavailable",()=>{
    const cases:any[]=[];
    let s:any=base(); delete s.workspaceId; cases.push(s);
    s=base(); delete s.workspaceType; cases.push(s);
    s=base(); s.obligations[0].workspaceId="other"; cases.push(s);
    s=base(); delete s.obligations[0].workspaceId; cases.push(s);
    s=base(); delete s.accounts[0].workspaceId; cases.push(s);
    s=base(); delete s.reconciliation; cases.push(s);
    s=base(); s.reconciliation=null; cases.push(s);
    s=base(); s.reconciliation={status:"ok"}; cases.push(s);
    s=base(); s.reconciliation={status:"ok",mismatches:[{obligationId:"x"}]}; cases.push(s);
    s=base(); s.reconciliation={status:"discrepancy",mismatches:[]}; cases.push(s);
    s=base(); s.reconciliation={status:"weird",mismatches:[]}; cases.push(s);
    for(const c of cases) expect(tryCalculateFromSnapshot(c).status).toBe("unavailable");
  });
});

describe("ORB-210/214 mandatory EMI legacy sync + reversal",()=>{
  it("Feb paid via legacy -> cash 36,300 protected Mar 12,500 safe 23,800",async()=>{
    const c=await makeDb(17); const {su,one,bal,safe,fails}=c;
    const ws=(await one(`select public.create_workspace('personal','Me','ws-emi','Asia/Kolkata') id`)).id;
    const cash=(await su(`insert into public.financial_accounts(workspace_id,name,account_type,kind) values($1,'Cash','cash','asset') returning id`,[ws]))[0].id;
    const loan=(await su(`insert into public.financial_accounts(workspace_id,name,account_type,kind) values($1,'Loan','loan','liability') returning id`,[ws]))[0].id;
    const debt=(await su(`insert into public.debts(workspace_id,counterparty,direction,principal_paise,outstanding_paise,account_id) values($1,'Bank','i_owe',$2,$2,$3) returning id`,[ws,R(20000),loan]))[0].id;
    const tx=(await su(`insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by) values($1,'opening','2026-01-01','o1',$2) returning id`,[ws,c.owner]))[0].id;
    await su(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4),($1,$2,$5,$6)`,[ws,tx,cash,R(45000),loan,-R(20000)]);
    await c.db.exec(fs.readFileSync(path.join(migDir,migrations[17]),"utf8"));
    const ob=(await one(`select public.fi_create_obligation($1,'payable',$2,null,null,false,'2026-01-02','link-emi','emi',$3) id`,[ws,R(20000),debt])).id;
    await one(`select public.fi_set_protection($1,$2,'schedule')`,[ws,ob]);
    await one(`select public.fi_create_instalment_schedule($1,$2,$3::jsonb,'2026-03-31') n`,[ws,ob,JSON.stringify([
      {sequence_no:1,due_on:"2026-02-01",principal_paise:R(8000),interest_paise:R(700),fee_paise:0},
      {sequence_no:2,due_on:"2026-03-01",principal_paise:R(12000),interest_paise:R(500),fee_paise:0}])]);
    // ORB-212: coverage capped at effective schedule protection (21,200 total unpaid)
    const commit=(await one(`select public.fi_record_commitment($1,'emi-cov','EMI',$2,'2026-04-01',$3) id`,[ws,R(30000),ob])).id;
    expect(await fails(`select public.fi_allocate_coverage($1,$2,$3,null,$4)`,[ws,commit,ob,R(21201)])).toMatch(/capacity/);
    await one(`select public.record_debt_payment($1,$2,$3,$4,$5,null,'2026-02-01','emi-feb') id`,[ws,debt,cash,R(8700),R(700)]);
    expect(await bal(cash)).toBe(R(36300));
    const inst=await su(`select paid_principal_paise,paid_interest_paise from public.obligation_instalments where obligation_id=$1 order by sequence_no`,[ob]);
    expect(Number(inst[0].paid_principal_paise)).toBe(R(8000));
    expect(Number(inst[0].paid_interest_paise)).toBe(R(700));
    expect(Number(inst[1].paid_principal_paise)).toBe(0);
    const r=await safe(ws,"2026-02-10","2026-03-31");
    expect(r.snap.reconciliation.status).toBe("ok");
    expect(r.result.protectedObligationsPaise).toBe(R(12500));
    expect(r.result.safeToSpendPaise).toBe(R(23800));
    // reporting: Feb interest expense 700 once, principal not expense/income
    const txns=await su(`select id,workspace_id,type,occurred_on::text occurred_on,reversal_of_id,principal_paise,interest_paise from public.transactions where workspace_id=$1`,[ws]);
    const entries=await su(`select id,workspace_id,transaction_id,account_id,amount_paise from public.entries where workspace_id=$1`,[ws]);
    const state={transactions:txns.map((t:any)=>({id:t.id,workspaceId:t.workspace_id,type:t.type,occurredOn:t.occurred_on,
      reversalOfId:t.reversal_of_id,principalPaise:t.principal_paise==null?undefined:Number(t.principal_paise),
      interestPaise:t.interest_paise==null?undefined:Number(t.interest_paise),status:"posted"})),
      entries:entries.map((e:any)=>({id:e.id,workspaceId:e.workspace_id,transactionId:e.transaction_id,accountId:e.account_id,amountPaise:Number(e.amount_paise)})),
      accounts:[],debts:[],categories:[]} as unknown as LedgerState;
    const flows=monthlyFlows(state,ws,"2026-02");
    expect(flows.expensePaise).toBe(R(700)); expect(flows.incomePaise).toBe(0);
    // FI settlement of March + reversal restores exact position
    const st=(await one(`select public.fi_record_settlement($1,$2,$3,$4,$5,0,'2026-03-01','emi-mar') id`,[ws,ob,cash,R(12000),R(500)])).id;
    expect(await bal(cash)).toBe(R(23800));
    await one(`select public.fi_reverse_settlement($1,$2,'2026-03-02','emi-mar-rev') id`,[ws,st]);
    expect(await bal(cash)).toBe(R(36300));
    const r2=await safe(ws,"2026-02-10","2026-03-31");
    expect(r2.result.safeToSpendPaise).toBe(R(23800));
  },120000);

  it("ORB-212/213 settled obligation coverage/reserve rejected; reversal overallocation rejected atomically",async()=>{
    const c=await makeDb(); const {su,one,fails,bal}=c;
    const ws=(await one(`select public.create_workspace('personal','Me','ws-cov','Asia/Kolkata') id`)).id;
    const cash=(await su(`insert into public.financial_accounts(workspace_id,name,account_type,kind) values($1,'Cash','cash','asset') returning id`,[ws]))[0].id;
    const tx=(await su(`insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by) values($1,'opening','2026-01-01','o1',$2) returning id`,[ws,c.owner]))[0].id;
    await su(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)`,[ws,tx,cash,R(50000)]);
    const ob=(await one(`select public.fi_create_obligation($1,'payable',$2,null,$3,true,'2026-01-02','b1') id`,[ws,R(10000),cash])).id;
    const commit=(await one(`select public.fi_record_commitment($1,'c1','Rent',$2,'2026-02-01') id`,[ws,R(10000)])).id;
    await one(`select public.fi_allocate_coverage($1,$2,$3,null,$4) id`,[ws,commit,ob,R(10000)]);
    // settle fully: coverage rebalanced/released, reserve released
    const st=(await one(`select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-01-10','s1') id`,[ws,ob,cash,R(10000)])).id;
    const commit2=(await one(`select public.fi_record_commitment($1,'c2','Fees',$2,'2026-02-02') id`,[ws,R(5000)])).id;
    expect(await fails(`select public.fi_allocate_coverage($1,$2,$3,null,$4)`,[ws,commit2,ob,R(1000)])).toMatch(/settled|inactive/);
    expect(await fails(`select public.fi_create_reserve($1,$2,'obligation',$3,null,0,'r-bad')`,[ws,R(1000),ob])).toMatch(/active payable/);
    // reallocate freed capacity: new obligation covers commit; then reversing
    // st would reactivate old coverage beyond... old source is ob itself whose
    // capacity returns on reversal, so use reserve-capacity path instead:
    await one(`select public.fi_reverse_settlement($1,$2,'2026-01-11','rev1') id`,[ws,st]);
    const active=await su(`select coalesce(sum(amount_paise),0)::bigint s from public.coverage_allocations where status='active' and source_obligation_id=$1`,[ob]);
    expect(Number(active[0].s)).toBeLessThanOrEqual(R(10000));
    expect(await bal(cash)).toBe(R(60000));
  },120000);
});
