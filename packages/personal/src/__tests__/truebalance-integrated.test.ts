// Directive 028C.1A integrated verification (ORB-189..198).
// Route: isolated embedded PostgreSQL (PGlite) -> financial RPC operations
// -> actual fi_truebalance_snapshot JSON -> typed adapter -> actual
// calculateTrueBalance engine. Embedded evidence only: NOT connected
// Supabase/JWT evidence, and genuine concurrency is BLOCKED here
// (single connection; no local PostgreSQL/Docker in this environment).
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { calculateFromSnapshot } from "../truebalance/snapshot";
import { monthlyFlows, type LedgerState } from "../index";

const R = (n: number) => n * 100;
const migDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../supabase/migrations");
const migrations = fs.readdirSync(migDir).sort();

async function makeDb(count = 18) {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create schema auth;
    create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
    create or replace function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('test.uid', true), '')::uuid $$;`);
  for (const f of migrations.slice(0, count)) await db.exec(fs.readFileSync(path.join(migDir, f), "utf8"));
  const U = { owner: "11111111-1111-1111-1111-111111111111", member: "22222222-2222-2222-2222-222222222222",
    viewer: "33333333-3333-3333-3333-333333333333", biz: "44444444-4444-4444-4444-444444444444",
    other: "55555555-5555-5555-5555-555555555555" };
  for (const [k, id] of Object.entries(U))
    await db.query(`insert into auth.users(id,email) values($1,$2)`, [id, `${k}@example.com`]);
  const as = async (uid: string | null, sql: string, p: unknown[] = []) => {
    await db.query(`select set_config('test.uid',$1,false)`, [uid ?? ""]);
    await db.exec(uid ? `set role authenticated` : `set role anon`);
    try { return (await db.query(sql, p)).rows as Record<string, any>[]; } finally { await db.exec(`reset role`); }
  };
  const su = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows as Record<string, any>[];
  const one = async (uid: string, sql: string, p: unknown[] = []) => (await as(uid, sql, p))[0];
  const fails = async (uid: string | null, sql: string, p: unknown[] = []) => {
    try { await as(uid, sql, p); return ""; } catch (e) { return String((e as Error).message); }
  };
  const bal = async (acct: string) => Number((await su(
    `select coalesce(sum(amount_paise),0)::bigint b from public.entries where account_id=$1`, [acct]))[0].b);
  const safe = async (ws: string, asOf = "2026-01-21", horizon = "2026-02-21") => {
    const snap = (await one(U.owner, `select public.fi_truebalance_snapshot($1,$2,$3) s`, [ws, asOf, horizon])).s;
    return { snap, ...calculateFromSnapshot(snap, { remainingDays: 31 }) };
  };
  return { db, U, as, su, one, fails, bal, safe };
}

describe("028C.1A integrated DB -> snapshot -> adapter -> engine", () => {
  it("workflows 1-7 + combinations through the integrated route", async () => {
    const c = await makeDb(); const { U, su, one, fails, bal, safe } = c;
    const WS = (await one(U.owner, `select public.create_workspace('personal','Me','ws-028c1a','Asia/Kolkata') id`)).id;
    await su(`insert into public.workspace_memberships(workspace_id,user_id,role) values($1,$2,'member'),($1,$3,'viewer')`,
      [WS, U.member, U.viewer]);
    const cash = (await su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
      values($1,'Cash','cash','asset') returning id`, [WS]))[0].id;
    const open = async (amt: number, key: string, on = "2026-01-01") => {
      const tx = (await su(`insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by)
        values($1,'opening',$2,$3,$4) returning id`, [WS, on, key, U.owner]))[0].id;
      await su(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)`,
        [WS, tx, cash, amt]);
    };
    await open(R(15000), "open-1");
    const contact = (await one(U.owner, `select public.fi_create_contact($1,'Asha') id`, [WS])).id;

    // W1 borrowing: cash 15k + 30k = 45k, liability 30k, safe 15k, income 0
    const ob = (await one(U.owner,
      `select public.fi_create_obligation($1,'payable',$2,$3,$4,true,'2026-01-02','borrow-1') id`,
      [WS, R(30000), contact, cash])).id;
    let r = await safe(WS);
    expect(await bal(cash)).toBe(R(45000));
    expect(r.result.safeToSpendPaise).toBe(R(15000));
    expect(r.snap.reconciliation.status).toBe("ok");

    // W2 partial repayment 10k: cash 35k, remaining 20k, safe 15k
    const s1 = (await one(U.owner,
      `select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-01-10','repay-1') id`, [WS, ob, cash, R(10000)])).id;
    r = await safe(WS);
    expect(await bal(cash)).toBe(R(35000));
    expect(r.result.safeToSpendPaise).toBe(R(15000));

    // W3 principal 10k + interest 500 from a fresh 45k/30k state is covered
    // in the accounting test below; here continue: interest-only 500.
    await one(U.owner, `select public.fi_record_settlement($1,$2,$3,0,$4,0,'2026-01-11','int-1') id`,
      [WS, ob, cash, R(500)]);
    expect(await bal(cash)).toBe(R(34500));

    // Complete reversal of s1 restores cash/outstanding/safe (ORB-194)
    await one(U.owner, `select public.fi_reverse_settlement($1,$2,'2026-01-12','rev-1') id`, [WS, s1]);
    r = await safe(WS);
    expect(await bal(cash)).toBe(R(44500));
    expect(r.result.safeToSpendPaise).toBe(R(14500)); // 44.5k - 30k protected
    expect(await fails(U.owner, `select public.fi_reverse_settlement($1,$2,'2026-01-13','rev-2')`, [WS, s1]))
      .toMatch(/already reversed/);

    // W4/W5 lending + partial collection; receivable never in liquidity
    await open(R(50000) - await bal(cash), "open-2", "2026-01-15");
    const lend = (await one(U.owner,
      `select public.fi_create_obligation($1,'receivable',$2,$3,$4,true,'2026-01-16','lend-1','personal_lending') id`,
      [WS, R(20000), contact, cash])).id;
    r = await safe(WS);
    expect(await bal(cash)).toBe(R(30000));
    expect(r.result.safeToSpendPaise).toBe(R(0)); // 30k cash - 30k payable; receivable excluded
    await one(U.owner, `select public.fi_record_settlement($1,$2,$3,$4,$5,0,'2026-01-20','collect-1') id`,
      [WS, lend, cash, R(8000), R(200)]);
    expect(await bal(cash)).toBe(R(38200));

    // W7 same contact payable+receivable never netted
    const summary = (await one(U.owner, `select public.fi_contact_summary($1,$2) s`, [WS, contact])).s;
    expect(Number(summary.payable_outstanding_paise)).toBe(R(30000));
    expect(Number(summary.receivable_outstanding_paise)).toBe(R(12000));

    // W6 restricted linked reserve + commitment coverage through snapshot
    const reserve = (await one(U.owner,
      `select public.fi_create_reserve($1,$2,'obligation',$3,$4,$5,'res-1') id`,
      [WS, R(10000), ob, cash, R(10000)])).id;
    const commit = (await one(U.owner,
      `select public.fi_record_commitment($1,'occ-1','Rent',$2,'2026-02-01') id`, [WS, R(10000)])).id;
    await one(U.owner, `select public.fi_allocate_coverage($1,$2,$3,null,$4) id`, [WS, commit, ob, R(10000)]);
    r = await safe(WS);
    // gross 38.2k, restricted 10k -> liquidity 28.2k; obligation deduction
    // max(30k, linked 10k) - overlap 10k = 20k; commitment covered; safe 8.2k
    expect(r.result.safeToSpendPaise).toBe(R(8200));
    // occurrence payload conflict + empty idempotency key rejected (ORB-196)
    expect(await fails(U.owner, `select public.fi_record_commitment($1,'occ-1','Rent',$2,'2026-02-01')`, [WS, R(9999)]))
      .toMatch(/different payload/);
    expect(await fails(U.owner,
      `select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-01-22','')`, [WS, ob, cash, R(1)]))
      .toMatch(/idempotency key/);
    // coverage beyond capacity rejected; reserve release frees commitment
    const commit2 = (await one(U.owner,
      `select public.fi_record_commitment($1,'occ-2','Fees',$2,'2026-02-02') id`, [WS, R(5000)])).id;
    expect(await fails(U.owner, `select public.fi_allocate_coverage($1,$2,null,$3,$4)`, [WS, commit2, reserve, R(5000)]))
      .toMatch(/obligation-linked reserve/);
    await one(U.owner, `select public.fi_release_reserve($1,$2)`, [WS, reserve]);
    r = await safe(WS);
    // reserve released: restricted 0; rent stays covered by the obligation
    // pool, fees 5k uncovered; safe = 38.2k - 30k - 5k = 3.2k
    expect(r.result.safeToSpendPaise).toBe(R(3200));
  }, 120_000);

  it("ORB-193 accounting: interest expense/income exactly once via monthlyFlows", async () => {
    const c = await makeDb(); const { U, su, one, bal } = c;
    const WS = (await one(U.owner, `select public.create_workspace('personal','Me','ws-acct','Asia/Kolkata') id`)).id;
    const cash = (await su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
      values($1,'Cash','cash','asset') returning id`, [WS]))[0].id;
    const tx = (await su(`insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by)
      values($1,'opening','2026-01-01','o1',$2) returning id`, [WS, U.owner]))[0].id;
    await su(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)`,
      [WS, tx, cash, R(15000)]);
    const ob = (await one(U.owner,
      `select public.fi_create_obligation($1,'payable',$2,null,$3,true,'2026-01-02','b1') id`, [WS, R(30000), cash])).id;
    await one(U.owner, `select public.fi_record_settlement($1,$2,$3,$4,$5,0,'2026-01-10','p1') id`,
      [WS, ob, cash, R(10000), R(500)]);
    expect(await bal(cash)).toBe(R(34500)); // 45k - 10.5k
    const txns = await su(`select id, workspace_id, type, occurred_on::text occurred_on, reversal_of_id,
      principal_paise, interest_paise from public.transactions where workspace_id=$1`, [WS]);
    const entries = await su(`select id, workspace_id, transaction_id, account_id, amount_paise
      from public.entries where workspace_id=$1`, [WS]);
    const state = { transactions: txns.map((t: Record<string, unknown>) => ({
        id: t.id, workspaceId: t.workspace_id, type: t.type, occurredOn: t.occurred_on,
        reversalOfId: t.reversal_of_id, principalPaise: t.principal_paise == null ? undefined : Number(t.principal_paise),
        interestPaise: t.interest_paise == null ? undefined : Number(t.interest_paise), status: "posted" })),
      entries: entries.map((e: Record<string, unknown>) => ({ id: e.id, workspaceId: e.workspace_id,
        transactionId: e.transaction_id, accountId: e.account_id, amountPaise: Number(e.amount_paise) })),
      accounts: [], debts: [], categories: [] } as unknown as LedgerState;
    const flows = monthlyFlows(state, WS, "2026-01");
    expect(flows.expensePaise).toBe(R(500)); // interest once; principal not expense
    expect(flows.incomePaise).toBe(0); // borrowing proceeds not income
  }, 120_000);

  it("ORB-192 existing debt sync both interfaces + schedule lifecycle (ORB-195)", async () => {
    const c = await makeDb(17); const { U, su, one, fails, safe } = c;
    const WS = (await one(U.owner, `select public.create_workspace('personal','Me','ws-upg2','Asia/Kolkata') id`)).id;
    const cash = (await su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
      values($1,'Cash','cash','asset') returning id`, [WS]))[0].id;
    const loan = (await su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
      values($1,'Old loan','loan','liability') returning id`, [WS]))[0].id;
    const debt = (await su(`insert into public.debts(workspace_id,counterparty,direction,principal_paise,outstanding_paise,account_id)
      values($1,'Bank','i_owe',$2,$2,$3) returning id`, [WS, R(20000), loan]))[0].id;
    const tx = (await su(`insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by)
      values($1,'opening','2026-01-01','o1',$2) returning id`, [WS, U.owner]))[0].id;
    await su(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4),($1,$2,$5,$6)`,
      [WS, tx, cash, R(45000), loan, -R(20000)]);
    await c.db.exec(fs.readFileSync(path.join(migDir, migrations[17]), "utf8"));
    // inconsistent principal rejected; receivable link of loan rejected
    expect(await fails(U.owner,
      `select public.fi_create_obligation($1,'payable',$2,null,null,false,'2026-01-02','bad1','long_term_loan',$3)`,
      [WS, R(19000), debt])).toMatch(/does not match/);
    expect(await fails(U.owner,
      `select public.fi_create_obligation($1,'receivable',$2,null,null,false,'2026-01-02','bad2','personal_lending',$3)`,
      [WS, R(20000), debt])).toMatch(/cannot link/);
    const ob = (await one(U.owner,
      `select public.fi_create_obligation($1,'payable',$2,null,null,false,'2026-01-02','link-1','long_term_loan',$3) id`,
      [WS, R(20000), debt])).id;
    // schedule: 2 instalments, schedule protection
    await one(U.owner, `select public.fi_set_protection($1,$2,'schedule')`, [WS, ob]);
    await one(U.owner, `select public.fi_create_instalment_schedule($1,$2,$3::jsonb,'2026-03-31') n`,
      [WS, ob, JSON.stringify([
        { sequence_no: 1, due_on: "2026-02-01", principal_paise: R(8000), interest_paise: R(700), fee_paise: 0 },
        { sequence_no: 2, due_on: "2026-03-01", principal_paise: R(12000), interest_paise: R(500), fee_paise: 0 }])]);
    let r = await safe(WS, "2026-01-21", "2026-02-21");
    expect(r.result.safeToSpendPaise).toBe(R(45000) - R(8700)); // only Feb instalment in horizon
    // pay via EXISTING Money debt operation: total 8700, interest 700
    await one(U.owner, `select public.record_debt_payment($1,$2,$3,$4,$5,null,'2026-02-01','emi-1') id`,
      [WS, debt, cash, R(8700), R(700)]);
    let row = (await su(`select outstanding_principal_paise from public.financial_obligations where id=$1`, [ob]))[0];
    expect(Number(row.outstanding_principal_paise)).toBe(R(12000)); // trigger sync
    // pay via FI operation: principal 2000; debts row must follow
    const st = (await one(U.owner,
      `select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-02-05','fi-pay-1') id`, [WS, ob, cash, R(2000)])).id;
    let drow = (await su(`select outstanding_paise from public.debts where id=$1`, [debt]))[0];
    expect(Number(drow.outstanding_paise)).toBe(R(10000));
    // instalment allocation recorded; reversal restores it
    let alloc = (await su(`select instalment_allocation from public.settlement_events where id=$1`, [st]))[0].instalment_allocation;
    expect(alloc.length).toBeGreaterThan(0);
    await one(U.owner, `select public.fi_reverse_settlement($1,$2,'2026-02-06','fi-rev-1') id`, [WS, st]);
    drow = (await su(`select outstanding_paise from public.debts where id=$1`, [debt]))[0];
    expect(Number(drow.outstanding_paise)).toBe(R(12000));
    row = (await su(`select outstanding_principal_paise from public.financial_obligations where id=$1`, [ob]))[0];
    expect(Number(row.outstanding_principal_paise)).toBe(R(12000));
    r = await safe(WS, "2026-02-10", "2026-03-10");
    expect(r.snap.reconciliation.status).toBe("ok");
  }, 120_000);

  it("ORB-197 authorization matrix: owner-only across roles, anon, removed, business", async () => {
    const c = await makeDb(); const { U, su, one, as, fails } = c;
    const WS = (await one(U.owner, `select public.create_workspace('personal','Me','ws-auth','Asia/Kolkata') id`)).id;
    await su(`insert into public.workspace_memberships(workspace_id,user_id,role) values($1,$2,'member'),($1,$3,'viewer')`,
      [WS, U.member, U.viewer]);
    await one(U.owner, `select public.fi_create_contact($1,'Asha','+919999999999','a@example.com') id`, [WS]);
    const tables = ["personal_contacts", "financial_obligations", "obligation_instalments", "settlement_events",
      "reserve_allocations", "financial_commitments", "coverage_allocations", "payment_promises"];
    for (const [label, uid] of [["member", U.member], ["viewer", U.viewer], ["non-member", U.other]] as const) {
      for (const t of tables) {
        const n = Number((await as(uid, `select count(*) n from public.${t} where workspace_id=$1`, [WS]))[0].n);
        expect(n, `${label} ${t}`).toBe(0);
      }
      expect(await fails(uid, `select public.fi_truebalance_snapshot($1,'2026-01-21','2026-02-21')`, [WS]))
        .toMatch(/owner-only/);
    }
    // anonymous: no table access, no RPC
    expect(await fails(null, `select count(*) from public.personal_contacts`)).toMatch(/permission|denied/i);
    expect(await fails(null, `select public.fi_create_contact($1,'X')`, [WS])).toMatch(/permission|denied|authentication/i);
    // business workspace roles grant nothing personal
    const BWS = (await one(U.biz, `select public.create_workspace('business','Shop','ws-biz','Asia/Kolkata') id`)).id;
    expect(await fails(U.biz, `select public.fi_create_contact($1,'X')`, [BWS])).toMatch(/personal workspace/);
    // removed owner loses access immediately
    await su(`delete from public.workspace_memberships where workspace_id=$1 and user_id=$2`, [WS, U.owner]);
    expect(await fails(U.owner, `select public.fi_create_contact($1,'X')`, [WS])).toMatch(/owner-only/);
    const n = Number((await as(U.owner, `select count(*) n from public.personal_contacts where workspace_id=$1`, [WS]))[0].n);
    expect(n).toBe(0);
  }, 120_000);
});
