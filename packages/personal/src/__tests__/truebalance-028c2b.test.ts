// Directive 028C.2B ORB-227 statement settlement integrity.
// Route: isolated embedded PostgreSQL (PGlite) -> settlement RPC ->
// fi_truebalance_snapshot -> typed adapter -> calculateTrueBalance.
// Embedded evidence only; NOT connected Supabase/JWT, NOT concurrency.
import fs from "fs"; import path from "path"; import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { calculateFromSnapshot } from "../truebalance/snapshot";
import { calculateTrueBalance } from "../truebalance/calculate";

const R = (n: number) => n * 100;
const migDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../supabase/migrations");
const migrations = fs.readdirSync(migDir).sort();
const OWNER = "11111111-1111-1111-1111-111111111111";
const MEMBER = "22222222-2222-2222-2222-222222222222";

async function makeDb() {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create schema auth; create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
    create or replace function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('test.uid',true),'')::uuid $$;`);
  for (const f of migrations.slice(0, 18)) await db.exec(fs.readFileSync(path.join(migDir, f), "utf8"));
  await db.query(`insert into auth.users(id,email) values($1,'o@example.com'),($2,'m@example.com')`, [OWNER, MEMBER]);
  const as = async (uid: string, sql: string, p: unknown[] = []) => {
    await db.query(`select set_config('test.uid',$1,false)`, [uid]);
    await db.exec(`set role authenticated`);
    try { return (await db.query(sql, p)).rows as Record<string, any>[]; }
    finally { await db.exec(`reset role`); } };
  const su = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows as Record<string, any>[];
  const one = async (sql: string, p: unknown[] = [], uid = OWNER) => (await as(uid, sql, p))[0];
  const fails = async (sql: string, p: unknown[] = [], uid = OWNER) => {
    try { await as(uid, sql, p); return ""; } catch (e) { return String((e as Error).message); } };
  const bal = async (acct: string) => Number((await su(
    `select coalesce(sum(amount_paise),0)::bigint b from public.entries where account_id=$1`, [acct]))[0].b);
  const safe = async (ws: string, asOf = "2026-01-21", horizon = "2026-02-21") => {
    const snap = (await one(`select public.fi_truebalance_snapshot($1,$2,$3) s`, [ws, asOf, horizon])).s;
    return { snap, result: calculateFromSnapshot(snap, { remainingDays: 31 }).result };
  };
  let seq = 0;
  // Card fixture: opening cash, pre-existing card liability (no new cash),
  // current statement recorded via fi_record_statement.
  const card = async (cashAmt: number, outstanding: number, billed: number, dueOn = "2026-02-01") => {
    seq += 1;
    const ws = (await one(`select public.create_workspace('personal','Me',$1,'Asia/Kolkata') id`, [`ws-c2b-${seq}`])).id;
    const cash = (await su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
      values($1,'Cash','cash','asset') returning id`, [ws]))[0].id;
    const tx = (await su(`insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by)
      values($1,'opening','2026-01-01',$2,$3) returning id`, [ws, `open-c2b-${seq}`, OWNER]))[0].id;
    await su(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)`,
      [ws, tx, cash, cashAmt]);
    const ob = (await one(
      `select public.fi_create_obligation($1,'payable',$2,null,null,false,'2026-01-02',$3,'credit_card_statement',null) id`,
      [ws, outstanding, `card-${seq}`])).id;
    const stmt = (await one(
      `select public.fi_record_statement($1,$2,$3,$4,$5,$6) id`,
      [ws, ob, billed, dueOn < "2026-01-15" ? "2025-12-15" : "2026-01-15", dueOn, `stmt-${seq}`])).id;
    const settle = (principal: number, interest: number, fee: number, key: string, on = "2026-01-25") =>
      one(`select public.fi_record_settlement($1,$2,$3,$4,$5,$6,$7,$8) id`,
        [ws, ob, cash, principal, interest, fee, on, key]);
    const obRow = async () => (await su(`select * from public.financial_obligations where id=$1`, [ob]))[0];
    const stmtRow = async (id = stmt) => (await su(`select * from public.obligation_statements where id=$1`, [id]))[0];
    return { ws, cash, ob, stmt, settle, obRow, stmtRow };
  };
  return { db, as, su, one, fails, bal, safe, card };
}

describe("ORB-227 mandatory statement scenario (integrated)", () => {
  it("45k cash / 20k outstanding / 10k statement: pay 4k then 6k, safe stays 35k", async () => {
    const c = await makeDb();
    const { ws, cash, ob, settle, obRow, stmtRow } = await c.card(R(45000), R(20000), R(10000));
    let r = await c.safe(ws);
    expect(r.result.safeToSpendPaise).toBe(R(35000));
    expect(r.snap.obligations[0].statementBilledPaise).toBe(R(10000));
    expect(r.snap.obligations[0].unbilledPaise).toBe(R(10000));

    const s1 = (await settle(R(4000), 0, 0, "pay-4k")).id;
    expect(await c.bal(cash)).toBe(R(41000));
    expect(Number((await obRow()).outstanding_principal_paise)).toBe(R(16000));
    expect(Number((await obRow()).statement_due_paise)).toBe(R(6000));
    expect(Number((await stmtRow()).paid_paise)).toBe(R(4000));
    r = await c.safe(ws);
    expect(r.result.safeToSpendPaise).toBe(R(35000));
    expect(r.snap.obligations[0].unbilledPaise).toBe(R(10000));
    const ev = (await c.su(`select * from public.settlement_events where id=$1`, [s1]))[0];
    expect(Number(ev.statement_principal_paise)).toBe(R(4000));
    expect(Number(ev.unbilled_principal_paise)).toBe(0);

    await settle(R(6000), 0, 0, "pay-6k");
    expect(await c.bal(cash)).toBe(R(35000));
    expect(Number((await obRow()).outstanding_principal_paise)).toBe(R(10000));
    expect(Number((await obRow()).statement_due_paise)).toBe(0);
    r = await c.safe(ws);
    expect(r.result.safeToSpendPaise).toBe(R(35000));
    expect(r.snap.reconciliation.status).toBe("ok");
    await c.db.close();
  }, 120000);

  it("exceeding statement within total allocates unbilled; above total rejected; replay idempotent", async () => {
    const c = await makeDb();
    const { ws, cash, settle, obRow } = await c.card(R(45000), R(20000), R(10000));
    const s = (await settle(R(15000), 0, 0, "pay-15k")).id;
    const ev = (await c.su(`select * from public.settlement_events where id=$1`, [s]))[0];
    expect(Number(ev.statement_principal_paise)).toBe(R(10000));
    expect(Number(ev.unbilled_principal_paise)).toBe(R(5000));
    expect(Number((await obRow()).outstanding_principal_paise)).toBe(R(5000));
    expect((await c.safe(ws)).result.safeToSpendPaise).toBe(R(30000));
    const replay = (await settle(R(15000), 0, 0, "pay-15k")).id;
    expect(replay).toBe(s);
    expect(await c.bal(cash)).toBe(R(30000));
    expect(await c.fails(`select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-01-26','pay-over')`,
      [ws, (await obRow()).id, cash, R(5001)])).toMatch(/exceeds outstanding/);
    await c.db.close();
  }, 120000);

  it("partial and complete reversal restore statement exactly; double reversal rejected", async () => {
    const c = await makeDb();
    const { ws, cash, settle, obRow, stmtRow } = await c.card(R(45000), R(20000), R(10000));
    const s1 = (await settle(R(4000), 0, 0, "r-pay-4k")).id;
    await c.one(`select public.fi_reverse_settlement($1,$2,'2026-01-27','r-rev-4k') id`, [ws, s1]);
    expect(await c.bal(cash)).toBe(R(45000));
    expect(Number((await obRow()).statement_due_paise)).toBe(R(10000));
    expect(Number((await stmtRow()).paid_paise)).toBe(0);
    expect((await c.safe(ws)).result.safeToSpendPaise).toBe(R(35000));
    expect(await c.fails(`select public.fi_reverse_settlement($1,$2,'2026-01-28','r-rev-again')`, [ws, s1]))
      .toMatch(/already reversed/);
    const s2 = (await settle(R(10000), 0, 0, "r-pay-full")).id;
    expect(Number((await obRow()).statement_due_paise)).toBe(0);
    await c.one(`select public.fi_reverse_settlement($1,$2,'2026-01-29','r-rev-full') id`, [ws, s2]);
    expect(Number((await obRow()).outstanding_principal_paise)).toBe(R(20000));
    expect(Number((await obRow()).statement_due_paise)).toBe(R(10000));
    expect((await c.safe(ws)).result.safeToSpendPaise).toBe(R(35000));
    await c.db.close();
  }, 120000);

  it("rollover supersedes history; reversal after rollover restores historical statement, current untouched", async () => {
    const c = await makeDb();
    const { ws, cash, ob, stmt, settle, obRow, stmtRow } = await c.card(R(45000), R(20000), R(10000));
    const s1 = (await settle(R(4000), 0, 0, "roll-pay")).id;
    const stmt2 = (await c.one(
      `select public.fi_record_statement($1,$2,$3,'2026-02-15','2026-03-01','stmt-roll-2') id`,
      [ws, ob, R(16000)])).id;
    const old = await stmtRow(stmt);
    expect(old.status).toBe("superseded");
    expect(Number(old.billed_paise)).toBe(R(10000));
    expect(Number(old.paid_paise)).toBe(R(4000));
    expect(Number(old.superseded_remaining_paise)).toBe(R(6000));
    expect(Number((await obRow()).statement_due_paise)).toBe(R(16000));
    // replay of rollover idempotent; payload conflict rejected
    expect((await c.one(`select public.fi_record_statement($1,$2,$3,'2026-02-15','2026-03-01','stmt-roll-2') id`,
      [ws, ob, R(16000)])).id).toBe(stmt2);
    expect(await c.fails(`select public.fi_record_statement($1,$2,$3,'2026-02-15','2026-03-01','stmt-roll-2')`,
      [ws, ob, R(15000)])).toMatch(/different payload/);
    // billed above total payable rejected
    expect(await c.fails(`select public.fi_record_statement($1,$2,$3,'2026-03-15','2026-04-01','stmt-roll-3')`,
      [ws, ob, R(16001)])).toMatch(/RECONCILIATION_REQUIRED/);
    // reverse pre-rollover payment: historical paid restored, current stays
    await c.one(`select public.fi_reverse_settlement($1,$2,'2026-02-20','roll-rev') id`, [ws, s1]);
    expect(await c.bal(cash)).toBe(R(45000));
    expect(Number((await obRow()).outstanding_principal_paise)).toBe(R(20000));
    expect(Number((await stmtRow(stmt)).paid_paise)).toBe(0);
    expect((await stmtRow(stmt)).status).toBe("superseded");
    expect(Number((await obRow()).statement_due_paise)).toBe(R(16000));
    const r = await c.safe(ws, "2026-02-21", "2026-03-21");
    expect(r.snap.obligations[0].unbilledPaise).toBe(R(4000));
    expect(r.result.safeToSpendPaise).toBe(R(29000));
    await c.db.close();
  }, 120000);

  it("overdue statement protected after horizon; interest/fee allocation and classification", async () => {
    const c = await makeDb();
    const { ws, cash, ob, settle, obRow } = await c.card(R(45000), R(20000), R(10000), "2026-01-10");
    await c.su(`update public.financial_obligations set interest_payable_paise=$1, fees_payable_paise=$2 where id=$3`,
      [R(500), R(100), ob]);
    // statement billed 10000 = principal 9400 + interest 500 + fee 100 within it;
    // total payable 20600, unbilled 10600. Snapshot asOf after due date.
    let r = await c.safe(ws, "2026-01-21", "2026-01-21");
    expect(r.snap.obligations[0].overduePaise).toBe(R(10000));
    expect(r.result.protectedObligationsPaise).toBe(R(10000));
    const s = (await settle(R(9400), R(500), R(100), "od-pay")).id;
    const ev = (await c.su(`select * from public.settlement_events where id=$1`, [s]))[0];
    expect(Number(ev.statement_interest_paise)).toBe(R(500));
    expect(Number(ev.statement_fee_paise)).toBe(R(100));
    expect(Number(ev.statement_principal_paise)).toBe(R(9400));
    const tx = (await c.su(`select * from public.transactions where id=$1`, [ev.transaction_id]))[0];
    expect(Number(tx.principal_paise)).toBe(R(9400));
    expect(Number(tx.interest_paise)).toBe(R(600)); // interest+fees expense portion, once
    expect(Number((await obRow()).statement_due_paise)).toBe(0);
    expect(Number((await obRow()).interest_payable_paise)).toBe(0);
    expect(await c.bal(cash)).toBe(R(35000));
    r = await c.safe(ws, "2026-01-21", "2026-02-21");
    expect(r.result.safeToSpendPaise).toBe(R(35000));
    await c.db.close();
  }, 120000);

  it("linked reserve released on statement completion; reversal conflict rejects atomically then succeeds", async () => {
    const c = await makeDb();
    const { ws, cash, ob, settle, obRow } = await c.card(R(45000), R(20000), R(10000));
    const savings = (await c.su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
      values($1,'Savings','savings','asset') returning id`, [ws]))[0].id;
    const tx = (await c.su(`insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by)
      values($1,'opening','2026-01-01','open-sav',$2) returning id`, [ws, OWNER]))[0].id;
    await c.su(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)`,
      [ws, tx, savings, R(10000)]);
    const reserve = (await c.one(`select public.fi_create_reserve($1,$2,'obligation',$3,$4,$5,'res-stmt') id`,
      [ws, R(10000), ob, savings, R(10000)])).id;
    const s = (await settle(R(10000), 0, 0, "res-pay")).id;
    let rrow = (await c.su(`select * from public.reserve_allocations where id=$1`, [reserve]))[0];
    expect(rrow.status).toBe("released");
    expect(rrow.statement_id).toBeTruthy();
    // reallocate restricted capacity elsewhere
    const reserve2 = (await c.one(`select public.fi_create_reserve($1,$2,'emergency',null,$3,$4,'res-other') id`,
      [ws, R(10000), savings, R(10000)])).id;
    const cashBefore = await c.bal(cash);
    expect(await c.fails(`select public.fi_reverse_settlement($1,$2,'2026-01-27','res-rev')`, [ws, s]))
      .toMatch(/overallocate restricted/);
    // atomic: nothing changed
    expect(await c.bal(cash)).toBe(cashBefore);
    expect(Number((await obRow()).statement_due_paise)).toBe(0);
    await c.one(`select public.fi_release_reserve($1,$2)`, [ws, reserve2]);
    await c.one(`select public.fi_reverse_settlement($1,$2,'2026-01-28','res-rev-2') id`, [ws, s]);
    rrow = (await c.su(`select * from public.reserve_allocations where id=$1`, [reserve]))[0];
    expect(rrow.status).toBe("active");
    expect(Number((await obRow()).statement_due_paise)).toBe(R(10000));
    await c.db.close();
  }, 120000);

  it("coverage against statement shrinks with payment and is released beyond remaining", async () => {
    const c = await makeDb();
    const { ws, ob, settle } = await c.card(R(45000), R(20000), R(10000));
    const commit = (await c.one(`select public.fi_record_commitment($1,'card-feb','Card bill',$2,'2026-02-01',$3) id`,
      [ws, R(10000), ob])).id;
    await c.one(`select public.fi_allocate_coverage($1,$2,$3,null,$4) id`, [ws, commit, ob, R(10000)]);
    await settle(R(4000), 0, 0, "cov-pay");
    const active = (await c.su(`select coalesce(sum(amount_paise),0)::bigint s from public.coverage_allocations
      where commitment_id=$1 and status='active'`, [commit]))[0];
    expect(Number(active.s)).toBe(0); // whole 10k row released: capacity now 6k < row
    const r = await c.safe(ws);
    // commitment now uncovered 10k, statement remaining 6k protected: no double count beyond that
    expect(r.result.safeToSpendPaise).toBe(R(41000) - R(6000) - R(10000));
    await c.db.close();
  }, 120000);

  it("statement obligation without recorded statement: settlement blocked reconciliation-required; member denied", async () => {
    const c = await makeDb();
    const ws = (await c.one(`select public.create_workspace('personal','Me','ws-nostmt','Asia/Kolkata') id`)).id;
    await c.su(`insert into public.workspace_memberships(workspace_id,user_id,role) values($1,$2,'member')`, [ws, MEMBER]);
    const cash = (await c.su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
      values($1,'Cash','cash','asset') returning id`, [ws]))[0].id;
    const ob = (await c.one(
      `select public.fi_create_obligation($1,'payable',$2,null,null,false,'2026-01-02','card-nostmt','credit_card_statement',null) id`,
      [ws, R(20000)])).id;
    expect(await c.fails(`select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-01-25','nostmt-pay')`,
      [ws, ob, cash, R(1000)])).toMatch(/RECONCILIATION_REQUIRED/);
    expect(await c.fails(`select public.fi_record_statement($1,$2,$3,'2026-01-15','2026-02-01','stmt-member')`,
      [ws, ob, R(10000)], MEMBER)).toMatch(/owner-only/);
    const n = Number((await c.as(MEMBER, `select count(*) n from public.obligation_statements where workspace_id=$1`, [ws]))[0].n);
    expect(n).toBe(0);
    await c.db.close();
  }, 120000);

  it("legacy debt payment allocates to statement; legacy reversal restores it", async () => {
    const c = await makeDb();
    const ws = (await c.one(`select public.create_workspace('personal','Me','ws-legacy-card','Asia/Kolkata') id`)).id;
    const cash = (await c.su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
      values($1,'Cash','cash','asset') returning id`, [ws]))[0].id;
    const tx0 = (await c.su(`insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by)
      values($1,'opening','2026-01-01','open-lc',$2) returning id`, [ws, OWNER]))[0].id;
    await c.su(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)`,
      [ws, tx0, cash, R(45000)]);
    const cardAcct = (await c.su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
      values($1,'Card','credit_card','liability') returning id`, [ws]))[0].id;
    const debt = (await c.su(`insert into public.debts(workspace_id,counterparty,direction,principal_paise,outstanding_paise,account_id)
      values($1,'CardCo','i_owe',$2,$2,$3) returning id`, [ws, R(20000), cardAcct]))[0].id;
    const tx1 = (await c.su(`insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by)
      values($1,'opening','2026-01-01','open-card',$2) returning id`, [ws, OWNER]))[0].id;
    await c.su(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)`,
      [ws, tx1, cardAcct, -R(20000)]);
    const ob = (await c.one(
      `select public.fi_create_obligation($1,'payable',$2,null,null,false,'2026-01-02','link-card','credit_card_statement',$3) id`,
      [ws, R(20000), debt])).id;
    await c.one(`select public.fi_record_statement($1,$2,$3,'2026-01-15','2026-02-01','stmt-legacy') id`, [ws, ob, R(10000)]);
    expect((await c.safe(ws)).result.safeToSpendPaise).toBe(R(35000));
    const payTx = (await c.one(`select public.record_debt_payment($1,$2,$3,$4,0,null,'2026-01-25','legacy-card-pay') id`,
      [ws, debt, cash, R(4000)])).id;
    let row = (await c.su(`select * from public.financial_obligations where id=$1`, [ob]))[0];
    expect(Number(row.statement_due_paise)).toBe(R(6000));
    expect(Number(row.outstanding_principal_paise)).toBe(R(16000));
    expect((await c.safe(ws)).result.safeToSpendPaise).toBe(R(35000));
    const prov = (await c.su(`select * from public.fi_legacy_payment_sync where transaction_id=$1`, [payTx]))[0];
    expect(Number(prov.statement_principal_paise)).toBe(R(4000));
    await c.one(`select public.reverse_transaction($1,'error','legacy-card-rev','2026-01-27') id`, [payTx]);
    row = (await c.su(`select * from public.financial_obligations where id=$1`, [ob]))[0];
    expect(Number(row.statement_due_paise)).toBe(R(10000));
    expect(Number(row.outstanding_principal_paise)).toBe(R(20000));
    expect(await c.bal(cash)).toBe(R(45000));
    expect((await c.safe(ws)).result.safeToSpendPaise).toBe(R(35000));
    await c.db.close();
  }, 120000);
});

describe("ORB-227 engine statement consistency", () => {
  const base = (o: object) => ({ asOf: "2026-01-21", horizonEnd: "2026-02-21", remainingDays: 31,
    accounts: [{ id: "a1", kind: "cash" as const, grossPaise: R(45000), eligible: true }],
    obligations: [{ id: "c1", classification: "credit_card_statement" as const,
      protectionMode: "statement" as const, outstandingPaise: R(20000),
      statementDuePaise: R(6000), statementDueOn: "2026-02-01", ...o }],
    reserves: [], commitments: [] });
  it("billed-paid=remaining and unbilled reconcile", () => {
    const x = calculateTrueBalance(base({ statementBilledPaise: R(10000), statementPaidPaise: R(4000), unbilledPaise: R(14000) }));
    expect(x.safeToSpendPaise).toBe(R(39000));
  });
  it("inconsistent billed/paid rejected", () => {
    expect(() => calculateTrueBalance(base({ statementBilledPaise: R(10000), statementPaidPaise: R(3000) })))
      .toThrow(/billed/);
  });
  it("statement due exceeding total payable rejected", () => {
    expect(() => calculateTrueBalance(base({ statementDuePaise: R(21000) }))).toThrow(/exceeds total payable/);
  });
  it("inconsistent unbilled rejected", () => {
    expect(() => calculateTrueBalance(base({ unbilledPaise: R(10000) }))).toThrow(/unbilled/);
  });
});
