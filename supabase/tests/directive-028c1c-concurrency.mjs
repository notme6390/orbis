// Directive 028C.1C ORB-215 + 028C.2B ORB-228/229 genuine concurrency suite.
//
// STATUS: NOT EXECUTED in the 028C.1C local environment (no multi-connection
// PostgreSQL, psql, docker, or pg driver available; PGlite is
// single-connection and cannot prove concurrency safety). Execution is
// BLOCKED pending the proposed isolated CI workflow in the evidence package
// (ci-proposal/concurrency.yml) or another PM-authorized isolated
// multi-connection PostgreSQL environment.
//
// Requirements:
//   npm i pg@8.13.1 (pinned exact, reviewed)
//   DATABASE_URL=postgres://.../<db name containing test|concurrency>
//   ORBIS_CONCURRENCY_ISOLATED=1
//   Migrations 1-18 applied, plus the auth shim used by the local suites:
//     roles anon/authenticated/service_role; schema auth; auth.users table;
//     auth.uid() reading current_setting('test.uid', true).
//   (The CI proposal applies exactly this shim before the migrations.)
//
// Safety: refuses to run without the explicit isolated flag, against
// non-local hosts whose database name does not declare test/concurrency,
// and against any Supabase/connected target. No secrets are embedded;
// DATABASE_URL is supplied by the operator/CI secret store.
//
// Exit codes: 0 all scenarios pass; 1 assertion/operation failure;
// 2 blocked (missing driver/env/target not authorized).
import assert from "node:assert/strict";

const R = (n) => n * 100;
const url = process.env.DATABASE_URL;
if (process.env.ORBIS_CONCURRENCY_ISOLATED !== "1" || !url) {
  console.error("BLOCKED: set ORBIS_CONCURRENCY_ISOLATED=1 and DATABASE_URL for an isolated test database.");
  process.exit(2);
}
let parsed;
try { parsed = new URL(url); } catch { console.error("BLOCKED: DATABASE_URL is not a valid URL."); process.exit(2); }
const host = parsed.hostname.toLowerCase();
const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
const forbidden = ["supabase.co", "supabase.com", "pooler.supabase.com",
  "xqpnndiyueowuklpwjil", "ysmspulzmnfmccfrfdnd", "qldatfeydwyhoyqvilxv"];
if (forbidden.some((f) => url.toLowerCase().includes(f))) {
  console.error("REFUSED: connected/Supabase targets are never authorized for this suite.");
  process.exit(2);
}
const localHosts = new Set(["localhost", "127.0.0.1", "::1", "postgres"]);
if (!localHosts.has(host) && !/(test|concurrency)/i.test(dbName)) {
  console.error(`REFUSED: host ${host} db ${dbName} does not declare an isolated test target.`);
  process.exit(2);
}
let pg;
try { pg = (await import("pg")).default; }
catch { console.error("BLOCKED: pg driver not installed. Run: npm i pg@8.13.1"); process.exit(2); }

const pool = new pg.Pool({ connectionString: url, max: 8 });
const OWNER = "11111111-1111-1111-1111-111111111111";
const results = [];
const record = (name, detail) => { results.push({ name, detail }); console.log(`PASS ${name}: ${detail}`); };

// Superuser fixture/query helper (fixture setup + final state verification).
async function su(sql, params = []) { return (await pool.query(sql, params)).rows; }
async function suOne(sql, params = []) { return (await su(sql, params))[0]; }
// Owner RPC in autocommit.
async function rpc(sql, params = []) {
  const client = await pool.connect();
  try {
    await client.query("select set_config('test.uid',$1,false)", [OWNER]);
    await client.query("set role authenticated");
    return (await client.query(sql, params)).rows;
  } finally {
    await client.query("reset role").catch(() => {});
    client.release();
  }
}
const rpcOne = async (sql, params = []) => (await rpc(sql, params))[0];

// Deterministic overlap: client A begins and runs opA (holding row/advisory
// locks), client B begins and starts opB which must block, then A commits
// and B's outcome is observed. Returns { a, b } settled results.
async function overlapped(opA, opB) {
  const a = await pool.connect(); const b = await pool.connect();
  const setup = async (client) => {
    await client.query("begin");
    await client.query("select set_config('test.uid',$1,true)", [OWNER]);
    await client.query("set local role authenticated");
    await client.query("set local statement_timeout = '15s'");
    await client.query("set local lock_timeout = '10s'");
    return Number((await client.query("select pg_backend_pid() pid")).rows[0].pid);
  };
  try {
    const pidA = await setup(a);
    const aResult = await opA(a);
    const pidB = await setup(b);
    let bSettled = false;
    const bPromise = opB(b).then(
      (rows) => { bSettled = true; return { ok: true, rows }; },
      (error) => { bSettled = true; return { ok: false, error: String(error.message) }; });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(bSettled, false, "second operation must block behind the first transaction's locks");
    await assertBlockedBy(pidB, pidA, "overlapped operation");
    await a.query("commit");
    const bResult = await bPromise;
    if (bResult.ok) await b.query("commit"); else await b.query("rollback").catch(() => {});
    return { a: { ok: true, rows: aResult }, b: bResult };
  } catch (error) {
    await a.query("rollback").catch(() => {});
    await b.query("rollback").catch(() => {});
    throw error;
  } finally { a.release(); b.release(); }
}

// ORB-228: the waiting backend must be blocked SPECIFICALLY by the
// expected transaction (pg_blocking_pids), not by any unrelated lock wait.
async function assertBlockedBy(waiterPid, blockerPid, label) {
  for (let i = 0; i < 50; i++) {
    const row = await suOne(`select pid, wait_event_type, pg_blocking_pids(pid) blockers
      from pg_stat_activity where pid = $1`, [waiterPid]);
    if (row && row.wait_event_type === "Lock" && (row.blockers ?? []).map(Number).includes(blockerPid)) {
      console.log(`lock evidence (${label}): pid ${waiterPid} blocked by pid ${blockerPid} (pg_blocking_pids=${JSON.stringify(row.blockers)})`);
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`pid ${waiterPid} not proven blocked by pid ${blockerPid} for ${label}; overlap not proven`);
}
let scenarioSeq = 0;
async function fixture(openingCash) {
  scenarioSeq += 1;
  const ws = (await rpcOne(
    "select public.create_workspace('personal','Concurrency','ws-conc-" + scenarioSeq + "','Asia/Kolkata') id")).id;
  const cash = (await suOne(
    "insert into public.financial_accounts(workspace_id,name,account_type,kind) values($1,'Cash','cash','asset') returning id",
    [ws])).id;
  const tx = (await suOne(
    "insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by) values($1,'opening','2026-01-01',$2,$3) returning id",
    [ws, "conc-open-" + scenarioSeq, OWNER])).id;
  await su("insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)",
    [ws, tx, cash, openingCash]);
  return { ws, cash };
}
const borrow = async (ws, cash, amount, key) =>
  (await rpcOne("select public.fi_create_obligation($1,'payable',$2,null,$3,true,'2026-01-02',$4) id",
    [ws, amount, cash, key])).id;
const settleSql = "select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-01-10',$5) id";
const outstanding = async (ob) =>
  Number((await suOne("select outstanding_principal_paise from public.financial_obligations where id=$1", [ob]))
    .outstanding_principal_paise);
const counts = async (ws) => {
  const row = await suOne(`select
    (select count(*) from public.transactions where workspace_id=$1)::int transactions,
    (select count(*) from public.entries where workspace_id=$1)::int entries,
    (select count(*) from public.settlement_events where workspace_id=$1)::int settlements,
    (select count(*) from public.coverage_allocations where workspace_id=$1 and status='active')::int active_coverage,
    (select coalesce(sum(amount_paise),0) from public.coverage_allocations where workspace_id=$1 and status='active')::bigint active_coverage_paise`, [ws]);
  return row;
};
const cashBalance = async (acct) => Number((await suOne(
  "select coalesce(sum(amount_paise),0)::bigint b from public.entries where account_id=$1", [acct])).b);
const releasedCoverage = async (ws) => Number((await suOne(
  "select count(*)::int n from public.coverage_allocations where workspace_id=$1 and status='released'", [ws])).n);
async function assertReconciled(ws) {
  const mismatches = await rpc("select * from public.fi_reconcile_obligations($1)", [ws]);
  assert.equal(mismatches.length, 0, `reconciliation mismatches: ${JSON.stringify(mismatches)}`);
}

try {
  await su("insert into auth.users(id,email) values($1,'conc@example.com') on conflict (id) do nothing", [OWNER]);

  // 1: two simultaneous ₹15,000 repayments against ₹20,000 -> exactly one.
  {
    const { ws, cash } = await fixture(R(50000));
    const ob = await borrow(ws, cash, R(20000), "conc1-borrow");
    const before = await counts(ws);
    const { b } = await overlapped(
      (client) => client.query(settleSql, [ws, ob, cash, R(15000), "conc1-a"]).then((r) => r.rows),
      (client) => client.query(settleSql, [ws, ob, cash, R(15000), "conc1-b"]).then((r) => r.rows));
    assert.equal(b.ok, false, "second repayment must be rejected, not clamped");
    assert.match(b.error, /exceeds outstanding/);
    assert.equal(await outstanding(ob), R(5000));
    const c = await counts(ws);
    assert.equal(c.settlements, 1, "exactly one settlement posting");
    assert.equal(c.transactions - before.transactions, 1, "exactly one new transaction");
    assert.equal(c.entries - before.entries, 2, "exactly two new ledger entries");
    assert.equal(await cashBalance(cash), R(55000), "cash 50000+20000 borrow-15000 repaid");
    assert.equal(await releasedCoverage(ws), 0);
    await assertReconciled(ws);
    record("1 competing repayments", `one succeeded, second rejected (${b.error}); outstanding ₹5,000; settlements=${c.settlements}`);
  }

  // 2: concurrent identical idempotency key -> original result, one posting.
  {
    const { ws, cash } = await fixture(R(50000));
    const ob = await borrow(ws, cash, R(20000), "conc2-borrow");
    const { a, b } = await overlapped(
      (client) => client.query(settleSql, [ws, ob, cash, R(15000), "conc2-same"]).then((r) => r.rows),
      (client) => client.query(settleSql, [ws, ob, cash, R(15000), "conc2-same"]).then((r) => r.rows));
    assert.equal(b.ok, true, "idempotent replay must succeed");
    assert.equal(b.rows[0].id, a.rows[0].id, "replay returns the original settlement id");
    assert.equal(await outstanding(ob), R(5000));
    const c = await counts(ws);
    assert.equal(c.settlements, 1, "no duplicate settlement");
    await assertReconciled(ws);
    record("2 idempotent replay", `same id ${a.rows[0].id}; settlements=${c.settlements}; outstanding ₹5,000`);
  }

  // 3a: reversal first, then settlement of the restored amount succeeds.
  {
    const { ws, cash } = await fixture(R(50000));
    const ob = await borrow(ws, cash, R(20000), "conc3a-borrow");
    const s1 = (await rpcOne(settleSql, [ws, ob, cash, R(15000), "conc3a-s1"])).id;
    const { b } = await overlapped(
      (client) => client.query(
        "select public.fi_reverse_settlement($1,$2,'2026-01-11','conc3a-rev') id", [ws, s1]).then((r) => r.rows),
      (client) => client.query(settleSql, [ws, ob, cash, R(15000), "conc3a-s2"]).then((r) => r.rows));
    assert.equal(b.ok, true, "settlement after reversal sees restored outstanding");
    assert.equal(await outstanding(ob), R(5000));
    const c = await counts(ws);
    assert.equal(c.settlements, 3, "settlement + reversal + settlement");
    await assertReconciled(ws);
    record("3a reversal then settlement", `both succeeded; outstanding ₹5,000; settlements=${c.settlements}`);
  }

  // 3b: settlement against pre-reversal outstanding is rejected; a queued
  // reversal (blocked behind a genuine row lock) then succeeds.
  // ORB-028C.2A: the lock holder is the fixture/superuser connection, NOT
  // the authenticated role -- authenticated users have no direct table
  // SELECT/FOR UPDATE grant and none is added (owner-only RPCs preserved).
  {
    const { ws, cash } = await fixture(R(50000));
    const ob = await borrow(ws, cash, R(20000), "conc3b-borrow");
    const s1 = (await rpcOne(settleSql, [ws, ob, cash, R(15000), "conc3b-s1"])).id;
    await assert.rejects(rpc(settleSql, [ws, ob, cash, R(15000), "conc3b-s2"]),
      /exceeds outstanding/, "settlement against \u20b95,000 outstanding must reject \u20b915,000");
    const a = await pool.connect(); const b = await pool.connect();
    try {
      await a.query("begin");
      const pidA = Number((await a.query("select pg_backend_pid() pid")).rows[0].pid);
      await a.query("select id from public.financial_obligations where id=$1 for update", [ob]);
      await b.query("begin");
      const pidB = Number((await b.query("select pg_backend_pid() pid")).rows[0].pid);
      await b.query("select set_config('test.uid',$1,true)", [OWNER]);
      await b.query("set local role authenticated");
      await b.query("set local statement_timeout = '15s'");
      await b.query("set local lock_timeout = '10s'");
      let bSettled = false;
      const bPromise = b.query(
        "select public.fi_reverse_settlement($1,$2,'2026-01-11','conc3b-rev') id", [ws, s1])
        .then((r) => { bSettled = true; return { ok: true, rows: r.rows }; },
              (error) => { bSettled = true; return { ok: false, error: String(error.message) }; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(bSettled, false, "reversal must block behind the obligation lock");
      // NOTE: fixture-held lock simulation (superuser holder), explicitly
      // distinguished from genuine operation overlap in 3a/3c.
      await assertBlockedBy(pidB, pidA, "3b reversal (fixture-held lock)");
      await a.query("rollback");
      const bResult = await bPromise;
      assert.equal(bResult.ok, true, `queued reversal must succeed: ${bResult.error ?? ""}`);
      await b.query("commit");
    } finally { a.release(); b.release(); }
    assert.equal(await outstanding(ob), R(20000));
    const c = await counts(ws);
    assert.equal(c.settlements, 2, "settlement + reversal only; rejected settlement posted nothing");
    await assertReconciled(ws);
    record("3b settlement vs reversal", `settlement rejected, reversal succeeded; outstanding \u20b920,000; settlements=${c.settlements}`);
  }

  // 3c: GENUINE settlement-vs-reversal overlap: committed settlement s1;
  // uncommitted settlement s2 (txn A) holds the obligation row lock and
  // blocks reversal of s1 (txn B); after A commits, reversal succeeds.
  {
    const { ws, cash } = await fixture(R(50000));
    const ob = await borrow(ws, cash, R(20000), "conc3c-borrow");
    const s1 = (await rpcOne(settleSql, [ws, ob, cash, R(5000), "conc3c-s1"])).id;
    const a = await pool.connect(); const b = await pool.connect();
    try {
      await a.query("begin");
      const pidA = Number((await a.query("select pg_backend_pid() pid")).rows[0].pid);
      await a.query("select set_config('test.uid',$1,true)", [OWNER]);
      await a.query("set local role authenticated");
      await a.query("set local statement_timeout = '15s'");
      await a.query(settleSql, [ws, ob, cash, R(5000), "conc3c-s2"]);
      await b.query("begin");
      const pidB = Number((await b.query("select pg_backend_pid() pid")).rows[0].pid);
      await b.query("select set_config('test.uid',$1,true)", [OWNER]);
      await b.query("set local role authenticated");
      await b.query("set local statement_timeout = '15s'");
      await b.query("set local lock_timeout = '10s'");
      let bSettled = false;
      const bPromise = b.query(
        "select public.fi_reverse_settlement($1,$2,'2026-01-11','conc3c-rev') id", [ws, s1])
        .then((r) => { bSettled = true; return { ok: true, rows: r.rows }; },
              (error) => { bSettled = true; return { ok: false, error: String(error.message) }; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(bSettled, false, "reversal must block behind uncommitted settlement's obligation lock");
      await assertBlockedBy(pidB, pidA, "3c settlement vs reversal (genuine overlap)");
      await a.query("commit");
      const bResult = await bPromise;
      assert.equal(bResult.ok, true, `queued reversal must succeed after settlement commits: ${bResult.error ?? ""}`);
      await b.query("commit");
    } finally { a.release(); b.release(); }
    assert.equal(await outstanding(ob), R(15000), "20000-5000-5000+5000 reversal");
    assert.equal(await cashBalance(cash), R(65000), "50000+20000-5000-5000+5000");
    const c = await counts(ws);
    assert.equal(c.settlements, 3, "s1 + s2 + reversal");
    await assertReconciled(ws);
    record("3c settlement vs reversal (genuine)", `reversal blocked by settlement pid, then succeeded; outstanding \u20b915,000; settlements=${c.settlements}`);
  }

  // 4: competing coverage allocations against one ₹10,000 reserve.
  {
    const { ws, cash } = await fixture(R(50000));
    void cash;
    const reserve = (await rpcOne(
      "select public.fi_create_reserve($1,$2,'emergency',null,null,0,'conc4-reserve') id", [ws, R(10000)])).id;
    const commitA = (await rpcOne(
      "select public.fi_record_commitment($1,'conc4-a','A',$2,'2026-02-01') id", [ws, R(10000)])).id;
    const commitB = (await rpcOne(
      "select public.fi_record_commitment($1,'conc4-b','B',$2,'2026-02-01') id", [ws, R(10000)])).id;
    const allocSql = "select public.fi_allocate_coverage($1,$2,null,$3,$4) id";
    const { b } = await overlapped(
      (client) => client.query(allocSql, [ws, commitA, reserve, R(10000)]).then((r) => r.rows),
      (client) => client.query(allocSql, [ws, commitB, reserve, R(10000)]).then((r) => r.rows));
    assert.equal(b.ok, false, "second allocation must exceed reserve capacity");
    assert.match(b.error, /capacity/);
    const c = await counts(ws);
    assert.equal(c.active_coverage, 1);
    assert.equal(Number(c.active_coverage_paise), R(10000), "reserve never overallocated");
    record("4 competing coverage", `one allocated, second rejected (${b.error}); active coverage ₹10,000`);
  }

  // 5a: reserve release first; queued consumption is rejected.
  {
    const { ws } = await fixture(R(50000));
    const reserve = (await rpcOne(
      "select public.fi_create_reserve($1,$2,'emergency',null,null,0,'conc5a-reserve') id", [ws, R(10000)])).id;
    const commit = (await rpcOne(
      "select public.fi_record_commitment($1,'conc5a-c','C',$2,'2026-02-01') id", [ws, R(10000)])).id;
    const { b } = await overlapped(
      (client) => client.query("select public.fi_release_reserve($1,$2)", [ws, reserve]).then((r) => r.rows),
      (client) => client.query(
        "select public.fi_allocate_coverage($1,$2,null,$3,$4) id", [ws, commit, reserve, R(10000)]).then((r) => r.rows));
    assert.equal(b.ok, false, "consumption of a released reserve must be rejected");
    const c = await counts(ws);
    assert.equal(c.active_coverage, 0);
    record("5a release then consumption", `consumption rejected (${b.error}); active coverage 0`);
  }

  // 5b: consumption first; queued release succeeds and rebalances coverage.
  {
    const { ws } = await fixture(R(50000));
    const reserve = (await rpcOne(
      "select public.fi_create_reserve($1,$2,'emergency',null,null,0,'conc5b-reserve') id", [ws, R(10000)])).id;
    const commit = (await rpcOne(
      "select public.fi_record_commitment($1,'conc5b-c','C',$2,'2026-02-01') id", [ws, R(10000)])).id;
    const { b } = await overlapped(
      (client) => client.query(
        "select public.fi_allocate_coverage($1,$2,null,$3,$4) id", [ws, commit, reserve, R(10000)]).then((r) => r.rows),
      (client) => client.query("select public.fi_release_reserve($1,$2)", [ws, reserve]).then((r) => r.rows));
    assert.equal(b.ok, true, "release after consumption succeeds and rebalances");
    const c = await counts(ws);
    assert.equal(c.active_coverage, 0, "released reserve leaves no active coverage");
    const rrow = await suOne("select status from public.reserve_allocations where id=$1", [reserve]);
    assert.equal(rrow.status, "released");
    record("5b consumption then release", "both succeeded; coverage rebalanced to 0; reserve released");
  }

  console.log(`\nAll ${results.length} concurrency scenarios passed.`);
} catch (error) {
  console.error("FAIL:", error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
