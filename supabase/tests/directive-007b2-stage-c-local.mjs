// Stage C embedded Postgres verification. Fictional only; PGlite superuser.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
const db = new PGlite({ extensions: { pgcrypto } });
await db.exec(`create role anon; create role authenticated; create role service_role;
create schema auth; create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}');
create or replace function auth.uid() returns uuid language sql stable as
$$ select nullif(current_setting('test.uid',true),'')::uuid $$;`);
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
for (const f of fs.readdirSync(dir).sort()) {
  try { await db.exec(fs.readFileSync(path.join(dir, f),"utf8")); console.log("OK",f); }
  catch(e){ console.log("FAIL",f,e.message); process.exit(1); }
}
const U={owner:"11111111-1111-1111-1111-111111111111",manager:"22222222-2222-2222-2222-222222222222",cashier:"33333333-3333-3333-3333-333333333333"};
for(const [k,id] of Object.entries(U)) await db.query(`insert into auth.users(id,email) values($1,$2)`,[id,`${k}@example.com`]);
const as=async(uid,sql,p=[])=>{await db.query(`select set_config('test.uid',$1,false)`,[uid]);return db.query(sql,p);};
const one=async(uid,sql,p)=>(await as(uid,sql,p)).rows[0];
const assert=(c,l)=>{console.log(l,c?"PASS":"FAIL");if(!c)process.exitCode=1;};
const eq=(a,b,l)=>assert(Number(a)===Number(b),`${l} (got ${a}, want ${b})`);
const fails=async(l,uid,sql,p)=>{try{await as(uid,sql,p);console.log(l,"FAIL succeeded");process.exitCode=1;}catch(e){console.log(l,"denied:",e.message);}};
const WS=(await one(U.owner,`select public.create_workspace('business','Stage C Cafe','ws-stagec','Asia/Kolkata') as id`)).id;
await db.query(`insert into public.workspace_memberships(workspace_id,user_id,role) values($1,$2,'manager'),($1,$3,'cashier')`,[WS,U.manager,U.cashier]);
await as(U.owner,`insert into public.business_profiles(workspace_id,display_name) values($1,'Stage C Cafe')`,[WS]);
const till=(await one(U.owner,`select public.create_account_with_opening($1,'Bank','bank','asset',1000000,'2026-12-01','till-stagec') as id`,[WS])).id;
const supplier=(await one(U.manager,`insert into public.pos_suppliers(workspace_id,name,created_by,payment_terms_days) values($1,'Dairy',$2,15) returning id`,[WS,U.manager])).id;
const mkItem=async(n,k,u)=>(await one(U.manager,`insert into public.inventory_items(workspace_id,name,kind,base_unit,created_by) values($1,$2,$3,$4,$5) returning id`,[WS,n,k,u,U.manager])).id;
const mkProduct=async(n,price)=>(await one(U.manager,`insert into public.pos_products(workspace_id,name,price_paise,tax_rate_basis_points,stock_quantity) values($1,$2,$3,0,null) returning id`,[WS,n,price])).id;
const milk=await mkItem("Milk","ingredient","ml"), other=await mkItem("Other","ingredient","g");
const receipt=async(lines,key)=>(await one(U.manager,`select public.post_goods_receipt($1,$2,null,'','2026-12-10',$3::jsonb,0,0,'included_in_cost','fixture',null,$4) as r`,[WS,supplier,JSON.stringify(lines),key])).r;
// Multi-line receipt
const gr=await receipt([
 {item_id:milk,purchase_qty_milli:20000,purchase_unit:"l",unit_price_paise:6500},
 {item_id:other,purchase_qty_milli:10000,purchase_unit:"kg",unit_price_paise:12000}],"gr-stagec");
eq(gr.total_payable_paise,130000+120000,"multi-line receipt payable");
const cap=await mkProduct("Cappuccino",15000);
const rec=(await one(U.manager,`select public.pos_recipe_create_draft($1,$2,1000,$3::jsonb,'rec-stagec') as r`,
 [WS,cap,JSON.stringify([{item_id:milk,qty_milli:150000},{item_id:other,qty_milli:100000}])])).r;
await one(U.manager,`select public.pos_recipe_activate($1) as r`,[rec.recipe_id]);
const sale=(await one(U.cashier,`select public.pos_checkout($1,$2::jsonb,0,'takeaway','upi',null,$3,'sale-stagec') as r`,
 [WS,JSON.stringify([{product_id:cap,quantity:10}]),till])).r;
const prof=(await one(U.manager,`select public.pos_profitability_report($1,'2026-01-01','2027-12-31') as r`,[WS])).r;
console.log(JSON.stringify(prof));
eq(prof.total_net_revenue_paise,150000,"revenue ex tax");
eq(prof.known_cogs_paise,21750,"known COGS 217.50");
eq(prof.fully_costed_gross_profit_paise,128250,"fully gross");
eq(prof.fully_costed_gross_margin_bps,8550,"margin 85.5%");
eq(prof.completeness==="complete"?1:0,1,"complete");
await fails("cashier profitability",U.cashier,`select public.pos_profitability_report($1,'2026-01-01','2027-12-31')`,[WS]);
const pnl=(await one(U.owner,`select public.management_pnl_report($1,'2026-01-01','2027-12-31') as r`,[WS])).r;
eq(pnl.operating_expenses_paise,0,"supplier receipt not opex");
assert(pnl.balance_sheet_items.supplier_liabilities_paise>0,"liabilities present");
await fails("manager P&L",U.manager,`select public.management_pnl_report($1,'2026-01-01','2027-12-31')`,[WS]);
const ageing=(await one(U.manager,`select public.supplier_ageing_report($1,'2027-02-01') as r`,[WS])).r;
assert(ageing.suppliers[0].receipts[0].bucket==="31-60","ageing bucket");
// Directive 008 ORB-020 parity: full by_product/by_category rows
eq(prof.by_product[0].fully_costed_gross_profit_paise,128250,"by_product gross parity");
eq(prof.by_product[0].known_cogs_paise,21750,"by_product COGS parity");
eq(prof.by_category[0].total_net_revenue_paise,150000,"by_category revenue parity");
eq(pnl.net_operating_profit_fully_costed_basis_paise,128250,"complete P&L net profit numeric");
// ORB-022 ageing separation identity
assert(ageing.suppliers[0].gross_open_paise - ageing.suppliers[0].unallocated_advance_paise
  - ageing.suppliers[0].unlinked_returns_paise === ageing.suppliers[0].outstanding_paise,
  "ageing gross-advance-unlinked = outstanding");
const rec0=ageing.suppliers[0].receipts[0];
assert(rec0.payment_allocated_paise + rec0.returned_paise + rec0.outstanding_paise
  === rec0.total_payable_paise, "receipt allocated+returned+outstanding = payable");
// ORB-021 incomplete P&L N/A: add uncosted sale, net profit must be null
const mystery=await mkProduct("Mystery",10000);
await one(U.cashier,`select public.pos_checkout($1,$2::jsonb,0,'takeaway','upi',null,$3,'sale-mystery') as r`,
 [WS,JSON.stringify([{product_id:mystery,quantity:5}]),till]);
const prof2=(await one(U.manager,`select public.pos_profitability_report($1,'2026-01-01','2027-12-31') as r`,[WS])).r;
assert(prof2.completeness==="incomplete","mixed completeness incomplete");
eq(prof2.by_product.length,2,"by_product two rows");
const pnl2=(await one(U.owner,`select public.management_pnl_report($1,'2026-01-01','2027-12-31') as r`,[WS])).r;
assert(pnl2.net_operating_profit_fully_costed_basis_paise===null,"incomplete P&L net profit N/A (null)");
assert(String(pnl2.net_operating_profit_basis).startsWith("N/A"),"incomplete P&L basis labelled");
// Count observation stale
const cnt=(await one(U.manager,`select public.pos_stock_count_start($1,current_date,$2::jsonb,'c','cnt-stagec') as r`,
 [WS,JSON.stringify([{item_id:milk,counted_qty_milli:18500000}])])).r;
await one(U.manager,`select public.pos_stock_count_observe($1,$2::jsonb,now() - interval '1 minute') as r`,
 [cnt.stock_count_id,JSON.stringify([{item_id:milk,counted_qty_milli:18500000}])]);
await one(U.manager,`select public.pos_wastage_post($1,$2,100000,'spillage',current_date,'spill','w-stagec') as r`,[WS,milk]);
await fails("stale count approve",U.manager,`select public.pos_stock_count_approve($1,'cnt-stagec-a')`,[cnt.stock_count_id]);
console.log(process.exitCode? "SOME FAIL":"ALL PASS");
