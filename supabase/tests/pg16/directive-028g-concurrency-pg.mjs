// Directive 028G.1 — executable genuine PostgreSQL 16 concurrency suite.
// Disposable CI/local DB ONLY (migrations 1-19 + auth shim applied by
// supabase/tests/pg16/apply-migrations.mjs). Fictional data only.
// Exit: 0 all 8 scenarios PASS, 1 assertion failure, 2 blocked/refused target.
import assert from "node:assert/strict";
import crypto from "node:crypto";
const url = process.env.DATABASE_URL;
if (process.env.ORBIS_CONCURRENCY_ISOLATED !== "1" || !url) {
  console.error("BLOCKED: set ORBIS_CONCURRENCY_ISOLATED=1 and DATABASE_URL (disposable PG16).");
  process.exit(2);
}
const forbidden = ["supabase.co", "supabase.com", "xqpnndiyueowuklpwjil",
  "ysmspulzmnfmccfrfdnd", "qldatfeydwyhoyqvilxv"];
if (forbidden.some((f) => url.toLowerCase().includes(f))) {
  console.error("REFUSED: connected Supabase target."); process.exit(2);
}
const parsed = new URL(url);
if (!["localhost", "127.0.0.1", "::1", "postgres"].includes(parsed.hostname)
    || !/(test|concurrency)/i.test(parsed.pathname)) {
  console.error("REFUSED: not an isolated local/CI test database."); process.exit(2);
}
let pg;
try { pg = (await import("pg")).default; }
catch { console.error("BLOCKED: pg driver not installed (pg@8.13.1)."); process.exit(2); }
const R = (n) => n * 100;
const pool = new pg.Pool({ connectionString: url, max: 12 });
const su = async (s, p = []) => (await pool.query(s, p)).rows;
const suOne = async (s, p = []) => (await su(s, p))[0];
async function rpc(uid, sql, p = []) {
  const c = await pool.connect();
  try {
    await c.query("select set_config('test.uid',$1,false)", [uid]);
    await c.query("set role authenticated");
    return (await c.query(sql, p)).rows;
  } finally { await c.query("reset role").catch(() => {}); c.release(); }
}
const one = async (uid, sql, p) => (await rpc(uid, sql, p))[0];
let seq = 0;
async function fixture() {
  seq += 1;
  const uid = crypto.randomUUID();
  await su("insert into auth.users(id,email) values($1,$2)", [uid, `g1-${seq}@example.invalid`]);
  const ws = (await one(uid,
    "select public.create_workspace('personal',$1,$2,'Asia/Kolkata') id",
    [`G1 ${seq}`, `ws-g1-${seq}-${Date.now()}`])).id;
  const cash = (await one(uid,
    "select public.create_account_with_opening($1,'Cash','cash','asset',$2,'2026-12-29',$3) id",
    [ws, R(15000), `cash-${seq}`])).id;
  const debt = (await one(uid,
    "select public.create_debt_with_liability($1,'Loan','Fictional',$2,$2,0,0,5,$3,$4,$2) id",
    [ws, R(30000), `debt-${seq}`, cash])).id;
  const loan = (await suOne("select account_id from public.debts where id=$1", [debt])).account_id;
  return { uid, ws, cash, debt, loan };
}
const pay = (f, total, key, interest = 0) => one(f.uid,
  "select public.record_debt_payment($1,$2,$3,$4,$5,null,'2026-12-29',$6) id",
  [f.ws, f.debt, f.cash, R(total), R(interest), key]);
const reverse = (f, tx, key) => one(f.uid,
  "select public.reverse_transaction($1,'028g1',$2,'2026-12-29') id", [tx, key]);
async function state(f) {
  const bal = async (a) => Number((await suOne(
    "select coalesce(sum(amount_paise),0)::bigint b from public.entries where account_id=$1", [a])).b);
  const counts = await suOne(
    `select (select count(*) from public.transactions where workspace_id=$1)::int tx,
            (select count(*) from public.entries where workspace_id=$1)::int en,
            (select count(*) from public.audit_records where workspace_id=$1)::int au`, [f.ws]);
  return { cash: await bal(f.cash), loan: await bal(f.loan),
    outstanding: Number((await suOne(
      "select outstanding_paise n from public.debts where id=$1", [f.debt])).n), ...counts };
}
function expectState(label, s, cash, outstanding) {
  assert.equal(s.cash, R(cash), `${label} cash`);
  assert.equal(s.outstanding, R(outstanding), `${label} outstanding`);
  const expectedLoan = outstanding === 0 ? 0 : -R(outstanding);
  assert.equal(s.loan, expectedLoan, `${label} liability = -outstanding`);
  assert.ok(s.outstanding >= 0, `${label} outstanding never negative`);
}
const settled = (label, results, okCount, errRe) => {
  const ok = results.filter((r) => r.status === "fulfilled");
  const bad = results.filter((r) => r.status === "rejected");
  assert.equal(ok.length, okCount,
    `${label}: expected ${okCount} success, got ${ok.length} (${bad.map((b) => b.reason.message)})`);
  for (const b of bad) assert.match(b.reason.message, errRe, `${label} rejection reason`);
  assert.ok(!bad.some((b) => /deadlock/i.test(b.reason.message)), `${label}: no deadlock`);
  return ok.map((r) => r.value);
};
const scenarios = [
  ["1 identical simultaneous repayment retries post once", async () => {
    const f = await fixture(); const before = await state(f);
    const res = await Promise.allSettled([pay(f, 10000, "s1"), pay(f, 10000, "s1"), pay(f, 10000, "s1")]);
    const ids = settled("s1", res, 3, /$^/).map((r) => r.id);
    assert.ok(ids.every((i) => i === ids[0]), "s1 all retries return same tx id");
    const s = await state(f); expectState("s1", s, 35000, 20000);
    assert.equal(s.tx, before.tx + 1, "s1 exactly one new transaction");
    assert.equal(s.en, before.en + 2, "s1 exactly two new entries");
    assert.equal(s.au, before.au + 1, "s1 exactly one new audit record");
  }],
  ["2 same idempotency key, different payload: one wins, other denied", async () => {
    const f = await fixture();
    const res = await Promise.allSettled([pay(f, 10000, "s2"), pay(f, 12000, "s2")]);
    settled("s2", res, 1, /idempotency key reused with a different payload/);
    const s = await state(f);
    assert.ok([20000, 18000].includes(s.outstanding / 100), "s2 exactly one payload applied");
    expectState("s2", s, 45000 - (30000 - s.outstanding / 100), s.outstanding / 100);
  }],
  ["3 independent valid repayments both post", async () => {
    const f = await fixture();
    settled("s3", await Promise.allSettled([pay(f, 10000, "s3a"), pay(f, 5000, "s3b")]), 2, /$^/);
    expectState("s3", await state(f), 30000, 15000);
  }],
  ["4 combined principal exceeds outstanding: exactly one posts", async () => {
    const f = await fixture();
    settled("s4", await Promise.allSettled([pay(f, 20000, "s4a"), pay(f, 20000, "s4b")]),
      1, /principal portion exceeds outstanding/);
    expectState("s4", await state(f), 25000, 10000);
  }],
  ["5 ordinary transfer into managed account vs valid repayment", async () => {
    const f = await fixture();
    const res = await Promise.allSettled([
      one(f.uid, "select public.post_transfer($1,$2,$3,$4,'2026-12-29','x','s5t') id",
        [f.ws, f.cash, f.loan, R(10000)]),
      pay(f, 10000, "s5p")]);
    assert.equal(res[0].status, "rejected", "s5 transfer rejected");
    assert.match(res[0].reason.message, /linked to a debt/, "s5 transfer reason");
    assert.equal(res[1].status, "fulfilled", "s5 repayment succeeds");
    expectState("s5", await state(f), 35000, 20000);
  }],
  ["6 repayment vs reversal of prior repayment: consistent either order", async () => {
    const f = await fixture();
    const p1 = (await pay(f, 10000, "s6a")).id;
    // Either order ends cash 25,000 / outstanding 10,000, both succeed.
    settled("s6", await Promise.allSettled([pay(f, 20000, "s6b"), reverse(f, p1, "s6r")]), 2, /$^/);
    expectState("s6", await state(f), 25000, 10000);
  }],
  ["7 simultaneous duplicate reversal: exactly one posts", async () => {
    const f = await fixture();
    const p1 = (await pay(f, 10000, "s7a")).id;
    settled("s7", await Promise.allSettled(
      [reverse(f, p1, "s7r1"), reverse(f, p1, "s7r2"), reverse(f, p1, "s7r3")]),
      1, /already reversed/);
    expectState("s7", await state(f), 45000, 30000);
  }],
  ["8 separate workspaces operate independently, no contamination", async () => {
    const a = await fixture(); const b = await fixture();
    settled("s8", await Promise.allSettled([pay(a, 10000, "s8"), pay(b, 30000, "s8")]), 2, /$^/);
    expectState("s8a", await state(a), 35000, 20000);
    expectState("s8b", await state(b), 15000, 0);
  }],
];
let executed = 0, failed = 0;
try {
  const version = (await suOne("show server_version")).server_version;
  console.log("PostgreSQL version:", version);
  assert.equal(Number(version.split(".")[0]), 16, "genuine PostgreSQL major version must be 16");
  const db = (await suOne("select current_database() d")).d;
  assert.match(db, /(test|concurrency)/i, "disposable test database name");
  for (const [name, fn] of scenarios) {
    executed += 1;
    try { await fn(); console.log("PASS", name); }
    catch (e) { failed += 1; console.error("FAIL", name, "-", e.message); }
  }
} catch (e) { console.error("FAIL setup:", e.message); failed += 1; }
finally { await pool.end(); }
console.log(`RESULT scenarios executed=${executed}/8 failed=${failed}`);
if (executed !== 8) { console.error("FAIL: zero/partial scenario execution is not a pass"); process.exit(1); }
process.exit(failed ? 1 : 0);
