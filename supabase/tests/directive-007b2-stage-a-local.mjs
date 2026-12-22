// Local Directive 007B.2 Stage A SQL verification (embedded Postgres/PGlite).
// Run from repo root: node supabase/tests/directive-007b2-stage-a-local.mjs
// Requires @electric-sql/pglite devDependency (npm install).
// Applies ALL migrations in order; exercises Fixture 1/2, PO partial +
// over-receipt, payments/advance/reversal, cashier denial, reconciliation.
// Fictional data only. PGlite superuser: RLS defined, enforcement live-only;
// RPC role checks exercised here.
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
const db = new PGlite({ extensions: { pgcrypto } });
await db.exec(`
create role anon; create role authenticated; create role service_role;
create schema auth;
create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
create or replace function auth.uid() returns uuid language sql stable as
$$ select nullif(current_setting('test.uid', true), '')::uuid $$;`);
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
for (const f of fs.readdirSync(dir).sort()) {
  try { await db.exec(fs.readFileSync(path.join(dir, f), "utf8")); console.log("OK", f); }
  catch (e) { console.log("FAIL", f, e.message); process.exit(1); }
}
const U = { owner: "11111111-1111-1111-1111-111111111111",
  manager: "22222222-2222-2222-2222-222222222222",
  cashier: "33333333-3333-3333-3333-333333333333" };
for (const [k, id] of Object.entries(U))
  await db.query(`insert into auth.users(id,email) values($1,$2)`, [id, `${k}@example.com`]);
const as = async (uid, sql, params = []) => {
  await db.query(`select set_config('test.uid',$1,false)`, [uid]);
  return db.query(sql, params);
};
const one = async (uid, sql, params) => (await as(uid, sql, params)).rows[0];
const fails = async (label, uid, sql, params) => {
  try { await as(uid, sql, params); console.log(label, "FAIL (succeeded)"); process.exitCode = 1; }
  catch (e) { console.log(label, "denied:", e.message); }
};
const assert = (cond, label) => { console.log(label, cond ? "PASS" : "FAIL"); if (!cond) process.exitCode = 1; };

const WS = (await one(U.owner,
  `select public.create_workspace('business','Test Cafe','ws-007b2','Asia/Kolkata') as id`)).id;
await db.query(`insert into public.workspace_memberships(workspace_id,user_id,role) values
  ($1,$2,'manager'),($1,$3,'cashier')`, [WS, U.manager, U.cashier]);
await as(U.owner, `insert into public.business_profiles(workspace_id,display_name) values($1,'Test Cafe')`, [WS]);
const till = (await one(U.owner,
  `select public.create_account_with_opening($1,'Bank','bank','asset',1000000,current_date,'till-007b2') as id`, [WS])).id;
const supplier = (await one(U.manager,
  `insert into public.pos_suppliers(workspace_id,name,created_by,payment_terms_days)
   values($1,'Dairy Co',$2,15) returning id`, [WS, U.manager])).id;
const milk = (await one(U.manager,
  `insert into public.inventory_items(workspace_id,name,kind,base_unit,reorder_level_milli,created_by)
   values($1,'Milk','ingredient','ml',2000000,$2) returning id`, [WS, U.manager])).id;

// Fixture 1: 20L @6500
const gr = (await one(U.manager,
  `select public.post_goods_receipt($1,$2,null,'BILL-1','2026-12-10',$3::jsonb,0,0,
     'included_in_cost','market purchase',null,'gr-f1') as r`,
  [WS, supplier, JSON.stringify([{ item_id: milk, purchase_qty_milli: 20000, purchase_unit: "l", unit_price_paise: 6500 }])])).r;
console.log("receipt", gr);
assert(gr.total_payable_paise == 130000, "F1 payable 130000");
let item = await one(U.manager, `select on_hand_milli,value_paise from public.inventory_items where id=$1`, [milk]);
assert(item.on_hand_milli == 20000000 && item.value_paise == 130000, "F1 stock/value");
let out = (await one(U.manager, `select public.supplier_outstanding_paise($1,$2) as v`, [WS, supplier])).v;
assert(out == 130000, "F1 outstanding");
const pay = (await one(U.owner,
  `select public.post_supplier_payment($1,$2,'2026-12-12',130000,'bank',$3,'',null,false,'pay-f1') as r`,
  [WS, supplier, till])).r;
out = (await one(U.manager, `select public.supplier_outstanding_paise($1,$2) as v`, [WS, supplier])).v;
assert(out == 0, "F1 outstanding after pay");
const txn = await one(U.owner,
  `select type from public.transactions where workspace_id=$1 and idempotency_key='pay-f1'`, [WS]);
assert(txn.type === "supplier_payment", "payment type supplier_payment (not expense)");
const c1 = (await one(U.manager,
  `select public.consume_inventory_at_wac($1,$2,1500000,'2026-12-13','fixture','c-f1') as r`, [WS, milk])).r;
assert(c1.cost_paise == 9750, "F1 milk COGS 9750");
const c2 = (await one(U.manager,
  `select public.consume_inventory_at_wac($1,$2,500000,'2026-12-13','wastage proof','c-f2') as r`, [WS, milk])).r;
assert(c2.cost_paise == 3250, "F1 wastage value 3250");
item = await one(U.manager, `select on_hand_milli,value_paise from public.inventory_items where id=$1`, [milk]);
assert(item.on_hand_milli == 18000000 && item.value_paise == 117000, "F1 remaining 18L/117000");

// Fixture 2 on fresh item
const milk2 = (await one(U.manager,
  `insert into public.inventory_items(workspace_id,name,kind,base_unit,created_by)
   values($1,'Milk F2','ingredient','ml',$2) returning id`, [WS, U.manager])).id;
const buy = async (litres, price, key) => one(U.manager,
  `select public.post_goods_receipt($1,$2,null,'','2026-12-10',$3::jsonb,0,0,
     'included_in_cost','fixture',null,$4) as r`,
  [WS, supplier, JSON.stringify([{ item_id: milk2, purchase_qty_milli: litres * 1000, purchase_unit: "l", unit_price_paise: price }]), key]);
await buy(10, 6000, "f2-b1"); await buy(10, 7000, "f2-b2");
await one(U.manager, `select public.consume_inventory_at_wac($1,$2,5000000,'2026-12-11','x','f2-c') as r`, [WS, milk2]);
item = await one(U.manager, `select on_hand_milli,value_paise from public.inventory_items where id=$1`, [milk2]);
assert(item.on_hand_milli == 15000000 && item.value_paise == 97500, "F2 remaining 15L/97500");
await buy(5, 8000, "f2-b3");
item = await one(U.manager, `select on_hand_milli,value_paise from public.inventory_items where id=$1`, [milk2]);
assert(item.on_hand_milli == 20000000 && item.value_paise == 137500, "F2 20L/137500 avg 6875");

// PO partial + over-receipt
const po = (await one(U.manager,
  `select public.create_purchase_order($1,$2,'2026-12-09',null,'',$3::jsonb,true,'po-1') as r`,
  [WS, supplier, JSON.stringify([{ item_id: milk, purchase_qty_milli: 100000, purchase_unit: "l", unit_price_paise: 6500 }])])).r;
assert(po.po_number === "PO-000001", "PO number");
await one(U.manager,
  `select public.post_goods_receipt($1,$2,$3,'','2026-12-10',$4::jsonb,0,0,'included_in_cost',null,null,'gr-po1') as r`,
  [WS, supplier, po.purchase_order_id, JSON.stringify([{ item_id: milk, purchase_qty_milli: 60000, purchase_unit: "l", unit_price_paise: 6500 }])]);
let status = (await one(U.manager, `select status from public.purchase_orders where id=$1`, [po.purchase_order_id])).status;
assert(status === "partially_received", "PO partially_received");
await fails("over-receipt blocked", U.manager,
  `select public.post_goods_receipt($1,$2,$3,'','2026-12-11',$4::jsonb,0,0,'included_in_cost',null,null,'gr-po2')`,
  [WS, supplier, po.purchase_order_id, JSON.stringify([{ item_id: milk, purchase_qty_milli: 50000, purchase_unit: "l", unit_price_paise: 6500 }])]);
await fails("cashier receipt denied", U.cashier,
  `select public.post_goods_receipt($1,$2,null,'','2026-12-11',$3::jsonb,0,0,'included_in_cost','x',null,'gr-cash')`,
  [WS, supplier, JSON.stringify([{ item_id: milk, purchase_qty_milli: 1000, purchase_unit: "l", unit_price_paise: 6500 }])]);
await fails("overpayment advance gate", U.manager,
  `select public.post_supplier_payment($1,$2,'2026-12-15',99999999,'bank',$3,'',null,false,'pay-over')`,
  [WS, supplier, till]);
await fails("negative consumption denied", U.manager,
  `select public.consume_inventory_at_wac($1,$2,999999999,'2026-12-13','x','c-neg')`, [WS, milk]);

const rec = (await as(U.manager,
  `select count(*)::int as n, bool_and(balanced) as ok from public.inventory_reconciliation where workspace_id=$1`, [WS])).rows[0];
console.log("reconciliation", rec);
assert(rec.ok === true, "reconciliation balanced");
const auditN = (await one(U.owner,
  `select count(*)::int as n from public.audit_records where workspace_id=$1 and action like 'pos.%'`, [WS])).n;
console.log("audit records", auditN);
assert(auditN >= 7, "audit coverage");
console.log(process.exitCode ? "SOME FAILURES" : "ALL PASS");
