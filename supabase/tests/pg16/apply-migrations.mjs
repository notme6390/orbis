// Directive 028G.1 — initialise a DISPOSABLE PostgreSQL 16 database:
// cluster roles + auth shim, then migrations 1-19 in filename order,
// failing on first error. Captures function permission state before and
// after migration 19. Refuses any connected Supabase target.
// Usage: ORBIS_CONCURRENCY_ISOLATED=1 DATABASE_URL=postgres://.../orbis_concurrency_test \
//        node supabase/tests/pg16/apply-migrations.mjs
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
const EXPECTED_MIGRATIONS = ["20261215000100_core.sql", "20261215000200_personal.sql", "20261215000300_pos.sql", "20261215000400_one.sql", "20261216000100_audit_fixes.sql", "20261217000100_pos_checkout_safeupdate.sql", "20261218000100_pos_partial_refunds.sql", "20261218000200_directive_007a.sql", "20261218000300_orb_008_013.sql", "20261218000400_directive_007b.sql", "20261218000500_recurring_concurrent_replay.sql", "20261219000100_directive_007b2_stage_a.sql", "20261219000200_directive_007b2_stage_b.sql", "20261219000300_directive_007b2_stage_b_closure.sql", "20261219000400_directive_007b2_stage_c.sql", "20261219000500_directive_008_reporting.sql", "20261221000100_directive_014c_authorization.sql", "20261226000100_directive_028c1_financial_intelligence.sql", "20261229000100_directive_028f1_managed_debt_integrity.sql"];
if (JSON.stringify(files) !== JSON.stringify(EXPECTED_MIGRATIONS)) {
  console.error("REFUSED: migrations must be exactly 1-19 in expected order:", files);
  process.exit(2);
}
const M19 = files[files.length - 1];
if (!M19.includes("028f1_managed_debt_integrity")) {
  console.error("REFUSED: last migration is not migration 19:", M19); process.exit(2);
}
const EXPECTED_M19_SHA256 =
  "a92ae4c6e891e9f9dd2c5b5bef374d454dd820da4913a5650bb9152416d77847";
const sha = (f) => crypto.createHash("sha256")
  .update(fs.readFileSync(path.join(migDir, f))).digest("hex");
console.log("migration 19:", M19, "sha256:", sha(M19));
if (sha(M19) !== EXPECTED_M19_SHA256) {
  console.error("FAIL: migration 19 SHA-256 does not match approved candidate."); process.exit(1);
}

const client = new pg.Client({ connectionString: url });
await client.connect();
const q = async (s, p = []) => (await client.query(s, p)).rows;
try {
  const version = (await q("show server_version"))[0].server_version;
  console.log("PostgreSQL version:", version);
  if (Number(version.split(".")[0]) !== 16) {
    console.error("FAIL: expected PostgreSQL 16."); process.exit(1);
  }
  // Cluster roles (idempotent) + isolated auth shim.
  await client.query(`do $$ begin
    if not exists (select from pg_roles where rolname='anon') then create role anon; end if;
    if not exists (select from pg_roles where rolname='authenticated') then create role authenticated; end if;
    if not exists (select from pg_roles where rolname='service_role') then create role service_role; end if;
  end $$;`);
  await client.query(`
    create schema if not exists auth;
    create table if not exists auth.users(
      id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
    create or replace function auth.uid() returns uuid language sql stable as
      $fn$ select nullif(current_setting('test.uid', true), '')::uuid $fn$;
    grant usage on schema auth to anon, authenticated, service_role;`);
  const permQuery = `
    select p.proname, pg_get_function_identity_arguments(p.oid) args,
           pg_get_function_result(p.oid) result, r.rolname owner,
           p.prosecdef, p.proconfig,
           has_function_privilege('public', p.oid, 'execute') public_exec,
           has_function_privilege('anon', p.oid, 'execute') anon_exec,
           has_function_privilege('authenticated', p.oid, 'execute') auth_exec,
           has_function_privilege('service_role', p.oid, 'execute') service_exec
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    join pg_roles r on r.oid = p.proowner
    where n.nspname = 'public'
      and p.proname in ('record_debt_payment','guard_managed_debt_entry',
                        'post_transfer','reverse_transaction')
    order by p.proname, args`;
  const policyQuery = `select schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check from pg_policies where schemaname='public' order by tablename, policyname`;
  let policiesBefore = null;
  for (const f of files) {
    if (f === M19) {
      policiesBefore = await q(policyQuery);
      console.log("RLS POLICIES BEFORE migration 19:", policiesBefore.length);
      console.log("PERMISSIONS BEFORE migration 19:");
      console.log(JSON.stringify(await q(permQuery), null, 1));
    }
    console.log("applying", f);
    await client.query(fs.readFileSync(path.join(migDir, f), "utf8"));
  }
  console.log("PERMISSIONS AFTER migration 19:");
  const after = await q(permQuery);
  console.log(JSON.stringify(after, null, 1));
  const objects = await q(`
    select (select count(*) from pg_tables where schemaname='public')::int tables,
           (select count(*) from pg_trigger where tgname='entries_managed_debt_guard'
              and not tgisinternal)::int guard_trigger,
           (select count(*) from pg_policies where schemaname='public')::int policies`);
  const policiesAfter = await q(policyQuery);
  console.log("RLS POLICIES AFTER migration 19:", policiesAfter.length);
  if (JSON.stringify(policiesBefore) !== JSON.stringify(policiesAfter)) {
    console.error("FAIL: RLS policy expressions changed by migration 19."); process.exit(1);
  }
  console.log("PASS RLS policy expressions identical before/after migration 19");
  console.log("objects:", JSON.stringify(objects[0]));
  if (objects[0].guard_trigger !== 1) {
    console.error("FAIL: entries_managed_debt_guard trigger missing."); process.exit(1);
  }
  if (!after.some((r) => r.proname === "record_debt_payment" && r.prosecdef
      && JSON.stringify(r.proconfig).includes("search_path="))) {
    console.error("FAIL: record_debt_payment security settings not preserved."); process.exit(1);
  }
  console.log(`PASS applied ${files.length} migrations (1-19) to disposable PG16`);
} finally { await client.end(); }
