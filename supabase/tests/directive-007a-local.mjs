// Local Directive 007A SQL verification (embedded Postgres via PGlite).
// Run from repo root: node supabase/tests/directive-007a-local.mjs
// Requires @electric-sql/pglite devDependency (npm install).
// Applies ALL migrations in order, then exercises customers (RLS, attach,
// anonymize), credit-note reversal modes, duplicate prevention, cashier
// denial, and refund-after-reversal. Fictional data only.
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
  cashier: "33333333-3333-3333-3333-333333333333",
  outsider: "44444444-4444-4444-4444-444444444444" };
for (const [k, id] of Object.entries(U))
  await db.query(`insert into auth.users(id,email) values($1,$2)`, [id, `${k}@example.com`]);
const as = async (uid, sql, params = []) => {
  await db.query(`select set_config('test.uid',$1,false)`, [uid]);
  return db.query(sql, params);
};
const one = async (uid, sql, params) => (await as(uid, sql, params)).rows[0];
const WS = (await one(U.owner,
  `select public.create_workspace('business','Test Cafe','ws-key-1','Asia/Kolkata') as id`)).id;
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
  [WS, JSON.stringify([{ product_id: prod, quantity: 2 }]), till])).r;
console.log("sale", sale);
const item = (await one(U.owner,
  `select id from public.pos_order_items where order_id=$1`, [sale.order_id])).id;

// customers: cashier creates; manager attaches to the owner-created sale
// (Directive 014C: a cashier may attach only to their own current-day
// orders — covered in directive-014c-local.mjs); outsider cannot attach/delete
const cust = (await one(U.cashier,
  `insert into public.pos_customers(workspace_id,name,phone) values($1,'Asha','+91 99999 11111') returning id`,
  [WS])).id;
console.log("customer", cust);
console.log("attach", (await one(U.manager,
  `select public.pos_attach_customer($1,$2) as r`, [sale.order_id, cust])).r);
try { await as(U.outsider, `select public.pos_attach_customer($1,$2)`, [sale.order_id, cust]);
  console.log("outsider attach FAIL"); } catch (e) { console.log("outsider attach denied:", e.message); }
try { await as(U.cashier, `select public.pos_delete_customer($1)`, [cust]);
  console.log("cashier delete FAIL"); } catch (e) { console.log("cashier delete denied:", e.message); }

// refund 1 with restock, then payout_never_made reversal with stock removal
const refund = async (key) => (await one(U.manager,
  `select public.pos_refund_partial($1,$2::jsonb,'return',$3,null,$4) as r`,
  [sale.order_id, JSON.stringify([{ order_item_id: item, quantity: 1,
    restock_quantity: 1, condition: "resellable" }]), till, key])).r;
let r = await refund("r1"); console.log("refund", r);
console.assert(r.total_paise == 10500, "refund total");
const bal = async () => (await one(U.owner,
  `select coalesce(sum(amount_paise),0) as b from public.entries where account_id=$1`, [till])).b;
const stock = async () => (await one(U.owner,
  `select stock_quantity as s from public.pos_products where id=$1`, [prod])).s;
console.log("balance/stock after refund", await bal(), await stock()); // 10500 / 9
try { await as(U.cashier,
  `select public.pos_reverse_credit_note($1,'payout_never_made','err',null,null,true,'rev-c')`,
  [r.refund_id]); console.log("cashier reversal FAIL"); }
catch (e) { console.log("cashier reversal denied:", e.message); }
let v = (await one(U.manager,
  `select public.pos_reverse_credit_note($1,'payout_never_made','cash never left',null,null,true,'rev1') as r`,
  [r.refund_id])).r;
console.log("reversal", v);
console.assert(v.ledger_amount_paise == 10500 && v.stock_removed_quantity == 1, "reversal amounts");
console.log("balance/stock after reversal", await bal(), await stock()); // 21000 / 8
v = (await one(U.manager,
  `select public.pos_reverse_credit_note($1,'payout_never_made','cash never left',null,null,true,'rev1') as r`,
  [r.refund_id])).r;
console.log("replay", v); console.assert(v.idempotent_replay === true, "replay");
try { await as(U.manager,
  `select public.pos_reverse_credit_note($1,'document_only','again',null,null,false,'rev2')`,
  [r.refund_id]); console.log("double reversal FAIL"); }
catch (e) { console.log("double reversal denied:", e.message); }
// refund again after reversal (full remaining 2 units = 21000)
r = (await one(U.manager,
  `select public.pos_refund_partial($1,$2::jsonb,'return again',$3,null,'r2') as r`,
  [sale.order_id, JSON.stringify([{ order_item_id: item, quantity: 2 }]), till])).r;
console.log("refund after reversal", r);
console.assert(r.total_paise == 21000 && r.remaining_after_paise == 0, "refund after reversal");
// document_only reversal: no ledger movement
const balBefore = await bal();
v = (await one(U.owner,
  `select public.pos_reverse_credit_note($1,'document_only','reissue',null,null,false,'rev3') as r`,
  [r.refund_id])).r;
console.log("document_only", v, "balance unchanged:", (await bal()) === balBefore);
// anonymize customer with history
console.log("delete customer", (await one(U.owner,
  `select public.pos_delete_customer($1) as r`, [cust])).r);
const snap = (await one(U.owner,
  `select customer_snapshot from public.pos_orders where id=$1`, [sale.order_id])).customer_snapshot;
console.log("snapshot preserved", snap);
console.log("ALL 007A LOCAL CHECKS DONE");
