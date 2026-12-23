// Directive 014C.1 ORB-107 compatibility matrix, embedded Postgres.
//   A old client + old DB (migrations 1-16)
//   B old client + new DB (migrations 1-17)
//   C new client + old DB (RPCs missing -> documented loader fallbacks)
//   D new client + new DB
// "Old client" = v1.0.0 direct table selects (select * / minimum fields);
// "new client" = RPC loaders with missing-function fallbacks. Fictional
// data only; RLS exercised as the real `authenticated` role.
// Run: node supabase/tests/directive-014c1-compat-local.mjs
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";


const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const migrations = fs.readdirSync(dir).sort();
let passed = 0, failed = 0;
const matrix = [];
const assert = (cell, c, label) => {
  console.log(`[${cell}] ${label}`, c ? "PASS" : "FAIL");
  matrix.push({ cell, label, result: c ? "actual = expected" : "MISMATCH" });
  c ? passed++ : failed++;
};

async function makeDb(migrationCount) {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`create role anon; create role authenticated; create role service_role;
  create schema auth;
  create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
  create or replace function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('test.uid', true), '')::uuid $$;`);
  for (const f of migrations.slice(0, migrationCount)) {
    await db.exec(fs.readFileSync(path.join(dir, f), "utf8"));
  }
  const U = {
    owner: "11111111-1111-1111-1111-111111111111",
    manager: "33333333-3333-3333-3333-333333333333",
    cashier: "44444444-4444-4444-4444-444444444444",
    other: "55555555-5555-5555-5555-555555555555",
  };
  for (const [k, id] of Object.entries(U))
    await db.query(`insert into auth.users(id, email) values($1, $2)`, [id, `${k}@example.com`]);
  const as = async (uid, sql, p = []) => {
    await db.query(`select set_config('test.uid', $1, false)`, [uid]);
    await db.exec(`set role authenticated`);
    try { return await db.query(sql, p); }
    finally { await db.exec(`reset role`); }
  };
  const su = async (sql, p = []) => {
    await db.query(`select set_config('test.uid', '', false)`);
    return (await db.query(sql, p)).rows;
  };
  const WS = (await as(U.owner,
    `select public.create_workspace('business', 'Compat Cafe', 'ws-compat', 'Asia/Kolkata') as id`))
    .rows[0].id;
  await su(`insert into public.workspace_memberships(workspace_id, user_id, role) values
    ($1,$2,'manager'),($1,$3,'cashier'),($1,$4,'cashier')`,
    [WS, U.manager, U.cashier, U.other]);
  await su(`insert into public.business_profiles(workspace_id, display_name) values($1,'Compat Cafe')`, [WS]);
  const till = (await su(`insert into public.financial_accounts(workspace_id, name, account_type, kind)
    values($1,'Till','cash','asset') returning id`, [WS]))[0].id;
  await su(`insert into public.financial_accounts(workspace_id, name, account_type, kind)
    values($1,'Card','credit_card','liability')`, [WS]);
  const product = (await su(`insert into public.pos_products(
      workspace_id, name, price_paise, tax_rate_basis_points, stock_quantity)
    values($1,'Coffee',5000,0,7) returning id`, [WS]))[0].id;
  const customer = (await su(`insert into public.pos_customers(
      workspace_id, name, phone, email, notes)
    values($1,'Asha Rao','9876543210','asha@example.com','private') returning id`, [WS]))[0].id;
  return { db, U, WS, till, product, customer, as, su };
}
const count = async (ctx, uid, sql, p) =>
  Number((await ctx.as(uid, sql, p)).rows[0].n);
const failsWith = async (ctx, uid, sql, p) => {
  try { await ctx.as(uid, sql, p); return ""; }
  catch (e) { return String(e.message); }
};

// ---------- old DB (1-16): cells A and C ----------
{
  const ctx = await makeDb(16);
  const { U, WS, till, product } = ctx;
  // A: old client direct selects — baseline exposure, checkout works.
  const products = (await ctx.as(U.cashier,
    `select * from public.pos_products where workspace_id=$1`, [WS])).rows;
  assert("A old+old", products.length === 1 && products[0].stock_quantity === 7,
    "cashier catalogue incl. exact stock_quantity (baseline exposure)");
  assert("A old+old",
    await count(ctx, U.cashier, `select count(*) n from public.pos_customers where workspace_id=$1`, [WS]) === 1,
    "cashier customer list full (baseline exposure)");
  assert("A old+old",
    await count(ctx, U.cashier, `select count(*) n from public.financial_accounts where workspace_id=$1`, [WS]) === 2,
    "cashier accounts incl. liability (baseline)");
  const sale = (await ctx.as(U.cashier,
    `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',5000,$3,'compat-a') as r`,
    [WS, JSON.stringify([{ product_id: product, quantity: 1 }]), till])).rows[0].r;
  assert("A old+old", !!sale.order_id, "cashier checkout works");
  assert("A old+old",
    await count(ctx, U.other, `select count(*) n from public.pos_orders where workspace_id=$1`, [WS]) === 1,
    "other cashier sees the order (baseline ORB-085)");

  // C: new client RPCs are missing -> documented fallbacks engage.
  for (const [label, sql, p] of [
    ["pos_catalogue", `select * from public.pos_catalogue($1)`, [WS]],
    ["pos_orders_for_caller", `select * from public.pos_orders_for_caller($1)`, [WS]],
    ["pos_current_business_date", `select public.pos_current_business_date($1)`, [WS]],
    ["pos_customer_lookup", `select * from public.pos_customer_lookup($1,'Asha',10)`, [WS]],
    ["pos_settlement_accounts", `select * from public.pos_settlement_accounts($1)`, [WS]],
  ]) {
    const msg = await failsWith(ctx, U.cashier, sql, p);
    assert("C new+old", /does not exist|not find/i.test(msg),
      `${label} missing on old DB (loader fallback triggers)`);
  }
  // Fallback queries the new loader actually runs (no stock_quantity).
  const fbProducts = (await ctx.as(U.cashier,
    `select id,workspace_id,category_id,name,price_paise,tax_rate_basis_points,
            is_available,archived_at,pricing_mode
       from public.pos_products where workspace_id=$1 and archived_at is null`, [WS])).rows;
  assert("C new+old", fbProducts.length === 1 && !("stock_quantity" in fbProducts[0]),
    "fallback catalogue query returns selling fields, never requests stock");
  const fbAccounts = (await ctx.as(U.cashier,
    `select id,workspace_id,name,account_type,kind,archived_at
       from public.financial_accounts
      where workspace_id=$1 and kind='asset' and archived_at is null`, [WS])).rows;
  assert("C new+old", fbAccounts.length === 1 && fbAccounts[0].id === till,
    "fallback settlement query returns asset account only");
  const saleC = (await ctx.as(U.cashier,
    `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',5000,$3,'compat-c') as r`,
    [WS, JSON.stringify([{ product_id: product, quantity: 1 }]), till])).rows[0].r;
  assert("C new+old", !!saleC.order_id,
    "checkout works on old DB (enforcement absent, UI scoping only)");
  await ctx.db.close();
}

// ---------- new DB (1-17): cells B and D ----------
{
  const ctx = await makeDb(17);
  const { U, WS, till, product, customer } = ctx;
  // B: old client direct selects return scoped/empty, never crash.
  assert("B old+new",
    await count(ctx, U.cashier, `select count(*) n from public.pos_products where workspace_id=$1`, [WS]) === 0,
    "cashier direct catalogue empty (minimum-version client required)");
  assert("B old+new",
    await count(ctx, U.cashier, `select count(*) n from public.pos_customers where workspace_id=$1`, [WS]) === 0,
    "cashier direct customer list empty");
  assert("B old+new",
    await count(ctx, U.cashier, `select count(*) n from public.pos_orders where workspace_id=$1`, [WS]) === 0,
    "cashier direct order history empty");
  const oldAccounts = (await ctx.as(U.cashier,
    `select * from public.financial_accounts where workspace_id=$1`, [WS])).rows;
  assert("B old+new", oldAccounts.length === 1 && oldAccounts[0].id === till
      && !("balance_paise" in oldAccounts[0]),
    "settlement names readable: old-client picker populated, no balance");
  // Cached-catalogue old tab can still complete checkout (ORB-107 fix).
  const saleB = (await ctx.as(U.cashier,
    `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',5000,$3,'compat-b') as r`,
    [WS, JSON.stringify([{ product_id: product, quantity: 1 }]), oldAccounts[0].id])).rows[0].r;
  assert("B old+new", !!saleB.order_id,
    "checkout RPC works with cached catalogue + settlement names");
  assert("B old+new",
    await count(ctx, U.manager, `select count(*) n from public.pos_products where workspace_id=$1`, [WS]) === 1,
    "manager old-client catalogue preserved");
  assert("B old+new",
    await count(ctx, U.manager, `select count(*) n from public.pos_orders where workspace_id=$1`, [WS]) === 1,
    "manager old-client order history preserved");

  // D: new client RPC loaders.
  const catalogue = (await ctx.as(U.cashier,
    `select * from public.pos_catalogue($1)`, [WS])).rows;
  assert("D new+new", catalogue.length === 1
      && catalogue[0].stock_status === "in_stock"
      && !("stock_quantity" in catalogue[0]),
    "catalogue RPC: selling fields + status, no quantity");
  const bizDate = (await ctx.as(U.cashier,
    `select public.pos_current_business_date($1)::text as d`, [WS])).rows[0].d;
  assert("D new+new", /^\d{4}-\d{2}-\d{2}$/.test(bizDate),
    `server business date resolves (${bizDate})`);
  await ctx.as(U.manager, `select public.pos_attach_customer($1,$2)`, [saleB.order_id, customer]);
  const orders = (await ctx.as(U.cashier,
    `select * from public.pos_orders_for_caller($1)`, [WS])).rows;
  assert("D new+new", orders.length === 1
      && orders[0].customer_snapshot.email === ""
      && orders[0].customer_snapshot.phone.startsWith("••••••"),
    "orders RPC: own order, sanitized snapshot");
  assert("D new+new",
    (await ctx.as(U.other, `select * from public.pos_orders_for_caller($1)`, [WS])).rows.length === 0,
    "other cashier orders RPC empty");
  const lookup = (await ctx.as(U.cashier,
    `select * from public.pos_customer_lookup($1,'Asha',10)`, [WS])).rows;
  assert("D new+new", lookup.length === 1 && lookup[0].masked_phone === "••••••10"
      && !("email" in lookup[0]),
    "customer lookup bounded + masked");
  const settle = (await ctx.as(U.cashier,
    `select * from public.pos_settlement_accounts($1)`, [WS])).rows;
  assert("D new+new", settle.length === 1 && settle[0].account_id === till,
    "settlement RPC asset only");
  const replay = (await ctx.as(U.cashier,
    `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',5000,$3,'compat-b') as r`,
    [WS, JSON.stringify([{ product_id: product, quantity: 1 }]), till])).rows[0].r;
  assert("D new+new", replay.idempotent_replay === true,
    "valid replay returns original result");
  const denied = await failsWith(ctx, U.other,
    `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',5000,$3,'compat-b')`,
    [WS, JSON.stringify([{ product_id: product, quantity: 1 }]), till]);
  assert("D new+new", denied.includes("could not be completed"),
    "other-cashier replay denied generically");
  await ctx.db.close();
}

console.log("\nORB-107 matrix (actual vs expected):");
for (const row of matrix) console.log(`  ${row.cell}: ${row.label} — ${row.result}`);
console.log(`\n014C.1 compat: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
