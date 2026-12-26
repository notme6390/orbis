// Directive 028C.1 isolated verification (embedded PGlite, fictional data).
// Fresh install 1-18, upgrade 17->18, workflows 1-7, RLS owner-only,
// idempotency, reversal, coverage caps. NOT connected Supabase/JWT evidence.
// Concurrency (workflow 8) needs genuine concurrent transactions: PGlite is
// single-connection, so it is reported BLOCKED here; sequential overpayment
// rejection (the same row-lock guard) is verified instead.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const migrations = fs.readdirSync(dir).sort();
let passed = 0, failed = 0;
const assert = (label, c) => { console.log(label, c ? "PASS" : "FAIL"); c ? passed++ : failed++; };
const R = (n) => n * 100;

async function makeDb(count) {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create schema auth;
    create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
    create or replace function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('test.uid', true), '')::uuid $$;`);
  for (const f of migrations.slice(0, count)) await db.exec(fs.readFileSync(path.join(dir, f), "utf8"));
  const U = { owner: "11111111-1111-1111-1111-111111111111", member: "22222222-2222-2222-2222-222222222222",
    viewer: "33333333-3333-3333-3333-333333333333", other: "55555555-5555-5555-5555-555555555555" };
  for (const [k, id] of Object.entries(U))
    await db.query(`insert into auth.users(id,email) values($1,$2)`, [id, `${k}@example.com`]);
  const as = async (uid, sql, p = []) => {
    await db.query(`select set_config('test.uid',$1,false)`, [uid]);
    await db.exec(`set role authenticated`);
    try { return await db.query(sql, p); } finally { await db.exec(`reset role`); }
  };
  const su = async (sql, p = []) => (await db.query(sql, p)).rows;
  const fails = async (uid, sql, p = []) => { try { await as(uid, sql, p); return ""; } catch (e) { return String(e.message); } };
  return { db, U, as, su, fails };
}
const one = async (ctx, uid, sql, p) => (await ctx.as(uid, sql, p)).rows[0];
const bal = async (ctx, acct) => Number((await ctx.su(
  `select coalesce(sum(amount_paise),0)::bigint b from public.entries where account_id=$1`, [acct]))[0].b);

// ---------- fresh install 1-18 + workflows ----------
{
  const ctx = await makeDb(18); const { U, as, su, fails } = ctx;
  const WS = (await one(ctx, U.owner, `select public.create_workspace('personal','Me','ws-028c1','Asia/Kolkata') id`)).id;
  await su(`insert into public.workspace_memberships(workspace_id,user_id,role) values($1,$2,'member'),($1,$3,'viewer')`,
    [WS, U.member, U.viewer]);
  const cash = (await su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
    values($1,'Cash','cash','asset') returning id`, [WS]))[0].id;
  const openTx = (await su(`insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by)
    values($1,'opening','2026-01-01','open-1',$2) returning id`, [WS, U.owner]))[0].id;
  await su(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)`,
    [WS, openTx, cash, R(15000)]);
  const contact = (await one(ctx, U.owner, `select public.fi_create_contact($1,'Asha',null,null) id`, [WS])).id;
  const contact2 = (await one(ctx, U.owner, `select public.fi_create_contact($1,'Asha',null,null) id`, [WS])).id;
  assert("duplicate contact names allowed, not merged", contact !== contact2);

  // W1 borrowing 30k on 15k cash
  const ob = (await one(ctx, U.owner,
    `select public.fi_create_obligation($1,'payable',$2,$3,$4,true,'2026-01-02','borrow-1') id`,
    [WS, R(30000), contact, cash])).id;
  assert("W1 cash 45000", await bal(ctx, cash) === R(45000));
  let row = (await su(`select * from public.financial_obligations where id=$1`, [ob]))[0];
  assert("W1 liability -30000 ledger", await bal(ctx, row.balance_account_id) === -R(30000));
  assert("W1 outstanding 30000, safe = 45000-30000=15000", Number(row.outstanding_principal_paise) === R(30000));
  const dup = (await one(ctx, U.owner,
    `select public.fi_create_obligation($1,'payable',$2,$3,$4,true,'2026-01-02','borrow-1') id`,
    [WS, R(30000), contact, cash])).id;
  assert("idempotent replay returns same obligation, cash unchanged", dup === ob && await bal(ctx, cash) === R(45000));
  assert("idempotency payload conflict rejected",
    /different payload/.test(await fails(U.owner,
      `select public.fi_create_obligation($1,'payable',$2,$3,$4,true,'2026-01-02','borrow-1')`,
      [WS, R(31000), contact, cash])));

  // W2 partial repayment 10k
  const s1 = (await one(ctx, U.owner,
    `select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-01-10','repay-1') id`, [WS, ob, cash, R(10000)])).id;
  row = (await su(`select * from public.financial_obligations where id=$1`, [ob]))[0];
  assert("W2 cash 35000 remaining 20000 safe 15000",
    await bal(ctx, cash) === R(35000) && Number(row.outstanding_principal_paise) === R(20000));
  // W3 principal 10k + interest 500 (from W2 state: cash 35000-10500=24500, remaining 10000)
  await one(ctx, U.owner, `select public.fi_record_settlement($1,$2,$3,$4,$5,0,'2026-01-11','repay-2') id`,
    [WS, ob, cash, R(10000), R(500)]);
  row = (await su(`select * from public.financial_obligations where id=$1`, [ob]))[0];
  assert("W3 cash 24500 remaining principal 10000 interest once",
    await bal(ctx, cash) === R(24500) && Number(row.outstanding_principal_paise) === R(10000)
    && await bal(ctx, row.balance_account_id) === -R(10000));
  // overpayment rejected not clamped (sequential guard for W8)
  assert("overpayment rejected", /exceeds outstanding/.test(await fails(U.owner,
    `select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-01-12','repay-x')`, [WS, ob, cash, R(15000)])));
  // reversal of s1 restores
  await one(ctx, U.owner, `select public.fi_reverse_settlement($1,$2,'2026-01-13','rev-1') id`, [WS, s1]);
  row = (await su(`select * from public.financial_obligations where id=$1`, [ob]))[0];
  assert("reversal restores cash 34500 outstanding 20000",
    await bal(ctx, cash) === R(34500) && Number(row.outstanding_principal_paise) === R(20000));
  assert("double reversal rejected", /already reversed/.test(await fails(U.owner,
    `select public.fi_reverse_settlement($1,$2,'2026-01-14','rev-2')`, [WS, s1])));

  // W4/W5 lending: top cash to 50000 via opening, lend 20000, collect 8000
  const tx2 = (await su(`insert into public.transactions(workspace_id,type,occurred_on,idempotency_key,created_by)
    values($1,'opening','2026-01-15','open-2',$2) returning id`, [WS, U.owner]))[0].id;
  await su(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise) values($1,$2,$3,$4)`,
    [WS, tx2, cash, R(50000) - await bal(ctx, cash)]);
  const lend = (await one(ctx, U.owner,
    `select public.fi_create_obligation($1,'receivable',$2,$3,$4,true,'2026-01-16','lend-1','personal_lending') id`,
    [WS, R(20000), contact, cash])).id;
  let lrow = (await su(`select * from public.financial_obligations where id=$1`, [lend]))[0];
  assert("W4 cash 30000 receivable 20000 net worth unchanged",
    await bal(ctx, cash) === R(30000) && await bal(ctx, lrow.balance_account_id) === R(20000));
  await one(ctx, U.owner, `select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-01-20','collect-1') id`,
    [WS, lend, cash, R(8000)]);
  lrow = (await su(`select * from public.financial_obligations where id=$1`, [lend]))[0];
  assert("W5 cash 38000 receivable 12000",
    await bal(ctx, cash) === R(38000) && Number(lrow.outstanding_principal_paise) === R(12000));

  // W7 same contact payable+receivable not netted
  const summary = (await one(ctx, U.owner, `select public.fi_contact_summary($1,$2) s`, [WS, contact])).s;
  assert("W7 summary separate payable 20000 receivable 12000",
    Number(summary.payable_outstanding_paise) === R(20000) && Number(summary.receivable_outstanding_paise) === R(12000));

  // W6 reserve + commitment coverage caps
  const reserve = (await one(ctx, U.owner,
    `select public.fi_create_reserve($1,$2,'obligation',$3,$4,$5,'res-1') id`,
    [WS, R(10000), ob, cash, R(10000)])).id;
  assert("W6 linked restricted reserve created", !!reserve);
  const commit = (await one(ctx, U.owner,
    `select public.fi_record_commitment($1,'occ-1','Rent',$2,'2026-02-01') id`, [WS, R(10000)])).id;
  const commitDup = (await one(ctx, U.owner,
    `select public.fi_record_commitment($1,'occ-1','Rent',$2,'2026-02-01') id`, [WS, R(10000)])).id;
  assert("commitment occurrence deduped", commit === commitDup);
  await one(ctx, U.owner, `select public.fi_allocate_coverage($1,$2,$3,null,$4) id`, [WS, commit, ob, R(10000)]);
  const commit2 = (await one(ctx, U.owner,
    `select public.fi_record_commitment($1,'occ-2','Fees',$2,'2026-02-02') id`, [WS, R(5000)])).id;
  assert("linked-reserve coverage pool rejected (no double count)", /obligation-linked reserve/.test(await fails(U.owner,
    `select public.fi_allocate_coverage($1,$2,null,$3,$4)`, [WS, commit2, reserve, R(5000)])));
  const promise = (await one(ctx, U.owner,
    `select public.fi_record_promise($1,$2,$3,'2026-02-05','first note') id`, [WS, lend, R(12000)])).id;

  // Phase D: edit contact
  await one(ctx, U.owner, `select public.fi_update_contact($1,$2,'Asha R','+919999999999','asha@example.com','edited')`,
    [WS, contact]);
  const edited = (await su(`select * from public.personal_contacts where id=$1`, [contact]))[0];
  assert("edit contact updates name/phone/email/notes",
    edited.display_name === "Asha R" && edited.phone === "+919999999999"
    && edited.email === "asha@example.com" && edited.notes === "edited");
  assert("edit contact member rejected owner-only", /owner-only/.test(await fails(U.member,
    `select public.fi_update_contact($1,$2,'Hacked')`, [WS, contact])));
  assert("edit unknown contact rejected", /contact not found/.test(await fails(U.owner,
    `select public.fi_update_contact($1,'99999999-9999-9999-9999-999999999999','X')`, [WS])));
  await one(ctx, U.owner, `select public.fi_archive_contact($1,$2)`, [WS, contact2]);
  assert("edit archived contact rejected", /archived contact/.test(await fails(U.owner,
    `select public.fi_update_contact($1,$2,'X')`, [WS, contact2])));
  const auditN = Number((await su(
    `select count(*) n from public.audit_records where workspace_id=$1 and action in ('fi.contact.update','fi.contact.archive')`, [WS]))[0].n);
  assert("contact update+archive audited", auditN === 2);

  // Phase D: contact timeline (2 obligations, settlements+reversal, 1 promise)
  const timeline = (await one(ctx, U.owner, `select public.fi_contact_timeline($1,$2) t`, [WS, contact])).t;
  const kinds = timeline.map(e => e.kind);
  assert("timeline has obligations, settlements, reversal, promise",
    kinds.filter(k => k === "obligation_created").length === 2
    && kinds.filter(k => k === "settlement").length === 3
    && kinds.filter(k => k === "settlement_reversal").length === 1
    && kinds.filter(k => k === "payment_promise").length === 1);
  assert("timeline keeps payable/receivable directions separate",
    timeline.some(e => e.kind === "obligation_created" && e.direction === "payable" && Number(e.amount_paise) === R(30000))
    && timeline.some(e => e.kind === "obligation_created" && e.direction === "receivable" && Number(e.amount_paise) === R(20000)));
  assert("timeline member rejected owner-only", /owner-only/.test(await fails(U.member,
    `select public.fi_contact_timeline($1,$2)`, [WS, contact])));
  assert("timeline unknown contact rejected", /contact not found/.test(await fails(U.owner,
    `select public.fi_contact_timeline($1,'99999999-9999-9999-9999-999999999999')`, [WS])));

  // Phase D: update payment promise
  await one(ctx, U.owner, `select public.fi_update_promise($1,$2,$3,'2026-02-07',null,'rescheduled')`,
    [WS, promise, R(10000)]);
  let prow = (await su(`select * from public.payment_promises where id=$1`, [promise]))[0];
  assert("update promise amount/date/note, still promised",
    Number(prow.amount_paise) === R(10000) && prow.status === "promised" && prow.note === "rescheduled");
  assert("update promise invalid status rejected", /invalid promise status/.test(await fails(U.owner,
    `select public.fi_update_promise($1,$2,$3,'2026-02-07','maybe')`, [WS, promise, R(10000)])));
  assert("update promise member rejected owner-only", /owner-only/.test(await fails(U.viewer,
    `select public.fi_update_promise($1,$2,$3,'2026-02-07')`, [WS, promise, R(10000)])));
  await one(ctx, U.owner, `select public.fi_update_promise($1,$2,$3,'2026-02-07','kept')`, [WS, promise, R(10000)]);
  prow = (await su(`select * from public.payment_promises where id=$1`, [promise]))[0];
  assert("promise marked kept", prow.status === "kept");
  assert("kept promise immutable", /can no longer be edited/.test(await fails(U.owner,
    `select public.fi_update_promise($1,$2,$3,'2026-02-09')`, [WS, promise, R(5000)])));

  // archived workspace: writes blocked, owner read/export allowed
  const WS2 = (await one(ctx, U.owner, `select public.create_workspace('personal','Old','ws-028c1-arch','Asia/Kolkata') id`)).id;
  const archContact = (await one(ctx, U.owner, `select public.fi_create_contact($1,'Old Contact') id`, [WS2])).id;
  await su(`update public.workspaces set archived_at = now() where id=$1`, [WS2]);
  assert("archived workspace write blocked", /archived/.test(await fails(U.owner,
    `select public.fi_update_contact($1,$2,'New')`, [WS2, archContact])));
  const archTimeline = (await one(ctx, U.owner, `select public.fi_contact_timeline($1,$2) t`, [WS2, archContact])).t;
  assert("archived workspace timeline read allowed", Array.isArray(archTimeline));

  // snapshot + reconcile
  const snap = (await one(ctx, U.owner, `select public.fi_truebalance_snapshot($1,'2026-01-21','2026-02-21') s`, [WS])).s;
  assert("snapshot trusted, structured, no safe value",
    snap.snapshotMode === "trusted_workspace" && !("safeToSpendPaise" in snap) && snap.obligations.length >= 1);
  const mismatches = (await as(U.owner, `select * from public.fi_reconcile_obligations($1)`, [WS])).rows;
  assert("reconciliation cache == ledger", mismatches.length === 0);

  // RLS owner-only
  for (const [label, uid] of [["member", U.member], ["viewer", U.viewer], ["non-member", U.other]]) {
    const n = Number((await as(uid, `select count(*) n from public.financial_obligations where workspace_id=$1`, [WS])).rows[0].n);
    assert(`RLS ${label} sees 0 obligations`, n === 0);
    assert(`RPC ${label} rejected owner-only`, /owner-only/.test(await fails(uid,
      `select public.fi_create_contact($1,'X')`, [WS])));
  }
  assert("direct insert denied (no policy)", /row-level security|permission/i.test(await fails(U.owner,
    `insert into public.personal_contacts(workspace_id,display_name,created_by) values($1,'Hack',$2)`, [WS, U.owner])));
  console.log("W8 concurrency: BLOCKED in embedded single-connection PGlite (row-lock guard verified sequentially)");
}

// ---------- upgrade 17 -> 18 with existing debt ----------
{
  const ctx = await makeDb(17); const { U, su } = ctx;
  const WS = (await one(ctx, U.owner, `select public.create_workspace('personal','Me','ws-upg','Asia/Kolkata') id`)).id;
  const loan = (await su(`insert into public.financial_accounts(workspace_id,name,account_type,kind)
    values($1,'Old loan','loan','liability') returning id`, [WS]))[0].id;
  const debt = (await su(`insert into public.debts(workspace_id,counterparty,direction,principal_paise,outstanding_paise,account_id)
    values($1,'Bank','i_owe',$2,$2,$3) returning id`, [WS, R(40000), loan]))[0].id;
  await ctx.db.exec(fs.readFileSync(path.join(dir, migrations[17]), "utf8"));
  const ob = (await one(ctx, U.owner,
    `select public.fi_create_obligation($1,'payable',$2,null,null,false,'2026-01-02','link-1','long_term_loan',$3) id`,
    [WS, R(40000), debt])).id;
  const row = (await su(`select * from public.financial_obligations where id=$1`, [ob]))[0];
  assert("upgrade: existing debt linked, account reused, no new posting",
    row.balance_account_id === loan && await bal(ctx, loan) === 0);
  assert("upgrade: duplicate debt link rejected", /unique|duplicate/i.test(await ctx.fails(U.owner,
    `select public.fi_create_obligation($1,'payable',$2,null,null,false,'2026-01-02','link-2','long_term_loan',$3)`,
    [WS, R(40000), debt])));
}
console.log(`\n028C.1 DB: ${passed} passed, ${failed} failed, 1 blocked (W8 concurrency)`);
process.exit(failed ? 1 : 0);
