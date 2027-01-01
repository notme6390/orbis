// Directive 028H.5C — Migration 22 (FI-94) isolated PGlite verification suite.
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
const M22 = "20270101000100_directive_028h5c_reverse_owner_transfer_authz.sql";

const FROZEN = {
  [M18]: "1227002dc8c19fe0dcd67594e80e956caa59a0fb1ae93b9dbe88ba804453fb06",
  [M19]: "a92ae4c6e891e9f9dd2c5b5bef374d454dd820da4913a5650bb9152416d77847",
  [M20]: "e3d7e30ac4413128ad52effd0ac65aa54c5e35844a28ae0b14d0868747226a5f",
  [M21]: "1bd1c44dbb9e512fa96532e1f763aa2923ce8e92007e12bf067a54f02a563404",
};
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, f))).digest("hex");
const R = (n) => n * 100;
let pass = 0, fail = 0;
const ok = (cond, label, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}${detail ? " — " + detail : ""}`);
  cond ? pass++ : fail++;
};

async function boot(list) {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
    create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid',true),'')::uuid $$;
    grant usage on schema auth to anon, authenticated, service_role;
  `);
  for (const f of list) await db.exec(fs.readFileSync(path.join(dir, f), "utf8"));
  return db;
}
async function asUser(db, uid, sql, params = []) {
  await db.exec(`select set_config('test.uid','${uid}',false); set role authenticated;`);
  try { return (await db.query(sql, params)).rows; }
  finally { await db.exec("reset role;"); }
}
async function expectErr(db, uid, sql, params, re, label, forbiddenSubstr = null) {
  try { await asUser(db, uid, sql, params); ok(false, label, "unexpectedly succeeded"); }
  catch (e) {
    const noLeak = !forbiddenSubstr || !e.message.includes(forbiddenSubstr);
    ok(re.test(e.message) && noLeak, label, e.message);
  }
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

async function snapState(db) {
  return (await db.query(`
    select (select count(*)::int from public.owner_transfer_groups) as groups,
           (select count(*)::int from public.transactions) as tx,
           (select count(*)::int from public.entries) as entries,
           (select count(*)::int from public.audit_records) as audits,
           (select count(*)::int from public.fi_entry_authorizations) as authz_rows
  `)).rows[0];
}

ok(files.length === 22, "Migrations count is exactly 22", `found=${files.length}`);
for (const [f, want] of Object.entries(FROZEN)) ok(sha(f) === want, `Frozen hash unchanged: ${f}`);
console.log(`Migration 22 (${M22}) sha256=${sha(M22)}`);

// === PART 1: Upgrade 1-21 -> 22, RLS/ACL, lock & authz ordering, idempotent re-apply ===
const db = await boot(files.slice(0, 21));
const before = await snapPrivs(db);
await db.exec(fs.readFileSync(path.join(dir, M22), "utf8"));
const after = await snapPrivs(db);
ok(JSON.stringify(before.policies) === JSON.stringify(after.policies), "RLS policies byte-identical across M22", `${after.policies.length} policies`);
ok(after.fns.length === INTERNAL.length, "All 6 internal functions present after M22");
for (const f of after.fns) {
  ok(f.prosecdef && !f.pub_exec && !f.anon_exec && !f.auth_exec && !f.svc_exec &&
     f.config.some((c) => /^search_path=(""|''|)$/.test(String(c).replace(/\s/g, ""))),
    `Internal function locked & empty search_path: ${f.proname}`);
}
ok(after.revFn && after.revFn.prosecdef && !after.revFn.pub_exec && !after.revFn.anon_exec && after.revFn.auth_exec &&
   after.revFn.config.some((c) => /^search_path=(""|''|)$/.test(String(c).replace(/\s/g, ""))),
  "reverse_owner_transfer ACL preserved (PUBLIC=false, anon=false, authenticated=true) & empty search_path");
ok(after.authz.rls_enabled && !after.authz.pub_any && !after.authz.anon_any && !after.authz.auth_any &&
   !after.authz.svc_any && after.authz.policy_count === 0 && after.authz.residual_rows === 0,
  "fi_entry_authorizations locked & empty after M22");

const revDef = (await db.query("select pg_get_functiondef(oid) d from pg_proc where proname='reverse_owner_transfer'")).rows[0].d;
const idxLock = revDef.indexOf("pg_advisory_xact_lock");
const idxForUpdate = revDef.indexOf("for update");
const idxRole = revDef.indexOf("has_workspace_role");
const idxLookup = revDef.indexOf("into v_existing");
ok(idxLock > 0 && idxLock < idxForUpdate && idxForUpdate < idxRole && idxRole < idxLookup,
  "reverse_owner_transfer ordering: advisory_lock < FOR UPDATE < has_workspace_role < v_existing lookup",
  `lock=${idxLock} fu=${idxForUpdate} role=${idxRole} lookup=${idxLookup}`);

await db.exec(fs.readFileSync(path.join(dir, M22), "utf8"));
ok(true, "Migration 22 idempotent re-apply succeeded");

// === PART 2: Complete FI-94 matrix ===
const uA = crypto.randomUUID(), uB = crypto.randomUUID();
await db.query("insert into auth.users(id,email) values($1,'ownerA@ex.invalid'),($2,'otherB@ex.invalid')", [uA, uB]);
const perA = (await asUser(db, uA, "select public.create_workspace('personal','PerA','pa22','Asia/Kolkata') id"))[0].id;
const bizA = (await asUser(db, uA, "select public.create_workspace('business','BizA','ba22','Asia/Kolkata') id"))[0].id;
const pcA = (await asUser(db, uA, "select public.create_account_with_opening($1,'Cash','cash','asset',$2,'2026-12-29','pca22') id", [perA, R(20000)]))[0].id;
const bbA = (await asUser(db, uA, "select public.create_account_with_opening($1,'Bank','bank','asset',$2,'2026-12-29','bba22') id", [bizA, R(30000)]))[0].id;
const perB = (await asUser(db, uB, "select public.create_workspace('personal','PerB','pb22','Asia/Kolkata') id"))[0].id;
const bizB = (await asUser(db, uB, "select public.create_workspace('business','BizB','bb22','Asia/Kolkata') id"))[0].id;
await asUser(db, uB, "select public.create_account_with_opening($1,'CashB','cash','asset',$2,'2026-12-29','pcb22') id", [perB, R(20000)]);
await asUser(db, uB, "select public.create_account_with_opening($1,'BankB','bank','asset',$2,'2026-12-29','bbb22') id", [bizB, R(30000)]);

const g1 = (await asUser(db, uA, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-29','ot22') id", [bizA, bbA, perA, pcA, R(500)]))[0].id;
const rev1 = (await asUser(db, uA, "select public.reverse_owner_transfer($1,'undo','rev22','2026-12-29') id", [g1]))[0].id;
const revReplay = (await asUser(db, uA, "select public.reverse_owner_transfer($1,'undo','rev22','2026-12-29') id", [g1]))[0].id;
ok(rev1 === revReplay, "Authorized owner replay returns exact reversal group ID");
const revAudits = (await db.query("select action, entity_id, after from public.audit_records where entity_type='owner_transfer_group' and entity_id=any($1::uuid[])", [[g1, rev1]])).rows;
ok(revAudits.filter((a) => a.action === "owner_transfer.reversed" && a.entity_id === g1 && a.after.reversal_group_id === rev1).length === 1 &&
   revAudits.filter((a) => a.action === "owner_transfer.posted" && a.entity_id === rev1).length === 0,
  "Audit contract: 1 owner_transfer.reversed on original, 0 owner_transfer.posted on reversal");
await expectErr(db, uA, "select public.reverse_owner_transfer($1,'changed','rev22','2026-12-29') id", [g1], /different payload/i, "Authorized changed-payload replay rejected");
await expectErr(db, uA, "select public.reverse_owner_transfer($1,'dup','rev22-dup','2026-12-29') id", [g1], /already reversed/i, "Duplicate reversal denied");

const baselineState = await snapState(db);

// Demoted to admin (business)
await db.query("update public.workspace_memberships set role='admin' where workspace_id=$1 and user_id=$2", [bizA, uA]);
await expectErr(db, uA, "select public.reverse_owner_transfer($1,'undo','rev22','2026-12-29') id", [g1], /owner of both workspaces/i, "Demoted admin: same-key replay denied without disclosing rev ID", rev1);
await expectErr(db, uA, "select public.reverse_owner_transfer($1,'DIFFERENT','rev22','2026-12-29') id", [g1], /owner of both workspaces/i, "Demoted admin: changed-payload replay denied without payload oracle", "different payload");
await expectErr(db, uA, "select public.reverse_owner_transfer($1,'fresh','rev22-adm','2026-12-29') id", [g1], /owner of both workspaces/i, "Demoted admin: fresh key denied");

// Demoted to manager (business) and cashier (business)
for (const role of ["manager", "cashier"]) {
  await db.query("update public.workspace_memberships set role=$1 where workspace_id=$2 and user_id=$3", [role, bizA, uA]);
  await expectErr(db, uA, "select public.reverse_owner_transfer($1,'undo','rev22','2026-12-29') id", [g1], /owner of both workspaces/i, `Demoted ${role}: same-key replay denied`, rev1);
  await expectErr(db, uA, "select public.reverse_owner_transfer($1,'CHANGED','rev22','2026-12-29') id", [g1], /owner of both workspaces/i, `Demoted ${role}: changed-payload denied without oracle`, "different payload");
}

// Restored business owner, demoted personal owner to member / viewer
await db.query("update public.workspace_memberships set role='owner' where workspace_id=$1 and user_id=$2", [bizA, uA]);
for (const role of ["member", "viewer"]) {
  await db.query("update public.workspace_memberships set role=$1 where workspace_id=$2 and user_id=$3", [role, perA, uA]);
  await expectErr(db, uA, "select public.reverse_owner_transfer($1,'undo','rev22','2026-12-29') id", [g1], /owner of both workspaces/i, `Personal demoted ${role}: same-key replay denied`, rev1);
}
await db.query("update public.workspace_memberships set role='owner' where workspace_id=$1 and user_id=$2", [perA, uA]);

// Completely removed workspace member (business)
await db.query("delete from public.workspace_memberships where workspace_id=$1 and user_id=$2", [bizA, uA]);
await expectErr(db, uA, "select public.reverse_owner_transfer($1,'undo','rev22','2026-12-29') id", [g1], /owner of both workspaces/i, "Removed member: same-key replay denied without disclosing rev ID", rev1);
await expectErr(db, uA, "select public.reverse_owner_transfer($1,'CHANGED','rev22','2026-12-29') id", [g1], /owner of both workspaces/i, "Removed member: changed-payload denied without oracle", "different payload");
await expectErr(db, uA, "select public.reverse_owner_transfer($1,'fresh','rev22-rem','2026-12-29') id", [g1], /owner of both workspaces/i, "Removed member: fresh key denied");

// Different user & unrelated workspace / nonexistent group
await expectErr(db, uB, "select public.reverse_owner_transfer($1,'undo','rev22','2026-12-29') id", [g1], /owner of both workspaces/i, "Different user same-key denied without disclosing rev ID", rev1);
await expectErr(db, uB, "select public.reverse_owner_transfer($1,'undo','rev22','2026-12-29') id", [crypto.randomUUID()], /not found/i, "Nonexistent group rejected before idempotency lookup");

// Atomicity across all rejected calls
ok(JSON.stringify(await snapState(db)) === JSON.stringify(baselineState), "Atomicity: zero partial mutation across all rejected FI-94 calls");

// Authorization restoration restores authorized replay
await db.query("insert into public.workspace_memberships(workspace_id,user_id,role) values($1,$2,'owner')", [bizA, uA]);
const restoredReplay = (await asUser(db, uA, "select public.reverse_owner_transfer($1,'undo','rev22','2026-12-29') id", [g1]))[0].id;
ok(restoredReplay === rev1, "Authorization restoration allows authorized replay returning original rev ID");
await expectErr(db, uA, "select public.reverse_owner_transfer($1,'bad','rev22','2026-12-29') id", [g1], /different payload/i, "Restored owner changed-payload replay rejected");
await db.close();

// === PART 3: Fresh install 1-22 ===
const dbFresh = await boot(files);
const freshAuthz = (await snapPrivs(dbFresh)).authz;
ok(freshAuthz.rls_enabled && !freshAuthz.pub_any && !freshAuthz.anon_any && !freshAuthz.auth_any && !freshAuthz.svc_any && freshAuthz.residual_rows === 0, "Fresh 1-22 install clean & locked");
await dbFresh.close();

console.log(`RESULT pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
