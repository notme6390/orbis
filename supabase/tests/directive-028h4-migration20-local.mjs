// Directive 028H.4 — Unified FI Integrity (Migration 20) isolated PGlite verification suite.
// Fictional data only, no network, no connected Supabase target.
// IMPORTANT: PGlite is single-connection WASM — NOT genuine multi-connection PostgreSQL 16.
// Covers:
//   - Frozen Migration 18/19 SHA-256 verification + Migration 20 SHA-256 printout
//   - Pre-fix defect reproduction (FI-72 & FI-87 on Migrations 1-19)
//   - Clean 1-20, Upgrade 1-18->19->20, Upgrade 1-19->20, Idempotent re-apply 20->20
//   - Before/after RLS (81 policies identical), ACL, trigger, and table privilege comparison
//   - Account reclassification (immutable) & active pure FI archival guard (FI-72A)
//   - Spoofing resistance (fi: key prefix, set_config GUC, direct execute, authz table)
//   - Mandatory scenario: Cash Rs 45,000 / Reserved borrowing Rs 30,000 / Safe-to-Spend Rs 15,000
//   - Reconciliation before & after every operation + zero leftover fi_entry_authorizations rows
//   - FI-87 owner-transfer eligibility, import-style posting denial, historical recovery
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

const EXPECTED_PREFIX_M20 = [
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
  M18, M19, M20,
];
function validateMigrationSequence(list) {
  if (new Set(list).size !== list.length) throw new Error("duplicate migration filename detected");
  const sorted = [...list].sort();
  if (JSON.stringify(list) !== JSON.stringify(sorted)) throw new Error("migrations are out of ascending timestamp order");
  if (list.length < EXPECTED_PREFIX_M20.length) throw new Error(`missing required migrations: found ${list.length}`);
  if (JSON.stringify(list.slice(0, EXPECTED_PREFIX_M20.length)) !== JSON.stringify(EXPECTED_PREFIX_M20)) {
    throw new Error("migrations 1-20 do not match expected ordered baseline");
  }
  const m19Idx = list.indexOf(M19), m20Idx = list.indexOf(M20);
  if (m19Idx !== 18 || m20Idx !== 19) throw new Error("invalid M19/M20 boundary positions");
  return { m19Idx, m20Idx, m21Idx: list.indexOf(M21), m22Idx: list.indexOf(M22) };
}

const EXPECTED_M18 = "1227002dc8c19fe0dcd67594e80e956caa59a0fb1ae93b9dbe88ba804453fb06";
const EXPECTED_M19 = "a92ae4c6e891e9f9dd2c5b5bef374d454dd820da4913a5650bb9152416d77847";
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, f))).digest("hex");

const R = (n) => n * 100;
let pass = 0, fail = 0;
const ok = (cond, label, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}${detail ? " — " + detail : ""}`);
  cond ? pass++ : fail++;
};

async function boot(mode) {
  const b = validateMigrationSequence(files);
  let slice;
  if (mode === "upto18") slice = files.slice(0, b.m19Idx);
  else if (mode === "upto19") slice = files.slice(0, b.m20Idx);
  else if (mode === "fresh20") slice = files.slice(0, b.m20Idx + 1);
  else if (mode === "fresh22") {
    if (b.m22Idx !== 21) throw new Error("M22 missing or out of order for fresh22");
    slice = files.slice(0, b.m22Idx + 1);
  } else throw new Error(`unknown boot mode: ${mode}`);
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
    create or replace function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('test.uid', true), '')::uuid
    $$;
  `);
  for (const f of slice) {
    await db.exec(fs.readFileSync(path.join(dir, f), "utf8"));
  }
  return db;
}

const OWNER = "11111111-1111-1111-1111-111111111111";
const MEMBER = "22222222-2222-2222-2222-222222222222";
const VIEWER = "33333333-3333-3333-3333-333333333333";
const ADMIN = "44444444-4444-4444-4444-444444444444";
const OUTSIDER = "55555555-5555-5555-5555-555555555555";

function makeHelpers(db) {
  const as = async (uid, sql, p = []) => {
    await db.query("select set_config('test.uid', $1, false)", [uid]);
    await db.exec("set role authenticated");
    try { return await db.query(sql, p); }
    finally { await db.exec("reset role"); }
  };
  const one = async (uid, sql, p = []) => (await as(uid, sql, p)).rows[0];
  const deny = async (uid, sql, p, re, label) => {
    try {
      await as(uid, sql, p);
      ok(false, label, "unexpectedly succeeded");
      return null;
    } catch (e) {
      ok(re.test(e.message), label, e.message);
      return e.message;
    }
  };
  const bal = async (accId) => Number((await db.query(
    "select coalesce(sum(amount_paise),0)::bigint b from public.entries where account_id=$1", [accId],
  )).rows[0].b);
  const reconcileZero = async (wsId, label) => {
    const rows = (await as(OWNER, "select * from public.fi_reconcile_obligations($1)", [wsId])).rows;
    ok(rows.length === 0, `RECON ${label}`, rows.length ? JSON.stringify(rows) : "0 mismatches");
  };
  const snap = async (wsIds) => (await db.query(`
    select
      (select count(*)::int from public.transactions where workspace_id = any($1::uuid[])) tx,
      (select count(*)::int from public.entries where workspace_id = any($1::uuid[])) en,
      (select count(*)::int from public.audit_records where workspace_id = any($1::uuid[])) au,
      (select count(*)::int from public.owner_transfer_groups where source_workspace_id = any($1::uuid[]) or destination_workspace_id = any($1::uuid[])) otg,
      (select count(*)::int from public.financial_obligations where workspace_id = any($1::uuid[])) obs,
      (select count(*)::int from public.fi_entry_authorizations) authz
  `, [wsIds])).rows[0];
  return { as, one, deny, bal, reconcileZero, snap };
}

async function seedUsers(db) {
  await db.query(`
    insert into auth.users(id, email) values
      ($1,'owner@example.invalid'),
      ($2,'member@example.invalid'),
      ($3,'viewer@example.invalid'),
      ($4,'admin@example.invalid'),
      ($5,'outsider@example.invalid')
    on conflict do nothing
  `, [OWNER, MEMBER, VIEWER, ADMIN, OUTSIDER]);
}

async function seedRichFixture(db, tag) {
  await seedUsers(db);
  const h = makeHelpers(db);
  const perWs = (await h.one(OWNER, "select public.create_workspace('personal',$1,$2,'Asia/Kolkata') id", [`Per ${tag}`, `per-${tag}`])).id;
  const bizWs = (await h.one(OWNER, "select public.create_workspace('business',$1,$2,'Asia/Kolkata') id", [`Biz ${tag}`, `biz-${tag}`])).id;
  const otherWs = (await h.one(OUTSIDER, "select public.create_workspace('personal',$1,$2,'Asia/Kolkata') id", [`Out ${tag}`, `out-${tag}`])).id;
  await h.as(OWNER, "select public.set_workspace_member($1,$2,'member')", [perWs, MEMBER]);
  await h.as(OWNER, "select public.set_workspace_member($1,$2,'viewer')", [perWs, VIEWER]);
  await h.as(OWNER, "select public.set_workspace_member($1,$2,'admin')", [bizWs, ADMIN]);

  const expCat = (await db.query("insert into public.categories(workspace_id,name,kind,is_system) values($1,'Interest','expense',false) returning id", [perWs])).rows[0].id;
  const incCat = (await db.query("insert into public.categories(workspace_id,name,kind,is_system) values($1,'Salary','income',false) returning id", [perWs])).rows[0].id;

  const perCash = (await h.one(OWNER, "select public.create_account_with_opening($1,'Per Cash','cash','asset',$2,'2026-12-01',$3) id", [perWs, R(50000), `pc-${tag}`])).id;
  const perBank = (await h.one(OWNER, "select public.create_account_with_opening($1,'Per Bank','bank','asset',$2,'2026-12-01',$3) id", [perWs, R(40000), `pb-${tag}`])).id;
  const perWallet = (await h.one(OWNER, "select public.create_account_with_opening($1,'Per Wallet','wallet','asset',$2,'2026-12-01',$3) id", [perWs, R(5000), `pw-${tag}`])).id;
  const perSavings = (await h.one(OWNER, "select public.create_account_with_opening($1,'Per Savings','savings','asset',$2,'2026-12-01',$3) id", [perWs, R(10000), `ps-${tag}`])).id;
  const perCard = (await h.one(OWNER, "select public.create_account_with_opening($1,'Per Card','credit_card','liability',$2,'2026-12-01',$3) id", [perWs, R(2000), `pcc-${tag}`])).id;
  const perOrdLoan = (await h.one(OWNER, "select public.create_account_with_opening($1,'Standalone Loan','loan','liability',$2,'2026-12-01',$3) id", [perWs, R(3000), `ploan-${tag}`])).id;
  const perUnlinkedRecv = (await h.one(OWNER, "select public.create_account_with_opening($1,'Unlinked Recv','receivable','asset',0,'2026-12-01',$2) id", [perWs, `precv0-${tag}`])).id;
  const perArchived = (await h.one(OWNER, "select public.create_account_with_opening($1,'Archived Bank','bank','asset',$2,'2026-12-01',$3) id", [perWs, R(1000), `parch-${tag}`])).id;
  await db.query("update public.financial_accounts set archived_at=now() where id=$1", [perArchived]);

  const bizCash = (await h.one(OWNER, "select public.create_account_with_opening($1,'Biz Cash','cash','asset',$2,'2026-12-01',$3) id", [bizWs, R(20000), `bc-${tag}`])).id;
  const bizBank = (await h.one(OWNER, "select public.create_account_with_opening($1,'Biz Bank','bank','asset',$2,'2026-12-01',$3) id", [bizWs, R(60000), `bb-${tag}`])).id;
  const bizWallet = (await h.one(OWNER, "select public.create_account_with_opening($1,'Biz Wallet','wallet','asset',$2,'2026-12-01',$3) id", [bizWs, R(5000), `bw-${tag}`])).id;
  const bizSavings = (await h.one(OWNER, "select public.create_account_with_opening($1,'Biz Savings','savings','asset',$2,'2026-12-01',$3) id", [bizWs, R(10000), `bs-${tag}`])).id;
  const bizCard = (await h.one(OWNER, "select public.create_account_with_opening($1,'Biz Card','credit_card','liability',$2,'2026-12-01',$3) id", [bizWs, R(1000), `bcc-${tag}`])).id;
  const otherCash = (await h.one(OUTSIDER, "select public.create_account_with_opening($1,'Out Cash','cash','asset',$2,'2026-12-01',$3) id", [otherWs, R(5000), `oc-${tag}`])).id;

  const contact = (await h.one(OWNER, "select public.fi_create_contact($1,'Fictional Contact') id", [perWs])).id;
  const fiPayOb = (await h.one(OWNER, "select public.fi_create_obligation($1,'payable',$2,$3,$4,true,'2026-12-02',$5,'personal_borrowing') id", [perWs, R(7000), contact, perCash, `fip-${tag}`])).id;
  const fiRecvOb = (await h.one(OWNER, "select public.fi_create_obligation($1,'receivable',$2,$3,$4,true,'2026-12-02',$5,'personal_lending') id", [perWs, R(5000), contact, perCash, `fir-${tag}`])).id;
  const fiPayAcc = (await db.query("select balance_account_id from public.financial_obligations where id=$1", [fiPayOb])).rows[0].balance_account_id;
  const fiRecvAcc = (await db.query("select balance_account_id from public.financial_obligations where id=$1", [fiRecvOb])).rows[0].balance_account_id;

  const legacyDebt = (await h.one(OWNER, "select public.create_debt_with_liability($1,'Legacy Linked','Fictional',$2,$2,0,0,5,$3,$4,$2) id", [perWs, R(10000), `ld-${tag}`, perCash])).id;
  const legacyLoanAcc = (await db.query("select account_id from public.debts where id=$1", [legacyDebt])).rows[0].account_id;
  const fiLinkedOb = (await h.one(OWNER, "select public.fi_create_obligation($1,'payable',$2,$3,null,false,'2026-12-02',$4,'long_term_loan',$5) id", [perWs, R(10000), contact, `fil-${tag}`, legacyDebt])).id;

  const pureDebt = (await h.one(OWNER, "select public.create_debt_with_liability($1,'Pure Debt','Fictional',$2,$2,0,0,5,$3,$4,$2) id", [perWs, R(4000), `pd-${tag}`, perCash])).id;
  const pureDebtAcc = (await db.query("select account_id from public.debts where id=$1", [pureDebt])).rows[0].account_id;

  return {
    h, perWs, bizWs, otherWs, expCat, incCat,
    perCash, perBank, perWallet, perSavings, perCard, perOrdLoan, perUnlinkedRecv, perArchived,
    bizCash, bizBank, bizWallet, bizSavings, bizCard, otherCash,
    contact, fiPayOb, fiRecvOb, fiPayAcc, fiRecvAcc,
    legacyDebt, legacyLoanAcc, fiLinkedOb, pureDebt, pureDebtAcc,
  };
}

// ---------- 0. Explicit migration boundary validation & frozen checksums (FI-95) ----------
const bounds = validateMigrationSequence(files);
ok(bounds.m19Idx === 18 && bounds.m20Idx === 19 && files.length >= 20, "Explicit migration boundary valid (1-20 baseline intact)", `total=${files.length} m19Idx=${bounds.m19Idx} m20Idx=${bounds.m20Idx} m21Idx=${bounds.m21Idx} m22Idx=${bounds.m22Idx}`);
const expectThrows = (fn, re, label) => {
  try { fn(); ok(false, label, "did not throw"); }
  catch (e) { ok(re.test(e.message), label, e.message); }
};
expectThrows(() => validateMigrationSequence([...EXPECTED_PREFIX_M20, M20]), /duplicate/, "Boundary validator rejects duplicate migration");
expectThrows(() => validateMigrationSequence(EXPECTED_PREFIX_M20.slice(0, 19)), /missing/, "Boundary validator rejects missing migration");
expectThrows(() => validateMigrationSequence([EXPECTED_PREFIX_M20[1], EXPECTED_PREFIX_M20[0], ...EXPECTED_PREFIX_M20.slice(2)]), /out of ascending/, "Boundary validator rejects misordered migrations");
ok(sha(M18) === EXPECTED_M18, "Migration 18 frozen SHA-256 unchanged");
ok(sha(M19) === EXPECTED_M19, "Migration 19 frozen SHA-256 unchanged");
console.log(`Migration 20 (${M20}) sha256=${sha(M20)}`);

// ---------- 1. Pre-fix defect reproduction on Migrations 1-19 ----------
console.log("\n=== PART 1: Pre-fix Defect Reproduction (Migrations 1-19) ===");
{
  const db = await boot("upto19");
  const f = await seedRichFixture(db, "pre19");
  await f.h.as(OWNER, "select public.post_transaction($1,'expense',$2,$3,$4,'2026-12-03','FI-72 defect','pre-g1')", [f.perWs, f.fiPayAcc, f.expCat, R(100)]);
  await f.h.as(OWNER, "select public.post_transfer($1,$2,$3,$4,'2026-12-03','FI-72 xfer','pre-t1')", [f.perWs, f.perCash, f.fiRecvAcc, R(100)]);
  await f.h.as(OWNER, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-03','pre-ot1')", [f.bizWs, f.bizBank, f.perWs, f.fiRecvAcc, R(200)]);
  await f.h.as(OWNER, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-03','pre-ot2')", [f.bizWs, f.bizBank, f.perWs, f.fiPayAcc, R(200)]);
  const rec = (await f.h.as(OWNER, "select * from public.fi_reconcile_obligations($1)", [f.perWs])).rows;
  ok(rec.length === 2, "PRE-FIX REPRO: Migrations 1-19 allow FI-72/FI-87 corruption leaving 2 mismatches", JSON.stringify(rec));
  await db.close();
}

// ---------- 2. Fresh 1-20, ACL/RLS diff, Reclassification/Archival, Mandatory 45k/30k/15k, M31-M41 ----------
console.log("\n=== PART 2: Fresh 1-20, ACL/RLS, Archival/Reclass, Mandatory 45k/30k/15k & M31-M41 ===");
{
  const db = await boot("upto19");
  const PERM_QUERY = `
    select p.proname, pg_get_function_identity_arguments(p.oid) args,
           pg_get_function_result(p.oid) result, r.rolname owner, p.prosecdef, p.proconfig,
           has_function_privilege('public', p.oid, 'execute') public_exec,
           has_function_privilege('anon', p.oid, 'execute') anon_exec,
           has_function_privilege('authenticated', p.oid, 'execute') auth_exec
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    join pg_roles r on r.oid = p.proowner
    where n.nspname = 'public'
      and p.proname in (
        'post_transaction','post_transfer','reverse_transaction',
        'create_debt_with_liability','record_debt_payment',
        'guard_managed_debt_entry','guard_fi_counterparty_entry','guard_fi_counterparty_archive',
        'fi_is_pure_counterparty_account','fi_post','_post_owner_transfer_internal',
        'post_owner_transfer','reverse_owner_transfer'
      )
    order by p.proname, args
  `;
  const POLICIES_QUERY = `
    select schemaname, tablename, policyname, permissive, roles::text roles, cmd, qual, with_check
    from pg_policies where schemaname = 'public' order by tablename, policyname
  `;
  const permBefore = (await db.query(PERM_QUERY)).rows;
  const polBefore = (await db.query(POLICIES_QUERY)).rows;
  await db.exec(fs.readFileSync(path.join(dir, M20), "utf8"));
  const permAfter = (await db.query(PERM_QUERY)).rows;
  const polAfter = (await db.query(POLICIES_QUERY)).rows;

  ok(polBefore.length === polAfter.length && JSON.stringify(polBefore) === JSON.stringify(polAfter),
    "RLS policies byte-identical before/after Migration 20", `${polAfter.length} policies`);
  for (const name of ["post_transaction","post_transfer","reverse_transaction","create_debt_with_liability","record_debt_payment","post_owner_transfer","reverse_owner_transfer"]) {
    const b = permBefore.find((x) => x.proname === name);
    const a = permAfter.find((x) => x.proname === name);
    ok(!!b && !!a && b.args === a.args && b.result === a.result && b.owner === a.owner
       && b.prosecdef === a.prosecdef && JSON.stringify(b.proconfig) === JSON.stringify(a.proconfig)
       && b.public_exec === a.public_exec && b.anon_exec === a.anon_exec && b.auth_exec === a.auth_exec,
      `ACL & signature preserved for ${name}`, `public=${a?.public_exec} anon=${a?.anon_exec} auth=${a?.auth_exec}`);
  }
  for (const privFn of ["guard_managed_debt_entry","guard_fi_counterparty_entry","guard_fi_counterparty_archive","fi_is_pure_counterparty_account","fi_post","_post_owner_transfer_internal"]) {
    const a = permAfter.find((x) => x.proname === privFn);
    ok(!!a && a.prosecdef && JSON.stringify(a.proconfig).includes("search_path=")
       && !a.public_exec && !a.anon_exec && !a.auth_exec,
      `Internal/trigger function ${privFn} locked down`);
  }
  const tblPriv = (await db.query(`
    select relrowsecurity,
           has_table_privilege('public','public.fi_entry_authorizations','select') pub_sel,
           has_table_privilege('anon','public.fi_entry_authorizations','insert') anon_ins,
           has_table_privilege('authenticated','public.fi_entry_authorizations','select') auth_sel,
           has_table_privilege('authenticated','public.fi_entry_authorizations','insert') auth_ins
    from pg_class where oid = 'public.fi_entry_authorizations'::regclass
  `)).rows[0];
  ok(tblPriv.relrowsecurity && !tblPriv.pub_sel && !tblPriv.anon_ins && !tblPriv.auth_sel && !tblPriv.auth_ins,
    "fi_entry_authorizations has RLS enabled and zero client privileges");
  const trigs = (await db.query("select tgname from pg_trigger where tgrelid='public.entries'::regclass and not tgisinternal order by tgname")).rows.map((r) => r.tgname);
  ok(trigs.includes("entries_fi_counterparty_guard") && trigs.includes("entries_managed_debt_guard")
     && trigs.indexOf("entries_fi_counterparty_guard") < trigs.indexOf("entries_managed_debt_guard"),
    "Both entries guards active in alphabetical order", trigs.join(", "));

  await db.exec(fs.readFileSync(path.join(dir, M20), "utf8"));
  ok(true, "Migration 20 idempotent re-apply succeeded");

  const f = await seedRichFixture(db, "m20");
  await f.h.reconcileZero(f.perWs, "initial fixture");
  const FI_RE = /managed by Financial Intelligence/i;
  const DEBT_RE = /This account is linked to a debt\. Use Record Payment/i;
  const OT_RE = /owner transfer accounts must be active cash, bank, wallet, or savings/i;
  const RSV_RE = /idempotency key prefix is reserved/i;

  // Mandatory TrueBalance scenario: Cash Rs 45,000 / Reserved borrowing Rs 30,000 / Safe-to-Spend Rs 15,000
  const tbWs = (await f.h.one(OWNER, "select public.create_workspace('personal','TB 45k','ws-tb-45k','Asia/Kolkata') id")).id;
  const tbCash = (await f.h.one(OWNER, "select public.create_account_with_opening($1,'Cash','cash','asset',$2,'2026-12-01','tb-cash') id", [tbWs, R(15000)])).id;
  const tbContact = (await f.h.one(OWNER, "select public.fi_create_contact($1,'Lender') id", [tbWs])).id;
  const tbOb = (await f.h.one(OWNER, "select public.fi_create_obligation($1,'payable',$2,$3,$4,true,'2026-12-02','tb-borrow','personal_borrowing') id", [tbWs, R(30000), tbContact, tbCash])).id;
  const tbObAcc = (await db.query("select balance_account_id from public.financial_obligations where id=$1", [tbOb])).rows[0].balance_account_id;
  const tbSnap = (await f.h.one(OWNER, "select public.fi_truebalance_snapshot($1,'2026-12-10','2027-01-10') s", [tbWs])).s;
  const tbCashBal = await f.h.bal(tbCash);
  const tbReserved = Number(tbSnap.obligations[0].outstandingPaise);
  const tbSafe = tbCashBal - tbReserved;
  ok(tbCashBal === R(45000) && tbReserved === R(30000) && tbSafe === R(15000) && tbSnap.reconciliation.status === "ok",
    "MANDATORY TB SCENARIO: Cash Rs 45,000, Reserved borrowing Rs 30,000, Safe-to-Spend Rs 15,000",
    `cash=${tbCashBal} reserved=${tbReserved} safe=${tbSafe} rec=${tbSnap.reconciliation.status}`);
  // Reject generic tampering on tbObAcc and confirm snapshot stays intact
  await f.h.deny(OWNER, "select public.post_transfer($1,$2,$3,$4,'2026-12-10','CSV import','tb-bad')", [tbWs, tbCash, tbObAcc, R(1000)], FI_RE, "TB scenario: generic transfer rejected on FI borrowing");
  await f.h.reconcileZero(tbWs, "after rejected TB tampering");

  // Reclassification & Archival checks (Phase A)
  await f.h.deny(OWNER, "update public.financial_accounts set account_type='bank', kind='asset' where id=$1", [f.fiPayAcc], /immutable/i, "Reclassification of FI payable loan->bank blocked");
  await f.h.deny(OWNER, "update public.financial_accounts set account_type='bank' where id=$1", [f.fiRecvAcc], /immutable/i, "Reclassification of FI receivable->bank blocked");
  await f.h.deny(OWNER, "update public.financial_accounts set archived_at=now() where id=$1", [f.fiPayAcc], /cannot be archived until settled/i, "Archiving active pure FI payable blocked");
  await f.h.deny(OWNER, "update public.financial_accounts set archived_at=now() where id=$1", [f.fiRecvAcc], /cannot be archived until settled/i, "Archiving active pure FI receivable blocked");
  await f.h.as(OWNER, "update public.financial_accounts set name='Friend Payable (renamed)' where id=$1", [f.fiPayAcc]);
  ok(true, "Renaming pure FI counterparty account still permitted");
  await f.h.reconcileZero(f.perWs, "after reclass/archive/rename checks");

  // M31: FI payable generic + import-style + recurring posting protection
  const recPayId = (await db.query("insert into public.recurring_items(workspace_id,name,kind,amount_paise,account_id,category_id,frequency,next_due_on) values($1,'Bad Rec','expense',$2,$3,$4,'monthly','2026-12-03') returning id", [f.perWs, R(100), f.fiPayAcc, f.expCat])).rows[0].id;
  const s31 = await f.h.snap([f.perWs, f.bizWs]);
  await f.h.deny(OWNER, "select public.post_transaction($1,'expense',$2,$3,$4,'2026-12-03','CSV import row','m31-imp')", [f.perWs, f.fiPayAcc, f.expCat, R(100)], FI_RE, "M31a import-style expense on FI payable rejected");
  await f.h.deny(OWNER, "select public.post_transaction($1,'income',$2,$3,$4,'2026-12-03','x','m31-i')", [f.perWs, f.fiPayAcc, f.incCat, R(100)], FI_RE, "M31b income on FI payable rejected");
  await f.h.deny(OWNER, "select public.post_transfer($1,$2,$3,$4,'2026-12-03','x','m31-ti')", [f.perWs, f.perCash, f.fiPayAcc, R(100)], FI_RE, "M31c transfer into FI payable rejected");
  await f.h.deny(OWNER, "select public.post_transfer($1,$2,$3,$4,'2026-12-03','x','m31-to')", [f.perWs, f.fiPayAcc, f.perCash, R(100)], FI_RE, "M31d transfer out of FI payable rejected");
  await f.h.deny(OWNER, "select public.mark_recurring_paid($1,'2026-12-03')", [recPayId], FI_RE, "M31e mark_recurring_paid on FI payable rejected");
  const recAfter = (await db.query("select next_due_on::text d from public.recurring_items where id=$1", [recPayId])).rows[0].d;
  ok(recAfter === "2026-12-03", "M31f recurring schedule rolled back atomically");
  ok(JSON.stringify(await f.h.snap([f.perWs, f.bizWs])) === JSON.stringify(s31), "M31g zero partial mutation across rejected payable ops");
  await f.h.reconcileZero(f.perWs, "after M31");

  // M32: FI receivable generic + debt payment/proceeds + unlinked receivable
  const s32 = await f.h.snap([f.perWs, f.bizWs]);
  await f.h.deny(OWNER, "select public.post_transaction($1,'expense',$2,$3,$4,'2026-12-03','x','m32-e')", [f.perWs, f.fiRecvAcc, f.expCat, R(100)], FI_RE, "M32a expense on FI receivable rejected");
  await f.h.deny(OWNER, "select public.post_transfer($1,$2,$3,$4,'2026-12-03','x','m32-t')", [f.perWs, f.perCash, f.fiRecvAcc, R(100)], FI_RE, "M32b transfer into FI receivable rejected");
  await f.h.deny(OWNER, "select public.post_transaction($1,'expense',$2,$3,$4,'2026-12-03','x','m32-u')", [f.perWs, f.perUnlinkedRecv, f.expCat, R(100)], FI_RE, "M32c expense on unlinked receivable rejected");
  await f.h.deny(OWNER, "select public.record_debt_payment($1,$2,$3,$4,0,null,'2026-12-03','m32-dp')", [f.perWs, f.pureDebt, f.fiRecvAcc, R(100)], /active asset account in this workspace \(cash, bank, wallet, or savings only\)/i, "M32d record_debt_payment from FI receivable rejected");
  await f.h.deny(OWNER, "select public.create_debt_with_liability($1,'Bad','L',$2,$2,0,0,5,'m32-cd',$3,$2)", [f.perWs, R(100), f.fiRecvAcc], /active asset account in this workspace \(cash, bank, wallet, or savings only\)/i, "M32e create_debt_with_liability proceeds into FI receivable rejected");
  ok(JSON.stringify(await f.h.snap([f.perWs, f.bizWs])) === JSON.stringify(s32), "M32f zero partial mutation across rejected receivable ops");
  await f.h.reconcileZero(f.perWs, "after M32");

  // M33: Spoofing resistance
  await f.h.deny(OWNER, "select public.post_transaction($1,'expense',$2,$3,$4,'2026-12-03','x','fi:spoof')", [f.perWs, f.fiPayAcc, f.expCat, R(100)], RSV_RE, "M33a post_transaction rejects fi: prefix");
  await f.h.deny(OWNER, "select public.post_transfer($1,$2,$3,$4,'2026-12-03','x','fi:spoof')", [f.perWs, f.perCash, f.fiRecvAcc, R(100)], RSV_RE, "M33b post_transfer rejects fi: prefix");
  await f.h.as(OWNER, "select set_config('orbis.fi_internal','on',false)", []);
  await f.h.deny(OWNER, "select public.post_transfer($1,$2,$3,$4,'2026-12-03','x','guc-spoof')", [f.perWs, f.perCash, f.fiPayAcc, R(100)], FI_RE, "M33c spoofed GUC cannot bypass FI guard");
  await f.h.deny(OWNER, "select public.fi_post($1,'transfer','2026-12-03','x','fi:direct',$2,-100,$3,100)", [f.perWs, f.perCash, f.fiPayAcc], /permission denied/i, "M33d authenticated cannot execute fi_post");
  await f.h.deny(OWNER, "select public.guard_fi_counterparty_entry()", [], /permission denied/i, "M33e authenticated cannot execute guard_fi_counterparty_entry");
  await f.h.deny(OWNER, "select public.guard_fi_counterparty_archive()", [], /permission denied/i, "M33f authenticated cannot execute guard_fi_counterparty_archive");
  await f.h.deny(OWNER, "select * from public.fi_entry_authorizations", [], /permission denied/i, "M33g authenticated cannot read fi_entry_authorizations");
  await f.h.deny(OWNER, "insert into public.fi_entry_authorizations values(gen_random_uuid(),$1,$2,100,'spoof')", [f.perWs, f.fiPayAcc], /permission denied/i, "M33h authenticated cannot write fi_entry_authorizations");

  // M34: Authorized FI settlements & reversals + full-settlement archive permitted
  const preCash = await f.h.bal(f.perCash);
  const sPay1 = (await f.h.one(OWNER, "select public.fi_record_settlement($1,$2,$3,$4,$5,$6,'2026-12-04','m34-s1') id", [f.perWs, f.fiPayOb, f.perCash, R(1000), R(200), R(50)])).id;
  ok(await f.h.bal(f.perCash) === preCash - R(1250) && await f.h.bal(f.fiPayAcc) === -R(6000), "M34a payable partial settlement P+I+F works");
  await f.h.reconcileZero(f.perWs, "after M34a");
  const sPayTx = (await db.query("select transaction_id from public.settlement_events where id=$1", [sPay1])).rows[0].transaction_id;
  await f.h.deny(OWNER, "select public.reverse_transaction($1,'spoof','fi:rev-spoof','2026-12-04')", [sPayTx], RSV_RE, "M34b reverse_transaction rejects fi: prefix bypass");
  await f.h.deny(OWNER, "select public.reverse_transaction($1,'bypass','m34-rev-bypass','2026-12-04')", [sPayTx], /fi_reverse_settlement/i, "M34c reverse_transaction rejects FI settlement");
  const fiOpenTx = (await db.query("select id from public.transactions where workspace_id=$1 and idempotency_key=$2", [f.perWs, "fi:fip-m20:open"])).rows[0].id;
  await f.h.deny(OWNER, "select public.reverse_transaction($1,'open-rev','m34-open-rev','2026-12-04')", [fiOpenTx], /FI obligation creation cannot be reversed/i, "M34d reverse_transaction rejects FI opening tx");
  await f.h.one(OWNER, "select public.fi_reverse_settlement($1,$2,'2026-12-05','m34-rev1') id", [f.perWs, sPay1]);
  ok(await f.h.bal(f.perCash) === preCash && await f.h.bal(f.fiPayAcc) === -R(7000), "M34e fi_reverse_settlement restores cash and principal");
  await f.h.reconcileZero(f.perWs, "after M34e");
  await f.h.one(OWNER, "select public.fi_record_settlement($1,$2,$3,0,$4,0,'2026-12-05','m34-ionly') id", [f.perWs, f.fiPayOb, f.perCash, R(150)]);
  ok(await f.h.bal(f.fiPayAcc) === -R(7000), "M34f interest-only FI settlement works");
  await f.h.reconcileZero(f.perWs, "after M34f");
  const sRecv1 = (await f.h.one(OWNER, "select public.fi_record_settlement($1,$2,$3,$4,$5,$6,'2026-12-05','m34-r1') id", [f.perWs, f.fiRecvOb, f.perBank, R(5000), R(300), R(25)])).id;
  ok(await f.h.bal(f.fiRecvAcc) === 0, "M34g full receivable settlement zeroes receivable");
  await f.h.as(OWNER, "update public.financial_accounts set archived_at=now() where id=$1", [f.fiRecvAcc]);
  await f.h.as(OWNER, "update public.financial_accounts set archived_at=null where id=$1", [f.fiRecvAcc]);
  ok(true, "M34g2 settled pure FI account can be archived cleanly");
  await f.h.one(OWNER, "select public.fi_reverse_settlement($1,$2,'2026-12-06','m34-rrev1') id", [f.perWs, sRecv1]);
  ok(await f.h.bal(f.fiRecvAcc) === R(5000), "M34h receivable settlement reversal restores receivable");
  await f.h.reconcileZero(f.perWs, "after M34h");

  // M35: Debt-linked FI obligation preserves M19 guard & sync
  await f.h.deny(OWNER, "select public.post_transfer($1,$2,$3,$4,'2026-12-06','x','m35-t')", [f.perWs, f.perCash, f.legacyLoanAcc, R(100)], DEBT_RE, "M35a debt-linked FI loan keeps Migration 19 error");
  const legPayTx = (await f.h.one(OWNER, "select public.record_debt_payment($1,$2,$3,$4,$5,$6,'2026-12-06','m35-p1') id", [f.perWs, f.legacyDebt, f.perCash, R(2200), R(200), f.expCat])).id;
  ok(Number((await db.query("select outstanding_principal_paise n from public.financial_obligations where id=$1", [f.fiLinkedOb])).rows[0].n) === R(8000), "M35b legacy debt payment syncs linked FI obligation");
  await f.h.reconcileZero(f.perWs, "after M35b");
  await f.h.one(OWNER, "select public.reverse_transaction($1,'rev legacy','m35-pr1','2026-12-06') id", [legPayTx]);
  ok(Number((await db.query("select outstanding_principal_paise n from public.financial_obligations where id=$1", [f.fiLinkedOb])).rows[0].n) === R(10000), "M35c legacy payment reversal restores linked FI obligation");
  await f.h.reconcileZero(f.perWs, "after M35c");

  // M36: FI-87 valid liquid owner transfers + replay + zero consolidated net
  for (const [label, kind, bAcc, pAcc, key] of [
    ["cash", "draw", f.bizCash, f.perCash, "m36-cash"],
    ["bank", "draw", f.bizBank, f.perBank, "m36-bank"],
    ["wallet", "contribution", f.bizWallet, f.perWallet, "m36-wallet"],
    ["savings", "contribution", f.bizSavings, f.perSavings, "m36-savings"],
  ]) {
    const g1 = (await f.h.one(OWNER, "select public.post_owner_transfer($1,$2,$3,$4,$5,$6,'2026-12-07',$7) id", [kind, kind === "draw" ? f.bizWs : f.perWs, kind === "draw" ? bAcc : pAcc, kind === "draw" ? f.perWs : f.bizWs, kind === "draw" ? pAcc : bAcc, R(100), key])).id;
    const g2 = (await f.h.one(OWNER, "select public.post_owner_transfer($1,$2,$3,$4,$5,$6,'2026-12-07',$7) id", [kind, kind === "draw" ? f.bizWs : f.perWs, kind === "draw" ? bAcc : pAcc, kind === "draw" ? f.perWs : f.bizWs, kind === "draw" ? pAcc : bAcc, R(100), key])).id;
    ok(g1 === g2, `M36 ${label} owner ${kind} succeeds and replays idempotently`);
  }
  const ownerNet = Number((await db.query("select coalesce(sum(e.amount_paise),0)::bigint net from public.transactions t join public.entries e on e.transaction_id=t.id where t.workspace_id in ($1,$2) and t.type like 'owner_%'", [f.bizWs, f.perWs])).rows[0].net);
  ok(ownerNet === 0, "M36e consolidated owner-transfer net is exactly 0");
  await f.h.reconcileZero(f.perWs, "after M36");

  // M37: FI-87 invalid owner transfers (atomic)
  const s37 = await f.h.snap([f.perWs, f.bizWs]);
  for (const [label, bAcc, pAcc, re] of [
    ["FI receivable", f.bizBank, f.fiRecvAcc, OT_RE],
    ["FI payable loan", f.bizBank, f.fiPayAcc, OT_RE],
    ["unlinked receivable", f.bizBank, f.perUnlinkedRecv, OT_RE],
    ["personal credit card", f.bizBank, f.perCard, OT_RE],
    ["business credit card", f.bizCard, f.perBank, OT_RE],
    ["standalone loan", f.bizBank, f.perOrdLoan, OT_RE],
    ["managed debt", f.bizBank, f.pureDebtAcc, OT_RE],
    ["debt-linked FI", f.bizBank, f.legacyLoanAcc, OT_RE],
    ["archived account", f.bizBank, f.perArchived, /active accounts in their stated workspaces/i],
    ["wrong workspace", f.bizBank, f.otherCash, /active accounts in their stated workspaces/i],
  ]) {
    await f.h.deny(OWNER, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-08',$6)", [f.bizWs, bAcc, f.perWs, pAcc, R(100), `m37-d-${label}`], re, `M37 draw denied: ${label}`);
    await f.h.deny(OWNER, "select public.post_owner_transfer('contribution',$1,$2,$3,$4,$5,'2026-12-08',$6)", [f.perWs, pAcc, f.bizWs, bAcc, R(100), `m37-c-${label}`], re, `M37 contribution denied: ${label}`);
  }
  await f.h.deny(ADMIN, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-08','m37-adm')", [f.bizWs, f.bizBank, f.perWs, f.perBank, R(100)], /owner of both workspaces/i, "M37 non-owner admin denied");
  await f.h.deny(OUTSIDER, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-08','m37-out')", [f.bizWs, f.bizBank, f.perWs, f.perBank, R(100)], /owner of both workspaces/i, "M37 outsider denied");
  ok(JSON.stringify(await f.h.snap([f.perWs, f.bizWs])) === JSON.stringify(s37), "M37 atomicity: zero partial mutation across all rejected FI-87 calls");

  // M38-M41
  const expTx = (await f.h.one(OWNER, "select public.post_transaction($1,'expense',$2,$3,$4,'2026-12-08','Groceries','m38-exp') id", [f.perWs, f.perBank, f.expCat, R(500)])).id;
  await f.h.one(OWNER, "select public.post_transaction($1,'refund',$2,$3,$4,'2026-12-08','Partial refund','m38-ref',$5) id", [f.perWs, f.perBank, f.expCat, R(200), expTx]);
  await f.h.one(OWNER, "select public.post_transaction($1,'income',$2,$3,$4,'2026-12-08','Bonus','m38-inc') id", [f.perWs, f.perBank, f.incCat, R(1000)]);
  await f.h.one(OWNER, "select public.post_transfer($1,$2,$3,$4,'2026-12-08','Move','m38-xfer') id", [f.perWs, f.perBank, f.perSavings, R(300)]);
  ok(true, "M38 ordinary income, expense, refund, and transfer succeed unaffected");
  await f.h.reconcileZero(f.perWs, "after M38");
  ok(Number((await db.query("select count(*) c from public.fi_entry_authorizations")).rows[0].c) === 0, "M39 fi_entry_authorizations has 0 residual rows at rest");

  // M40: FI-88 non-owner RLS evidence (0 rows, no error)
  const memRows = (await f.h.as(MEMBER, "select * from public.financial_obligations where workspace_id=$1", [f.perWs])).rows;
  const viewRows = (await f.h.as(VIEWER, "select * from public.financial_obligations where workspace_id=$1", [f.perWs])).rows;
  const ownerRows = (await f.h.as(OWNER, "select * from public.financial_obligations where workspace_id=$1", [f.perWs])).rows;
  ok(memRows.length === 0 && viewRows.length === 0 && ownerRows.length === 3,
    "M40 FI-88 evidence: member/viewer get 0 rows (no error), owner gets 3 rows");

  // M41: Archived workspace rejects owner transfer
  await db.query("update public.workspaces set archived_at=now() where id=$1", [f.bizWs]);
  await f.h.deny(OWNER, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-09','m41-arch')", [f.bizWs, f.bizBank, f.perWs, f.perBank, R(100)], /archived and read-only/i, "M41 archived business workspace rejects owner transfer");
  await db.close();
}

// ---------- 3. Upgrades (1-18->19->20->21->22 & 1-19->20->21->22) + Fresh 1-22 + Historical recovery ----------
console.log("\n=== PART 3: Upgrades (1-18->19->20->21->22 & 1-19->20->21->22), Fresh 1-22 & Historical Recovery ===");
for (const [label, startMode] of [["1-18 -> 19 -> 20", "upto18"], ["1-19 -> 20", "upto19"]]) {
  const db = await boot(startMode);
  const f = await seedRichFixture(db, startMode);
  const badXfer = (await f.h.one(OWNER, "select public.post_transfer($1,$2,$3,$4,'2026-12-03','Historical wrong transfer','hx-1') id", [f.perWs, f.perCash, f.fiPayAcc, R(500)])).id;
  const badExp = (await f.h.one(OWNER, "select public.post_transaction($1,'expense',$2,$3,$4,'2026-12-03','Historical wrong expense','he-1') id", [f.perWs, f.fiRecvAcc, f.expCat, R(200)])).id;
  const badOtGroup = (await f.h.one(OWNER, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-03','hot-1') id", [f.bizWs, f.bizBank, f.perWs, f.fiRecvAcc, R(300)])).id;
  if (startMode === "upto18") await db.exec(fs.readFileSync(path.join(dir, M19), "utf8"));
  await db.exec(fs.readFileSync(path.join(dir, M20), "utf8"));
  const discBefore = (await f.h.as(OWNER, "select * from public.fi_reconcile_obligations($1)", [f.perWs])).rows;
  ok(discBefore.length === 2, `UPGRADE ${label}: historical discrepancies detected`, JSON.stringify(discBefore));
  await f.h.deny(OWNER, "select public.post_transfer($1,$2,$3,$4,'2026-12-04','x','post-bad')", [f.perWs, f.perCash, f.fiPayAcc, R(100)], /managed by Financial Intelligence/i, `UPGRADE ${label}: new FI-72 blocked`);
  await f.h.deny(OWNER, "select public.post_owner_transfer('draw',$1,$2,$3,$4,$5,'2026-12-04','post-ot')", [f.bizWs, f.bizBank, f.perWs, f.fiRecvAcc, R(100)], /cash, bank, wallet, or savings/i, `UPGRADE ${label}: new FI-87 blocked`);
  await f.h.one(OWNER, "select public.reverse_transaction($1,'recover xfer','rec-hx','2026-12-05') id", [badXfer]);
  await f.h.one(OWNER, "select public.reverse_transaction($1,'recover exp','rec-he','2026-12-05') id", [badExp]);
  await f.h.one(OWNER, "select public.reverse_owner_transfer($1,'recover ot','rec-hot','2026-12-05') id", [badOtGroup]);
  await f.h.reconcileZero(f.perWs, `UPGRADE ${label} after recovery`);
  await f.h.one(OWNER, "select public.fi_record_settlement($1,$2,$3,$4,0,0,'2026-12-06','post-rec-settle') id", [f.perWs, f.fiPayOb, f.perCash, R(1000)]);
  ok(await f.h.bal(f.fiPayAcc) === -R(6000), `UPGRADE ${label}: FI settlement succeeds after recovery`);
  await f.h.reconcileZero(f.perWs, `UPGRADE ${label} after settlement`);
  if (bounds.m21Idx === 20) {
    await db.exec(fs.readFileSync(path.join(dir, M21), "utf8"));
    const fn21 = (await db.query("select pg_get_functiondef(oid) d from pg_proc where proname='_post_owner_transfer_internal'")).rows[0].d;
    ok(fn21.includes("pg_advisory_xact_lock"), `UPGRADE ${label} -> 21: advisory lock installed`);
  }
  if (bounds.m22Idx === 21) {
    await db.exec(fs.readFileSync(path.join(dir, M22), "utf8"));
    const rev22 = (await db.query("select pg_get_functiondef(oid) d from pg_proc where proname='reverse_owner_transfer'")).rows[0].d;
    ok(rev22.indexOf("has_workspace_role") < rev22.indexOf("into v_existing"), `UPGRADE ${label} -> 22: authz precedes replay lookup`);
  }
  await db.close();
}

if (bounds.m22Idx === 21) {
  const db22 = await boot("fresh22");
  const trig = (await db22.query("select count(*)::int c from pg_trigger where tgname in ('entries_managed_debt_guard','entries_fi_counterparty_guard','financial_accounts_fi_archive_guard') and not tgisinternal")).rows[0].c;
  const rev22 = (await db22.query("select pg_get_functiondef(oid) d from pg_proc where proname='reverse_owner_transfer'")).rows[0].d;
  ok(trig === 3 && rev22.indexOf("has_workspace_role") < rev22.indexOf("into v_existing"), "FRESH 1-22 install: all 3 guards and FI-94 ordering active");
  await db22.close();
}

console.log(`\nRESULT pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
