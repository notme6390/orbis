// Directive 028H.5A — Migration 21 (FI-93) isolated PGlite verification suite.
// Fictional data only, no network, no connected Supabase target.
// IMPORTANT: PGlite is single-connection WASM — genuine multi-connection race testing
// requires PostgreSQL 16 CI (supabase/tests/pg16/directive-028h4-concurrency-pg.mjs).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
const M18 = "20261226000100_directive_028c1_financial_intelligence.sql";
const M19 = "20261229000100_directive_028f1_managed_debt_integrity.sql";
const M20 = "20261230000100_directive_028h4_fi_integrity.sql";
const M21 = "20261231000100_directive_028h5a_owner_transfer_idempotency.sql";

const EXPECTED_HASHES = {
  [M18]: "1227002dc8c19fe0dcd67594e80e956caa59a0fb1ae93b9dbe88ba804453fb06",
  [M19]: "a92ae4c6e891e9f9dd2c5b5bef374d454dd820da4913a5650bb9152416d77847",
  [M20]: "e3d7e30ac4413128ad52effd0ac65aa54c5e35844a28ae0b14d0868747226a5f",
};
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, f))).digest("hex");
const R = (n) => n * 100;
let pass = 0, fail = 0;
const ok = (cond, label, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}${detail ? " — " + detail : ""}`);
  cond ? pass++ : fail++;
};

async function boot(upToFiles) {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
    create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid',true),'')::uuid $$;
    grant usage on schema auth to anon, authenticated, service_role;
  `);
  for (const f of upToFiles) await db.exec(fs.readFileSync(path.join(dir, f), "utf8"));
  return db;
}
async function asUser(db, uid, sql, params = []) {
  await db.exec(`select set_config('test.uid','${uid}',false); set role authenticated;`);
  try { return (await db.query(sql, params)).rows; }
  finally { await db.exec("reset role;"); }
}
async function expectErr(db, uid, sql, params, re, label) {
  try { await asUser(db, uid, sql, params); ok(false, label, "unexpectedly succeeded"); }
  catch (e) { ok(re.test(e.message), label, e.message); }
}

const INTERNAL = [
  "guard_managed_debt_entry", "fi_is_pure_counterparty_account",
  "guard_fi_counterparty_entry", "guard_fi_counterparty_archive",
  "fi_post", "_post_owner_transfer_internal",
];
async function snapPrivs(db) {
  const policies = (await db.query("select schemaname,tablename,policyname,permissive,roles,cmd,qual,with_check from pg_policies where schemaname='public' order by tablename,policyname")).rows;
  const fns = (await db.query(`
    select p.proname, p.prosecdef, coalesce(p.proconfig,'{}') config,
           bool_or(acl.privilege_type='EXECUTE' and acl.grantee=0) as pub_exec,
           has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth_exec,
           has_function_privilege('service_role', p.oid, 'EXECUTE') as svc_exec
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    left join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl on true
    where n.nspname='public' and p.proname = any($1)
    group by p.oid, p.proname, p.prosecdef, p.proconfig order by p.proname`, [INTERNAL])).rows;
  const revFn = (await db.query(`
    select p.prosecdef, coalesce(p.proconfig,'{}') config,
           bool_or(acl.privilege_type='EXECUTE' and acl.grantee=0) as pub_exec,
           has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth_exec
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    left join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl on true
    where n.nspname='public' and p.proname = 'reverse_owner_transfer'
    group by p.oid, p.prosecdef, p.proconfig`)).rows[0];
  const authz = (await db.query(`
    select c.relrowsecurity as rls_enabled,
      exists(select 1 from aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl where acl.grantee=0) as pub_any,
      has_table_privilege('anon','public.fi_entry_authorizations','select,insert,update,delete,truncate,references,trigger') as anon_any,
      has_table_privilege('authenticated','public.fi_entry_authorizations','select,insert,update,delete,truncate,references,trigger') as auth_any,
      has_table_privilege('service_role','public.fi_entry_authorizations','select,insert,update,delete,truncate,references,trigger') as svc_any,
      (select count(*)::int from pg_policies where schemaname='public' and tablename='fi_entry_authorizations') as policy_count,
      (select count(*)::int from public.fi_entry_authorizations) as residual_rows
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relname='fi_entry_authorizations'`)).rows[0];
  return { policies, fns, revFn, authz };
}

ok(files.length === 21, "Migrations count is exactly 21", `found=${files.length}`);
for (const [f, want] of Object.entries(EXPECTED_HASHES)) ok(sha(f) === want, `Frozen hash unchanged: ${f}`);
console.log(`Migration 21 (${M21}) sha256=${sha(M21)}`);

// === PART 1: Upgrade 1-20 -> 21, RLS/ACL, advisory lock & FI-93 logic ===
const pre21 = files.slice(0, 20);
const db = await boot(pre21);
const before = await snapPrivs(db);
await db.exec(fs.readFileSync(path.join(dir, M21), "utf8"));
const after = await snapPrivs(db);
ok(JSON.stringify(before.policies) === JSON.stringify(after.policies), "RLS policies byte-identical across M21", `${after.policies.length} policies`);
ok(after.fns.length === INTERNAL.length, "All 6 internal functions present after M21", `found=${after.fns.length}`);
for (const f of after.fns) {
  ok(f.prosecdef && !f.pub_exec && !f.anon_exec && !f.auth_exec && !f.svc_exec &&
     f.config.some((c) => /^search_path=(""|''|)$/.test(String(c).replace(/\s/g, ""))),
    `Internal function locked & empty search_path: ${f.proname}`);
}
ok(after.revFn && after.revFn.prosecdef && !after.revFn.pub_exec && !after.revFn.anon_exec && after.revFn.auth_exec &&
   after.revFn.config.some((c) => /^search_path=(""|''|)$/.test(String(c).replace(/\s/g, ""))),
  "reverse_owner_transfer ACL preserved (PUBLIC=false, anon=false, authenticated=true) & empty search_path",
  JSON.stringify(after.revFn));
ok(after.authz.rls_enabled && !after.authz.pub_any && !after.authz.anon_any && !after.authz.auth_any &&
   !after.authz.svc_any && after.authz.policy_count === 0 && after.authz.residual_rows === 0,
  "fi_entry_authorizations locked & empty after M21", JSON.stringify(after.authz));
const fnDef = (await db.query("select pg_get_functiondef(oid) d from pg_proc where proname='_post_owner_transfer_internal'")).rows[0].d;
const revDef = (await db.query("select pg_get_functiondef(oid) d from pg_proc where proname='reverse_owner_transfer'")).rows[0].d;
ok(fnDef.includes("pg_advisory_xact_lock") && fnDef.includes("owner_transfer|"), "_post_owner_transfer_internal acquires deterministic advisory lock");
ok(revDef.includes("pg_advisory_xact_lock") && revDef.includes("owner_transfer|") &&
   revDef.indexOf("pg_advisory_xact_lock") < revDef.indexOf("for update"),
  "reverse_owner_transfer acquires deterministic advisory lock BEFORE FOR UPDATE");
await db.exec(fs.readFileSync(path.join(dir, M21), "utf8"));
ok(true, "Migration 21 idempotent re-apply succeeded");

// Fixtures: two independent owners A & B
const uA = crypto.randomUUID(), uB = crypto.randomUUID();
await db.query("insert into auth.users(id,email) values($1,'a@ex.invalid'),($2,'b@ex.invalid')", [uA, uB]);
const perA = (await asUser(db, uA, "select public.create_workspace('personal','PerA','pa','Asia/Kolkata') id"))[0].id;
const bizA = (await asUser(db, uA, "select public.create_workspace('business','BizA','ba','Asia/Kolkata') id"))[0].id;
const pcA = (await asUser(db, uA, "select public.create_account_with_opening($1,'Cash','cash','asset',$2,'2026-12-29','pca') id", [perA, R(20000)]))[0].id;
const bbA = (await asUser(db, uA, "select public.create_account_with_opening($1,'Bank','bank','asset',$2,'2026-12-29','bba') id", [bizA, R(30000)]))[0].id;
const ctA = (await asUser(db, uA, "select public.fi_create_contact($1,'ContactA') id", [perA]))[0].id;
const obRecvA = (await asUser(db, uA, "select public.fi_create_obligation($1,'receivable',$2,$3,$4,true,'2026-12-29','ora','personal_lending') id", [perA, R(5000), ctA, pcA]))[0].id;
const recvA = (await db.query("select balance_account_id id from public.financial_obligations where id=$1", [obRecvA])).rows[0].id;

const perB = (await asUser(db, uB, "select public.create_workspace('personal','PerB','pb','Asia/Kolkata') id"))[0].id;
const bizB = (await asUser(db, uB, "select public.create_workspace('business','BizB','bb','Asia/Kolkata') id"))[0].id;
const pcB = (await asUser(db, uB, "select public.create_account_with_opening($1,'Cash','cash','asset',$2,'2026-12-29','pcb') id", [perB, R(20000)]))[0].id;
const bbB = (await asUser(db, uB, "select public.create_account_with_opening($1,'Bank','bank','asset',$2,'2026-12-29','bbb') id", [bizB, R(30000)]))[0].id;

// Draw replay, payload mismatch, contribution replay, cross-actor same key
const gA1 = (await asUser(db, uA, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','shared-k') id", [bizA, bbA, perA, pcA, R(500)]))[0].id;
const gA2 = (await asUser(db, uA, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','shared-k') id", [bizA, bbA, perA, pcA, R(500)]))[0].id;
ok(gA1 === gA2, "Draw idempotent replay returns same group ID");
await expectErr(db, uA, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','shared-k') id", [bizA, bbA, perA, pcA, R(700)], /different payload/i, "Same key different payload rejected");
const gB = (await asUser(db, uB, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','shared-k') id", [bizB, bbB, perB, pcB, R(500)]))[0].id;
ok(gB !== gA1, "Independent actors may use identical idempotency key");
const cA1 = (await asUser(db, uA, "select public.post_owner_transfer('contribution',$1,$2,$3,$4,$5,'2026-12-29','contrib-k') id", [perA, pcA, bizA, bbA, R(300)]))[0].id;
const cA2 = (await asUser(db, uA, "select public.post_owner_transfer('contribution',$1,$2,$3,$4,$5,'2026-12-29','contrib-k') id", [perA, pcA, bizA, bbA, R(300)]))[0].id;
ok(cA1 === cA2, "Contribution idempotent replay returns same group ID");

// Reversal + same-key reversal replay + payload mismatch + duplicate reversal + blank key + FI-87
const revA = (await asUser(db, uA, "select public.reverse_owner_transfer($1,'undo draw','rev-k1','2026-12-29') id", [gA1]))[0].id;
ok(Boolean(revA) && revA !== gA1, "Owner transfer reversal creates reversal group");
const revA2 = (await asUser(db, uA, "select public.reverse_owner_transfer($1,'undo draw','rev-k1','2026-12-29') id", [gA1]))[0].id;
ok(revA2 === revA, "Reversal idempotent replay returns same reversal group ID");
await expectErr(db, uA, "select public.reverse_owner_transfer($1,'different reason','rev-k1','2026-12-29') id", [gA1], /different payload/i, "Reversal same key different payload rejected");
await expectErr(db, uA, "select public.reverse_owner_transfer($1,'again','rev-k2','2026-12-29') id", [gA1], /already reversed/i, "Duplicate reversal denied");
await expectErr(db, uA, "select public.reverse_owner_transfer($1,'bad key','   ','2026-12-29') id", [cA1], /idempotency key is required/i, "Reversal blank idempotency key rejected");
await expectErr(db, uA, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','   ') id", [bizA, bbA, perA, pcA, R(100)], /idempotency key is required/i, "Blank idempotency key rejected");
await expectErr(db, uA, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','bad-fi') id", [bizA, bbA, perA, recvA, R(100)], /cash, bank, wallet, or savings/i, "FI-87 still blocks new draw into FI receivable");
await expectErr(db, uA, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','non-own') id", [bizB, bbB, perA, pcA, R(100)], /owner of both workspaces/i, "Cross-owner denied");
ok((await asUser(db, uA, "select * from public.fi_reconcile_obligations($1)", [perA])).length === 0, "FI reconciliation 0 mismatches");
ok((await db.query("select count(*)::int c from public.fi_entry_authorizations")).rows[0].c === 0, "0 residual fi_entry_authorizations");
await db.close();

// === PART 2: Fresh 1-21 install ===
const dbFresh = await boot(files);
const freshAuthz = (await snapPrivs(dbFresh)).authz;
ok(freshAuthz.rls_enabled && !freshAuthz.pub_any && !freshAuthz.anon_any && !freshAuthz.auth_any && !freshAuthz.svc_any && freshAuthz.residual_rows === 0, "Fresh 1-21 install clean & locked");
await dbFresh.close();

// === PART 3: Upgrade 1-18 -> pre-M20 non-liquid owner transfer -> 19 -> 20 -> 21 ===
// Migration 9 reverse_owner_transfer() inserts type='reversal' directly (bypassing
// _post_owner_transfer_internal), so M20's Path 2 already allows historical recovery
// on BOTH M20 and M21 while FI-87 continues to reject new non-liquid owner transfers.
const dbUpg = await boot(files.slice(0, 18));
const uH = crypto.randomUUID();
await dbUpg.query("insert into auth.users(id,email) values($1,'h@ex.invalid')", [uH]);
const pH = (await asUser(dbUpg, uH, "select public.create_workspace('personal','PH','ph','Asia/Kolkata') id"))[0].id;
const bH = (await asUser(dbUpg, uH, "select public.create_workspace('business','BH','bh','Asia/Kolkata') id"))[0].id;
const pcH = (await asUser(dbUpg, uH, "select public.create_account_with_opening($1,'Cash','cash','asset',$2,'2026-12-29','pch') id", [pH, R(20000)]))[0].id;
const bbH = (await asUser(dbUpg, uH, "select public.create_account_with_opening($1,'Bank','bank','asset',$2,'2026-12-29','bbh') id", [bH, R(30000)]))[0].id;
const ctH = (await asUser(dbUpg, uH, "select public.fi_create_contact($1,'CH') id", [pH]))[0].id;
const obH = (await asUser(dbUpg, uH, "select public.fi_create_obligation($1,'receivable',$2,$3,$4,true,'2026-12-29','obh','personal_lending') id", [pH, R(5000), ctH, pcH]))[0].id;
const rH = (await dbUpg.query("select balance_account_id id from public.financial_obligations where id=$1", [obH])).rows[0].id;
const histG1 = (await asUser(dbUpg, uH, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','hist-ot-1') id", [bH, bbH, pH, rH, R(400)]))[0].id;
const histG2 = (await asUser(dbUpg, uH, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','hist-ot-2') id", [bH, bbH, pH, rH, R(300)]))[0].id;
await dbUpg.exec(fs.readFileSync(path.join(dir, M19), "utf8"));
await dbUpg.exec(fs.readFileSync(path.join(dir, M20), "utf8"));
const badPre = (await asUser(dbUpg, uH, "select * from public.fi_reconcile_obligations($1)", [pH]));
ok(badPre.length === 1, "Upgrade 18->19->20 detects pre-M20 FI receivable owner-transfer mismatch", JSON.stringify(badPre));
// Prove M20 Path 2 already allows historical reverse_owner_transfer() recovery on histG1
const revOnM20 = (await asUser(dbUpg, uH, "select public.reverse_owner_transfer($1,'recover on M20','rh-m20','2026-12-29') id", [histG1]))[0].id;
ok(Boolean(revOnM20), "M20 Path 2 preserves historical reverse_owner_transfer recovery");
await dbUpg.exec(fs.readFileSync(path.join(dir, M21), "utf8"));
// Prove M21 preserves historical reverse_owner_transfer() recovery on histG2 + idempotent replay
const revOnM21 = (await asUser(dbUpg, uH, "select public.reverse_owner_transfer($1,'recover on M21','rh-m21','2026-12-29') id", [histG2]))[0].id;
const revOnM21Replay = (await asUser(dbUpg, uH, "select public.reverse_owner_transfer($1,'recover on M21','rh-m21','2026-12-29') id", [histG2]))[0].id;
ok(Boolean(revOnM21) && revOnM21 === revOnM21Replay, "Upgrade 18->19->20->21 preserves historical recovery & idempotent replay");
ok((await asUser(dbUpg, uH, "select * from public.fi_reconcile_obligations($1)", [pH])).length === 0, "Historical recovery restores 0 FI reconciliation mismatches");
await expectErr(dbUpg, uH, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','new-bad') id", [bH, bbH, pH, rH, R(400)], /cash, bank, wallet, or savings/i, "New non-liquid draw remains blocked after M21");
await dbUpg.close();

console.log(`RESULT pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
