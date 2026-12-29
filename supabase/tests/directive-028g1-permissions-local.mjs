// 028G.1 Phase D: actual before/after migration-19 permission capture (PGlite).
import fs from "fs"; import path from "path"; import { fileURLToPath } from "url";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const files = fs.readdirSync(dir).sort();
const M19 = "20261229000100_directive_028f1_managed_debt_integrity.sql";
const db = new PGlite({ extensions: { pgcrypto } });
await db.exec(`create role anon;create role authenticated;create role service_role;
  create schema auth;
  create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
  create or replace function auth.uid() returns uuid language sql stable
    as $$ select nullif(current_setting('test.uid',true),'')::uuid $$;`);
const PERM = `
  select p.proname, pg_get_function_identity_arguments(p.oid) args,
         pg_get_function_result(p.oid) result, r.rolname owner, p.prosecdef, p.proconfig,
         p.proacl::text acl,
         has_function_privilege('public',p.oid,'execute') public_exec,
         has_function_privilege('anon',p.oid,'execute') anon_exec,
         has_function_privilege('authenticated',p.oid,'execute') auth_exec,
         has_function_privilege('service_role',p.oid,'execute') service_exec
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  join pg_roles r on r.oid=p.proowner
  where n.nspname='public' and p.proname in
    ('record_debt_payment','guard_managed_debt_entry','post_transfer','reverse_transaction')
  order by p.proname,args`;
const policies = async () => (await db.query(
  `select tablename, policyname, cmd, roles::text roles from pg_policies
   where schemaname='public' order by tablename,policyname`)).rows;
for (const f of files) {
  if (f === M19) {
    console.log("=== BEFORE migration 19 ===");
    console.log(JSON.stringify((await db.query(PERM)).rows, null, 1));
    console.log("policies before:", (await policies()).length);
    var beforePolicies = JSON.stringify(await policies());
    var before = (await db.query(PERM)).rows;
  }
  await db.exec(fs.readFileSync(path.join(dir, f), "utf8"));
}
console.log("=== AFTER migration 19 ===");
const after = (await db.query(PERM)).rows;
console.log(JSON.stringify(after, null, 1));
console.log("policies after:", (await policies()).length);
let fail = 0;
const ok = (c, l) => { console.log(c ? "PASS" : "FAIL", l); if (!c) fail++; };
const find = (rows, n) => rows.find((r) => r.proname === n);
for (const name of ["record_debt_payment", "post_transfer", "reverse_transaction"]) {
  const b = find(before, name), a = find(after, name);
  ok(!!b && !!a && b.args === a.args && b.result === a.result && b.owner === a.owner
     && b.prosecdef === a.prosecdef
     && JSON.stringify(b.proconfig) === JSON.stringify(a.proconfig),
     `${name}: signature/result/owner/definer/search_path unchanged`);
  ok(b.public_exec === a.public_exec && b.anon_exec === a.anon_exec
     && b.auth_exec === a.auth_exec && b.service_exec === a.service_exec,
     `${name}: public/anon/authenticated/service_role execute unchanged `
     + `(public=${a.public_exec} anon=${a.anon_exec} auth=${a.auth_exec} service=${a.service_exec})`);
}
const guard = find(after, "guard_managed_debt_entry");
ok(!!guard && guard.prosecdef
   && JSON.stringify(guard.proconfig).includes("search_path="),
   "guard_managed_debt_entry: new, SECURITY DEFINER, empty search_path");
ok(!guard.public_exec && !guard.anon_exec && !guard.auth_exec,
   "guard execute revoked from public/anon/authenticated (028G.1)");
console.log("guard privileges: public=" + guard.public_exec
  + " anon=" + guard.anon_exec + " auth=" + guard.auth_exec
  + " service=" + guard.service_exec + " acl=" + guard.acl);
ok(beforePolicies === JSON.stringify(await policies()), "RLS policies identical before/after");
console.log(`RESULT fail=${fail}`);
process.exit(fail ? 1 : 0);
