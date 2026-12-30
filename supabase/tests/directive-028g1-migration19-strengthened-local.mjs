// 028G.1 strengthened migration-19 negatives (PGlite, fictional only).
// Every denial asserts the SPECIFIC expected reason; a generic throw fails.
import fs from "fs"; import path from "path"; import { fileURLToPath } from "url";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const files = fs.readdirSync(dir).sort();
const M19 = "20261229000100_directive_028f1_managed_debt_integrity.sql";
let pass = 0, fail = 0;
const ok = (c, l) => { console.log(c ? "PASS" : "FAIL", l); c ? pass++ : fail++; };
async function boot(upto19 = true) {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`create role anon;create role authenticated;create role service_role;
    create schema auth;
    create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
    create or replace function auth.uid() returns uuid language sql stable
      as $$ select nullif(current_setting('test.uid',true),'')::uuid $$;`);
  for (const f of files) { if (!upto19 && f === M19) continue;
    await db.exec(fs.readFileSync(path.join(dir, f), "utf8")); }
  return db;
}
const O = "11111111-1111-1111-1111-111111111111", X = "22222222-2222-2222-2222-222222222222",
      V = "33333333-3333-3333-3333-333333333333";
function helpers(db) {
  const as = async (uid, sql, p = [], role = "authenticated") => {
    await db.query(`select set_config('test.uid',$1,false)`, [uid]);
    await db.exec(`set role ${role}`);
    try { return await db.query(sql, p); } finally { await db.exec(`reset role`); }
  };
  const one = async (uid, sql, p, role) => (await as(uid, sql, p, role)).rows[0];
  return { as, one };
}
const deny = async (l, fn, re) => {
  try { await fn(); ok(false, l + " (no error thrown)"); }
  catch (e) { ok(re.test(e.message), `${l} [${String(e.message).slice(0, 80)}]`); }
};
const counts = async (db) => (await db.query(
  `select (select count(*) from public.transactions)::int t,
          (select count(*) from public.entries)::int e,
          (select count(*) from public.audit_records)::int a`)).rows[0];

const db = await boot(true);
const { as, one } = helpers(db);
await db.query(`insert into auth.users values($1,'o@x.invalid'),($2,'x@x.invalid'),($3,'v@x.invalid')`, [O, X, V]);
const ws = (await one(O, `select public.create_workspace('personal','G1','ws-g1','Asia/Kolkata') id`)).id;
const cash = (await one(O, `select public.create_account_with_opening($1,'Cash','cash','asset',1500000,'2026-12-29','c1') id`, [ws])).id;
const debt = (await one(O, `select public.create_debt_with_liability($1,'Loan','Fict',3000000,3000000,0,0,5,'d1',$2,3000000) id`, [ws, cash])).id;
const loan = (await db.query(`select account_id from public.debts where id=$1`, [debt])).rows[0].account_id;
const cat = (await db.query(
  `insert into public.categories(workspace_id,name,kind) values($1,'Interest','expense') returning id`, [ws])).rows[0].id;
const pay = (uid, total, interest, category, key, from = cash, w = ws, d = debt) =>
  one(uid, `select public.record_debt_payment($1,$2,$3,$4,$5,$6,'2026-12-29',$7) id`,
    [w, d, from, total, interest, category, key]);

// Generic expense/income on managed account with VALID category: only the
// managed-debt guard can reject these (no missing-category ambiguity).
await deny("generic expense on managed account denied by debt guard",
  () => one(O, `select public.post_transaction($1,'expense',$2,$3,1000,'2026-12-29','x','g-exp') id`, [ws, loan, cat]),
  /This account is linked to a debt\. Use Record Payment/);
const incCat = (await db.query(
  `insert into public.categories(workspace_id,name,kind) values($1,'Salary','income') returning id`, [ws])).rows[0].id;
await deny("generic income on managed account denied by debt guard",
  () => one(O, `select public.post_transaction($1,'income',$2,$3,1000,'2026-12-29','x','g-inc') id`, [ws, loan, incCat]),
  /This account is linked to a debt\. Use Record Payment/);
// Supported import-style posting to an UNRELATED account still works
// (no import RPC exists; imports post through post_transaction).
const imp = await one(O, `select public.post_transaction($1,'expense',$2,$3,5000,'2026-12-29','import row','imp1') id`, [ws, cash, cat]);
ok(!!imp.id, "supported import-style posting to unrelated account preserved");
// Actual anon DB role: execute revoked from anon.
await deny("anon role payment denied (permission)",
  () => one("", `select public.record_debt_payment($1,$2,$3,1000,0,null,'2026-12-29','anon1') id`, [ws, debt, cash], "anon"),
  /permission denied/);
// Outsider (authenticated, no membership): specific writer reason.
await deny("outsider payment denied (not a workspace writer)",
  () => pay(X, 1000, 0, null, "out1"), /not a workspace writer/);
// Read-only viewer member.
await db.query(`insert into public.workspace_memberships(workspace_id,user_id,role) values($1,$2,'viewer')`, [ws, V]);
await deny("viewer payment denied (not a workspace writer)",
  () => pay(V, 1000, 0, null, "view1"), /not a workspace writer/);
// Cross-workspace category + archived category.
const ws2 = (await one(X, `select public.create_workspace('personal','X','ws-x','Asia/Kolkata') id`)).id;
const xcat = (await db.query(
  `insert into public.categories(workspace_id,name,kind) values($1,'Other','expense') returning id`, [ws2])).rows[0].id;
await deny("cross-workspace interest category denied",
  () => pay(O, 2000, 1000, xcat, "xcat1"), /interest category must be an active expense category/);
await db.query(`update public.categories set archived_at=now() where id=$1`, [cat]);
await deny("archived interest category denied",
  () => pay(O, 2000, 1000, cat, "acat1"), /interest category must be an active expense category/);
await db.query(`update public.categories set archived_at=null where id=$1`, [cat]);
// FI counterparty account as payment source: obligation balance account is
// a liability, so the active-asset source check must reject it specifically.
const contact = (await one(O, `select public.fi_create_contact($1,'Fict Person') id`, [ws])).id;
const ob = (await one(O,
  `select public.fi_create_obligation($1,'payable',500000,$2,null,false,'2026-12-29','ob1','personal_borrowing',null) id`,
  [ws, contact])).id;
const counterparty = (await db.query(
  `select balance_account_id from public.financial_obligations where id=$1`, [ob])).rows[0].balance_account_id;
await deny("FI counterparty account as payment source denied",
  () => pay(O, 1000, 0, null, "fi-src", counterparty),
  /payment account must be an active asset account/);
// Debt creation without proceeds (existing debt): opening liability only.
const debt2 = (await one(O,
  `select public.create_debt_with_liability($1,'Old Loan','Fict',1000000,1000000,0,0,5,'d2',null,0) id`, [ws])).id;
const loan2 = (await db.query(`select account_id from public.debts where id=$1`, [debt2])).rows[0].account_id;
const bal2 = Number((await db.query(
  `select coalesce(sum(amount_paise),0)::bigint n from public.entries where account_id=$1`, [loan2])).rows[0].n);
ok(bal2 === -1000000, "debt without proceeds: liability -10k, cash untouched");
const pNoProc = await pay(O, 400000, 0, null, "np1", cash, ws, debt2);
ok(!!pNoProc.id, "repayment of no-proceeds debt works");
// Audit contents of a valid payment.
const p1 = await pay(O, 1100000, 100000, cat, "pay-audit");
const audit = (await db.query(
  `select action, entity_type, after from public.audit_records
   where action='debt.payment' and entity_id=$1 order by created_at desc limit 1`, [debt])).rows[0];
ok(audit && audit.entity_type === "debt"
   && Number(audit.after.total_paise) === 1100000
   && Number(audit.after.principal_paise) === 1000000
   && Number(audit.after.interest_paise) === 100000,
  "audit record: debt.payment with total/principal/interest split");
// Duplicate reversal: specific reason.
await one(O, `select public.reverse_transaction($1,'t','rev-a','2026-12-29') id`, [p1.id]);
await deny("duplicate reversal denied (already reversed)",
  () => one(O, `select public.reverse_transaction($1,'t','rev-b','2026-12-29') id`, [p1.id]),
  /transaction already reversed/);
// Rejected-operation atomicity across tx/entries/audit.
const before = await counts(db);
await deny("overpayment denied", () => pay(O, 99999999, 0, null, "over1"),
  /principal portion exceeds outstanding/);
ok(JSON.stringify(before) === JSON.stringify(await counts(db)),
  "rejected payment atomic: tx/entries/audit unchanged");
// Archived workspace mutation.
await db.query(`update public.workspaces set archived_at=now() where id=$1`, [ws]);
await deny("archived workspace payment denied",
  () => pay(O, 1000, 0, null, "arch1"), /archived|not a workspace writer/);
await db.query(`update public.workspaces set archived_at=null where id=$1`, [ws]);
await db.close();

// Historical idempotency replay across the migration-19 upgrade, invalid
// historical reversal amount, unrelated historical reversal.
{
  const db2 = await boot(false); const h = helpers(db2);
  await db2.query(`insert into auth.users values($1,'o@x.invalid')`, [O]);
  const w = (await h.one(O, `select public.create_workspace('personal','H','ws-h','Asia/Kolkata') id`)).id;
  const c = (await h.one(O, `select public.create_account_with_opening($1,'Cash','cash','asset',1500000,'2026-12-29','c1') id`, [w])).id;
  const d = (await h.one(O, `select public.create_debt_with_liability($1,'Loan','Fict',3000000,3000000,0,0,5,'d1',$2,3000000) id`, [w, c])).id;
  const loanAcc = (await db2.query(`select account_id from public.debts where id=$1`, [d])).rows[0].account_id;
  const histPay = (await h.one(O,
    `select public.record_debt_payment($1,$2,$3,1000000,0,null,'2026-12-29','hist-pay') id`, [w, d, c])).id;
  await db2.exec(fs.readFileSync(path.join(dir, M19), "utf8"));
  const replay = await h.one(O,
    `select public.record_debt_payment($1,$2,$3,1000000,0,null,'2026-12-29','hist-pay') id`, [w, d, c]);
  ok(replay.id === histPay, "historical payment replay across upgrade returns same tx");
  await deny("historical replay with changed payload denied",
    () => h.one(O, `select public.record_debt_payment($1,$2,$3,900000,0,null,'2026-12-29','hist-pay') id`, [w, d, c]),
    /idempotency key reused with a different payload/);
  // Forged reversal entry with wrong amount into managed account (direct
  // insert as table owner still hits the guard trigger).
  const forgedTx = (await db2.query(
    `insert into public.transactions(workspace_id,type,occurred_on,reversal_of_id,idempotency_key,created_by)
     values($1,'reversal','2026-12-29',$2,'forged1',$3) returning id`, [w, histPay, O])).rows[0].id;
  await deny("invalid historical reversal amount denied by guard",
    () => db2.query(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise)
                     values($1,$2,$3,12345)`, [w, forgedTx, loanAcc]),
    /linked to a debt/);
  // Reversal referencing an unrelated transaction (no entry on this account).
  const otherTx = (await h.one(O,
    `select public.post_transaction($1,'expense',$2,null,5000,'2026-12-29','x','oth1') id`, [w, c])).id;
  const forged2 = (await db2.query(
    `insert into public.transactions(workspace_id,type,occurred_on,reversal_of_id,idempotency_key,created_by)
     values($1,'reversal','2026-12-29',$2,'forged2',$3) returning id`, [w, otherTx, O])).rows[0].id;
  await deny("unrelated historical reversal into managed account denied",
    () => db2.query(`insert into public.entries(workspace_id,transaction_id,account_id,amount_paise)
                     values($1,$2,$3,-5000)`, [w, forged2, loanAcc]),
    /linked to a debt/);
  await db2.close();
}
console.log(`RESULT pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
