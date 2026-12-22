// Local Directive 007B.1 SQL verification (embedded Postgres via PGlite).
// Run from repo root: node supabase/tests/directive-007b-local.mjs
// Requires @electric-sql/pglite devDependency (npm install).
// Applies ALL migrations in order, then exercises tax-inclusive checkout +
// partial refunds, suppliers (cashier denial), staff invitation lifecycle.
// Fictional data only. RLS is defined but PGlite runs as superuser, so
// policy enforcement is verified live, not here; RPC role checks run here.
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import crypto from "crypto";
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
  admin: "55555555-5555-5555-5555-555555555555",
  manager: "22222222-2222-2222-2222-222222222222",
  cashier: "33333333-3333-3333-3333-333333333333",
  invitee: "66666666-6666-6666-6666-666666666666",
  outsider: "44444444-4444-4444-4444-444444444444" };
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
const WS = (await one(U.owner,
  `select public.create_workspace('business','Test Cafe','ws-key-1','Asia/Kolkata') as id`)).id;
await db.query(`insert into public.workspace_memberships(workspace_id,user_id,role) values
  ($1,$2,'admin'),($1,$3,'manager'),($1,$4,'cashier')`, [WS, U.admin, U.manager, U.cashier]);
await as(U.owner, `insert into public.business_profiles(workspace_id,display_name) values($1,'Test Cafe')`, [WS]);
const till = (await one(U.owner,
  `select public.create_account_with_opening($1,'Till','cash','asset',0,current_date,'till-open') as id`, [WS])).id;

// Tax-inclusive: Rs105 incl 5% x3, partial refunds 1+1+1 = 31500, tax 500 each
const inc = (await one(U.owner,
  `insert into public.pos_products(workspace_id,name,price_paise,tax_rate_basis_points,stock_quantity,pricing_mode)
   values($1,'Inclusive Widget',10500,500,10,'tax_inclusive') returning id`, [WS])).id;
const sale = (await one(U.owner,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',100000,$3,'ck-inc') as r`,
  [WS, JSON.stringify([{ product_id: inc, quantity: 3 }]), till])).r;
console.log("inclusive sale", sale);
console.assert(sale.total_paise == 31500, "inclusive total 31500");
const ord = await one(U.owner,
  `select subtotal_paise, taxable_paise, tax_paise, total_paise from public.pos_orders where id=$1`,
  [sale.order_id]);
console.log("order", ord);
console.assert(ord.taxable_paise == 30000 && ord.tax_paise == 1500, "taxable/tax");
const item = (await one(U.owner,
  `select id, pricing_mode, taxable_paise from public.pos_order_items where order_id=$1`,
  [sale.order_id]));
console.log("item snapshot", item);
for (let i = 0; i < 3; i++) {
  const r = (await one(U.manager,
    `select public.pos_refund_partial($1,$2::jsonb,'return',$3,null,$4) as r`,
    [sale.order_id, JSON.stringify([{ order_item_id: item.id, quantity: 1,
      restock_quantity: 0, condition: "not_returned" }]), till, `ref-inc-${i}`])).r;
  console.log("partial refund", i, r.total_paise, r.tax_paise);
  console.assert(r.total_paise == 10500 && r.tax_paise == 500, "refund 10500/500");
}
// Mixed cart: inclusive 10500 + exclusive 10000@12% with discount
const exc = (await one(U.owner,
  `insert into public.pos_products(workspace_id,name,price_paise,tax_rate_basis_points,stock_quantity,pricing_mode)
   values($1,'Exclusive Widget',10000,1200,10,'tax_exclusive') returning id`, [WS])).id;
const mixed = (await one(U.owner,
  `select public.pos_checkout($1,$2::jsonb,1000,'takeaway','cash',100000,$3,'ck-mix') as r`,
  [WS, JSON.stringify([{ product_id: inc, quantity: 1 }, { product_id: exc, quantity: 1 }]), till])).r;
console.log("mixed sale", mixed);
const mord = await one(U.owner,
  `select taxable_paise, tax_paise, total_paise from public.pos_orders where id=$1`, [mixed.order_id]);
console.assert(mord.total_paise == mord.taxable_paise + mord.tax_paise, "mixed identity");

// Suppliers: manager creates, expense link, audit
const sup = (await one(U.manager,
  `insert into public.pos_suppliers(workspace_id,name,contact_person,category,created_by)
   values($1,'Dairy Co','Ravi','dairy',$2) returning id`, [WS, U.manager])).id;
console.log("supplier", sup);
const exp = (await one(U.manager,
  `select public.post_pos_expense($1,'Supplies',5000,current_date,'cash',$2,'Dairy Co',null,'exp-1') as id`,
  [WS, till])).id;
console.log("link", (await one(U.manager,
  `select public.link_expense_supplier($1,$2) as id`, [exp, sup])).id);
await fails("cashier link supplier", U.cashier,
  `select public.link_expense_supplier($1,$2)`, [exp, sup]);

// Staff invitations: admin cannot invite admin; owner invites manager;
// wrong email denied; accept; reuse denied; role change; revoke; last owner
const hash = (t) => crypto.createHash("sha256").update(t).digest("hex");
await fails("admin invites admin", U.admin,
  `select public.create_staff_invitation($1,'x@example.com','admin',$2,7)`, [WS, hash("t0")]);
await fails("manager invites cashier", U.manager,
  `select public.create_staff_invitation($1,'x@example.com','cashier',$2,7)`, [WS, hash("t0")]);
await fails("owner invites owner", U.owner,
  `select public.create_staff_invitation($1,'x@example.com','owner',$2,7)`, [WS, hash("t0")]);
const inv = (await one(U.owner,
  `select public.create_staff_invitation($1,'invitee@example.com','manager',$2,7) as id`,
  [WS, hash("secret-token-1")])).id;
console.log("invitation", inv);
await fails("wrong email accept", U.outsider,
  `select public.accept_staff_invitation($1)`, [hash("secret-token-1")]);
console.log("accept", (await one(U.invitee,
  `select public.accept_staff_invitation($1) as ws`, [hash("secret-token-1")])).ws);
await fails("reuse token", U.invitee,
  `select public.accept_staff_invitation($1)`, [hash("secret-token-1")]);
await as(U.owner, `select public.change_staff_role($1,$2,'cashier')`, [WS, U.invitee]);
console.log("role changed to cashier");
await as(U.admin, `select public.revoke_staff_member($1,$2)`, [WS, U.invitee]);
console.log("revoked by admin");
await fails("revoke last owner", U.owner,
  `select public.revoke_staff_member($1,$2)`, [WS, U.owner]);
await fails("admin revokes owner", U.admin,
  `select public.revoke_staff_member($1,$2)`, [WS, U.owner]);
// Cancel + expiry
const inv2 = (await one(U.admin,
  `select public.create_staff_invitation($1,'invitee@example.com','cashier',$2,7) as id`,
  [WS, hash("secret-token-2")])).id;
await as(U.owner, `select public.cancel_staff_invitation($1)`, [inv2]);
await fails("accept cancelled", U.invitee,
  `select public.accept_staff_invitation($1)`, [hash("secret-token-2")]);
const inv3 = (await one(U.owner,
  `select public.create_staff_invitation($1,'invitee@example.com','cashier',$2,7) as id`,
  [WS, hash("secret-token-3")])).id;
await db.query(`update public.staff_invitations set expires_at = now() - interval '1 day' where id=$1`, [inv3]);
await fails("accept expired", U.invitee,
  `select public.accept_staff_invitation($1)`, [hash("secret-token-3")]);
const audit = await one(U.owner,
  `select count(*)::int as n from public.audit_records where workspace_id=$1 and action like 'staff.%'`, [WS]);
console.log("staff audit records", audit.n);
console.log("007B local SQL verification done");
