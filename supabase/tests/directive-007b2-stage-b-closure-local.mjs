// Local Directive 007B.2 Stage B closure SQL verification (embedded
// Postgres/PGlite).
//   node supabase/tests/directive-007b2-stage-b-closure-local.mjs
// Applies migrations 1-13, seeds pre-closure data (uncosted flag, legacy
// wastage source_type, consumption rows, an open snapshot-less stock
// count, archived legacy products), then applies migration 14 and checks
// backfills plus: uncosted pool rules (zero-value in grows, valued in does
// not clear, proportional depletion out, zero qty empties pool, flag sync),
// stock-count expected snapshot / variance-on-current / stale rejection,
// wastage kind superset + source_type, pos_recipe_archive gates, archived
// product cutover exactly-once + reactivation, known_cogs_paise /
// uncosted_qty_milli on new checkout snapshots.
// Fictional data only. PGlite superuser: RLS defined, enforcement
// live-only; RPC role checks exercised here via mocked auth.uid().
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
const CLOSURE = "20261219000300_directive_007b2_stage_b_closure.sql";
// ORB-109 harness fix: apply ONLY the pre-closure migrations (1-13) before
// seeding. The previous harness applied every migration except closure,
// so Stage C (15) failed on closure-owned columns
// (stock_movements.uncosted_qty_milli) before the fixture even ran — a
// harness ordering bug, not a migration defect. Migrations after closure
// are applied after it (below) so the suite also runs on the full schema.
const allMigrations = fs.readdirSync(dir).sort();
for (const f of allMigrations.filter((f) => f < CLOSURE)) {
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
  `select public.create_workspace('business','Closure Cafe','ws-007b2c','Asia/Kolkata') as id`)).id;
await db.query(`insert into public.workspace_memberships(workspace_id,user_id,role) values
  ($1,$2,'manager'),($1,$3,'cashier')`, [WS, U.manager, U.cashier]);
await as(U.owner, `insert into public.business_profiles(workspace_id,display_name) values($1,'Closure Cafe')`, [WS]);
const till = (await one(U.owner,
  `select public.create_account_with_opening($1,'Bank','bank','asset',1000000,current_date,'till-007b2c') as id`, [WS])).id;
const supplier = (await one(U.manager,
  `insert into public.pos_suppliers(workspace_id,name,created_by,payment_terms_days)
   values($1,'Dairy Co',$2,15) returning id`, [WS, U.manager])).id;
const mkItem = async (name, kind, unit) => (await one(U.manager,
  `insert into public.inventory_items(workspace_id,name,kind,base_unit,created_by)
   values($1,$2,$3,$4,$5) returning id`, [WS, name, kind, unit, U.manager])).id;
const mkProduct = async (name, price, taxBp, stock) => (await one(U.manager,
  `insert into public.pos_products(workspace_id,name,price_paise,tax_rate_basis_points,stock_quantity)
   values($1,$2,$3,$4,$5) returning id`, [WS, name, price, taxBp, stock])).id;
const receipt = async (item, qtyMilli, unit, price, key) => (await one(U.manager,
  `select public.post_goods_receipt($1,$2,null,'','2026-12-10',$3::jsonb,0,0,
     'included_in_cost','fixture',null,$4) as r`,
  [WS, supplier, JSON.stringify([{ item_id: item, purchase_qty_milli: qtyMilli, purchase_unit: unit, unit_price_paise: price }]), key])).r;
const itemState = async (id) => one(U.manager,
  `select on_hand_milli,value_paise,uncosted,uncosted_qty_milli,archived_at
   from public.inventory_items where id=$1`, [id]);
const checkout = async (uid, items, key) => (await one(uid,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','upi',null,$3,$4) as r`,
  [WS, JSON.stringify(items), till, key])).r;
const orderItemId = async (orderId, productId) => (await one(U.manager,
  `select id from public.pos_order_items where order_id=$1 and product_id=$2`, [orderId, productId])).id;
const snapOf = async (orderId, productId) => one(U.manager,
  `select costing_mode,cogs_paise,known_cogs_paise,uncosted,uncosted_qty_milli,lines
   from public.pos_sale_consumption where order_item_id=$1`,
  [await orderItemId(orderId, productId)]);
const waste = async (item, qty, kind, key) => (await one(U.manager,
  `select public.pos_wastage_post($1,$2,$3,$4,'2026-12-16','test waste',$5) as r`,
  [WS, item, qty, kind, key])).r;

// ================= pre-closure seed (migrations 1-13 behaviour) ==========
const cappuccino = await mkProduct("Cappuccino", 15000, 500, null);
const juice = await mkProduct("Bottled Juice", 8000, 0, 5);
const cookie = await mkProduct("Cookie", 5000, 0, null);
const oldCake = await mkProduct("Old Cake", 9000, 0, 4);
const oldTea = await mkProduct("Old Tea", 7000, 0, null);
const oldSoup = await mkProduct("Old Soup", 11000, 0, 6);
const soupItem = await mkItem("Old Soup Item", "finished_good", "pcs");
await as(U.manager,
  `update public.inventory_items set product_id=$1, archived_at='2026-11-01T10:00:00Z' where id=$2`,
  [oldSoup, soupItem]);
await as(U.manager,
  `update public.pos_products set archived_at='2026-11-02T10:00:00Z' where id in ($1,$2,$3)`,
  [oldCake, oldTea, oldSoup]);
await as(U.manager, `update public.pos_products set inventory_item_id=$1 where id=$2`,
  [soupItem, oldSoup]);

const milk = await mkItem("Milk", "ingredient", "ml");
const beans = await mkItem("Coffee Beans", "ingredient", "g");
await receipt(milk, 20000, "l", 6500, "gr-milk");       // 20L, 130000p
await receipt(beans, 5000, "kg", 80000, "gr-beans");    // 5kg, 400000p
const rec1 = (await one(U.manager,
  `select public.pos_recipe_create_draft($1,$2,1000,$3::jsonb,'rec-cap-1') as r`,
  [WS, cappuccino, JSON.stringify([{ item_id: milk, qty_milli: 150000 }, { item_id: beans, qty_milli: 18000 }])])).r;
await one(U.manager, `select public.pos_recipe_activate($1) as r`, [rec1.recipe_id]);
const capSalePre = await checkout(U.cashier, [{ product_id: cappuccino, quantity: 10 }], "sale-cap-pre");
await waste(milk, 500000, "spoilage", "waste-milk-pre");        // source_type 'wastage'
await waste(beans, 10000, "damage", "waste-beans-damage");      // legacy kind
// Pre-closure cutover: archived products are skipped (the gap being closed).
const cutPre = (await one(U.manager,
  `select public.pos_migrate_product_stock($1,'2026-12-10','cutover-pre') as r`, [WS])).r;
eq(cutPre.migrated_direct, 1, "pre-closure cutover direct (juice only)");
eq(cutPre.migrated_untracked, 1, "pre-closure cutover untracked (cookie)");
const juiceItem = (await one(U.manager,
  `select inventory_item_id from public.pos_products where id=$1`, [juice])).inventory_item_id;
await receipt(juiceItem, 10000, "pcs", 4000, "gr-juice-pre");   // +10 pcs, 40000p
const juiceSalePre = await checkout(U.cashier, [{ product_id: juice, quantity: 3 }], "sale-juice-pre");
const legacyBar = await mkProduct("Legacy Bar", 6000, 0, 2);
const legacySalePre = await checkout(U.cashier, [{ product_id: legacyBar, quantity: 1 }], "sale-legacy-pre");
await checkout(U.cashier, [{ product_id: cookie, quantity: 2 }], "sale-cookie-pre");
const ghost = await mkItem("Ghost", "consumable", "pcs");
await as(U.manager, `update public.inventory_items set uncosted=true where id=$1`, [ghost]);
// Open count started pre-closure: lines carry no expected snapshot.
const beansCountPre = (await one(U.manager,
  `select public.pos_stock_count_start($1,'2026-12-15',$2::jsonb,'pre','count-beans-pre') as r`,
  [WS, JSON.stringify([{ item_id: beans, counted_qty_milli: 4805000 }])])).r;

// ================= apply migration 14 =====================================
try { await db.exec(fs.readFileSync(path.join(dir, CLOSURE), "utf8")); console.log("OK", CLOSURE); }
catch (e) { console.log("FAIL", CLOSURE, e.message); process.exit(1); }
// Remaining migrations (Stage C, reporting, 014C authorization) on top, in
// filename order, exactly as a real database would receive them.
for (const f of allMigrations.filter((f) => f > CLOSURE)) {
  try { await db.exec(fs.readFileSync(path.join(dir, f), "utf8")); console.log("OK", f); }
  catch (e) { console.log("FAIL", f, e.message); process.exit(1); }
}

// ---- backfills
let st = await itemState(juiceItem);
eq(st.on_hand_milli, 12000, "juice on hand 12 pcs pre-pool");
eq(st.uncosted_qty_milli, 12000, "pool backfilled full on-hand from flag");
assert(st.uncosted === true, "juice flag true from pool");
st = await itemState(milk);
eq(st.uncosted_qty_milli, 0, "costed milk pool 0");
st = await itemState(ghost);
eq(st.uncosted_qty_milli, 0, "ghost pool 0");
assert(st.uncosted === false, "stale flag on zero stock cleared");
let snap = await snapOf(capSalePre.order_id, cappuccino);
eq(snap.cogs_paise, 24150, "pre cappuccino COGS");
eq(snap.known_cogs_paise, 24150, "known backfill = cogs when costed");
snap = await snapOf(juiceSalePre.order_id, juice);
eq(snap.cogs_paise, 8000, "pre juice COGS");
eq(snap.known_cogs_paise, 0, "known backfill = 0 when uncosted");
eq(snap.uncosted_qty_milli, 0, "historical uncosted qty not reconstructed");
snap = await snapOf(legacySalePre.order_id, legacyBar);
eq(snap.known_cogs_paise, 0, "legacy known backfill 0");
const srcTypes = (await as(U.manager,
  `select source_type from public.stock_movements where workspace_id=$1 and type='wastage' order by created_at`, [WS])).rows.map((r) => r.source_type);
assert(srcTypes.includes("wastage:spoilage") && srcTypes.includes("wastage:damaged"),
  `wastage source_type backfilled (${srcTypes})`);
const preDelta = (await one(U.manager,
  `select coalesce(sum(uncosted_qty_milli),0)::bigint as s from public.stock_movements where workspace_id=$1`, [WS])).s;
eq(preDelta, 0, "pre-migration movement pool deltas backfill 0");

// ---- pool rules on juice: 12 pcs / 32000p / pool 12000
await receipt(juiceItem, 3000, "pcs", 4000, "gr-juice-post");   // valued in
st = await itemState(juiceItem);
eq(st.on_hand_milli, 15000, "juice 15 after valued receipt");
eq(st.value_paise, 44000, "juice value 44000");
eq(st.uncosted_qty_milli, 12000, "valued in does not clear pool");
await one(U.manager,
  `select public.post_opening_stock($1,$2,1000,0,'2026-12-16','found stock','open-juice') as r`,
  [WS, juiceItem]);                                              // zero-value in
st = await itemState(juiceItem);
eq(st.on_hand_milli, 16000, "juice 16 after zero-value in");
eq(st.uncosted_qty_milli, 13000, "zero-value in grows pool");
const wasteJuice = await waste(juiceItem, 4000, "damaged", "waste-juice");
eq(wasteJuice.cost_paise, 11000, "juice wastage cost WAC");
assert(wasteJuice.kind === "damaged", "wastage returns normalised kind");
st = await itemState(juiceItem);
eq(st.on_hand_milli, 12000, "juice 12 after wastage");
eq(st.uncosted_qty_milli, 9750, "pool depletes proportionally 13000*4/16=3250");
let mov = await one(U.manager,
  `select uncosted_qty_milli,source_type from public.stock_movements where id=$1`,
  [wasteJuice.movement_id]);
eq(mov.uncosted_qty_milli, -3250, "movement records signed pool delta");
assert(mov.source_type === "wastage:damaged", "wastage source_type kind");
await one(U.manager,
  `select public.post_inventory_value_adjustment($1,$2,1000,'2026-12-16','cost known','val-juice') as r`,
  [WS, juiceItem]);
st = await itemState(juiceItem);
eq(st.value_paise, 34000, "value adjustment applied");
eq(st.uncosted_qty_milli, 9750, "value-only movement leaves pool");
// flag is derived: direct writes cannot diverge it from the pool
await as(U.manager, `update public.inventory_items set uncosted=false where id=$1`, [juiceItem]);
st = await itemState(juiceItem);
assert(st.uncosted === true, "trigger keeps uncosted = pool>0");

// ---- checkout snapshot: partial pool direct sale
const juiceSale = await checkout(U.cashier, [{ product_id: juice, quantity: 2 }], "sale-juice-post");
snap = await snapOf(juiceSale.order_id, juice);
eq(snap.cogs_paise, 5667, "juice COGS 34000*2/12");
eq(snap.known_cogs_paise, 0, "known 0: line consumed uncosted qty");
eq(snap.uncosted_qty_milli, 1625, "uncosted consumed 9750*2/12");
assert(snap.uncosted === true, "snapshot uncosted from pool depletion");
eq(snap.lines[0].uncosted_qty_milli, 1625, "line uncosted qty");
eq(snap.lines[0].known_cost_paise, 0, "line known cost 0");
st = await itemState(juiceItem);
eq(st.uncosted_qty_milli, 8125, "pool after sale");
// refund restock (valued) does not grow pool; legacy flag write neutralised
const juiceItemRow = await orderItemId(juiceSale.order_id, juice);
const jr = (await one(U.manager,
  `select public.pos_refund_partial($1,$2::jsonb,'returned',$3,'upi','refund-juice-post') as r`,
  [juiceSale.order_id, JSON.stringify([{ order_item_id: juiceItemRow, quantity: 1, restock_quantity: 1, condition: "resellable" }]), till])).r;
eq(jr.cogs_restored_paise, 2834, "restock cumulative COGS share");
st = await itemState(juiceItem);
eq(st.on_hand_milli, 11000, "juice restocked");
eq(st.uncosted_qty_milli, 8125, "valued restock leaves pool");

// ---- recipe sale mixing costed + uncosted ingredients
const sugar = await mkItem("Sugar", "ingredient", "g");
await one(U.manager,
  `select public.post_opening_stock($1,$2,1000000,0,'2026-12-16','legacy sugar','open-sugar') as r`,
  [WS, sugar]);
const cocoa = await mkItem("Cocoa", "ingredient", "g");
await receipt(cocoa, 1000, "kg", 50000, "gr-cocoa");            // 1kg, 50000p
const hotChoc = await mkProduct("Hot Chocolate", 12000, 500, null);
const hcRec = (await one(U.manager,
  `select public.pos_recipe_create_draft($1,$2,1000,$3::jsonb,'rec-hc-1') as r`,
  [WS, hotChoc, JSON.stringify([{ item_id: cocoa, qty_milli: 20000 }, { item_id: sugar, qty_milli: 10000 }])])).r;
await one(U.manager, `select public.pos_recipe_activate($1) as r`, [hcRec.recipe_id]);
const hcSale = await checkout(U.cashier, [{ product_id: hotChoc, quantity: 1 }], "sale-hc-1");
snap = await snapOf(hcSale.order_id, hotChoc);
eq(snap.cogs_paise, 1000, "hot choc COGS = cocoa only");
eq(snap.known_cogs_paise, 1000, "known = fully-costed ingredient lines");
eq(snap.uncosted_qty_milli, 10000, "uncosted sugar qty consumed");
assert(snap.uncosted === true, "mixed sale flagged uncosted");
const capSale = await checkout(U.cashier, [{ product_id: cappuccino, quantity: 1 }], "sale-cap-post");
snap = await snapOf(capSale.order_id, cappuccino);
eq(snap.cogs_paise, 2415, "cappuccino COGS post");
eq(snap.known_cogs_paise, 2415, "fully costed known = cogs");
eq(snap.uncosted_qty_milli, 0, "fully costed uncosted qty 0");
assert(snap.uncosted === false, "fully costed not flagged");
const legacy2 = await mkProduct("Legacy Two", 6000, 0, 3);
const legacySale = await checkout(U.cashier, [{ product_id: legacy2, quantity: 1 }], "sale-legacy-post");
snap = await snapOf(legacySale.order_id, legacy2);
eq(snap.known_cogs_paise, 0, "legacy known 0");
eq(snap.uncosted_qty_milli, 1000, "legacy uncosted qty = units x1000");

// ---- zero quantity empties the pool
const temp = await mkItem("Temp Cups", "consumable", "pcs");
await one(U.manager,
  `select public.post_opening_stock($1,$2,2000,0,'2026-12-16','legacy cups','open-temp') as r`,
  [WS, temp]);
st = await itemState(temp);
eq(st.uncosted_qty_milli, 2000, "temp pool seeded by zero-value opening");
await waste(temp, 2000, "other", "waste-temp");
st = await itemState(temp);
eq(st.on_hand_milli, 0, "temp emptied");
eq(st.uncosted_qty_milli, 0, "zero qty pool 0");
assert(st.uncosted === false, "zero qty flag cleared");

// ---- stock counts: snapshot, variance on current, stale, surplus
st = await itemState(cocoa);
eq(st.on_hand_milli, 980000, "cocoa on hand before count");
const cocoaCount = (await one(U.manager,
  `select public.pos_stock_count_start($1,'2026-12-16',$2::jsonb,'weekly','count-cocoa') as r`,
  [WS, JSON.stringify([{ item_id: cocoa, counted_qty_milli: 880000 }])])).r;
eq(cocoaCount.lines[0].expected_qty_milli, 980000, "expected snapshot at start");
await waste(cocoa, 30000, "spillage", "waste-cocoa");           // intervening out
const cocoaApproved = (await one(U.manager,
  `select public.pos_stock_count_approve($1,'count-cocoa-approve') as r`,
  [cocoaCount.stock_count_id])).r;
const cocoaVar = cocoaApproved.variance[0];
eq(cocoaVar.expected_qty_milli, 980000, "variance expected = snapshot");
eq(cocoaVar.delta_qty_milli, -100000, "variance counted - expected_at_start");
eq(cocoaVar.current_qty_milli_at_approval, 950000, "current at approval recorded");
eq(cocoaVar.resulting_qty_milli, 850000, "variance applied to current, sale stands");
eq(cocoaVar.value_paise, -5000, "variance value at current WAC");
st = await itemState(cocoa);
eq(st.on_hand_milli, 850000, "cocoa resulting on hand");
const cocoaReplay = (await one(U.manager,
  `select public.pos_stock_count_approve($1,'count-cocoa-approve') as r`,
  [cocoaCount.stock_count_id])).r;
assert(cocoaReplay.idempotent_replay === true, "count approve replay");
// stale: counted 0 vs expected 990000, then stock drops before approval
const sugarCount = (await one(U.manager,
  `select public.pos_stock_count_start($1,'2026-12-16',$2::jsonb,'','count-sugar') as r`,
  [WS, JSON.stringify([{ item_id: sugar, counted_qty_milli: 0 }])])).r;
await waste(sugar, 10000, "preparation_loss", "waste-sugar");
await fails("stale count approval rejected", U.manager,
  `select public.pos_stock_count_approve($1,'count-sugar-approve')`, [sugarCount.stock_count_id]);
let countRow = await one(U.manager,
  `select status from public.pos_stock_counts where id=$1`, [sugarCount.stock_count_id]);
assert(countRow.status === "open", "stale count stays open");
st = await itemState(sugar);
eq(st.on_hand_milli, 980000, "stale approval changed nothing");
await fails("cashier count approve denied", U.cashier,
  `select public.pos_stock_count_approve($1,'count-sugar-cash')`, [sugarCount.stock_count_id]);
// surplus into zero stock grows the pool
const tempCount = (await one(U.manager,
  `select public.pos_stock_count_start($1,'2026-12-16',$2::jsonb,'','count-temp') as r`,
  [WS, JSON.stringify([{ item_id: temp, counted_qty_milli: 3000 }])])).r;
eq(tempCount.lines[0].expected_qty_milli, 0, "temp expected snapshot 0");
await one(U.manager, `select public.pos_stock_count_approve($1,'count-temp-approve') as r`,
  [tempCount.stock_count_id]);
st = await itemState(temp);
eq(st.on_hand_milli, 3000, "temp surplus applied");
eq(st.uncosted_qty_milli, 3000, "surplus into zero stock is uncosted pool");
assert(st.uncosted === true, "temp flagged uncosted");
// pre-closure count fallback: expected = current at approval
const beansApproved = (await one(U.manager,
  `select public.pos_stock_count_approve($1,'count-beans-approve') as r`,
  [beansCountPre.stock_count_id])).r;
// beans: 4810000 at count start, minus 18000 for the post cappuccino sale
eq(beansApproved.variance[0].expected_qty_milli, 4792000, "legacy count expected = current");
eq(beansApproved.variance[0].delta_qty_milli, 13000, "legacy count delta vs current");

// ---- wastage kind superset
await waste(milk, 1000, "expired", "waste-milk-expired");
await waste(milk, 1000, "staff_meal", "waste-milk-staff");
await waste(milk, 1000, "comp", "waste-milk-comp");
await fails("invalid wastage kind denied", U.manager,
  `select public.pos_wastage_post($1,$2,1000,'theft','2026-12-16','x','waste-bad')`, [WS, milk]);
await fails("cashier wastage denied", U.cashier,
  `select public.pos_wastage_post($1,$2,1000,'spoilage','2026-12-16','x','waste-cash')`, [WS, milk]);
const kindRows = (await as(U.manager,
  `select distinct source_type from public.stock_movements
   where workspace_id=$1 and type='wastage'`, [WS])).rows.map((r) => r.source_type).sort();
for (const k of ["spoilage","expired","damaged","preparation_loss","spillage","staff_meal","comp","other"])
  assert(kindRows.includes(`wastage:${k}`), `wastage kind present: ${k}`);
const damageReplay = await waste(beans, 10000, "damage", "waste-beans-damage");
assert(damageReplay.idempotent_replay === true && damageReplay.kind === "damaged",
  "legacy damage replay normalised");

// ---- recipe archive
const mocha = await mkProduct("Mocha", 14000, 500, null);
const mocha1 = (await one(U.manager,
  `select public.pos_recipe_create_draft($1,$2,1000,$3::jsonb,'rec-mocha-1') as r`,
  [WS, mocha, JSON.stringify([{ item_id: milk, qty_milli: 100000 }])])).r;
await one(U.manager, `select public.pos_recipe_activate($1) as r`, [mocha1.recipe_id]);
const mocha2 = (await one(U.manager,
  `select public.pos_recipe_create_draft($1,$2,1000,$3::jsonb,'rec-mocha-2') as r`,
  [WS, mocha, JSON.stringify([{ item_id: milk, qty_milli: 120000 }])])).r;
await one(U.manager, `select public.pos_recipe_activate($1) as r`, [mocha2.recipe_id]);
const archSuperseded = (await one(U.manager,
  `select public.pos_recipe_archive($1) as r`, [mocha1.recipe_id])).r;
assert(archSuperseded.status === "archived" && archSuperseded.previous_status === "superseded",
  "superseded recipe archived");
await fails("archive active sellable recipe denied", U.manager,
  `select public.pos_recipe_archive($1)`, [mocha2.recipe_id]);
await fails("cashier recipe archive denied", U.cashier,
  `select public.pos_recipe_archive($1)`, [mocha2.recipe_id]);
await fails("archive missing recipe denied", U.manager,
  `select public.pos_recipe_archive($1)`, ["99999999-9999-9999-9999-999999999999"]);
const capDraft = (await one(U.manager,
  `select public.pos_recipe_create_draft($1,$2,1000,$3::jsonb,'rec-cap-2') as r`,
  [WS, cappuccino, JSON.stringify([{ item_id: milk, qty_milli: 160000 }])])).r;
const archDraft = (await one(U.manager,
  `select public.pos_recipe_archive($1) as r`, [capDraft.recipe_id])).r;
assert(archDraft.previous_status === "draft", "draft recipe archived");
await as(U.manager, `update public.pos_products set is_available=false where id=$1`, [mocha]);
const archActive = (await one(U.manager,
  `select public.pos_recipe_archive($1) as r`, [mocha2.recipe_id])).r;
assert(archActive.previous_status === "active", "active recipe of unavailable product archived");
const archReplay = (await one(U.manager,
  `select public.pos_recipe_archive($1) as r`, [mocha2.recipe_id])).r;
assert(archReplay.idempotent_replay === true, "re-archive is idempotent no-op");
const archAudits = (await one(U.manager,
  `select count(*)::int as n from public.audit_records
   where workspace_id=$1 and action='pos.recipe_archived' and entity_id=$2`,
  [WS, mocha2.recipe_id])).n;
eq(archAudits, 1, "exactly one archive audit");
await as(U.manager, `update public.pos_products set is_available=true where id=$1`, [mocha]);
await fails("checkout without active recipe denied", U.cashier,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','upi',null,$3,'sale-mocha-arch')`,
  [WS, JSON.stringify([{ product_id: mocha, quantity: 1 }]), till]);

// ---- cutover includes archived products, exactly once
const cut = (await one(U.manager,
  `select public.pos_migrate_product_stock($1,'2026-12-16','cutover-post') as r`, [WS])).r;
console.log("cutover", JSON.stringify(cut));
eq(cut.migrated_direct, 4, "cutover direct incl archived (cake, soup, 2 legacy)");
eq(cut.migrated_untracked, 1, "cutover untracked archived tea");
eq(cut.total_units_migrated, 13, "cutover units 4+6+1+2");
const cakeProd = await one(U.manager,
  `select costing_mode,stock_quantity,inventory_item_id,archived_at from public.pos_products where id=$1`, [oldCake]);
assert(cakeProd.costing_mode === "direct" && cakeProd.stock_quantity === null,
  "archived cake migrated direct, counter cleared");
st = await itemState(cakeProd.inventory_item_id);
eq(st.on_hand_milli, 4000, "cake opening qty converted");
eq(st.uncosted_qty_milli, 4000, "cake opening fully uncosted pool");
assert(String(st.archived_at) === String(cakeProd.archived_at),
  "new item inherits product archived_at");
const soupProd = await one(U.manager,
  `select costing_mode,stock_quantity,inventory_item_id from public.pos_products where id=$1`, [oldSoup]);
assert(soupProd.costing_mode === "direct" && soupProd.stock_quantity === null
  && soupProd.inventory_item_id === soupItem, "archived soup migrated onto existing item");
st = await itemState(soupItem);
eq(st.on_hand_milli, 0, "existing item gets no opening (no double count)");
assert(new Date(st.archived_at).toISOString() === "2026-11-01T10:00:00.000Z",
  "existing archived item archived_at preserved");
const teaProd = await one(U.manager,
  `select costing_mode,archived_at from public.pos_products where id=$1`, [oldTea]);
assert(teaProd.costing_mode === "untracked" && teaProd.archived_at !== null,
  "archived tea untracked, still archived");
const cut2 = (await one(U.manager,
  `select public.pos_migrate_product_stock($1,'2026-12-17','cutover-post-2') as r`, [WS])).r;
eq(cut2.migrated_direct + cut2.migrated_untracked, 0, "cutover exactly once incl archived");
eq(cut2.skipped_already_migrated, 10, "second cutover skips whole catalogue");
const cutReplay = (await one(U.manager,
  `select public.pos_migrate_product_stock($1,'2026-12-16','cutover-post') as r`, [WS])).r;
assert(cutReplay.idempotent_replay === true && cutReplay.migrated_direct == 4, "cutover replay");
// reactivation cannot bypass: product back, item still archived
await as(U.manager, `update public.pos_products set archived_at=null where id=$1`, [oldCake]);
await fails("reactivated product blocked by archived item", U.cashier,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','upi',null,$3,'sale-cake-early')`,
  [WS, JSON.stringify([{ product_id: oldCake, quantity: 1 }]), till]);
await as(U.manager, `update public.inventory_items set archived_at=null where id=$1`,
  [cakeProd.inventory_item_id]);
const cakeSale = await checkout(U.cashier, [{ product_id: oldCake, quantity: 1 }], "sale-cake-post");
snap = await snapOf(cakeSale.order_id, oldCake);
eq(snap.known_cogs_paise, 0, "reactivated cake known 0");
eq(snap.uncosted_qty_milli, 1000, "reactivated cake uncosted qty");
st = await itemState(cakeProd.inventory_item_id);
eq(st.on_hand_milli, 3000, "cake consumed from inventory, not legacy counter");
eq(st.uncosted_qty_milli, 3000, "cake pool depletes with sale");

// ---- grants / reconciliation
const priv = await one(U.manager,
  `select has_function_privilege('authenticated','public.pos_recipe_archive(uuid)','execute') as auth_ok,
          has_function_privilege('anon','public.pos_recipe_archive(uuid)','execute') as anon_ok,
          has_function_privilege('anon','public.pos_wastage_post(uuid,uuid,bigint,text,date,text,text)','execute') as anon_waste`);
assert(priv.auth_ok === true && priv.anon_ok === false && priv.anon_waste === false,
  "archive grant authenticated only, anon revoked");
const rec = (await as(U.manager,
  `select count(*)::int as n, bool_and(balanced) as ok from public.inventory_reconciliation where workspace_id=$1`, [WS])).rows[0];
console.log("reconciliation", rec);
assert(rec.ok === true, "reconciliation balanced");
const val = await one(U.manager,
  `select uncosted_qty_milli,uncosted from public.inventory_valuation where item_id=$1`, [juiceItem]);
eq(val.uncosted_qty_milli, 8125, "valuation view exposes pool");
console.log(process.exitCode ? "SOME FAILURES" : "ALL PASS");
