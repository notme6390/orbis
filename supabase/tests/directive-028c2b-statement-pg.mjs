// Directive 028C.2B.1 ORB-232: genuine end-to-end TrueBalance verification.
// DB snapshot RPC -> production snapshot adapter -> production engine.
// TB_MODULE points at compiled packages/personal/src/truebalance/snapshot.js.
// Isolated test DB only. Exit 0 pass, 1 assertion, 2 blocked/refused.
import assert from "node:assert/strict";
const R = (n) => n * 100;
const url = process.env.DATABASE_URL;
if (process.env.ORBIS_CONCURRENCY_ISOLATED !== "1" || !url || !process.env.TB_MODULE) {
  console.error("BLOCKED: set ORBIS_CONCURRENCY_ISOLATED=1, DATABASE_URL, TB_MODULE."); process.exit(2);
}
const forbidden = ["supabase.co","supabase.com","xqpnndiyueowuklpwjil","ysmspulzmnfmccfrfdnd","qldatfeydwyhoyqvilxv"];
if (forbidden.some((f) => url.toLowerCase().includes(f))) { console.error("REFUSED: connected target."); process.exit(2); }
const parsed = new URL(url);
if (!["localhost","127.0.0.1","::1","postgres"].includes(parsed.hostname) || !/(test|concurrency)/i.test(parsed.pathname)) {
  console.error("REFUSED: not isolated test DB."); process.exit(2);
}
let pg; try { pg = (await import("pg")).default; } catch { console.error("BLOCKED: pg@8.13.1"); process.exit(2); }
const { calculateFromSnapshot } = await import(process.env.TB_MODULE);
const pool = new pg.Pool({ connectionString: url, max: 4 });
const OWNER = "11111111-1111-1111-1111-111111111111", MEMBER = "22222222-2222-2222-2222-222222222222";
const su = async (s, p = []) => (await pool.query(s, p)).rows;
const suOne = async (s, p = []) => (await su(s, p))[0];
async function rpc(uid, sql, p = []) {
  const c = await pool.connect();
  try { await c.query("select set_config('test.uid',$1,false)", [uid]); await c.query("set role authenticated");
    return (await c.query(sql, p)).rows;
  } finally { await c.query("reset role").catch(() => {}); c.release(); }
}
const one = async (sql, p = [], uid = OWNER) => (await rpc(uid, sql, p))[0];
try {
  const version = (await suOne("show server_version")).server_version;
  console.log("PostgreSQL version:", version);
  await su("insert into auth.users(id,email) values($1,'o@example.com'),($2,'m@example.com') on conflict (id) do nothing", [OWNER, MEMBER]);
  const ws = (await one("select public.create_workspace('personal','Me','ws-c2b-pg','Asia/Kolkata') id")).id;
  await su("insert into public.workspace_memberships(workspace_id,user_id,role) values($1,$2,'member')", [ws, MEMBER]);
  const cash = (await suOne("insert into public.financial_accounts(workspace_id,name,account_type,kind) values($1,'Cash','cash','asset') returning id", [ws])).id;
  const tx = (await suOne("insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by) values($1,'opening','2026-01-01'::date,'open-c2b-pg',$2) returning id", [ws, OWNER])).id;
  await su("insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)", [ws, tx, cash, R(45000)]);
  const ob = (await one("select public.fi_create_obligation($1,'payable',$2,null::uuid,null::uuid,false,'2026-01-02'::date,'card-c2b-pg','credit_card_statement',null::uuid) id", [ws, R(20000)])).id;
  await one("select public.fi_record_statement($1,$2,$3,'2026-01-15'::date,'2026-02-01'::date,'stmt-c2b-pg') id", [ws, ob, R(10000)]);
  async function state(label, expCash, expStmt, expSafe) {
    const row = await suOne("select * from public.financial_obligations where id=$1", [ob]);
    const cashBal = Number((await suOne("select coalesce(sum(amount_paise),0)::bigint b from public.entries where account_id=$1", [cash])).b);
    const snap = (await one("select public.fi_truebalance_snapshot($1,'2026-01-21'::date,'2026-02-21'::date) s", [ws])).s;
    assert.equal(snap.reconciliation.status, "ok");
    // Engine never reads the system date: planning horizon must be explicit.
    // asOf 2026-01-21 -> horizonEnd 2026-02-21 is 31 remaining spending days
    // (same value as the integrated PGlite suite). Omitting this made the
    // first PostgreSQL 16 run fail with INSUFFICIENT_INFORMATION.
    const { result } = calculateFromSnapshot(snap, { remainingDays: 31 });
    assert.equal(result.remainingDays, 31);
    console.log(`${label}: computed cash=${cashBal/100} outstanding=${Number(row.outstanding_principal_paise)/100} statementRemaining=${Number(row.statement_due_paise)/100} protected=${result.protectedObligationsPaise/100} safeToSpend=${result.safeToSpendPaise/100}`);
    assert.equal(cashBal, R(expCash), label+" cash");
    assert.equal(Number(row.statement_due_paise), R(expStmt), label+" statement");
    assert.equal(result.safeToSpendPaise, R(expSafe), label+" computed Safe-to-Spend");
    assert.equal(result.protectedObligationsPaise, R(expStmt), label+" protected");
  }
  await state("initial", 45000, 10000, 35000);
  const s4 = (await one("select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-01-25'::date,'pay4k-pg') id", [ws, ob, cash, R(4000)])).id;
  await state("pay4000", 41000, 6000, 35000);
  const s6 = (await one("select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-01-26'::date,'pay6k-pg') id", [ws, ob, cash, R(6000)])).id;
  await state("pay6000", 35000, 0, 35000);
  await one("select public.fi_reverse_settlement($1,$2,'2026-01-27'::date,'rev6k-pg') id", [ws, s6]);
  await state("reverse6000", 41000, 6000, 35000);
  await one("select public.fi_reverse_settlement($1,$2,'2026-01-28'::date,'rev4k-pg') id", [ws, s4]);
  await state("reverse4000", 45000, 10000, 35000);
  const n = Number((await rpc(MEMBER, "select count(*) n from public.obligation_statements where workspace_id=$1", [ws]))[0].n);
  assert.equal(n, 0);
  await assert.rejects(one("select public.fi_record_statement($1,$2,$3,'2026-02-15'::date,'2026-03-01'::date,'stmt-member-pg') id", [ws, ob, R(10000)], MEMBER), /owner-only/);
  assert.equal((await rpc(OWNER, "select * from public.fi_reconcile_obligations($1)", [ws])).length, 0);
  console.log("PASS ORB-232 computed statement sequence + owner-only + reconciliation on PostgreSQL", version);
} catch (e) { console.error("FAIL:", e); process.exitCode = 1; } finally { await pool.end(); }
