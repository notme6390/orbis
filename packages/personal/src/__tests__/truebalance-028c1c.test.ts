// Directive 028C.1C corrective tests ORB-214/216/222/223 (embedded PGlite;
// genuine concurrency ORB-215 BLOCKED locally - executable suite in
// supabase/tests/directive-028c1c-concurrency.mjs, not executed here).
import fs from "fs"; import path from "path"; import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { calculateTrueBalance } from "../truebalance/calculate";
import { calculateFromSnapshot } from "../truebalance/snapshot";
import { monthlyFlows, type LedgerState } from "../index";
import type { TrueBalanceInput } from "../truebalance/types";
const R = (n: number) => n * 100;
const migDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../supabase/migrations");
const migrations = fs.readdirSync(migDir).sort();

async function makeDb(count = 18) {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create schema auth; create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
    create or replace function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('test.uid',true),'')::uuid $$;`);
  for (const f of migrations.slice(0, count)) await db.exec(fs.readFileSync(path.join(migDir, f), "utf8"));
  const owner = "11111111-1111-1111-1111-111111111111";
  await db.query(`insert into auth.users(id,email) values($1,'o@example.com')`, [owner]);
  const as = async (sql: string, p: unknown[] = []) => {
    await db.query(`select set_config('test.uid',$1,false)`, [owner]);
    await db.exec(`set role authenticated`);
    try { return (await db.query(sql, p)).rows as Record<string, any>[]; }
    finally { await db.exec(`reset role`); }
  };
  const su = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows as Record<string, any>[];
  const one = async (sql: string, p: unknown[] = []) => (await as(sql, p))[0];
  const fails = async (sql: string, p: unknown[] = []) => {
    try { await as(sql, p); return ""; } catch (e) { return String((e as Error).message); }
  };
  const bal = async (a: string) =>
    Number((await su(`select coalesce(sum(amount_paise),0)::bigint b from public.entries where account_id=$1`, [a]))[0].b);
  const safe = async (ws: string, asOf: string, horizon: string) => {
    const snap = (await one(`select public.fi_truebalance_snapshot($1,$2,$3) s`, [ws, asOf, horizon])).s;
    return { snap, ...calculateFromSnapshot(snap, { remainingDays: 28 }) };
  };
  const flows = async (ws: string, month: string) => {
    const txns = await su(`select id,workspace_id,type,occurred_on::text occurred_on,reversal_of_id,principal_paise,interest_paise from public.transactions where workspace_id=$1`, [ws]);
    const entries = await su(`select id,workspace_id,transaction_id,account_id,amount_paise from public.entries where workspace_id=$1`, [ws]);
    const state = {
      transactions: txns.map((t: any) => ({ id: t.id, workspaceId: t.workspace_id, type: t.type,
        occurredOn: t.occurred_on, reversalOfId: t.reversal_of_id,
        principalPaise: t.principal_paise == null ? undefined : Number(t.principal_paise),
        interestPaise: t.interest_paise == null ? undefined : Number(t.interest_paise), status: "posted" })),
      entries: entries.map((e: any) => ({ id: e.id, workspaceId: e.workspace_id, transactionId: e.transaction_id,
        accountId: e.account_id, amountPaise: Number(e.amount_paise) })),
      accounts: [], debts: [], categories: [],
    } as unknown as LedgerState;
    return monthlyFlows(state, ws, month);
  };
  const seedCash = async (ws: string, amount: number, key = "o1") => {
    const cash = (await su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
      values($1,'Cash','cash','asset') returning id`, [ws]))[0].id;
    const tx = (await su(`insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by)
      values($1,'opening','2026-01-01',$2,$3) returning id`, [ws, key, owner]))[0].id;
    await su(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)`,
      [ws, tx, cash, amount]);
    return cash;
  };
  return { db, owner, as, su, one, fails, bal, safe, flows, seedCash };
}

const base = (p: Partial<TrueBalanceInput>): TrueBalanceInput => ({
  asOf: "2026-01-21", horizonEnd: "2026-02-21", remainingDays: 31,
  accounts: [{ id: "a1", kind: "cash", grossPaise: R(45000), eligible: true }],
  obligations: [], reserves: [], commitments: [], ...p,
});
const emi = (p: object) => ({ id: "o1", classification: "emi" as const, protectionMode: "schedule" as const,
  outstandingPaise: R(30000), ...p });

describe("ORB-214 trusted schedule completeness", () => {
  it("mandatory: cash 45k, EMI 30k, overdue 100, no instalments/completeness -> unavailable", () => {
    let code = "";
    try { calculateTrueBalance(base({ obligations: [emi({ overduePaise: R(100) })] })); }
    catch (e: any) { code = e.code; }
    expect(code).toBe("INSUFFICIENT_INFORMATION");
  });
  it("scheduleStatus available alone does not establish completeness", () => {
    expect(() => calculateTrueBalance(base({ obligations: [emi({ overduePaise: R(100), scheduleStatus: "available" })] })))
      .toThrow(/completeness evidence/);
  });
  it("explicit completeness through horizon protects overdue summary exactly", () => {
    const x = calculateTrueBalance(base({ obligations: [emi({
      overduePaise: R(100), scheduleCompleteness: "complete", scheduleCompleteThrough: "2026-02-21" })] }));
    expect(x.protectedObligationsPaise).toBe(R(100));
    expect(x.safeToSpendPaise).toBe(R(44900));
  });
  it("completeness ending before horizon is unavailable", () => {
    expect(() => calculateTrueBalance(base({ obligations: [emi({
      overduePaise: R(100), scheduleCompleteness: "complete", scheduleCompleteThrough: "2026-02-01" })] })))
      .toThrow(/INSUFFICIENT|completeness|before horizon/);
  });
  it("verified-empty and explicit partial policies preserved", () => {
    expect(calculateTrueBalance(base({ obligations: [emi({ scheduleCompleteness: "verified_empty", instalments: [] })] }))
      .safeToSpendPaise).toBe(R(45000));
    const x = calculateTrueBalance(base({ obligations: [{ id: "o1", classification: "emi",
      protectionMode: "explicit_partial", outstandingPaise: R(30000), protectedPaise: R(5000), overduePaise: R(100) }] }));
    expect(x.safeToSpendPaise).toBe(R(40000));
  });
  it("standalone instalment collection remains compatible", () => {
    const x = calculateTrueBalance(base({ obligations: [emi({ outstandingPaise: R(20000), instalments: [
      { id: "i1", dueOn: "2026-02-01", amountPaise: R(8700) }] })] }));
    expect(x.safeToSpendPaise).toBe(R(45000) - R(8700));
  });
});

describe("ORB-222 legacy payment + legacy reversal integration", () => {
  it("45k/20k EMI: legacy Feb payment, legacy reversal restores exact original position", async () => {
    const c = await makeDb(17); const { su, one, bal, safe, fails, flows } = c;
    const ws = (await one(`select public.create_workspace('personal','Me','ws-222','Asia/Kolkata') id`)).id;
    const cash = await c.seedCash(ws, R(45000));
    const loan = (await su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
      values($1,'Loan','loan','liability') returning id`, [ws]))[0].id;
    const debt = (await su(`insert into public.debts(workspace_id,counterparty,direction,principal_paise,outstanding_paise,account_id)
      values($1,'Bank','i_owe',$2,$2,$3) returning id`, [ws, R(20000), loan]))[0].id;
    const tx = (await su(`insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by)
      values($1,'opening','2026-01-01','o-loan',$2) returning id`, [ws, c.owner]))[0].id;
    await su(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)`,
      [ws, tx, loan, -R(20000)]);
    await c.db.exec(fs.readFileSync(path.join(migDir, migrations[17]), "utf8"));
    const ob = (await one(`select public.fi_create_obligation($1,'payable',$2,null,null,false,'2026-01-02','link-222','emi',$3) id`,
      [ws, R(20000), debt])).id;
    await one(`select public.fi_set_protection($1,$2,'schedule')`, [ws, ob]);
    await one(`select public.fi_create_instalment_schedule($1,$2,$3::jsonb,'2026-03-31') n`, [ws, ob, JSON.stringify([
      { sequence_no: 1, due_on: "2026-02-01", principal_paise: R(8000), interest_paise: R(700), fee_paise: 0 },
      { sequence_no: 2, due_on: "2026-03-01", principal_paise: R(12000), interest_paise: R(500), fee_paise: 0 }])]);
    const before = await safe(ws, "2026-01-21", "2026-02-21");
    expect(before.result.safeToSpendPaise).toBe(R(36300));
    const payTx = (await one(`select public.record_debt_payment($1,$2,$3,$4,$5,null,'2026-02-01','emi-feb-222') id`,
      [ws, debt, cash, R(8700), R(700)])).id;
    expect(await bal(cash)).toBe(R(36300));
    const mid = await safe(ws, "2026-02-10", "2026-03-31");
    expect(mid.result.protectedObligationsPaise).toBe(R(12500));
    expect(mid.result.safeToSpendPaise).toBe(R(23800));
    expect((await flows(ws, "2026-02")).expensePaise).toBe(R(700));
    expect((await flows(ws, "2026-02")).incomePaise).toBe(0);
    // provenance recorded exactly
    const prov = (await su(`select * from public.fi_legacy_payment_sync where transaction_id=$1`, [payTx]))[0];
    expect(prov).toBeTruthy();
    expect(Number(prov.principal_paise)).toBe(R(8000));
    expect(prov.instalment_allocation).toHaveLength(1);
    // legacy reversal in March: Feb reporting preserved, March negates interest
    const revTx = (await one(`select public.reverse_transaction($1,'paid in error','emi-feb-rev','2026-03-05') id`, [payTx])).id;
    expect(await bal(cash)).toBe(R(45000));
    expect(await bal(loan)).toBe(-R(20000));
    const drow = (await su(`select outstanding_paise from public.debts where id=$1`, [debt]))[0];
    expect(Number(drow.outstanding_paise)).toBe(R(20000));
    const orow = (await su(`select outstanding_principal_paise,status from public.financial_obligations where id=$1`, [ob]))[0];
    expect(Number(orow.outstanding_principal_paise)).toBe(R(20000));
    expect(orow.status).toBe("active");
    const inst = await su(`select paid_principal_paise,paid_interest_paise from public.obligation_instalments
      where obligation_id=$1 order by sequence_no`, [ob]);
    expect(Number(inst[0].paid_principal_paise)).toBe(0);
    expect(Number(inst[0].paid_interest_paise)).toBe(0);
    const after = await safe(ws, "2026-01-21", "2026-02-21");
    expect(after.result.safeToSpendPaise).toBe(before.result.safeToSpendPaise);
    expect(after.snap.reconciliation.status).toBe("ok");
    expect((await flows(ws, "2026-02")).expensePaise).toBe(R(700)); // historical month intact
    expect((await flows(ws, "2026-03")).expensePaise).toBe(-R(700)); // interest-expense reversal
    // idempotent replay: same key/payload returns same reversal, no double restore
    const replay = (await one(`select public.reverse_transaction($1,'paid in error','emi-feb-rev','2026-03-05') id`, [payTx])).id;
    expect(replay).toBe(revTx);
    expect(await bal(cash)).toBe(R(45000));
    // second reversal with new key rejected
    expect(await fails(`select public.reverse_transaction($1,'again','emi-feb-rev2','2026-03-06')`, [payTx]))
      .toMatch(/already reversed/);
    // FI-managed settlement cannot be reversed through legacy pathway
    const st = (await one(`select public.fi_record_settlement($1,$2,$3,$4,$5,0,'2026-03-10','fi-222') id`,
      [ws, ob, cash, R(1000), R(100)])).id;
    const stTx = (await su(`select transaction_id from public.settlement_events where id=$1`, [st]))[0].transaction_id;
    const cashBefore = await bal(cash);
    expect(await fails(`select public.reverse_transaction($1,'legacy attempt','legacy-fi-rev','2026-03-11')`, [stTx]))
      .toMatch(/fi_reverse_settlement/);
    expect(await bal(cash)).toBe(cashBefore);
    await one(`select public.fi_reverse_settlement($1,$2,'2026-03-12','fi-222-rev') id`, [ws, st]);
    expect(await bal(cash)).toBe(R(45000));
  }, 120000);

  it("legacy payment without provenance (pre-FI) reversal blocked, not reconstructed", async () => {
    const c = await makeDb(17); const { su, one, fails, bal } = c;
    const ws = (await one(`select public.create_workspace('personal','Me','ws-222b','Asia/Kolkata') id`)).id;
    const cash = await c.seedCash(ws, R(45000));
    const loan = (await su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
      values($1,'Loan','loan','liability') returning id`, [ws]))[0].id;
    const debt = (await su(`insert into public.debts(workspace_id,counterparty,direction,principal_paise,outstanding_paise,account_id)
      values($1,'Bank','i_owe',$2,$2,$3) returning id`, [ws, R(20000), loan]))[0].id;
    const tx = (await su(`insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by)
      values($1,'opening','2026-01-01','o-loan',$2) returning id`, [ws, c.owner]))[0].id;
    await su(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)`,
      [ws, tx, loan, -R(20000)]);
    // payment BEFORE migration 18: no provenance can exist
    const payTx = (await one(`select public.record_debt_payment($1,$2,$3,$4,$5,null,'2026-02-01','pre-fi-pay') id`,
      [ws, debt, cash, R(8700), R(700)])).id;
    await c.db.exec(fs.readFileSync(path.join(migDir, migrations[17]), "utf8"));
    const ob = (await one(`select public.fi_create_obligation($1,'payable',$2,null,null,false,'2026-02-02','link-222b','emi',$3) id`,
      [ws, R(12000), debt])).id;
    expect(ob).toBeTruthy();
    expect(await fails(`select public.reverse_transaction($1,'undo','pre-fi-rev','2026-02-03')`, [payTx]))
      .toMatch(/provenance unavailable/);
    expect(await bal(cash)).toBe(R(36300)); // unchanged, atomic rejection
  }, 120000);
});

describe("ORB-212/213/223 coverage and reversal parity", () => {
  it("settlement releases multiple coverages, reallocation conflicts, atomic rejection, resolve, reversal succeeds", async () => {
    const c = await makeDb(); const { su, one, fails, bal } = c;
    const ws = (await one(`select public.create_workspace('personal','Me','ws-223','Asia/Kolkata') id`)).id;
    const cash = await c.seedCash(ws, R(100000));
    const ob = (await one(`select public.fi_create_obligation($1,'payable',$2,null,$3,true,'2026-01-02','b223') id`,
      [ws, R(20000), cash])).id;
    await one(`select public.fi_create_reserve($1,$2,'obligation',$3,$4,$5,'r223') id`,
      [ws, R(5000), ob, cash, R(5000)]);
    const covIds: string[] = [];
    for (const [key, amt] of [["c1", 6000], ["c2", 6000], ["c3", 8000]] as const) {
      const commit = (await one(`select public.fi_record_commitment($1,$2,$3,$4,'2026-02-01') id`,
        [ws, key, key, R(amt)])).id;
      covIds.push((await one(`select public.fi_allocate_coverage($1,$2,$3,null,$4) id`,
        [ws, commit, ob, R(amt)])).id);
    }
    const st = (await one(`select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-01-10','s223') id`,
      [ws, ob, cash, R(10000)])).id;
    const released = (await su(`select released_coverage_ids from public.settlement_events where id=$1`, [st]))[0]
      .released_coverage_ids as string[];
    expect(released).toHaveLength(2); // combined multiple allocations released
    // reallocate freed capacity to another commitment
    const commit5 = (await one(`select public.fi_record_commitment($1,'c5','c5',$2,'2026-02-01') id`, [ws, R(4000)])).id;
    const cov5 = (await one(`select public.fi_allocate_coverage($1,$2,$3,null,$4) id`, [ws, commit5, ob, R(4000)])).id;
    const cashBefore = await bal(cash);
    const rowsBefore = await su(`select id,status from public.coverage_allocations order by created_at,id`);
    expect(await fails(`select public.fi_reverse_settlement($1,$2,'2026-01-11','rev223')`, [ws, st]))
      .toMatch(/overallocate coverage/);
    // atomic: every financial row unchanged
    expect(await bal(cash)).toBe(cashBefore);
    expect(await su(`select id,status from public.coverage_allocations order by created_at,id`)).toEqual(rowsBefore);
    const orow = (await su(`select outstanding_principal_paise from public.financial_obligations where id=$1`, [ob]))[0];
    expect(Number(orow.outstanding_principal_paise)).toBe(R(10000));
    const srow = (await su(`select status from public.settlement_events where id=$1`, [st]))[0];
    expect(srow.status).toBe("posted");
    // resolve conflict through owner RPC, then reversal succeeds exactly
    await one(`select public.fi_release_coverage($1,$2)`, [ws, cov5]);
    await one(`select public.fi_reverse_settlement($1,$2,'2026-01-12','rev223b') id`, [ws, st]);
    const active = await su(`select coalesce(sum(amount_paise),0)::bigint s from public.coverage_allocations
      where status='active' and source_obligation_id=$1`, [ob]);
    expect(Number(active[0].s)).toBe(R(20000));
    expect(await bal(cash)).toBe(R(120000));
  }, 120000);

  it("combined reserve+coverage reactivation with restricted overlap restores Safe-to-Spend", async () => {
    const c = await makeDb(); const { one, safe } = c;
    const ws = (await one(`select public.create_workspace('personal','Me','ws-223b','Asia/Kolkata') id`)).id;
    const cash = await c.seedCash(ws, R(45000));
    const ob = (await one(`select public.fi_create_obligation($1,'payable',$2,null,$3,true,'2026-01-02','b223b') id`,
      [ws, R(20000), cash])).id;
    await one(`select public.fi_create_reserve($1,$2,'obligation',$3,$4,$5,'r223b') id`,
      [ws, R(20000), ob, cash, R(5000)]);
    const commit = (await one(`select public.fi_record_commitment($1,'c1','Loan',$2,'2026-03-01') id`, [ws, R(20000)])).id;
    await one(`select public.fi_allocate_coverage($1,$2,$3,null,$4) id`, [ws, commit, ob, R(20000)]);
    const before = await safe(ws, "2026-01-21", "2026-02-28");
    expect(before.result.safeToSpendPaise).toBe(R(45000));
    const st = (await one(`select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-01-25','s223b') id`,
      [ws, ob, cash, R(20000)])).id;
    await one(`select public.fi_reverse_settlement($1,$2,'2026-01-26','rev223c') id`, [ws, st]);
    const after = await safe(ws, "2026-01-21", "2026-02-28");
    expect(after.result.safeToSpendPaise).toBe(R(45000));
    expect(after.result.restrictedPaise).toBe(R(5000));
    expect(after.snap.reconciliation.status).toBe("ok");
  }, 120000);

  it("SQL schedule coverage capacity bounded by commitment due date (engine parity)", async () => {
    const c = await makeDb(); const { one, fails } = c;
    const ws = (await one(`select public.create_workspace('personal','Me','ws-223c','Asia/Kolkata') id`)).id;
    const cash = await c.seedCash(ws, R(100000));
    const ob = (await one(`select public.fi_create_obligation($1,'payable',$2,null,$3,true,'2026-01-02','b223c','emi') id`,
      [ws, R(20000), cash])).id;
    await one(`select public.fi_set_protection($1,$2,'schedule')`, [ws, ob]);
    await one(`select public.fi_create_instalment_schedule($1,$2,$3::jsonb,'2026-03-31') n`, [ws, ob, JSON.stringify([
      { sequence_no: 1, due_on: "2026-02-01", principal_paise: R(8000), interest_paise: R(700), fee_paise: 0 },
      { sequence_no: 2, due_on: "2026-03-01", principal_paise: R(12000), interest_paise: R(500), fee_paise: 0 }])]);
    // commitment due in Feb cannot claim March instalment protection
    const commit = (await one(`select public.fi_record_commitment($1,'feb','Feb',$2,'2026-02-15') id`, [ws, R(20000)])).id;
    expect(await fails(`select public.fi_allocate_coverage($1,$2,$3,null,$4)`, [ws, commit, ob, R(8701)]))
      .toMatch(/capacity/);
    await one(`select public.fi_allocate_coverage($1,$2,$3,null,$4) id`, [ws, commit, ob, R(8700)]);
  }, 120000);
});

describe("ORB-216 reporting verification", () => {
  it("borrowing/lending/principal excluded; interest once; reversals and history exact", async () => {
    const c = await makeDb(); const { one, bal, flows } = c;
    const ws = (await one(`select public.create_workspace('personal','Me','ws-216','Asia/Kolkata') id`)).id;
    const cash = await c.seedCash(ws, R(50000));
    const borrow = (await one(`select public.fi_create_obligation($1,'payable',$2,null,$3,true,'2026-01-02','borrow216') id`,
      [ws, R(30000), cash])).id;
    expect(await bal(cash)).toBe(R(80000));
    expect(await flows(ws, "2026-01")).toEqual({ incomePaise: 0, expensePaise: 0 }); // borrowing not income
    const lend = (await one(`select public.fi_create_obligation($1,'receivable',$2,null,$3,true,'2026-01-03','lend216','personal_lending') id`,
      [ws, R(20000), cash])).id;
    expect(await bal(cash)).toBe(R(60000));
    expect(await flows(ws, "2026-01")).toEqual({ incomePaise: 0, expensePaise: 0 }); // lending not expense
    // mandatory receivable: 8,000 principal + 200 interest = 8,200 cash, 200 income
    const collect = (await one(`select public.fi_record_settlement($1,$2,$3,$4,$5,0,'2026-01-10','collect216') id`,
      [ws, lend, cash, R(8000), R(200)])).id;
    expect(await bal(cash)).toBe(R(68200));
    expect(await flows(ws, "2026-01")).toEqual({ incomePaise: R(200), expensePaise: 0 });
    // interest-income reversal
    await one(`select public.fi_reverse_settlement($1,$2,'2026-01-11','collect216-rev') id`, [ws, collect]);
    expect(await bal(cash)).toBe(R(60000));
    expect(await flows(ws, "2026-01")).toEqual({ incomePaise: 0, expensePaise: 0 });
    await one(`select public.fi_record_settlement($1,$2,$3,$4,$5,0,'2026-01-12','collect216b') id`,
      [ws, lend, cash, R(8000), R(200)]);
    // partial repayment principal+interest
    const repay = (await one(`select public.fi_record_settlement($1,$2,$3,$4,$5,0,'2026-01-15','repay216') id`,
      [ws, borrow, cash, R(10000), R(500)])).id;
    expect(await bal(cash)).toBe(R(57700));
    expect(await flows(ws, "2026-01")).toEqual({ incomePaise: R(200), expensePaise: R(500) });
    // reserve create/release: no reporting effect
    const reserve = (await one(`select public.fi_create_reserve($1,$2,'emergency',null,null,0,'res216') id`,
      [ws, R(5000)])).id;
    await one(`select public.fi_release_reserve($1,$2)`, [ws, reserve]);
    expect(await flows(ws, "2026-01")).toEqual({ incomePaise: R(200), expensePaise: R(500) });
    // interest-expense reversal in Feb; Jan history preserved
    await one(`select public.fi_reverse_settlement($1,$2,'2026-02-02','repay216-rev') id`, [ws, repay]);
    expect(await flows(ws, "2026-01")).toEqual({ incomePaise: R(200), expensePaise: R(500) });
    expect(await flows(ws, "2026-02")).toEqual({ incomePaise: 0, expensePaise: -R(500) });
    expect(await bal(cash)).toBe(R(68200));
    // complete repayment: principal never expense
    await one(`select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-02-10','repay216-full') id`,
      [ws, borrow, cash, R(30000)]);
    expect(await bal(cash)).toBe(R(38200));
    expect(await flows(ws, "2026-02")).toEqual({ incomePaise: 0, expensePaise: -R(500) });
    expect(await flows(ws, "2026-03")).toEqual({ incomePaise: 0, expensePaise: 0 });
  }, 120000);
});
