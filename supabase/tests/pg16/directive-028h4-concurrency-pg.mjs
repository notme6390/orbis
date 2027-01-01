// Directive 028H.5A — Strengthened disposable PostgreSQL 16 concurrency suite (20 scenarios).
// Preserves Scenarios 1-14 (with Scenario 13 repeated for 20 independent rounds),
// and adds mandatory Scenarios 15-20 for owner-transfer idempotency, reversals,
// unrelated concurrency, and cross-actor key isolation.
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
const pool = new pg.Pool({ connectionString: url, max: 16 });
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
const balOf = async (a) => Number((await suOne("select coalesce(sum(amount_paise),0)::bigint b from public.entries where account_id=$1", [a])).b);
let seq = 0;

async function fixture() {
  seq += 1;
  const uid = crypto.randomUUID();
  await su("insert into auth.users(id,email) values($1,$2)", [uid, `h4-${seq}@example.invalid`]);
  const ws = (await one(uid,
    "select public.create_workspace('personal',$1,$2,'Asia/Kolkata') id",
    [`H4 ${seq}`, `ws-h4-${seq}-${Date.now()}`])).id;
  const cash = (await one(uid,
    "select public.create_account_with_opening($1,'Cash','cash','asset',$2,'2026-12-29',$3) id",
    [ws, R(15000), `cash-${seq}`])).id;
  const debt = (await one(uid,
    "select public.create_debt_with_liability($1,'Loan','Fictional',$2,$2,0,0,5,$3,$4,$2) id",
    [ws, R(30000), `debt-${seq}`, cash])).id;
  const loan = (await suOne("select account_id from public.debts where id=$1", [debt])).account_id;
  return { uid, ws, cash, debt, loan };
}

async function fiFixture() {
  seq += 1;
  const uid = crypto.randomUUID();
  await su("insert into auth.users(id,email) values($1,$2)", [uid, `h4fi-${seq}@example.invalid`]);
  const perWs = (await one(uid, "select public.create_workspace('personal',$1,$2,'Asia/Kolkata') id", [`H4FI P ${seq}`, `ws-h4p-${seq}-${Date.now()}`])).id;
  const bizWs = (await one(uid, "select public.create_workspace('business',$1,$2,'Asia/Kolkata') id", [`H4FI B ${seq}`, `ws-h4b-${seq}-${Date.now()}`])).id;
  const perCash = (await one(uid, "select public.create_account_with_opening($1,'Per Cash','cash','asset',$2,'2026-12-29',$3) id", [perWs, R(20000), `pc-${seq}`])).id;
  const bizBank = (await one(uid, "select public.create_account_with_opening($1,'Biz Bank','bank','asset',$2,'2026-12-29',$3) id", [bizWs, R(30000), `bb-${seq}`])).id;
  const contact = (await one(uid, "select public.fi_create_contact($1,'Fictional') id", [perWs])).id;
  const payOb = (await one(uid, "select public.fi_create_obligation($1,'payable',$2,$3,$4,true,'2026-12-29',$5,'personal_borrowing') id", [perWs, R(7000), contact, perCash, `fp-${seq}`])).id;
  const recvOb = (await one(uid, "select public.fi_create_obligation($1,'receivable',$2,$3,$4,true,'2026-12-29',$5,'personal_lending') id", [perWs, R(5000), contact, perCash, `fr-${seq}`])).id;
  const payAcc = (await suOne("select balance_account_id id from public.financial_obligations where id=$1", [payOb])).id;
  const recvAcc = (await suOne("select balance_account_id id from public.financial_obligations where id=$1", [recvOb])).id;
  return { uid, perWs, bizWs, perCash, bizBank, payOb, recvOb, payAcc, recvAcc };
}

const pay = (f, total, key, interest = 0) => one(f.uid,
  "select public.record_debt_payment($1,$2,$3,$4,$5,null,'2026-12-29',$6) id",
  [f.ws, f.debt, f.cash, R(total), R(interest), key]);
const reverse = (f, tx, key) => one(f.uid,
  "select public.reverse_transaction($1,'028h4',$2,'2026-12-29') id", [tx, key]);
async function state(f) {
  const counts = await suOne(
    `select (select count(*) from public.transactions where workspace_id=$1)::int tx,
            (select count(*) from public.entries where workspace_id=$1)::int en,
            (select count(*) from public.audit_records where workspace_id=$1)::int au`, [f.ws]);
  return { cash: await balOf(f.cash), loan: await balOf(f.loan),
    outstanding: Number((await suOne("select outstanding_paise n from public.debts where id=$1", [f.debt])).n), ...counts };
}
function expectState(label, s, cash, outstanding) {
  assert.equal(s.cash, R(cash), `${label} cash`);
  assert.equal(s.outstanding, R(outstanding), `${label} outstanding`);
  assert.equal(s.loan, outstanding === 0 ? 0 : -R(outstanding), `${label} liability = -outstanding`);
  assert.ok(s.outstanding >= 0, `${label} outstanding never negative`);
}
const residualAuthz = async (label) => assert.equal(Number((await suOne("select count(*) c from public.fi_entry_authorizations")).c), 0, `${label} residual fi_entry_authorizations`);
const settled = (label, results, okCount, errRe) => {
  const ok = results.filter((r) => r.status === "fulfilled");
  const bad = results.filter((r) => r.status === "rejected");
  assert.equal(ok.length, okCount, `${label}: expected ${okCount} success, got ${ok.length} (${bad.map((b) => b.reason.message)})`);
  for (const b of bad) assert.match(b.reason.message, errRe, `${label} rejection reason`);
  assert.ok(!bad.some((b) => /deadlock/i.test(b.reason.message)), `${label}: no deadlock`);
  return ok.map((r) => r.value);
};

async function verifyOwnerTransferRound(label, kind, key, amountRs) {
  const f = await fiFixture();
  const srcWs = kind === "draw" ? f.bizWs : f.perWs;
  const srcAcc = kind === "draw" ? f.bizBank : f.perCash;
  const dstWs = kind === "draw" ? f.perWs : f.bizWs;
  const dstAcc = kind === "draw" ? f.perCash : f.bizBank;
  const srcType = kind === "draw" ? "owner_draw_out" : "owner_contribution_out";
  const dstType = kind === "draw" ? "owner_draw_in" : "owner_contribution_in";
  const srcBefore = await balOf(srcAcc), dstBefore = await balOf(dstAcc);
  const groupsBefore = Number((await suOne("select count(*) c from public.owner_transfer_groups where actor_id=$1", [f.uid])).c);
  const call = () => one(f.uid,
    "select public.post_owner_transfer($1,$2,$3,$4,$5,$6,'2026-12-29',$7) id",
    [kind, srcWs, srcAcc, dstWs, dstAcc, R(amountRs), key]);
  const ids = settled(label, await Promise.allSettled([call(), call(), call()]), 3, /$^/).map((r) => r.id);
  assert.ok(ids.every((i) => i === ids[0]), `${label} identical idempotent group results`);
  const gid = ids[0];
  const groups = await su("select * from public.owner_transfer_groups where actor_id=$1 and idempotency_key=$2", [f.uid, key]);
  assert.equal(groups.length, 1, `${label} exactly one transfer group`);
  assert.equal(groups[0].id, gid);
  assert.equal(Number((await suOne("select count(*) c from public.owner_transfer_groups where actor_id=$1", [f.uid])).c), groupsBefore + 1);
  assert.equal(groups[0].kind, kind);
  assert.equal(groups[0].source_workspace_id, srcWs);
  assert.equal(groups[0].destination_workspace_id, dstWs);
  assert.equal(groups[0].source_account_id, srcAcc);
  assert.equal(groups[0].destination_account_id, dstAcc);
  assert.equal(Number(groups[0].amount_paise), R(amountRs));
  const headers = await su("select id,workspace_id,type,idempotency_key from public.transactions where transfer_group_id=$1 order by type", [gid]);
  assert.equal(headers.length, 2, `${label} exactly two transaction headers`);
  assert.deepEqual(headers.map((h) => [h.workspace_id, h.type, h.idempotency_key]).sort(), [
    [srcWs, srcType, `owner-transfer:${key}:out`],
    [dstWs, dstType, `owner-transfer:${key}:in`],
  ].sort());
  const entries = await su("select e.workspace_id,e.account_id,e.amount_paise::bigint amount from public.entries e join public.transactions t on t.id=e.transaction_id where t.transfer_group_id=$1 order by e.amount_paise", [gid]);
  assert.equal(entries.length, 2, `${label} exactly two ledger entries`);
  assert.deepEqual(entries.map((e) => [e.workspace_id, e.account_id, Number(e.amount)]), [
    [srcWs, srcAcc, -R(amountRs)], [dstWs, dstAcc, R(amountRs)],
  ]);
  assert.equal(await balOf(srcAcc), srcBefore - R(amountRs), `${label} source balance`);
  assert.equal(await balOf(dstAcc), dstBefore + R(amountRs), `${label} destination balance`);
  const audits = await su("select workspace_id,actor_id,action,entity_type,entity_id,after from public.audit_records where entity_type='owner_transfer_group' and entity_id=$1", [gid]);
  assert.equal(audits.length, 1, `${label} exactly one posting audit record`);
  assert.equal(audits[0].workspace_id, srcWs);
  assert.equal(audits[0].actor_id, f.uid);
  assert.equal(audits[0].action, "owner_transfer.posted");
  assert.equal(audits[0].after.kind, kind);
  assert.equal(Number(audits[0].after.amount_paise), R(amountRs));
  assert.equal(entries.reduce((a, e) => a + Number(e.amount), 0), 0, `${label} zero consolidated net`);
  assert.equal((await rpc(f.uid, "select * from public.fi_reconcile_obligations($1)", [f.perWs])).length, 0);
  await residualAuthz(label);
}

const scenarios = [
  ["1 identical simultaneous repayment retries post once", async () => {
    const f = await fixture(); const before = await state(f);
    const ids = settled("s1", await Promise.allSettled([pay(f, 10000, "s1"), pay(f, 10000, "s1"), pay(f, 10000, "s1")]), 3, /$^/).map((r) => r.id);
    assert.ok(ids.every((i) => i === ids[0]));
    const s = await state(f); expectState("s1", s, 35000, 20000);
    assert.equal(s.tx, before.tx + 1); assert.equal(s.en, before.en + 2); assert.equal(s.au, before.au + 1);
  }],
  ["2 same idempotency key, different payload: one wins, other denied", async () => {
    const f = await fixture(); const before2 = await state(f);
    settled("s2", await Promise.allSettled([pay(f, 10000, "s2"), pay(f, 12000, "s2")]), 1, /idempotency key reused with a different payload/);
    const s = await state(f); assert.ok([20000, 18000].includes(s.outstanding / 100));
    expectState("s2", s, 45000 - (30000 - s.outstanding / 100), s.outstanding / 100);
    assert.equal(s.tx, before2.tx + 1); assert.equal(s.en, before2.en + 2); assert.equal(s.au, before2.au + 1);
  }],
  ["3 independent valid repayments both post", async () => {
    const f = await fixture(); const before3 = await state(f);
    settled("s3", await Promise.allSettled([pay(f, 10000, "s3a"), pay(f, 5000, "s3b")]), 2, /$^/);
    const s3 = await state(f); expectState("s3", s3, 30000, 15000);
    assert.equal(s3.tx, before3.tx + 2); assert.equal(s3.en, before3.en + 4); assert.equal(s3.au, before3.au + 2);
  }],
  ["4 combined principal exceeds outstanding: exactly one posts", async () => {
    const f = await fixture(); const before4 = await state(f);
    settled("s4", await Promise.allSettled([pay(f, 20000, "s4a"), pay(f, 20000, "s4b")]), 1, /principal portion exceeds outstanding/);
    const s4 = await state(f); expectState("s4", s4, 25000, 10000);
    assert.equal(s4.tx, before4.tx + 1); assert.equal(s4.en, before4.en + 2); assert.equal(s4.au, before4.au + 1);
  }],
  ["5 ordinary transfer into managed account vs valid repayment", async () => {
    const f = await fixture();
    const res = await Promise.allSettled([
      one(f.uid, "select public.post_transfer($1,$2,$3,$4,'2026-12-29','x','s5t') id", [f.ws, f.cash, f.loan, R(10000)]),
      pay(f, 10000, "s5p")]);
    assert.equal(res[0].status, "rejected"); assert.match(res[0].reason.message, /linked to a debt/);
    assert.equal(res[1].status, "fulfilled"); expectState("s5", await state(f), 35000, 20000);
  }],
  ["6 repayment vs reversal of prior repayment: consistent either order", async () => {
    const f = await fixture(); const p1 = (await pay(f, 10000, "s6a")).id;
    settled("s6", await Promise.allSettled([pay(f, 20000, "s6b"), reverse(f, p1, "s6r")]), 2, /$^/);
    expectState("s6", await state(f), 25000, 10000);
  }],
  ["7 simultaneous duplicate reversal: exactly one posts", async () => {
    const f = await fixture(); const p1 = (await pay(f, 10000, "s7a")).id;
    settled("s7", await Promise.allSettled([reverse(f, p1, "s7r1"), reverse(f, p1, "s7r2"), reverse(f, p1, "s7r3")]), 1, /already reversed/);
    expectState("s7", await state(f), 45000, 30000);
  }],
  ["8 separate workspaces operate independently, no contamination", async () => {
    const a = await fixture(); const b = await fixture();
    settled("s8", await Promise.allSettled([pay(a, 10000, "s8"), pay(b, 30000, "s8")]), 2, /$^/);
    expectState("s8a", await state(a), 35000, 20000); expectState("s8b", await state(b), 15000, 0);
  }],
  ["9 FI settlement identical simultaneous retries post once", async () => {
    const f = await fiFixture();
    const call = () => one(f.uid, "select public.fi_record_settlement($1,$2,$3,$4,$5,0,'2026-12-29','s9') id", [f.perWs, f.payOb, f.perCash, R(1000), R(100)]);
    const ids = settled("s9", await Promise.allSettled([call(), call(), call()]), 3, /$^/).map((r) => r.id);
    assert.ok(ids.every((i) => i === ids[0]));
    assert.equal((await rpc(f.uid, "select * from public.fi_reconcile_obligations($1)", [f.perWs])).length, 0);
    await residualAuthz("s9");
  }],
  ["10 FI settlement concurrent overpayment race: exactly one succeeds", async () => {
    const f = await fiFixture();
    const s1 = one(f.uid, "select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-12-29','s10a') id", [f.perWs, f.payOb, f.perCash, R(6000)]);
    const s2 = one(f.uid, "select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-12-29','s10b') id", [f.perWs, f.payOb, f.perCash, R(6000)]);
    settled("s10", await Promise.allSettled([s1, s2]), 1, /exceeds outstanding/);
    assert.equal((await rpc(f.uid, "select * from public.fi_reconcile_obligations($1)", [f.perWs])).length, 0);
    await residualAuthz("s10");
  }],
  ["11 FI-72 generic transfer vs FI settlement on pure FI payable", async () => {
    const f = await fiFixture();
    const res = await Promise.allSettled([
      one(f.uid, "select public.post_transfer($1,$2,$3,$4,'2026-12-29','x','s11t') id", [f.perWs, f.perCash, f.payAcc, R(500)]),
      one(f.uid, "select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-12-29','s11s') id", [f.perWs, f.payOb, f.perCash, R(500)]),
    ]);
    assert.equal(res[0].status, "rejected"); assert.match(res[0].reason.message, /managed by Financial Intelligence/i);
    assert.equal(res[1].status, "fulfilled");
    assert.equal((await rpc(f.uid, "select * from public.fi_reconcile_obligations($1)", [f.perWs])).length, 0);
    await residualAuthz("s11");
  }],
  ["12 FI-87 owner draw into FI receivable vs FI collection", async () => {
    const f = await fiFixture();
    const res = await Promise.allSettled([
      one(f.uid, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','s12ot') id", [f.bizWs, f.bizBank, f.perWs, f.recvAcc, R(500)]),
      one(f.uid, "select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-12-29','s12s') id", [f.perWs, f.recvOb, f.perCash, R(500)]),
    ]);
    assert.equal(res[0].status, "rejected"); assert.match(res[0].reason.message, /cash, bank, wallet, or savings/i);
    assert.equal(res[1].status, "fulfilled");
    assert.equal((await rpc(f.uid, "select * from public.fi_reconcile_obligations($1)", [f.perWs])).length, 0);
    await residualAuthz("s12");
  }],
  ["13 valid concurrent owner-transfer draw retries post once (20 rounds)", async () => {
    for (let r = 1; r <= 20; r++) {
      await verifyOwnerTransferRound(`s13-r${r}`, "draw", `s13-r${r}`, 500);
    }
  }],
  ["14 simultaneous fi_reverse_settlement duplicates vs reverse_transaction fi: spoof", async () => {
    const f = await fiFixture();
    const sev = (await one(f.uid, "select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-12-29','s14s') id", [f.perWs, f.payOb, f.perCash, R(1000)])).id;
    const tx = (await suOne("select transaction_id id from public.settlement_events where id=$1", [sev])).id;
    const res = await Promise.allSettled([
      one(f.uid, "select public.fi_reverse_settlement($1,$2,'2026-12-29','s14r1') id", [f.perWs, sev]),
      one(f.uid, "select public.fi_reverse_settlement($1,$2,'2026-12-29','s14r2') id", [f.perWs, sev]),
      one(f.uid, "select public.reverse_transaction($1,'spoof','fi:s14spoof','2026-12-29') id", [tx]),
    ]);
    const ok = res.filter((r) => r.status === "fulfilled");
    assert.equal(ok.length, 1, `expected 1 reversal, got ${ok.length}`);
    assert.equal(res[2].status, "rejected"); assert.match(res[2].reason.message, /reserved|fi_reverse_settlement/i);
    assert.equal((await rpc(f.uid, "select * from public.fi_reconcile_obligations($1)", [f.perWs])).length, 0);
    await residualAuthz("s14");
  }],
  ["15 concurrent identical capital contribution retries post once (20 rounds)", async () => {
    for (let r = 1; r <= 20; r++) {
      await verifyOwnerTransferRound(`s15-r${r}`, "contribution", `s15-r${r}`, 400);
    }
  }],
  ["16 owner-transfer same idempotency key with different payloads: one wins, other denied", async () => {
    const f = await fiFixture();
    const bizBefore = await balOf(f.bizBank), perBefore = await balOf(f.perCash);
    settled("s16", await Promise.allSettled([
      one(f.uid, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','s16k') id", [f.bizWs, f.bizBank, f.perWs, f.perCash, R(500)]),
      one(f.uid, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','s16k') id", [f.bizWs, f.bizBank, f.perWs, f.perCash, R(900)]),
      one(f.uid, "select public.post_owner_transfer('contribution',$1,$2,$3,$4,$5,'2026-12-29','s16k') id", [f.perWs, f.perCash, f.bizWs, f.bizBank, R(500)]),
    ]), 1, /idempotency key reused with a different payload/);
    const groups = await su("select * from public.owner_transfer_groups where actor_id=$1 and idempotency_key='s16k'", [f.uid]);
    assert.equal(groups.length, 1);
    const gid = groups[0].id;
    const headers = await su("select id from public.transactions where transfer_group_id=$1", [gid]);
    const entries = await su("select e.amount_paise::bigint a from public.entries e join public.transactions t on t.id=e.transaction_id where t.transfer_group_id=$1", [gid]);
    const audits = await su("select id from public.audit_records where entity_type='owner_transfer_group' and entity_id=$1", [gid]);
    assert.equal(headers.length, 2); assert.equal(entries.length, 2); assert.equal(audits.length, 1);
    assert.equal(entries.reduce((a, e) => a + Number(e.a), 0), 0);
    const amt = Number(groups[0].amount_paise);
    if (groups[0].kind === "draw") {
      assert.equal(await balOf(f.bizBank), bizBefore - amt);
      assert.equal(await balOf(f.perCash), perBefore + amt);
    } else {
      assert.equal(await balOf(f.bizBank), bizBefore + amt);
      assert.equal(await balOf(f.perCash), perBefore - amt);
    }
    await residualAuthz("s16");
  }],
  ["17 concurrent unrelated owner transfers all succeed independently", async () => {
    const f = await fiFixture();
    const bizBefore = await balOf(f.bizBank), perBefore = await balOf(f.perCash);
    const ids = settled("s17", await Promise.allSettled([
      one(f.uid, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','s17a') id", [f.bizWs, f.bizBank, f.perWs, f.perCash, R(300)]),
      one(f.uid, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','s17b') id", [f.bizWs, f.bizBank, f.perWs, f.perCash, R(700)]),
      one(f.uid, "select public.post_owner_transfer('contribution',$1,$2,$3,$4,$5,'2026-12-29','s17c') id", [f.perWs, f.perCash, f.bizWs, f.bizBank, R(200)]),
    ]), 3, /$^/).map((r) => r.id);
    assert.equal(new Set(ids).size, 3);
    assert.equal(await balOf(f.bizBank), bizBefore - R(800));
    assert.equal(await balOf(f.perCash), perBefore + R(800));
    const txCnt = Number((await suOne("select count(*) c from public.transactions where transfer_group_id = any($1::uuid[])", [ids])).c);
    const enSum = Number((await suOne("select coalesce(sum(e.amount_paise),0)::bigint s from public.entries e join public.transactions t on t.id=e.transaction_id where t.transfer_group_id = any($1::uuid[])", [ids])).s);
    const auCnt = Number((await suOne("select count(*) c from public.audit_records where entity_type='owner_transfer_group' and entity_id = any($1::uuid[])", [ids])).c);
    assert.equal(txCnt, 6); assert.equal(enSum, 0); assert.equal(auCnt, 3);
    await residualAuthz("s17");
  }],
  ["18 concurrent duplicate owner-transfer reversals: exactly one succeeds", async () => {
    const f = await fiFixture();
    const bizBefore = await balOf(f.bizBank), perBefore = await balOf(f.perCash);
    const g1 = (await one(f.uid, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','s18g') id", [f.bizWs, f.bizBank, f.perWs, f.perCash, R(500)])).id;
    const revIds = settled("s18", await Promise.allSettled([
      one(f.uid, "select public.reverse_owner_transfer($1,'dup1','s18r1','2026-12-29') id", [g1]),
      one(f.uid, "select public.reverse_owner_transfer($1,'dup2','s18r2','2026-12-29') id", [g1]),
      one(f.uid, "select public.reverse_owner_transfer($1,'dup3','s18r3','2026-12-29') id", [g1]),
    ]), 1, /owner transfer already reversed/).map((r) => r.id);
    const orig = await suOne("select status from public.owner_transfer_groups where id=$1", [g1]);
    assert.equal(orig.status, "reversed");
    assert.equal((await su("select status from public.transactions where transfer_group_id=$1", [g1])).every((h) => h.status === "reversed"), true);
    assert.equal(await balOf(f.bizBank), bizBefore);
    assert.equal(await balOf(f.perCash), perBefore);
    assert.equal(Number((await suOne("select count(*) c from public.owner_transfer_groups where reversal_of_group_id=$1", [g1])).c), 1);
    assert.equal(Number((await suOne("select count(*) c from public.audit_records where entity_type='owner_transfer_group' and entity_id=$1 and action='owner_transfer.reversed' and after->>'reversal_group_id'=$2", [g1, revIds[0]])).c), 1);
    assert.equal(Number((await suOne("select count(*) c from public.audit_records where entity_type='owner_transfer_group' and entity_id=$1 and action='owner_transfer.posted'", [revIds[0]])).c), 0);
    // Identical concurrent reversal retries sharing one key return the winning reversal group ID (FI-93 in reverse_owner_transfer).
    const g2 = (await one(f.uid, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','s18g2') id", [f.bizWs, f.bizBank, f.perWs, f.perCash, R(300)])).id;
    const sameRevCall = () => one(f.uid, "select public.reverse_owner_transfer($1,'same-key-rev','s18same','2026-12-29') id", [g2]);
    const sameRevIds = settled("s18same", await Promise.allSettled([sameRevCall(), sameRevCall(), sameRevCall()]), 3, /$^/).map((r) => r.id);
    assert.ok(sameRevIds.every((i) => i === sameRevIds[0]), "s18same identical reversal group IDs");
    const revG2 = await suOne("select reversal_of_group_id, kind, amount_paise::bigint amount from public.owner_transfer_groups where id=$1", [sameRevIds[0]]);
    assert.equal(revG2.reversal_of_group_id, g2);
    assert.equal(revG2.kind, "draw");
    assert.equal(Number(revG2.amount), R(300));
    assert.equal((await suOne("select status from public.owner_transfer_groups where id=$1", [g2])).status, "reversed");
    assert.equal(Number((await suOne("select count(*) c from public.owner_transfer_groups where reversal_of_group_id=$1", [g2])).c), 1);
    const revTx = await su("select type, reversal_of_id from public.transactions where transfer_group_id=$1", [sameRevIds[0]]);
    assert.equal(revTx.length, 2);
    assert.ok(revTx.every((t) => t.type === "reversal" && t.reversal_of_id !== null));
    const revEntries = await su("select e.amount_paise::bigint a from public.entries e join public.transactions t on t.id=e.transaction_id where t.transfer_group_id=$1", [sameRevIds[0]]);
    assert.equal(revEntries.length, 2);
    assert.equal(revEntries.reduce((s, e) => s + Number(e.a), 0), 0);
    assert.equal(Number((await suOne("select count(*) c from public.audit_records where entity_type='owner_transfer_group' and entity_id=$1 and action='owner_transfer.reversed' and after->>'reversal_group_id'=$2", [g2, sameRevIds[0]])).c), 1);
    assert.equal(Number((await suOne("select count(*) c from public.audit_records where entity_type='owner_transfer_group' and entity_id=$1 and action='owner_transfer.posted'", [sameRevIds[0]])).c), 0);
    await assert.rejects(
      one(f.uid, "select public.reverse_owner_transfer($1,'changed-reason','s18same','2026-12-29') id", [g2]),
      /idempotency key reused with a different payload/
    );
    assert.equal(await balOf(f.bizBank), bizBefore);
    assert.equal(await balOf(f.perCash), perBefore);
    assert.equal((await rpc(f.uid, "select * from public.fi_reconcile_obligations($1)", [f.perWs])).length, 0);
    await residualAuthz("s18");
  }],
  ["19 owner transfer and reversal interaction (distinct key + same-key collision)", async () => {
    const f = await fiFixture();
    const bizBefore = await balOf(f.bizBank), perBefore = await balOf(f.perCash);
    const g1 = (await one(f.uid, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','s19g1') id", [f.bizWs, f.bizBank, f.perWs, f.perCash, R(500)])).id;
    settled("s19a", await Promise.allSettled([
      one(f.uid, "select public.reverse_owner_transfer($1,'rev g1','s19rev','2026-12-29') id", [g1]),
      one(f.uid, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','s19g2') id", [f.bizWs, f.bizBank, f.perWs, f.perCash, R(300)]),
    ]), 2, /$^/);
    assert.equal(await balOf(f.bizBank), bizBefore - R(300));
    assert.equal(await balOf(f.perCash), perBefore + R(300));
    // Same-key collision between new draw and reversal of g2: zero deadlock, exactly one wins
    const g2 = (await suOne("select id from public.owner_transfer_groups where actor_id=$1 and idempotency_key='s19g2'", [f.uid])).id;
    settled("s19b", await Promise.allSettled([
      one(f.uid, "select public.reverse_owner_transfer($1,'rev collide','s19coll','2026-12-29') id", [g2]),
      one(f.uid, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','s19coll') id", [f.bizWs, f.bizBank, f.perWs, f.perCash, R(100)]),
    ]), 1, /idempotency key reused with a different payload/);
    const collGroups = await su("select id, kind, amount_paise::bigint amount, reversal_of_group_id from public.owner_transfer_groups where actor_id=$1 and idempotency_key='s19coll'", [f.uid]);
    assert.equal(collGroups.length, 1, "s19b exactly one group stored for colliding key");
    const win = collGroups[0];
    const winTx = await su("select id, type from public.transactions where transfer_group_id=$1", [win.id]);
    const winEntries = await su("select e.amount_paise::bigint a from public.entries e join public.transactions t on t.id=e.transaction_id where t.transfer_group_id=$1", [win.id]);
    assert.equal(winTx.length, 2, "s19b winning group has 2 transactions");
    assert.equal(winEntries.length, 2, "s19b winning group has 2 entries");
    const debits = winEntries.filter((e) => Number(e.a) < 0).reduce((s, e) => s + Number(e.a), 0);
    const credits = winEntries.filter((e) => Number(e.a) > 0).reduce((s, e) => s + Number(e.a), 0);
    assert.equal(debits + credits, 0, "s19b winning group entries balance to zero");
    assert.equal(Number((await suOne("select count(*) c from public.owner_transfer_groups where actor_id=$1", [f.uid])).c), 4, "s19b total groups = 4 (g1, s19rev, g2, winner)");
    assert.equal(Number((await suOne("select count(*) c from public.transactions where transfer_group_id in (select id from public.owner_transfer_groups where actor_id=$1)", [f.uid])).c), 8, "s19b total transactions = 8");
    assert.equal(Number((await suOne("select count(*) c from public.entries where transaction_id in (select id from public.transactions where transfer_group_id in (select id from public.owner_transfer_groups where actor_id=$1))", [f.uid])).c), 8, "s19b total entries = 8");
    if (win.reversal_of_group_id === g2) {
      assert.equal(Number(win.amount), R(300));
      assert.equal((await suOne("select status from public.owner_transfer_groups where id=$1", [g2])).status, "reversed");
      assert.equal(await balOf(f.bizBank), bizBefore);
      assert.equal(await balOf(f.perCash), perBefore);
      assert.equal(Number((await suOne("select count(*) c from public.audit_records where entity_type='owner_transfer_group' and entity_id=$1 and action='owner_transfer.reversed' and after->>'reversal_group_id'=$2", [g2, win.id])).c), 1);
      assert.equal(Number((await suOne("select count(*) c from public.audit_records where entity_type='owner_transfer_group' and entity_id=$1 and action='owner_transfer.posted'", [win.id])).c), 0);
    } else {
      assert.equal(win.reversal_of_group_id, null);
      assert.equal(win.kind, "draw");
      assert.equal(Number(win.amount), R(100));
      assert.equal((await suOne("select status from public.owner_transfer_groups where id=$1", [g2])).status, "posted");
      assert.equal(Number((await suOne("select count(*) c from public.owner_transfer_groups where reversal_of_group_id=$1", [g2])).c), 0);
      assert.equal(await balOf(f.bizBank), bizBefore - R(400));
      assert.equal(await balOf(f.perCash), perBefore + R(400));
      assert.equal(Number((await suOne("select count(*) c from public.audit_records where entity_type='owner_transfer_group' and entity_id=$1 and action='owner_transfer.posted'", [win.id])).c), 1);
      assert.equal(Number((await suOne("select count(*) c from public.audit_records where entity_type='owner_transfer_group' and entity_id=$1 and action='owner_transfer.reversed'", [g2])).c), 0);
    }
    assert.equal((await rpc(f.uid, "select * from public.fi_reconcile_obligations($1)", [f.perWs])).length, 0);
    await residualAuthz("s19");
  }],
  ["20 identical idempotency keys across independent authorized actors succeed independently", async () => {
    const a = await fiFixture(); const b = await fiFixture();
    const aBizBefore = await balOf(a.bizBank), aPerBefore = await balOf(a.perCash);
    const bBizBefore = await balOf(b.bizBank), bPerBefore = await balOf(b.perCash);
    const ids = settled("s20", await Promise.allSettled([
      one(a.uid, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','s20-shared') id", [a.bizWs, a.bizBank, a.perWs, a.perCash, R(500)]),
      one(b.uid, "select public.post_owner_transfer('contribution',$1,$2,$3,$4,$5,'2026-12-29','s20-shared') id", [b.perWs, b.perCash, b.bizWs, b.bizBank, R(700)]),
    ]), 2, /$^/).map((r) => r.id);
    assert.notEqual(ids[0], ids[1]);
    assert.equal(await balOf(a.bizBank), aBizBefore - R(500));
    assert.equal(await balOf(a.perCash), aPerBefore + R(500));
    assert.equal(await balOf(b.bizBank), bBizBefore + R(700));
    assert.equal(await balOf(b.perCash), bPerBefore - R(700));
    assert.equal(Number((await suOne("select count(*) c from public.owner_transfer_groups where idempotency_key='s20-shared'")).c), 2);
    await residualAuthz("s20");
  }],
  ["21 FI-94 reverse_owner_transfer replay denied after demotion/removal and restored on re-grant", async () => {
    const f = await fiFixture();
    const other = await fiFixture();
    const g1 = (await one(f.uid, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','s21g') id", [f.bizWs, f.bizBank, f.perWs, f.perCash, R(500)])).id;
    const rev1 = (await one(f.uid, "select public.reverse_owner_transfer($1,'undo','s21r','2026-12-29') id", [g1])).id;
    const snap = await suOne("select (select count(*) from public.owner_transfer_groups)::int g, (select count(*) from public.transactions)::int t, (select count(*) from public.entries)::int e, (select count(*) from public.audit_records)::int a");
    const assertDeniedNoLeak = async (uid, g, reason, key, label) => {
      await assert.rejects(
        one(uid, "select public.reverse_owner_transfer($1,$2,$3,'2026-12-29') id", [g, reason, key]),
        (err) => /owner of both workspaces/.test(err.message) && !err.message.includes(rev1) && !/different payload/i.test(err.message),
        label
      );
    };
    await su("update public.workspace_memberships set role='admin' where workspace_id=$1 and user_id=$2", [f.bizWs, f.uid]);
    await assertDeniedNoLeak(f.uid, g1, "undo", "s21r", "s21 admin same-key");
    await assertDeniedNoLeak(f.uid, g1, "CHANGED", "s21r", "s21 admin diff-payload");
    await assertDeniedNoLeak(f.uid, g1, "fresh", "s21fresh", "s21 admin fresh-key");
    await su("update public.workspace_memberships set role='manager' where workspace_id=$1 and user_id=$2", [f.bizWs, f.uid]);
    await assertDeniedNoLeak(f.uid, g1, "undo", "s21r", "s21 manager same-key");
    await su("delete from public.workspace_memberships where workspace_id=$1 and user_id=$2", [f.bizWs, f.uid]);
    await assertDeniedNoLeak(f.uid, g1, "undo", "s21r", "s21 removed same-key");
    await assertDeniedNoLeak(other.uid, g1, "undo", "s21r", "s21 other user same-key");
    const after = await suOne("select (select count(*) from public.owner_transfer_groups)::int g, (select count(*) from public.transactions)::int t, (select count(*) from public.entries)::int e, (select count(*) from public.audit_records)::int a");
    assert.deepEqual(after, snap, "s21 zero partial mutation across denied FI-94 calls");
    await su("insert into public.workspace_memberships(workspace_id,user_id,role) values($1,$2,'owner')", [f.bizWs, f.uid]);
    const replayed = (await one(f.uid, "select public.reverse_owner_transfer($1,'undo','s21r','2026-12-29') id", [g1])).id;
    assert.equal(replayed, rev1, "s21 restored owner replay returns original reversal ID");
    await residualAuthz("s21");
  }],
  ["22 FI-94 concurrent unauthorized replay attempts fail atomically after role revocation", async () => {
    const f = await fiFixture();
    const g1 = (await one(f.uid, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','s22g') id", [f.bizWs, f.bizBank, f.perWs, f.perCash, R(400)])).id;
    const rev1 = (await one(f.uid, "select public.reverse_owner_transfer($1,'undo22','s22r','2026-12-29') id", [g1])).id;
    await su("update public.workspace_memberships set role='viewer' where workspace_id=$1 and user_id=$2", [f.perWs, f.uid]);
    const snap = await suOne("select (select count(*) from public.owner_transfer_groups)::int g, (select count(*) from public.transactions)::int t, (select count(*) from public.entries)::int e, (select count(*) from public.audit_records)::int a");
    const res = await Promise.allSettled([
      one(f.uid, "select public.reverse_owner_transfer($1,'undo22','s22r','2026-12-29') id", [g1]),
      one(f.uid, "select public.reverse_owner_transfer($1,'tamper','s22r','2026-12-29') id", [g1]),
      one(f.uid, "select public.reverse_owner_transfer($1,'fresh','s22new','2026-12-29') id", [g1]),
    ]);
    assert.equal(res.filter((r) => r.status === "fulfilled").length, 0, "s22 all unauthorized calls denied");
    for (const r of res) {
      assert.match(r.reason.message, /owner of both workspaces/);
      assert.ok(!r.reason.message.includes(rev1) && !/different payload/i.test(r.reason.message));
    }
    const after = await suOne("select (select count(*) from public.owner_transfer_groups)::int g, (select count(*) from public.transactions)::int t, (select count(*) from public.entries)::int e, (select count(*) from public.audit_records)::int a");
    assert.deepEqual(after, snap, "s22 atomic zero mutation");
    await residualAuthz("s22");
  }],
  ["23 FI-94 nonexistent group lookup runs before idempotency check (zero key disclosure)", async () => {
    const f = await fiFixture();
    const g1 = (await one(f.uid, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','s23g') id", [f.bizWs, f.bizBank, f.perWs, f.perCash, R(300)])).id;
    await one(f.uid, "select public.reverse_owner_transfer($1,'undo23','s23r','2026-12-29') id", [g1]);
    await assert.rejects(
      one(f.uid, "select public.reverse_owner_transfer($1,'tamper','s23r','2026-12-29') id", [crypto.randomUUID()]),
      /owner transfer group not found/
    );
    await residualAuthz("s23");
  }],
];

const EXISTING_COUNT = 20;
const ADDITIONAL_COUNT = scenarios.length - EXISTING_COUNT;
let executed = 0, existingPass = 0, additionalPass = 0, failed = 0;
try {
  const version = (await suOne("show server_version")).server_version;
  console.log("PostgreSQL version:", version);
  assert.equal(Number(version.split(".")[0]), 16, "genuine PostgreSQL major version must be 16");
  const db = (await suOne("select current_database() d")).d;
  assert.match(db, /(test|concurrency)/i, "disposable test database name");
  for (let i = 0; i < scenarios.length; i++) {
    const [name, fn] = scenarios[i];
    executed += 1;
    try {
      await fn();
      if (i < EXISTING_COUNT) existingPass += 1;
      else additionalPass += 1;
      console.log("PASS", name);
    } catch (e) { failed += 1; console.error("FAIL", name, "-", e.message); }
  }
} catch (e) { console.error("FAIL setup:", e.message); failed += 1; }
finally { await pool.end(); }
console.log(`RESULT existing=${existingPass}/${EXISTING_COUNT} additional=${additionalPass}/${ADDITIONAL_COUNT} scenarios executed=${executed}/${scenarios.length} failed=${failed}`);
if (executed !== scenarios.length) { console.error("FAIL: partial scenario execution is not a pass"); process.exit(1); }
process.exit(failed ? 1 : 0);
