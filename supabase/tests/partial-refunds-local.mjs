// Local Directive 006 SQL verification (no Supabase needed).
// Requires @electric-sql/pglite devDependency (npm install).
// Run from repo root: node supabase/tests/partial-refunds-local.mjs
// Requires @electric-sql/pglite devDependency (npm install).
// Applies ALL migrations in order to embedded Postgres with an auth stub,
// then exercises Tests A/B/D/E, cashier/outsider denial, RLS, immutability,
// no-restock default and the full-refund wrapper. Fictional data only.
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
const db = new PGlite({ extensions: { pgcrypto } });
const stub = `
create role anon; create role authenticated; create role service_role;
create schema auth;
create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
create or replace function auth.uid() returns uuid language sql stable as
$$ select nullif(current_setting('test.uid', true), '')::uuid $$;
`;
await db.exec(stub);
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
for (const f of fs.readdirSync(dir).sort()) {
  try { await db.exec(fs.readFileSync(path.join(dir, f), "utf8")); console.log("OK", f); }
  catch (e) { console.log("FAIL", f, e.message); process.exit(1); }
}
// ---- fixture: owner/manager/cashier/outsider, business workspace
const U = {
  owner: "11111111-1111-1111-1111-111111111111",
  manager: "22222222-2222-2222-2222-222222222222",
  cashier: "33333333-3333-3333-3333-333333333333",
  outsider: "44444444-4444-4444-4444-444444444444",
};
for (const [k, id] of Object.entries(U))
  await db.query(`insert into auth.users(id,email) values($1,$2)`, [id, `${k}@example.com`]);
const as = async (uid, sql, params=[]) => {
  await db.query(`select set_config('test.uid',$1,false)`, [uid]);
  return db.query(sql, params);
};
const one = async (uid, sql, params) => (await as(uid, sql, params)).rows[0];
const WS = (await one(U.owner,
  `select public.create_workspace('business','Test Cafe','ws-key-1','Asia/Kolkata') as id`)).id;
console.log("workspace", WS);
await db.query(`insert into public.workspace_memberships(workspace_id,user_id,role) values
  ($1,$2,'manager'),($1,$3,'cashier')`, [WS, U.manager, U.cashier]);
await as(U.owner, `insert into public.business_profiles(workspace_id,display_name) values($1,'Test Cafe')`, [WS]);
const till = (await one(U.owner,
  `select public.create_account_with_opening($1,'Till','cash','asset',0,current_date,'till-open') as id`, [WS])).id;
const prod = (await one(U.owner,
  `insert into public.pos_products(workspace_id,name,price_paise,tax_rate_basis_points,stock_quantity)
   values($1,'Widget',10000,500,10) returning id`, [WS])).id;
const sale = (await one(U.owner,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',100000,$3,'ck-a') as r`,
  [WS, JSON.stringify([{product_id: prod, quantity: 4}]), till])).r;
console.log("sale", sale);
const item = (await one(U.owner,
  `select id from public.pos_order_items where order_id=$1`, [sale.order_id])).id;
const refund = async (uid, qty, key, extra={}) => one(uid,
  `select public.pos_refund_partial($1,$2::jsonb,'return',$3,null,$4) as r`,
  [sale.order_id, JSON.stringify([{order_item_id:item,quantity:qty,...extra}]), till, key]);
// Test A
let r = await refund(U.manager, 1, "ra1"); console.log("A1", r.r);
console.assert(r.r.total_paise == 10500 && r.r.credit_note_number === "CN-000001", "A1");
r = await refund(U.manager, 2, "ra2"); console.log("A2", r.r);
console.assert(r.r.total_paise == 21000 && r.r.remaining_after_paise == 10500, "A2");
// D replay
const stockBefore = (await one(U.owner,`select stock_quantity from public.pos_products where id=$1`,[prod])).stock_quantity;
r = await refund(U.manager, 2, "ra2"); console.log("D replay", r.r);
console.assert(r.r.idempotent_replay === true, "D");
// E mismatch
try { await refund(U.manager, 1, "ra2"); console.log("E FAIL no throw"); }
catch(e){ console.log("E rejected:", e.message); }
// cashier denied
try { await refund(U.cashier, 1, "rc1"); console.log("cashier FAIL"); }
catch(e){ console.log("cashier denied:", e.message); }
// outsider denied (cross-workspace)
try { await refund(U.outsider, 1, "ro1"); console.log("outsider FAIL"); }
catch(e){ console.log("outsider denied:", e.message); }
// final + restock resellable
r = await refund(U.owner, 1, "ra3", {restock_quantity:1, condition:"resellable"});
console.log("A3", r.r);
console.assert(r.r.total_paise == 10500 && r.r.remaining_after_paise == 0 && r.r.order_status==="refunded", "A3");
try { await refund(U.owner, 1, "ra4"); console.log("over FAIL"); }
catch(e){ console.log("over-refund rejected:", e.message); }
const stock = (await one(U.owner,`select stock_quantity from public.pos_products where id=$1`,[prod])).stock_quantity;
console.log("stock (10-4+1 restock=7):", stock);
const bal = await one(U.owner,`select coalesce(sum(amount_paise),0)::bigint b from public.entries where account_id=$1`,[till]);
console.log("till balance (0):", bal.b);
const counts = await one(U.owner,`select
 (select count(*) from public.pos_refunds) refunds,
 (select count(*) from public.pos_refund_items) items,
 (select count(*) from public.credit_notes) credit_notes,
 (select count(*) from public.transactions where type='sale_refund') refund_txns,
 (select count(*) from public.audit_records where action='pos.refund_partial') audits,
 (select status from public.pos_orders where id=$1) order_status,
 (select status from public.pos_invoices where order_id=$1) invoice_status,
 (select refunded_paise from public.pos_orders where id=$1) refunded`, [sale.order_id]);
console.log("counts", counts);
// immutability
try { await db.query(`update public.pos_refunds set reason='x' where true`); console.log("immutable FAIL"); }
catch(e){ console.log("immutable:", e.message); }
// Test B via checkout discount: 4 x 12500, discount 5000, tax 5%
const prod2 = (await one(U.owner,
  `insert into public.pos_products(workspace_id,name,price_paise,tax_rate_basis_points,stock_quantity)
   values($1,'Meal',12500,500,10) returning id`, [WS])).id;
const saleB = (await one(U.owner,
  `select public.pos_checkout($1,$2::jsonb,5000,'takeaway','upi',null,$3,'ck-b') as r`,
  [WS, JSON.stringify([{product_id: prod2, quantity: 4}]), till])).r;
console.log("saleB total 47250:", saleB);
const itemB = (await one(U.owner,`select id from public.pos_order_items where order_id=$1`,[saleB.order_id])).id;
const rb1 = (await one(U.manager,`select public.pos_refund_partial($1,$2::jsonb,'r',$3,null,'rb1') as r`,
  [saleB.order_id, JSON.stringify([{order_item_id:itemB,quantity:1}]), till])).r;
const rb2 = (await one(U.manager,`select public.pos_refund_partial($1,$2::jsonb,'r',$3,null,'rb2') as r`,
  [saleB.order_id, JSON.stringify([{order_item_id:itemB,quantity:3}]), till])).r;
console.log("B refunds", rb1.total_paise, rb2.total_paise, "sum", Number(rb1.total_paise)+Number(rb2.total_paise));
// full wrapper, no restock default
const saleC = (await one(U.owner,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',100000,$3,'ck-c') as r`,
  [WS, JSON.stringify([{product_id: prod, quantity: 2}]), till])).r;
const stockC0 = (await one(U.owner,`select stock_quantity from public.pos_products where id=$1`,[prod])).stock_quantity;
const rc = (await one(U.manager,`select public.pos_refund_order($1,'full',$2,'rc-full') as r`,[saleC.order_id,till])).r;
const stockC1 = (await one(U.owner,`select stock_quantity from public.pos_products where id=$1`,[prod])).stock_quantity;
console.log("wrapper", rc, "stock before/after (no restock):", stockC0, stockC1);
// RLS: cashier cannot select refunds (simulate role)
await db.query(`select set_config('test.uid',$1,false)`,[U.cashier]);
await db.exec(`set role authenticated`);
try {
  const rows = await db.query(`select count(*)::int c from public.pos_refunds`);
  console.log("cashier RLS refund rows visible:", rows.rows[0].c);
  const rows2 = await db.query(`select count(*)::int c from public.credit_notes`);
  console.log("cashier RLS credit note rows visible:", rows2.rows[0].c);
} finally { await db.exec(`reset role`); }
await db.query(`select set_config('test.uid',$1,false)`,[U.manager]);
await db.exec(`set role authenticated`);
try {
  const rows = await db.query(`select count(*)::int c from public.pos_refunds`);
  console.log("manager RLS refund rows visible:", rows.rows[0].c);
} finally { await db.exec(`reset role`); }
console.log("DONE");
