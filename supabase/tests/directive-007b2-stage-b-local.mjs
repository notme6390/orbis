// Local Directive 007B.2 Stage B SQL verification (embedded Postgres/PGlite).
//   node supabase/tests/directive-007b2-stage-b-local.mjs
// Applies ALL migrations in order (1-13); exercises legacy checkout/refund,
// cutover, recipes/versioning, cappuccino fixture (10x: milk 18500ml left,
// milk COGS 9750p), shared-ingredient oversell atomicity, direct COGS +
// cumulative refund restock, wastage, stock count, ORB-014 cumulative
// supplier returns, ORB-015 receipt-reversal correction, cashier denials.
// Fictional data only. PGlite superuser: RLS defined, enforcement live-only;
// RPC role checks exercised here via mocked auth.uid().
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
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
const eq = (a, b, label) => assert(Number(a) === Number(b), `${label} (got ${a}, want ${b})`);

const WS = (await one(U.owner,
  `select public.create_workspace('business','Test Cafe','ws-007b2b','Asia/Kolkata') as id`)).id;
await db.query(`insert into public.workspace_memberships(workspace_id,user_id,role) values
  ($1,$2,'manager'),($1,$3,'cashier')`, [WS, U.manager, U.cashier]);
await as(U.owner, `insert into public.business_profiles(workspace_id,display_name) values($1,'Test Cafe')`, [WS]);
const till = (await one(U.owner,
  `select public.create_account_with_opening($1,'Bank','bank','asset',1000000,current_date,'till-007b2b') as id`, [WS])).id;
const supplier = (await one(U.manager,
  `insert into public.pos_suppliers(workspace_id,name,created_by,payment_terms_days)
   values($1,'Dairy Co',$2,15) returning id`, [WS, U.manager])).id;
const mkItem = async (name, kind, unit) => (await one(U.manager,
  `insert into public.inventory_items(workspace_id,name,kind,base_unit,created_by)
   values($1,$2,$3,$4,$5) returning id`, [WS, name, kind, unit, U.manager])).id;
const mkProduct = async (name, price, taxBp, stock) => (await one(U.manager,
  `insert into public.pos_products(workspace_id,name,price_paise,tax_rate_basis_points,stock_quantity)
   values($1,$2,$3,$4,$5) returning id`, [WS, name, price, taxBp, stock])).id;
const receipt = async (item, qtyMilli, unit, price, key, discount = 0) => (await one(U.manager,
  `select public.post_goods_receipt($1,$2,null,'','2026-12-10',$3::jsonb,$4,0,
     'included_in_cost','fixture',null,$5) as r`,
  [WS, supplier, JSON.stringify([{ item_id: item, purchase_qty_milli: qtyMilli, purchase_unit: unit, unit_price_paise: price }]), discount, key])).r;
const itemState = async (id) => one(U.manager,
  `select on_hand_milli,value_paise,uncosted from public.inventory_items where id=$1`, [id]);
const checkout = async (uid, items, key) => (await one(uid,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','upi',null,$3,$4) as r`,
  [WS, JSON.stringify(items), till, key])).r;
const refund = async (orderId, orderItemId, qty, restock, condition, key) => (await one(U.manager,
  `select public.pos_refund_partial($1,$2::jsonb,'test refund',$3,'upi',$4) as r`,
  [orderId, JSON.stringify([{ order_item_id: orderItemId, quantity: qty, restock_quantity: restock, condition }]), till, key])).r;
const orderItemId = async (orderId, productId) => (await one(U.manager,
  `select id from public.pos_order_items where order_id=$1 and product_id=$2`, [orderId, productId])).id;

const cappuccino = await mkProduct("Cappuccino", 15000, 500, null);
const latte = await mkProduct("Latte", 16000, 500, null);
const juice = await mkProduct("Bottled Juice", 8000, 0, 5);
const cookie = await mkProduct("Cookie", 5000, 0, null);
const legacyBar = await mkProduct("Legacy Bar", 6000, 0, 2);

// ---- legacy behaviour before cutover (costing_mode null)
const legacySale = await checkout(U.cashier, [{ product_id: legacyBar, quantity: 1 }], "legacy-1");
let prod = await one(U.manager, `select stock_quantity,costing_mode from public.pos_products where id=$1`, [legacyBar]);
eq(prod.stock_quantity, 1, "legacy counter decremented");
let snap = await one(U.manager,
  `select costing_mode,cogs_paise,uncosted,lines from public.pos_sale_consumption where order_item_id=$1`,
  [await orderItemId(legacySale.order_id, legacyBar)]);
assert(snap.costing_mode === "direct" && snap.cogs_paise == 0 && snap.uncosted === true
  && snap.lines.length === 0, "legacy snapshot direct/uncosted/no lines");
const legacyRefund = await refund(legacySale.order_id,
  await orderItemId(legacySale.order_id, legacyBar), 1, 1, "resellable", "legacy-refund-1");
eq(legacyRefund.cogs_restored_paise, 0, "legacy refund restores no COGS");
prod = await one(U.manager, `select stock_quantity from public.pos_products where id=$1`, [legacyBar]);
eq(prod.stock_quantity, 2, "legacy counter restocked");

// ---- cutover
const cut = (await one(U.manager,
  `select public.pos_migrate_product_stock($1,'2026-12-10','cutover-1') as r`, [WS])).r;
console.log("cutover", JSON.stringify(cut));
eq(cut.migrated_direct, 2, "cutover direct count (juice, legacy bar)");
eq(cut.migrated_untracked, 3, "cutover untracked count");
eq(cut.total_units_migrated, 7, "cutover units 5+2");
const juiceProd = await one(U.manager,
  `select costing_mode,stock_quantity,inventory_item_id,stock_migrated_at from public.pos_products where id=$1`, [juice]);
assert(juiceProd.costing_mode === "direct" && juiceProd.stock_quantity === null
  && juiceProd.inventory_item_id && juiceProd.stock_migrated_at, "juice direct + counter cleared");
let st = await itemState(juiceProd.inventory_item_id);
eq(st.on_hand_milli, 5000, "juice opening 5 pcs");
eq(st.value_paise, 0, "juice opening value 0");
assert(st.uncosted === true, "juice item uncosted");
const cut2 = (await one(U.manager,
  `select public.pos_migrate_product_stock($1,'2026-12-11','cutover-2') as r`, [WS])).r;
eq(cut2.migrated_direct + cut2.migrated_untracked, 0, "cutover exactly once (2nd run migrates 0)");
eq(cut2.skipped_already_migrated, 5, "cutover 2nd run skips all");
const cutReplay = (await one(U.manager,
  `select public.pos_migrate_product_stock($1,'2026-12-10','cutover-1') as r`, [WS])).r;
assert(cutReplay.idempotent_replay === true && cutReplay.migrated_direct == 2, "cutover replay");
await fails("cashier cutover denied", U.cashier,
  `select public.pos_migrate_product_stock($1,'2026-12-10','cutover-cash')`, [WS]);

// ---- ingredients + recipes
const milk = await mkItem("Milk", "ingredient", "ml");
const beans = await mkItem("Coffee Beans", "ingredient", "g");
await receipt(milk, 20000, "l", 6500, "gr-milk");       // 20L, 130000p
await receipt(beans, 5000, "kg", 80000, "gr-beans");    // 5kg, 400000p
st = await itemState(milk);
eq(st.on_hand_milli, 20000000, "milk 20000ml on hand");
await fails("cashier recipe draft denied", U.cashier,
  `select public.pos_recipe_create_draft($1,$2,1000,$3::jsonb,'rec-cash')`,
  [WS, cappuccino, JSON.stringify([{ item_id: milk, qty_milli: 150000 }])]);
const rec1 = (await one(U.manager,
  `select public.pos_recipe_create_draft($1,$2,1000,$3::jsonb,'rec-cap-1') as r`,
  [WS, cappuccino, JSON.stringify([{ item_id: milk, qty_milli: 150000 }, { item_id: beans, qty_milli: 18000 }])])).r;
eq(rec1.version, 1, "cappuccino recipe v1");
const act1 = (await one(U.manager, `select public.pos_recipe_activate($1) as r`, [rec1.recipe_id])).r;
assert(act1.status === "active", "cappuccino recipe active");
prod = await one(U.manager, `select costing_mode from public.pos_products where id=$1`, [cappuccino]);
assert(prod.costing_mode === "recipe", "cappuccino costing_mode=recipe");
await fails("re-activate active recipe denied", U.manager,
  `select public.pos_recipe_activate($1)`, [rec1.recipe_id]);
// Latte versioning: v1 200ml -> v2 250ml supersedes
const latte1 = (await one(U.manager,
  `select public.pos_recipe_create_draft($1,$2,1000,$3::jsonb,'rec-latte-1') as r`,
  [WS, latte, JSON.stringify([{ item_id: milk, qty_milli: 200000 }])])).r;
await one(U.manager, `select public.pos_recipe_activate($1) as r`, [latte1.recipe_id]);
const latte2 = (await one(U.manager,
  `select public.pos_recipe_create_draft($1,$2,1000,$3::jsonb,'rec-latte-2') as r`,
  [WS, latte, JSON.stringify([{ item_id: milk, qty_milli: 250000 }])])).r;
eq(latte2.version, 2, "latte recipe v2");
await one(U.manager, `select public.pos_recipe_activate($1) as r`, [latte2.recipe_id]);
const latteStatuses = (await as(U.manager,
  `select version,status from public.pos_recipes where product_id=$1 order by version`, [latte])).rows;
assert(latteStatuses[0].status === "superseded" && latteStatuses[1].status === "active",
  "latte v1 superseded, v2 active");

// ---- cappuccino fixture: cashier sells 10
const sale = await checkout(U.cashier, [{ product_id: cappuccino, quantity: 10 }], "sale-cap-10");
console.log("sale", sale);
eq(sale.total_paise, 157500, "10 cappuccino total 150000+7500 tax");
assert(!JSON.stringify(sale).includes("cogs"), "checkout return has no COGS");
st = await itemState(milk);
eq(st.on_hand_milli, 18500000, "milk remaining 18500ml");
eq(st.value_paise, 120250, "milk value 130000-9750");
st = await itemState(beans);
eq(st.on_hand_milli, 4820000, "beans remaining 4820g");
eq(st.value_paise, 385600, "beans value 400000-14400");
snap = await one(U.manager,
  `select costing_mode,recipe_version,cogs_paise,uncosted,lines from public.pos_sale_consumption where order_item_id=$1`,
  [await orderItemId(sale.order_id, cappuccino)]);
eq(snap.cogs_paise, 24150, "snapshot COGS 9750 milk + 14400 beans");
assert(snap.costing_mode === "recipe" && snap.recipe_version === 1 && snap.uncosted === false,
  "snapshot recipe v1 costed");
const milkLine = snap.lines.find((l) => l.item_id === milk);
eq(milkLine.qty_milli, 1500000, "snapshot milk qty 1500ml");
eq(milkLine.cost_paise, 9750, "snapshot milk cost 9750");
assert(milkLine.movement_id, "snapshot milk movement linked");
const invSnap = await one(U.manager,
  `select snapshot from public.pos_invoices where order_id=$1`, [sale.order_id]);
assert(!JSON.stringify(invSnap.snapshot).includes("cogs"), "invoice snapshot has no COGS");
// idempotent replay: no double consumption
const replay = await checkout(U.cashier, [{ product_id: cappuccino, quantity: 10 }], "sale-cap-10");
assert(replay.idempotent_replay === true, "checkout replay flag");
st = await itemState(milk);
eq(st.on_hand_milli, 18500000, "replay does not re-consume");

// ---- shared-ingredient oversell rejects atomically
const ordersBefore = (await one(U.manager,
  `select count(*)::int as n from public.pos_orders where workspace_id=$1`, [WS])).n;
await fails("shared milk oversell rejected", U.cashier,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','upi',null,$3,'sale-oversell')`,
  [WS, JSON.stringify([{ product_id: cappuccino, quantity: 100 }, { product_id: latte, quantity: 20 }]), till]);
const ordersAfter = (await one(U.manager,
  `select count(*)::int as n from public.pos_orders where workspace_id=$1`, [WS])).n;
eq(ordersAfter, ordersBefore, "oversell posted no order");
st = await itemState(milk);
eq(st.on_hand_milli, 18500000, "oversell consumed nothing");

// ---- recipe refund: restock denied, consumed refund leaves COGS standing
const capItem = await orderItemId(sale.order_id, cappuccino);
await fails("recipe restock denied", U.manager,
  `select public.pos_refund_partial($1,$2::jsonb,'x',$3,'upi','refund-cap-restock')`,
  [sale.order_id, JSON.stringify([{ order_item_id: capItem, quantity: 1, restock_quantity: 1, condition: "resellable" }]), till]);
const capRefund = await refund(sale.order_id, capItem, 1, 0, "consumed", "refund-cap-1");
eq(capRefund.cogs_restored_paise, 0, "recipe refund restores no COGS");
st = await itemState(milk);
eq(st.on_hand_milli, 18500000, "recipe refund restores no milk");

// ---- wastage (fixture 1: 500ml spoiled = 3250p, leaves 18L/117000)
await fails("cashier wastage denied", U.cashier,
  `select public.pos_wastage_post($1,$2,500000,'spoilage','2026-12-13','spoiled','waste-cash')`, [WS, milk]);
const waste = (await one(U.manager,
  `select public.pos_wastage_post($1,$2,500000,'spoilage','2026-12-13','spoiled','waste-1') as r`, [WS, milk])).r;
eq(waste.cost_paise, 3250, "wastage 500ml cost 3250");
st = await itemState(milk);
eq(st.on_hand_milli, 18000000, "milk 18000ml after wastage");
eq(st.value_paise, 117000, "milk value 117000 after wastage");
await fails("wastage beyond on-hand denied", U.manager,
  `select public.pos_wastage_post($1,$2,999999999,'spoilage','2026-12-13','x','waste-neg')`, [WS, milk]);

// ---- stock count: counted 17500ml vs 18000ml on hand at approval
await fails("cashier count denied", U.cashier,
  `select public.pos_stock_count_start($1,'2026-12-14',$2::jsonb,'','count-cash')`,
  [WS, JSON.stringify([{ item_id: milk, counted_qty_milli: 17500000 }])]);
const count = (await one(U.manager,
  `select public.pos_stock_count_start($1,'2026-12-14',$2::jsonb,'weekly','count-1') as r`,
  [WS, JSON.stringify([{ item_id: milk, counted_qty_milli: 17500000 },
                        { item_id: beans, counted_qty_milli: 4820000 }])])).r;
const approved = (await one(U.manager,
  `select public.pos_stock_count_approve($1,'count-approve-1') as r`, [count.stock_count_id])).r;
const milkVar = approved.variance.find((v) => v.item_id === milk);
eq(milkVar.delta_qty_milli, -500000, "count milk delta -500ml");
eq(milkVar.value_paise, -3250, "count milk variance value -3250");
assert(milkVar.movement_id, "count variance movement posted");
const beansVar = approved.variance.find((v) => v.item_id === beans);
eq(beansVar.delta_qty_milli, 0, "count beans delta 0");
assert(beansVar.movement_id === null, "zero delta posts no movement");
st = await itemState(milk);
eq(st.on_hand_milli, 17500000, "milk counted qty wins");
eq(st.value_paise, 113750, "milk value after count");
const approveReplay = (await one(U.manager,
  `select public.pos_stock_count_approve($1,'count-approve-1') as r`, [count.stock_count_id])).r;
assert(approveReplay.idempotent_replay === true, "count approve replay");
await fails("count re-approve new key denied", U.manager,
  `select public.pos_stock_count_approve($1,'count-approve-2')`, [count.stock_count_id]);

// ---- direct goods COGS + cumulative refund restock
await receipt(juiceProd.inventory_item_id, 10000, "pcs", 4000, "gr-juice"); // +10 pcs, 40000p
st = await itemState(juiceProd.inventory_item_id);
eq(st.on_hand_milli, 15000, "juice 15 pcs");
eq(st.value_paise, 40000, "juice value 40000");
const juiceSale = await checkout(U.cashier, [{ product_id: juice, quantity: 3 }], "sale-juice-3");
snap = await one(U.manager,
  `select costing_mode,cogs_paise,uncosted,lines from public.pos_sale_consumption where order_item_id=$1`,
  [await orderItemId(juiceSale.order_id, juice)]);
eq(snap.cogs_paise, 8000, "juice COGS 40000*3/15=8000");
assert(snap.costing_mode === "direct" && snap.uncosted === true, "juice snapshot direct/uncosted (cutover basis)");
eq(snap.lines[0].qty_milli, 3000, "juice snapshot qty 3 pcs");
await fails("direct oversell rejected", U.cashier,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','upi',null,$3,'sale-juice-99')`,
  [WS, JSON.stringify([{ product_id: juice, quantity: 99 }]), till]);
const juiceItem = await orderItemId(juiceSale.order_id, juice);
const jr1 = await refund(juiceSale.order_id, juiceItem, 1, 1, "resellable", "refund-juice-1");
eq(jr1.cogs_restored_paise, 2667, "restock 1/3 cumulative share 2667");
st = await itemState(juiceProd.inventory_item_id);
eq(st.on_hand_milli, 13000, "juice restocked to 13 pcs");
eq(st.value_paise, 34667, "juice value 32000+2667");
const jr2 = await refund(juiceSale.order_id, juiceItem, 1, 1, "resellable", "refund-juice-2");
eq(jr2.cogs_restored_paise, 2666, "restock 2/3 cumulative share 2666");
const jr3 = await refund(juiceSale.order_id, juiceItem, 1, 1, "resellable", "refund-juice-3");
eq(jr3.cogs_restored_paise, 2667, "restock 3/3 cumulative share 2667");
eq(jr1.cogs_restored_paise + jr2.cogs_restored_paise + jr3.cogs_restored_paise, 8000,
  "restock shares sum to original COGS exactly");
st = await itemState(juiceProd.inventory_item_id);
eq(st.on_hand_milli, 15000, "juice back to 15 pcs");
eq(st.value_paise, 40000, "juice value fully restored");
const restockMovements = (await one(U.manager,
  `select count(*)::int as n from public.stock_movements where workspace_id=$1 and type='refund_restock'`, [WS])).n;
eq(restockMovements, 3, "three refund_restock movements");

// ---- untracked sale snapshot
const cookieSale = await checkout(U.cashier, [{ product_id: cookie, quantity: 2 }], "sale-cookie");
snap = await one(U.manager,
  `select costing_mode,cogs_paise,lines from public.pos_sale_consumption where order_item_id=$1`,
  [await orderItemId(cookieSale.order_id, cookie)]);
assert(snap.costing_mode === "untracked" && snap.cogs_paise == 0 && snap.lines.length === 0,
  "untracked snapshot zero COGS");

// ---- ORB-014 cumulative supplier returns (payable 1000 over 3 pcs)
const straws = await mkItem("Straws", "consumable", "pcs");
const strawReceipt = await receipt(straws, 3000, "pcs", 334, "gr-straws", 2); // 1002-2=1000
eq(strawReceipt.total_payable_paise, 1000, "straws payable 1000");
const sret = async (qty, key) => (await one(U.manager,
  `select public.post_supplier_return($1,$2,$3,$4,$5,'2026-12-15','damaged',$6) as r`,
  [WS, supplier, strawReceipt.goods_receipt_id, straws, qty, key])).r;
eq((await sret(1000, "sret-1")).value_paise, 333, "return 1/3 value 333");
eq((await sret(1000, "sret-2")).value_paise, 333, "return 2/3 cumulative value 333");
await fails("cumulative return over cap denied", U.manager,
  `select public.post_supplier_return($1,$2,$3,$4,2000,'2026-12-15','damaged','sret-over')`,
  [WS, supplier, strawReceipt.goods_receipt_id, straws]);
eq((await sret(1000, "sret-3")).value_paise, 334, "return 3/3 residual value 334");
st = await itemState(straws);
eq(st.on_hand_milli, 0, "straws fully returned qty 0");
eq(st.value_paise, 0, "straws fully returned value 0");

// ---- ORB-015 receipt reversal: consumed stock
const syrup = await mkItem("Syrup", "ingredient", "ml");
const syrupReceipt = await receipt(syrup, 10000, "l", 6000, "gr-syrup"); // 10L, 60000p
const syrupWaste = (await one(U.manager,
  `select public.pos_wastage_post($1,$2,4000000,'spoilage','2026-12-15','spoiled','waste-syrup') as r`, [WS, syrup])).r;
eq(syrupWaste.cost_paise, 24000, "syrup wastage 4L cost 24000");
await fails("consumed receipt reversal blocked by default", U.manager,
  `select public.reverse_goods_receipt($1,$2,'2026-12-16','wrong bill','gr-rev-syrup-1')`,
  [WS, syrupReceipt.goods_receipt_id]);
const corrected = (await one(U.manager,
  `select public.reverse_goods_receipt($1,$2,'2026-12-16','wrong bill','gr-rev-syrup-2',true) as r`,
  [WS, syrupReceipt.goods_receipt_id])).r;
eq(corrected.variance_paise, 24000, "correction variance = consumed value 24000");
assert(corrected.consumed_correction === true, "correction flag set");
st = await itemState(syrup);
eq(st.on_hand_milli, 0, "syrup removed to zero, never negative");
eq(st.value_paise, 0, "syrup value zero after correction");
const syrupRow = await one(U.manager,
  `select status,variance_paise from public.goods_receipts where id=$1`, [syrupReceipt.goods_receipt_id]);
assert(syrupRow.status === "reversed" && syrupRow.variance_paise == 24000, "variance recorded on receipt");
const correctedReplay = (await one(U.manager,
  `select public.reverse_goods_receipt($1,$2,'2026-12-16','wrong bill','gr-rev-syrup-2',true) as r`,
  [WS, syrupReceipt.goods_receipt_id])).r;
assert(correctedReplay.idempotent_replay === true && correctedReplay.variance_paise == 24000,
  "correction replay");
// clean reversal still works with default flag
const napkins = await mkItem("Napkins", "consumable", "pcs");
const napkinReceipt = await receipt(napkins, 50000, "pcs", 100, "gr-napkins");
const cleanRev = (await one(U.manager,
  `select public.reverse_goods_receipt($1,$2,'2026-12-16','duplicate','gr-rev-napkins') as r`,
  [WS, napkinReceipt.goods_receipt_id])).r;
eq(cleanRev.variance_paise, 0, "clean reversal variance 0");
st = await itemState(napkins);
eq(st.on_hand_milli, 0, "napkins reversed to zero");

// ---- RLS policies present (enforcement is live-only under superuser)
const policies = (await as(U.manager,
  `select tablename,count(*)::int as n from pg_policies where schemaname='public'
    and tablename in ('pos_recipes','pos_recipe_lines','pos_sale_consumption','pos_stock_counts')
    group by tablename order by tablename`)).rows;
console.log("policies", policies);
assert(policies.length === 4 && policies.every((p) => p.n === 1), "manager-only select policy per Stage B table");

const rec = (await as(U.manager,
  `select count(*)::int as n, bool_and(balanced) as ok from public.inventory_reconciliation where workspace_id=$1`, [WS])).rows[0];
console.log("reconciliation", rec);
assert(rec.ok === true, "reconciliation balanced");
const auditN = (await one(U.owner,
  `select count(*)::int as n from public.audit_records where workspace_id=$1 and action like 'pos.%'`, [WS])).n;
console.log("audit records", auditN);
assert(auditN >= 15, "audit coverage");
console.log(process.exitCode ? "SOME FAILURES" : "ALL PASS");
