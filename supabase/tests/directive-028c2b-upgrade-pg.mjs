// ORB-231 populated 17->18 upgrade. Usage: node script seed|verify
// seed: after migrations 1-17, insert fictional personal+business records,
//       print JSON snapshot of balances/counts to stdout (redirect to file).
// verify: after migration 18 applied once, compare + link existing debt.
import assert from "node:assert/strict";
import fs from "node:fs";
const R = (n) => n * 100, mode = process.argv[2];
const url = process.env.DATABASE_URL;
if (process.env.ORBIS_CONCURRENCY_ISOLATED !== "1" || !url || !["seed","verify"].includes(mode)) { console.error("BLOCKED"); process.exit(2); }
if (/supabase\.(co|com)|xqpnndiyueowuklpwjil|ysmspulzmnfmccfrfdnd/.test(url)) { console.error("REFUSED"); process.exit(2); }
const pg = (await import("pg")).default;
const pool = new pg.Pool({ connectionString: url, max: 4 });
const OWNER = "11111111-1111-1111-1111-111111111111", OTHER = "55555555-5555-5555-5555-555555555555";
const su = async (s,p=[]) => (await pool.query(s,p)).rows;
const suOne = async (s,p=[]) => (await su(s,p))[0];
async function rpc(uid, sql, p=[]) { const c = await pool.connect();
  try { await c.query("select set_config('test.uid',$1,false)",[uid]); await c.query("set role authenticated");
    return (await c.query(sql,p)).rows;
  } finally { await c.query("reset role").catch(()=>{}); c.release(); } }
const one = async (sql,p=[],uid=OWNER) => (await rpc(uid,sql,p))[0];
async function snapshot() {
  const counts = {};
  for (const t of ["workspaces","financial_accounts","transactions","entries","debts"])
    counts[t] = Number((await suOne(`select count(*) n from public.${t}`)).n);
  const balances = (await su("select account_id, coalesce(sum(amount_paise),0)::bigint b from public.entries group by account_id order by account_id"))
    .map(r => [r.account_id, Number(r.b)]);
  const debts = (await su("select id, principal_paise, outstanding_paise from public.debts order by id"))
    .map(r => [r.id, Number(r.principal_paise), Number(r.outstanding_paise)]);
  return { counts, balances, debts };
}
try {
  if (mode === "seed") {
    await su("insert into auth.users(id,email) values($1,'o@example.com'),($2,'x@example.com') on conflict (id) do nothing",[OWNER,OTHER]);
    const ws = (await one("select public.create_workspace('personal','Me','ws-upg-pg','Asia/Kolkata') id")).id;
    const biz = (await one("select public.create_workspace('business','Cafe','ws-upg-biz','Asia/Kolkata') id")).id;
    const cash = (await suOne("insert into public.financial_accounts(workspace_id,name,account_type,kind) values($1,'Cash','cash','asset') returning id",[ws])).id;
    const loan = (await suOne("insert into public.financial_accounts(workspace_id,name,account_type,kind) values($1,'Old loan','loan','liability') returning id",[ws])).id;
    const bizCash = (await suOne("insert into public.financial_accounts(workspace_id,name,account_type,kind) values($1,'Till','cash','asset') returning id",[biz])).id;
    for (const [w,a,amt,key] of [[ws,cash,R(60000),"upg-open"],[ws,loan,-R(40000),"upg-loan"],[biz,bizCash,R(25000),"upg-biz"]]) {
      const tx = (await suOne("insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by) values($1,'opening','2026-01-01',$2,$3) returning id",[w,key,OWNER])).id;
      await su("insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)",[w,tx,a,amt]);
    }
    const debt = (await suOne("insert into public.debts(workspace_id,counterparty,direction,principal_paise,outstanding_paise,account_id) values($1,'Bank','i_owe',$2,$2,$3) returning id",[ws,R(40000),loan])).id;
    console.log(JSON.stringify({ ws, biz, cash, loan, debt, ...(await snapshot()) }));
  } else {
    const before = JSON.parse(fs.readFileSync(process.env.BEFORE_JSON, "utf8"));
    const after = await snapshot();
    assert.deepEqual(after, { counts: before.counts, balances: before.balances, debts: before.debts },
      "existing records/balances unchanged by migration 18");
    console.log("upgrade: pre/post counts+balances+debts identical", JSON.stringify(after.counts));
    // link existing debt, no duplicate liability/posting
    const ob = (await one("select public.fi_create_obligation($1,'payable',$2,null,null,false,'2026-01-02','link-upg-pg','long_term_loan',$3) id",[before.ws,R(40000),before.debt])).id;
    const row = await suOne("select * from public.financial_obligations where id=$1",[ob]);
    assert.equal(row.balance_account_id, before.loan);
    const post = await snapshot();
    assert.equal(post.counts.transactions, before.counts.transactions, "no duplicate posting");
    assert.equal(post.counts.entries, before.counts.entries);
    assert.equal(post.counts.financial_accounts, before.counts.financial_accounts, "no duplicate account");
    // non-owner denial + cross-workspace
    const n = Number((await rpc(OTHER,"select count(*) n from public.financial_obligations where workspace_id=$1",[before.ws]))[0].n);
    assert.equal(n, 0);
    await assert.rejects(one("select public.fi_truebalance_snapshot($1,'2026-01-21','2026-02-21') s",[before.ws],OTHER));
    assert.equal((await rpc(OWNER,"select * from public.fi_reconcile_obligations($1)",[before.ws])).length, 0);
    console.log("PASS ORB-231 populated upgrade + debt link + denial + reconciliation");
  }
} catch (e) { console.error("FAIL:", e); process.exitCode = 1; } finally { await pool.end(); }
