// Directive 028H.5C — Disposable PostgreSQL 16 migration installer (Migrations 1-22).
// Verifies frozen M18/M19/M20/M21 and approved M22 SHA-256, compares BEFORE M20 vs AFTER M22
// RLS policies (81 identical), PUBLIC/anon/authenticated/service_role ACLs, SECURITY DEFINER,
// empty search_path="", required triggers, advisory-lock & authz ordering, and authz table empty.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const url = process.env.DATABASE_URL;
if (process.env.ORBIS_CONCURRENCY_ISOLATED !== "1" || !url) {
  console.error("BLOCKED: set ORBIS_CONCURRENCY_ISOLATED=1 and DATABASE_URL."); process.exit(2);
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

const migDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");
const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
const EXPECTED_MIGRATIONS = [
  "20261215000100_core.sql",
  "20261215000200_personal.sql",
  "20261215000300_pos.sql",
  "20261215000400_one.sql",
  "20261216000100_audit_fixes.sql",
  "20261217000100_pos_checkout_safeupdate.sql",
  "20261218000100_pos_partial_refunds.sql",
  "20261218000200_directive_007a.sql",
  "20261218000300_orb_008_013.sql",
  "20261218000400_directive_007b.sql",
  "20261218000500_recurring_concurrent_replay.sql",
  "20261219000100_directive_007b2_stage_a.sql",
  "20261219000200_directive_007b2_stage_b.sql",
  "20261219000300_directive_007b2_stage_b_closure.sql",
  "20261219000400_directive_007b2_stage_c.sql",
  "20261219000500_directive_008_reporting.sql",
  "20261221000100_directive_014c_authorization.sql",
  "20261226000100_directive_028c1_financial_intelligence.sql",
  "20261229000100_directive_028f1_managed_debt_integrity.sql",
  "20261230000100_directive_028h4_fi_integrity.sql",
  "20261231000100_directive_028h5a_owner_transfer_idempotency.sql",
  "20270101000100_directive_028h5c_reverse_owner_transfer_authz.sql",
];
if (JSON.stringify(files) !== JSON.stringify(EXPECTED_MIGRATIONS)) {
  console.error("REFUSED: migrations must be exactly 1-22 in expected order:", files);
  process.exit(2);
}
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(path.join(migDir, f))).digest("hex");
const EXPECTED_HASHES = {
  "20261226000100_directive_028c1_financial_intelligence.sql": "1227002dc8c19fe0dcd67594e80e956caa59a0fb1ae93b9dbe88ba804453fb06",
  "20261229000100_directive_028f1_managed_debt_integrity.sql": "a92ae4c6e891e9f9dd2c5b5bef374d454dd820da4913a5650bb9152416d77847",
  "20261230000100_directive_028h4_fi_integrity.sql": "e3d7e30ac4413128ad52effd0ac65aa54c5e35844a28ae0b14d0868747226a5f",
  "20261231000100_directive_028h5a_owner_transfer_idempotency.sql": "1bd1c44dbb9e512fa96532e1f763aa2923ce8e92007e12bf067a54f02a563404",
  "20270101000100_directive_028h5c_reverse_owner_transfer_authz.sql": "098a29c5fdc89867e299abc686b2f5d29137e13372f1fd24013a0431bbbfe1d2",
};
for (const f of Object.keys(EXPECTED_HASHES)) {
  const got = sha(f);
  console.log("checksum", f, got);
  if (got !== EXPECTED_HASHES[f]) { console.error(`FAIL: checksum mismatch for ${f}`); process.exit(1); }
}

const INTERNAL_FUNCTIONS = [
  "guard_managed_debt_entry",
  "fi_is_pure_counterparty_account",
  "guard_fi_counterparty_entry",
  "guard_fi_counterparty_archive",
  "fi_post",
  "_post_owner_transfer_internal",
];
const RESTRICTED_ROLES = ["PUBLIC", "anon", "authenticated", "service_role"];
const isEmptySearchPath = (config) =>
  (config ?? []).some((c) => /^search_path=(""|''|)$/.test(String(c).replace(/\s/g, "")));
const normGrantee = (g) => {
  const s = String(g);
  return (s === "-" || s === "0" || s.toUpperCase() === "PUBLIC") ? "PUBLIC" : s;
};
async function snapshotPrivileges(q) {
  const functions = await q(`
    select p.proname as name, pg_get_function_identity_arguments(p.oid) as args,
           p.prosecdef as security_definer, coalesce(p.proconfig,'{}') as config,
           coalesce(array_agg(distinct case when acl.grantee = 0 then 'PUBLIC' else acl.grantee::regrole::text end)
             filter (where acl.privilege_type='EXECUTE'), '{}') as execute_grantees,
           bool_or(acl.privilege_type='EXECUTE' and acl.grantee = 0) as public_exec,
           has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_exec,
           has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role_exec
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    left join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl on true
    where n.nspname='public'
    group by p.oid, p.proname, p.prosecdef, p.proconfig
    order by p.proname, args`);
  const rls = await q(`
    select c.relname as table_name, c.relrowsecurity as rls_enabled, c.relforcerowsecurity as rls_forced
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind in ('r','p') order by c.relname`);
  const policies = await q(`select schemaname,tablename,policyname,permissive,roles,cmd,qual,with_check
    from pg_policies where schemaname='public' order by tablename,policyname`);
  const tablePrivileges = await q(`
    select c.relname as table_name,
           case when acl.grantee = 0 then 'PUBLIC' else acl.grantee::regrole::text end as grantee,
           acl.privilege_type
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl on true
    where n.nspname='public' and c.relkind in ('r','p')
    order by c.relname, grantee, acl.privilege_type`);
  const authzExists = (await q(`select to_regclass('public.fi_entry_authorizations') is not null as ok`))[0].ok;
  const authzTable = !authzExists ? [] : await q(`
    select c.relrowsecurity as rls_enabled,
      exists(
        select 1 from aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
        where acl.grantee = 0
          and acl.privilege_type in ('SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER')
      ) as public_any,
      has_table_privilege('anon','public.fi_entry_authorizations','select,insert,update,delete,truncate,references,trigger') as anon_any,
      has_table_privilege('authenticated','public.fi_entry_authorizations','select,insert,update,delete,truncate,references,trigger') as authenticated_any,
      has_table_privilege('service_role','public.fi_entry_authorizations','select,insert,update,delete,truncate,references,trigger') as service_role_any,
      (select count(*) from pg_policies where schemaname='public' and tablename='fi_entry_authorizations')::int as policy_count,
      (select count(*) from public.fi_entry_authorizations)::int as residual_rows
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relname='fi_entry_authorizations'`);
  return { functions, rls, policies, tablePrivileges, authzTable: authzTable[0] ?? null };
}
function comparePrivileges(before, after) {
  const failures = [];
  const key = (f) => `${f.name}(${f.args})`;
  const beforeMap = new Map(before.functions.map((f) => [key(f), f]));
  const afterNames = new Set(after.functions.map((f) => f.name));
  for (const name of INTERNAL_FUNCTIONS) {
    if (!afterNames.has(name)) failures.push(`required internal function missing: ${name}`);
  }
  for (const f of after.functions) {
    const b = beforeMap.get(key(f));
    const grantees = [...new Set((f.execute_grantees ?? []).map(normGrantee))].sort();
    if (INTERNAL_FUNCTIONS.includes(f.name)) {
      for (const role of RESTRICTED_ROLES) {
        if (grantees.includes(role)) failures.push(`internal ${key(f)} executable by ${role}`);
      }
      if (f.public_exec || f.anon_exec || f.authenticated_exec || f.service_role_exec) {
        failures.push(`internal ${key(f)} has restricted-role EXECUTE`);
      }
      if (!f.security_definer) failures.push(`internal ${key(f)} lost SECURITY DEFINER`);
      if (!isEmptySearchPath(f.config)) failures.push(`internal ${key(f)} search_path not empty: ${JSON.stringify(f.config)}`);
    }
    if (b) {
      const beforeGrantees = [...new Set((b.execute_grantees ?? []).map(normGrantee))].sort();
      for (const g of grantees) {
        if (!beforeGrantees.includes(g)) failures.push(`privilege expansion: ${key(f)} EXECUTE newly granted to ${g}`);
      }
      for (const flag of ["public_exec", "anon_exec", "authenticated_exec", "service_role_exec"]) {
        if (b[flag] === false && f[flag] === true) failures.push(`privilege expansion: ${key(f)} ${flag} flipped false->true`);
      }
      if (b.security_definer && !f.security_definer) failures.push(`${key(f)} lost SECURITY DEFINER`);
      const norm = (c) => [...(c ?? [])].map((x) => String(x).replace(/\s/g, "")).sort().join(",");
      if (norm(b.config) !== norm(f.config)) failures.push(`${key(f)} config changed: ${norm(b.config)} -> ${norm(f.config)}`);
    }
  }
  const beforeRls = new Map(before.rls.map((r) => [r.table_name, r]));
  for (const r of after.rls) {
    const b = beforeRls.get(r.table_name);
    if (b && b.rls_enabled && !r.rls_enabled) failures.push(`RLS disabled on ${r.table_name}`);
    if (b && b.rls_forced && !r.rls_forced) failures.push(`RLS FORCE removed on ${r.table_name}`);
  }
  if (JSON.stringify(before.policies) !== JSON.stringify(after.policies)) failures.push("RLS policy expressions changed");
  const beforeTp = new Set(before.tablePrivileges.map((t) => `${t.table_name}|${normGrantee(t.grantee)}|${t.privilege_type}`));
  const beforeTables = new Set(before.rls.map((r) => r.table_name));
  for (const t of after.tablePrivileges) {
    if (beforeTables.has(t.table_name) && !beforeTp.has(`${t.table_name}|${normGrantee(t.grantee)}|${t.privilege_type}`)) {
      failures.push(`table privilege expansion: ${t.privilege_type} on ${t.table_name} to ${normGrantee(t.grantee)}`);
    }
  }
  const a = after.authzTable;
  if (!a || !a.rls_enabled || a.public_any || a.anon_any || a.authenticated_any || a.service_role_any || a.policy_count !== 0 || a.residual_rows !== 0) {
    failures.push(`fi_entry_authorizations lockdown/residual check failed: ${JSON.stringify(a)}`);
  }
  return failures;
}

const M20 = "20261230000100_directive_028h4_fi_integrity.sql";
const client = new pg.Client({ connectionString: url });
await client.connect();
const q = async (s, p = []) => (await client.query(s, p)).rows;
try {
  const version = (await q("show server_version"))[0].server_version;
  console.log("PostgreSQL version:", version);
  if (Number(version.split(".")[0]) !== 16) { console.error("FAIL: expected PostgreSQL 16."); process.exit(1); }
  await client.query(`do $$ begin
    if not exists (select from pg_roles where rolname='anon') then create role anon; end if;
    if not exists (select from pg_roles where rolname='authenticated') then create role authenticated; end if;
    if not exists (select from pg_roles where rolname='service_role') then create role service_role; end if;
  end $$;`);
  await client.query(`
    create schema if not exists auth;
    create table if not exists auth.users(id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
    create or replace function auth.uid() returns uuid language sql stable as
      $fn$ select nullif(current_setting('test.uid', true), '')::uuid $fn$;
    grant usage on schema auth to anon, authenticated, service_role;`);
  let beforeM20 = null;
  for (const f of files) {
    if (f === M20) beforeM20 = await snapshotPrivileges(q);
    console.log("applying", f);
    await client.query(fs.readFileSync(path.join(migDir, f), "utf8"));
  }
  const afterM22 = await snapshotPrivileges(q);
  console.log("PRIVILEGES BEFORE M20:", { functions: beforeM20.functions.length, policies: beforeM20.policies.length, rls: beforeM20.rls.length });
  console.log("PRIVILEGES AFTER M22:", { functions: afterM22.functions.length, policies: afterM22.policies.length, rls: afterM22.rls.length, authz: afterM22.authzTable });
  const failures = comparePrivileges(beforeM20, afterM22);
  if (failures.length) { console.error("FAIL privilege/RLS comparison:\n - " + failures.join("\n - ")); process.exit(1); }
  console.log("PASS privilege/RLS comparison (1-19 -> 20 -> 21 -> 22): no expansion, PUBLIC/anon/authenticated/service_role locked, authz table empty");
  const objects = await q(`
    select (select count(*) from pg_trigger where tgname='entries_managed_debt_guard' and not tgisinternal)::int debt_guard,
           (select count(*) from pg_trigger where tgname='entries_fi_counterparty_guard' and not tgisinternal)::int fi_guard,
           (select count(*) from pg_trigger where tgname='financial_accounts_fi_archive_guard' and not tgisinternal)::int fi_archive_guard,
           (select count(*) from public.fi_entry_authorizations)::int authz_rows,
           (select position('pg_advisory_xact_lock' in pg_get_functiondef(oid)) > 0 from pg_proc where proname='_post_owner_transfer_internal') as ot_lock,
           (select position('pg_advisory_xact_lock' in pg_get_functiondef(oid)) > 0
               and position('pg_advisory_xact_lock' in pg_get_functiondef(oid)) < position('for update' in pg_get_functiondef(oid))
               and position('for update' in pg_get_functiondef(oid)) < position('has_workspace_role' in pg_get_functiondef(oid))
               and position('has_workspace_role' in pg_get_functiondef(oid)) < position('into v_existing' in pg_get_functiondef(oid))
            from pg_proc where proname='reverse_owner_transfer') as ot_rev_order`);
  if (objects[0].debt_guard !== 1 || objects[0].fi_guard !== 1 || objects[0].fi_archive_guard !== 1 || objects[0].authz_rows !== 0 || !objects[0].ot_lock || !objects[0].ot_rev_order) {
    console.error("FAIL invariants:", objects[0]); process.exit(1);
  }
  console.log("PASS applied 22 migrations (1-22) to disposable PG16", JSON.stringify(objects[0]));
} finally { await client.end(); }
