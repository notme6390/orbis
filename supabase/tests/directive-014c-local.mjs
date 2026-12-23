// Directive 014C embedded-Postgres authorization verification.
// Fictional data only; never connects to a Supabase project. Applies every
// migration in filename order (1-17) to PGlite, then exercises RLS as the
// `authenticated` role (not superuser) plus the new scoped RPCs.
// Run: node supabase/tests/directive-014c-local.mjs
// Requires @electric-sql/pglite devDependency (npm install).
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";


const db = new PGlite({ extensions: { pgcrypto } });
await db.exec(`create role anon; create role authenticated; create role service_role;
create schema auth;
create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
create or replace function auth.uid() returns uuid language sql stable as
$$ select nullif(current_setting('test.uid', true), '')::uuid $$;`);

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
for (const f of fs.readdirSync(dir).sort()) {
  try { await db.exec(fs.readFileSync(path.join(dir, f), "utf8")); console.log("OK", f); }
  catch (e) { console.log("FAIL", f, e.message); process.exit(1); }
}
// Migration 17 is written to be safely re-runnable (drop-if-exists policies,
// create-or-replace functions/view, index if not exists).
try {
  await db.exec(fs.readFileSync(
    path.join(dir, "20261221000100_directive_014c_authorization.sql"), "utf8"));
  console.log("OK migration 17 re-run");
} catch (e) { console.log("FAIL migration 17 re-run", e.message); process.exit(1); }

const U = {
  owner: "11111111-1111-1111-1111-111111111111",
  admin: "22222222-2222-2222-2222-222222222222",
  manager: "33333333-3333-3333-3333-333333333333",
  cashierA: "44444444-4444-4444-4444-444444444444",
  cashierB: "55555555-5555-5555-5555-555555555555",
  outsider: "66666666-6666-6666-6666-666666666666",
  member: "77777777-7777-7777-7777-777777777777",
};
for (const [k, id] of Object.entries(U))
  await db.query(`insert into auth.users(id, email) values($1, $2)`, [id, `${k}@example.com`]);

let passed = 0, failed = 0;
const assert = (c, l) => { console.log(l, c ? "PASS" : "FAIL"); c ? passed++ : failed++; };
const eq = (a, b, l) => assert(Number(a) === Number(b), `${l} (got ${a}, want ${b})`);

// Run as a real authenticated user so RLS + grants apply.
const as = async (uid, sql, p = []) => {
  await db.query(`select set_config('test.uid', $1, false)`, [uid]);
  await db.exec(`set role authenticated`);
  try { return await db.query(sql, p); }
  finally { await db.exec(`reset role`); }
};
const one = async (uid, sql, p) => (await as(uid, sql, p)).rows[0];
const count = async (uid, sql, p) => Number((await one(uid, sql, p)).n);
const fails = async (l, uid, sql, p) => {
  try { await as(uid, sql, p); console.log(l, "FAIL succeeded"); failed++; }
  catch (e) { console.log(l, "denied:", String(e.message).slice(0, 90)); passed++; }
};
// Superuser fixture/query helpers (RLS bypassed; setup + ground truth only).
const su = async (sql, p = []) => {
  // Superuser fixture must not impersonate the last authenticated user
  // (owner-only timezone/cutoff triggers key off auth.uid()).
  await db.query(`select set_config('test.uid', '', false)`);
  return (await db.query(sql, p)).rows;
};
const suOne = async (sql, p) => (await su(sql, p))[0];

// ---- fixtures -------------------------------------------------------------
const WS = (await one(U.owner,
  `select public.create_workspace('business', '014C Cafe', 'ws-014c', 'Asia/Kolkata') as id`)).id;
await su(`insert into public.workspace_memberships(workspace_id, user_id, role) values
  ($1,$2,'admin'),($1,$3,'manager'),($1,$4,'cashier'),($1,$5,'cashier')`,
  [WS, U.admin, U.manager, U.cashierA, U.cashierB]);
await su(`insert into public.business_profiles(workspace_id, display_name, business_day_cutoff)
          values($1, '014C Cafe', '00:00')`, [WS]);
const today = (await one(U.cashierA,
  `select public.pos_current_business_date($1)::text as d`, [WS])).d;
assert(/^\d{4}-\d{2}-\d{2}$/.test(today), `server business date resolves (${today})`);
assert((await one(U.outsider,
  `select public.pos_current_business_date($1) as d`, [WS])).d === null,
  "non-member business date is null");
// Timezone + cutoff wiring: helper must equal the checkout formula.
await su(`update public.workspaces set timezone='UTC' where id=$1`, [WS]);
await su(`update public.business_profiles set business_day_cutoff='23:59' where workspace_id=$1`, [WS]);
const cutoffExpected = (await suOne(
  `select ((now() at time zone 'UTC') - '23:59'::time)::date::text as d`)).d;
const cutoffActual = (await one(U.cashierA,
  `select public.pos_current_business_date($1)::text as d`, [WS])).d;
assert(cutoffActual === cutoffExpected,
  `business date honours workspace timezone + cutoff (${cutoffActual})`);
await su(`update public.workspaces set timezone='Asia/Kolkata' where id=$1`, [WS]);
await su(`update public.business_profiles set business_day_cutoff='00:00' where workspace_id=$1`, [WS]);

const till = (await suOne(`insert into public.financial_accounts(workspace_id, name, account_type, kind)
  values($1,'Till','cash','asset') returning id`, [WS])).id;
const card = (await suOne(`insert into public.financial_accounts(workspace_id, name, account_type, kind)
  values($1,'Card','credit_card','liability') returning id`, [WS])).id;
const product = (await suOne(`insert into public.pos_products(workspace_id, name, price_paise, tax_rate_basis_points, stock_quantity)
  values($1,'Coffee',5000,0,null) returning id`, [WS])).id;
await su(`insert into public.pos_products(workspace_id, name, price_paise, stock_quantity)
          values($1,'Sold Out Cake',7000,0)`, [WS]);

const mkOrder = async (creator, date, total, key) => {
  const o = (await suOne(`insert into public.pos_orders(
      workspace_id, status, subtotal_paise, discount_paise, taxable_paise, tax_paise,
      total_paise, business_date, idempotency_key, created_by)
    values($1,'completed',$2,0,$2,0,$2,$3::date,$4,$5) returning id`,
    [WS, total, date, key, creator])).id;
  await su(`insert into public.pos_order_items(workspace_id, order_id, product_id, product_name,
      unit_price_paise, quantity, line_subtotal_paise, tax_rate_basis_points, tax_paise, line_total_paise)
    values($1,$2,$3,'Coffee',$4,1,$4,0,0,$4)`, [WS, o, product, total]);
  await su(`insert into public.pos_payments(workspace_id, order_id, method, amount_paise, recorded_by)
    values($1,$2,'cash',$3,$4)`, [WS, o, total, creator]);
  await su(`insert into public.pos_invoices(workspace_id, order_id, series, sequence_value, invoice_number, snapshot)
    values($1,$2,'INV',$3,$4,'{}'::jsonb)`,
    [WS, o, Number(key.replace(/\D/g, "")), `INV-${key}`]);
  return o;
};
const yesterday = (await suOne(`select ($1::date - 1)::text as d`, [today])).d;
const ordA = await mkOrder(U.cashierA, today, 10000, "ord1");
const ordB = await mkOrder(U.cashierB, today, 20000, "ord2");
const ordOld = await mkOrder(U.cashierA, yesterday, 30000, "ord3");
const ordMgr = await mkOrder(U.manager, today, 40000, "ord4");
await su(`insert into public.pos_invoice_sequences(workspace_id, series, period_key, next_value)
          values($1,'INV','',100)`, [WS]);

// Ledger: operational vs balance-forming types.
const mkTx = async (type, amount, key, reversalOf = null) => {
  const t = (await suOne(`insert into public.transactions(
      workspace_id, type, occurred_on, idempotency_key, created_by, reversal_of_id)
    values($1,$2,$3::date,$4,$5,$6) returning id`,
    [WS, type, today, key, U.owner, reversalOf])).id;
  await su(`insert into public.entries(workspace_id, transaction_id, account_id, amount_paise)
            values($1,$2,$3,$4)`, [WS, t, till, amount]);
  return t;
};
const txOpening = await mkTx("opening", 100000, "tx-opening");
await mkTx("sale", 70000, "tx-sale");
await mkTx("business_expense", -5000, "tx-expense");
await mkTx("supplier_payment", -8000, "tx-supplier");
await mkTx("transfer", 1000, "tx-transfer");
await mkTx("owner_draw_out", -20000, "tx-owner");
await mkTx("reversal", -100000, "tx-rev-opening", txOpening);
const txSale2 = await mkTx("sale", 3000, "tx-sale2");
await mkTx("reversal", -3000, "tx-rev-sale", txSale2);

await su(`insert into public.audit_records(workspace_id, actor_id, action, entity_type) values
  ($1,$2,'pos.checkout','pos_order'),($1,$2,'staff.invited','staff_invitation'),
  ($1,$2,'owner_transfer.posted','owner_transfer_group')`, [WS, U.owner]);

for (let i = 1; i <= 12; i++)
  await su(`insert into public.pos_customers(workspace_id, name, phone, email, notes)
            values($1,$2,$3,$4,'private note')`,
    [WS, `Test Customer ${String(i).padStart(2, "0")}`, `98765432${String(i).padStart(2, "0")}`,
     `customer${i}@example.com`]);

const supplier = (await suOne(`insert into public.pos_suppliers(workspace_id, name, created_by)
  values($1,'Dairy',$2) returning id`, [WS, U.manager])).id;
const receipt = (await suOne(`insert into public.goods_receipts(
    workspace_id, supplier_id, received_on, due_on, payment_terms_days_snapshot,
    goods_paise, tax_paise, total_payable_paise, received_by, idempotency_key, payload_hash)
  values($1,$2,$3::date,$3::date,0,9000,0,9000,$4,'gr-014c','h') returning id`,
  [WS, supplier, today, U.manager])).id;
await su(`insert into public.inventory_items(workspace_id, name, kind, base_unit,
    on_hand_milli, value_paise, reorder_level_milli, created_by)
  values($1,'Milk','ingredient','ml',500,12345,1000,$2)`, [WS, U.manager]);

// ---- order scope ----------------------------------------------------------
eq(await count(U.cashierA, `select count(*) n from public.pos_orders where workspace_id=$1`, [WS]), 0,
  "cashierA direct pos_orders read is closed (ORB-106, RPC only)");
eq((await as(U.cashierA, `select * from public.pos_orders_for_caller($1)`, [WS])).rows.length, 1,
  "cashierA RPC sees only own current-day order");
eq(await count(U.cashierA, `select count(*) n from public.pos_order_items where workspace_id=$1`, [WS]), 1,
  "cashierA items inherit order scope");
eq(await count(U.cashierA, `select count(*) n from public.pos_payments where workspace_id=$1`, [WS]), 1,
  "cashierA payments inherit order scope");
eq(await count(U.cashierA, `select count(*) n from public.pos_invoices where workspace_id=$1`, [WS]), 1,
  "cashierA invoices inherit order scope");
for (const [label, uid] of [["manager", U.manager], ["admin", U.admin], ["owner", U.owner]])
  eq(await count(uid, `select count(*) n from public.pos_orders where workspace_id=$1`, [WS]), 4,
    `${label} sees all orders`);
eq(await count(U.outsider, `select count(*) n from public.pos_orders where workspace_id=$1`, [WS]), 0,
  "outsider sees no orders");

// ---- ledger / accounts / balances / audit ---------------------------------
for (const t of ["transactions", "entries", "categories",
                 "pos_customers", "audit_records", "account_balances", "inventory_valuation"])
  eq(await count(U.cashierA, `select count(*) n from public.${t} where workspace_id=$1`, [WS]), 0,
    `cashier sees no ${t}`);
eq(await count(U.cashierA, `select count(*) n from public.workspace_memberships where workspace_id=$1`, [WS]), 1,
  "cashier sees only own membership row");
eq(await count(U.cashierA, `select count(*) n from public.financial_accounts where workspace_id=$1`, [WS]), 1,
  "cashier direct accounts = active asset settlement names only (ORB-107)");
eq(await count(U.cashierA, `select count(*) n from public.financial_accounts where workspace_id=$1 and kind='liability'`, [WS]), 0,
  "cashier cannot see liability accounts");
const mgrTx = (await as(U.manager,
  `select type from public.transactions where workspace_id=$1 order by idempotency_key`, [WS]))
  .rows.map(r => r.type);
assert(JSON.stringify(mgrTx) === JSON.stringify(
  ["business_expense", "reversal", "sale", "sale", "supplier_payment"]),
  `manager ledger is operational only (got ${mgrTx})`);
eq(await count(U.manager, `select count(*) n from public.entries where workspace_id=$1`, [WS]), 5,
  "manager entries match operational headers");
eq(await count(U.manager, `select count(*) n from public.account_balances where workspace_id=$1`, [WS]), 0,
  "manager gets no business balances");
eq(await count(U.admin, `select count(*) n from public.account_balances where workspace_id=$1`, [WS]), 0,
  "admin gets no business balances");
eq(await count(U.manager, `select count(*) n from public.audit_records where workspace_id=$1`, [WS]), 0,
  "manager gets no audit rows");
eq(await count(U.admin, `select count(*) n from public.audit_records where workspace_id=$1`, [WS]), 1,
  "admin audit limited to staff rows");
assert((await count(U.owner, `select count(*) n from public.audit_records where workspace_id=$1`, [WS])) >= 3,
  "owner sees audit rows");
const ownerBal = await one(U.owner,
  `select balance_paise from public.account_balances where account_id=$1`, [till]);
eq(ownerBal.balance_paise, 100000 + 70000 - 5000 - 8000 + 1000 - 20000 - 100000 + 3000 - 3000,
  "owner balance is complete");

// ---- reporting ------------------------------------------------------------
await fails("cashier profitability", U.cashierA,
  `select public.pos_profitability_report($1,'2020-01-01','2100-01-01')`, [WS]);
const prof = (await one(U.manager,
  `select public.pos_profitability_report($1,'2020-01-01','2100-01-01') as r`, [WS])).r;
assert(prof && typeof prof === "object", "manager profitability allowed");
const ageing = (await one(U.admin,
  `select public.supplier_ageing_report($1,$2::date) as r`, [WS, today])).r;
eq(ageing.total_outstanding_paise, 9000, "admin supplier ageing allowed");
await fails("manager P&L", U.manager,
  `select public.management_pnl_report($1,'2020-01-01','2100-01-01')`, [WS]);
await fails("admin P&L", U.admin,
  `select public.management_pnl_report($1,'2020-01-01','2100-01-01')`, [WS]);
await fails("cashier P&L", U.cashierA,
  `select public.management_pnl_report($1,'2020-01-01','2100-01-01')`, [WS]);
const pnl = (await one(U.owner,
  `select public.management_pnl_report($1,'2020-01-01','2100-01-01') as r`, [WS])).r;
assert(pnl && "net_operating_profit_fully_costed_basis_paise" in pnl, "owner P&L allowed");
await fails("cashier receipt_open direct", U.cashierA,
  `select public.receipt_open_paise($1)`, [receipt]);
eq((await one(U.manager, `select public.supplier_outstanding_paise($1,$2) as v`,
  [WS, supplier])).v, 9000, "manager supplier outstanding still works");

// ---- settlement / low stock ----------------------------------------------
const settle = (await as(U.cashierA, `select * from public.pos_settlement_accounts($1)`, [WS])).rows;
eq(settle.length, 1, "cashier settlement picker returns asset accounts only");
assert(settle[0].account_id === till && !("balance_paise" in settle[0]),
  "settlement row has identity, no balance");
await fails("outsider settlement accounts", U.outsider,
  `select * from public.pos_settlement_accounts($1)`, [WS]);
const low = (await as(U.cashierA, `select * from public.pos_low_stock_status($1)`, [WS])).rows;
assert(low.some(r => r.item_name === "Milk" && r.stock_status === "low_stock")
    && low.some(r => r.item_name === "Sold Out Cake" && r.stock_status === "out_of_stock"),
  `low-stock status rows present (${JSON.stringify(low)})`);
assert(low.every(r => !("on_hand_milli" in r) && !("value_paise" in r) && !("stock_quantity" in r)),
  "low-stock rows carry no quantities/costs");

// ---- customers ------------------------------------------------------------
const lookup = (await as(U.cashierA,
  `select * from public.pos_customer_lookup($1,'Test Customer',50)`, [WS])).rows;
eq(lookup.length, 10, "customer lookup is bounded to 10");
assert(lookup.every(r => r.masked_phone.startsWith("••••••") && !r.masked_phone.includes("987654")),
  "customer lookup phones are masked");
assert(lookup.every(r => !("email" in r) && !("notes" in r) && !("phone" in r)),
  "customer lookup returns minimum fields");
await fails("customer lookup short query (no bulk)", U.cashierA,
  `select * from public.pos_customer_lookup($1,'',50)`, [WS]);
await fails("outsider customer lookup", U.outsider,
  `select * from public.pos_customer_lookup($1,'Test',10)`, [WS]);
const byPhone = (await as(U.cashierA,
  `select * from public.pos_customer_lookup($1,'543201',10)`, [WS])).rows;
eq(byPhone.length, 1, "customer lookup by phone digits");

const created = (await one(U.cashierA,
  `select public.pos_create_customer($1,'Walk In','9000000001','walk@example.com','note') as r`,
  [WS])).r;
assert(created.customer_id && created.masked_phone.endsWith("01"), "cashier create customer RPC");
const createdRow = await suOne(`select email, notes from public.pos_customers where id=$1`,
  [created.customer_id]);
assert(createdRow.email === "" && createdRow.notes === "",
  "cashier-created customer minimised to name+phone");
// Old client direct insert (no RETURNING) still works for cashier.
await as(U.cashierA, `insert into public.pos_customers(workspace_id, name, phone, email)
                      values($1,'Legacy Insert','9000000002','legacy@example.com')`, [WS]);
const legacyRow = await suOne(
  `select email, notes from public.pos_customers where workspace_id=$1 and name='Legacy Insert'`, [WS]);
assert(legacyRow.email === "" && legacyRow.notes === "",
  "cashier direct customer insert preserved but minimised (ORB-106)");

const custId = lookup[0].customer_id;
await one(U.cashierA, `select public.pos_attach_customer($1,$2) as r`, [ordA, custId]);
const snap = (await suOne(`select customer_snapshot as s from public.pos_orders where id=$1`, [ordA])).s;
assert(snap.phone.startsWith("••••••") && snap.email === "",
  "cashier attach snapshot is masked");
await fails("cashier attach to other cashier order", U.cashierA,
  `select public.pos_attach_customer($1,$2)`, [ordB, custId]);
await fails("cashier attach to own previous-day order", U.cashierA,
  `select public.pos_attach_customer($1,$2)`, [ordOld, custId]);
await one(U.manager, `select public.pos_attach_customer($1,$2) as r`, [ordMgr, custId]);
const mgrSnap = (await suOne(`select customer_snapshot as s from public.pos_orders where id=$1`, [ordMgr])).s;
assert(mgrSnap.email.includes("@example.com"), "manager attach snapshot unchanged");

// ---- product admin backend (ORB-095) --------------------------------------
await fails("cashier product insert", U.cashierA,
  `insert into public.pos_products(workspace_id, name, price_paise) values($1,'Nope',100)`, [WS]);
await as(U.manager, `insert into public.pos_products(workspace_id, name, price_paise)
                     values($1,'Manager Product',100)`, [WS]);
assert(true, "manager product insert allowed");

// ---- checkout + dashboard --------------------------------------------------
const sale = (await one(U.cashierA,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',5000,$3,'sale-014c') as r`,
  [WS, JSON.stringify([{ product_id: product, quantity: 1 }]), settle[0].account_id])).r;
assert(sale.order_id && Number(sale.total_paise) === 5000, "cashier checkout still works");
eq((await as(U.cashierA, `select * from public.pos_orders_for_caller($1)`, [WS])).rows.length, 2,
  "cashier sees new own order immediately");

const dashC = (await one(U.cashierA, `select public.pos_dashboard_summary($1) as r`, [WS])).r;
assert(dashC.scope === "own_current_business_day" && dashC.store_today === null
    && dashC.balances === null, "cashier dashboard scope/nulls");
eq(dashC.my_sales_today.order_count, 2, "cashier My sales today count");
eq(dashC.my_sales_today.gross_total_paise, 15000, "cashier My sales today gross");
eq(dashC.my_sales_today.by_payment_method.cash, 15000, "cashier My sales by method");
const dashM = (await one(U.manager, `select public.pos_dashboard_summary($1) as r`, [WS])).r;
eq(dashM.store_today.gross_total_paise, 75000, "manager store today gross");
assert(dashM.balances === null, "manager dashboard has no balances");
const dashO = (await one(U.owner, `select public.pos_dashboard_summary($1) as r`, [WS])).r;
assert(dashO.balances && Array.isArray(dashO.balances.accounts), "owner dashboard balances present");
await fails("outsider dashboard", U.outsider, `select public.pos_dashboard_summary($1)`, [WS]);

// ---- personal isolation -----------------------------------------------------
const personal = (await suOne(
  `select id from public.workspaces where type='personal' and created_by=$1`, [U.owner])).id;
await su(`insert into public.workspace_memberships(workspace_id, user_id, role)
          values($1,$2,'member')`, [personal, U.member]);
const perAcc = (await suOne(`insert into public.financial_accounts(workspace_id, name, account_type, kind)
  values($1,'Personal Bank','bank','asset') returning id`, [personal])).id;
const perTx = async (type, amount, key) => {
  const t = (await suOne(`insert into public.transactions(
      workspace_id, type, occurred_on, idempotency_key, created_by)
    values($1,$2,$3::date,$4,$5) returning id`, [personal, type, today, key, U.owner])).id;
  await su(`insert into public.entries(workspace_id, transaction_id, account_id, amount_paise)
            values($1,$2,$3,$4)`, [personal, t, perAcc, amount]);
};
await perTx("income", 50000, "per-income");
await perTx("owner_contribution_in", 20000, "per-owner");
eq(await count(U.member, `select count(*) n from public.transactions where workspace_id=$1`, [personal]), 1,
  "personal member excludes owner-transfer rows");
eq(await count(U.member, `select count(*) n from public.account_balances where workspace_id=$1`, [personal]), 1,
  "personal member keeps personal balances");
eq(await count(U.manager, `select count(*) n from public.transactions where workspace_id=$1`, [personal]), 0,
  "business manager has no personal access");
eq(await count(U.cashierA, `select count(*) n from public.budgets where workspace_id=$1`, [WS]), 0,
  "cashier sees no budgets");
await fails("manager budget insert in business workspace", U.manager,
  `insert into public.budgets(workspace_id, category_id, month, limit_paise)
   values($1, gen_random_uuid(), '2026-12-01', 1000)`, [WS]);

// ---- archived workspace: scoped reads remain, writes denied ----------------
await su(`update public.workspaces set archived_at=now() where id=$1`, [WS]);
const dashArchived = (await one(U.cashierA,
  `select public.pos_dashboard_summary($1) as r`, [WS])).r;
assert(dashArchived.scope === "own_current_business_day",
  "archived workspace cashier dashboard stays scoped");
await fails("archived workspace customer create", U.cashierA,
  `select public.pos_create_customer($1,'Nope','9000000003')`, [WS]);
await su(`update public.workspaces set archived_at=null where id=$1`, [WS]);

// ---- 014C.1 ORB-103 catalogue ----------------------------------------------
eq(await count(U.cashierA, `select count(*) n from public.pos_products where workspace_id=$1`, [WS]), 0,
  "ORB-103 cashier direct pos_products read closed");
const catalogue = (await as(U.cashierA, `select * from public.pos_catalogue($1)`, [WS])).rows;
assert(catalogue.length >= 3, `ORB-103 cashier catalogue rows (${catalogue.length})`);
assert(catalogue.every(r => !("stock_quantity" in r) && !("costing_mode" in r)
    && !("inventory_item_id" in r) && !("value_paise" in r) && !("sku" in r)),
  "ORB-103 catalogue carries no stock quantity/costing/internal fields");
const catByName = Object.fromEntries(catalogue.map(r => [r.name, r]));
assert(catByName["Coffee"].stock_status === "untracked"
    && catByName["Sold Out Cake"].stock_status === "out_of_stock"
    && Number(catByName["Coffee"].price_paise) === 5000,
  "ORB-103 catalogue selling fields + stock status");
assert((await count(U.manager, `select count(*) n from public.pos_products where workspace_id=$1`, [WS])) >= 3,
  "ORB-103 manager direct catalogue preserved");
// Direct + recipe catalogue status derived server-side, no quantities.
const directItem = (await suOne(`insert into public.inventory_items(
    workspace_id, name, kind, base_unit, on_hand_milli, value_paise,
    reorder_level_milli, created_by)
  values($1,'Bottled Juice Item','finished_good','pcs',2000,8000,5000,$2)
  returning id`, [WS, U.manager])).id;
await su(`insert into public.pos_products(
    workspace_id, name, price_paise, costing_mode, inventory_item_id)
  values($1,'Bottled Juice',8000,'direct',$2)`, [WS, directItem]);
const recipeProduct = (await suOne(`insert into public.pos_products(
    workspace_id, name, price_paise, costing_mode)
  values($1,'Cappuccino',15000,'recipe') returning id`, [WS])).id;
const recipe = (await suOne(`insert into public.pos_recipes(
    workspace_id, product_id, version, status, created_by)
  values($1,$2,1,'active',$3) returning id`, [WS, recipeProduct, U.manager])).id;
const milkItem = (await suOne(
  `select id from public.inventory_items where workspace_id=$1 and name='Milk'`, [WS])).id;
await su(`insert into public.pos_recipe_lines(
    workspace_id, recipe_id, item_id, qty_milli, name_snapshot, base_unit_snapshot)
  values($1,$2,$3,150000,'Milk','ml')`, [WS, recipe, milkItem]);
const catalogue2 = Object.fromEntries(
  (await as(U.cashierA, `select * from public.pos_catalogue($1)`, [WS]))
    .rows.map(r => [r.name, r]));
assert(catalogue2["Bottled Juice"].stock_status === "low_stock"
    && catalogue2["Cappuccino"].stock_status === "low_stock",
  "ORB-103 direct/recipe stock status without quantities");
await fails("ORB-103 outsider catalogue", U.outsider,
  `select * from public.pos_catalogue($1)`, [WS]);

// ---- 014C.1 ORB-106 snapshot sanitization -----------------------------------
// Manager attach overwrites ordA snapshot with the full historical record;
// the cashier RPC view must still be masked, manager view unchanged.
await one(U.manager, `select public.pos_attach_customer($1,$2) as r`, [ordA, custId]);
const storedSnap = (await suOne(
  `select customer_snapshot as s from public.pos_orders where id=$1`, [ordA])).s;
assert(storedSnap.email.includes("@example.com") && !storedSnap.phone.startsWith("•"),
  "ORB-106 stored manager snapshot preserved full");
const cashierOrdA = (await as(U.cashierA,
  `select * from public.pos_orders_for_caller($1) where id=$2`, [WS, ordA])).rows[0];
assert(cashierOrdA.customer_snapshot.email === ""
    && cashierOrdA.customer_snapshot.phone.startsWith("••••••")
    && cashierOrdA.payload_hash === null && cashierOrdA.ledger_transaction_id === null,
  "ORB-106 cashier order RPC sanitizes snapshot + withholds hash/ledger");
const managerOrdA = (await as(U.manager,
  `select * from public.pos_orders_for_caller($1) where id=$2`, [WS, ordA])).rows[0];
assert(managerOrdA.customer_snapshot.email.includes("@example.com"),
  "ORB-106 manager order RPC keeps historical snapshot");
await fails("ORB-106 outsider orders RPC", U.outsider,
  `select * from public.pos_orders_for_caller($1)`, [WS]);

// ---- 014C.1 ORB-105 checkout replay -----------------------------------------
const checkoutArgs = [WS, JSON.stringify([{ product_id: product, quantity: 1 }]), settle[0].account_id];
const ordersBefore = await count(U.owner,
  `select count(*) n from public.pos_orders where workspace_id=$1`, [WS]);
const replay = (await one(U.cashierA,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',5000,$3,'sale-014c') as r`,
  checkoutArgs)).r;
assert(replay.idempotent_replay === true && replay.order_id === sale.order_id,
  "ORB-105 valid cashier retry replays original result");
eq(await count(U.owner, `select count(*) n from public.pos_orders where workspace_id=$1`, [WS]),
  ordersBefore, "ORB-105 valid replay creates no duplicate order");
const replayError = async (uid, items, key) => {
  try {
    await as(uid, `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',5000,$3,$4) as r`,
      [WS, JSON.stringify(items), settle[0].account_id, key]);
    return "";
  } catch (e) { return String(e.message); }
};
assert((await replayError(U.cashierB, [{ product_id: product, quantity: 1 }], "sale-014c"))
    .includes("could not be completed with this idempotency key"),
  "ORB-105 other-cashier replay denied generically");
assert((await replayError(U.cashierB, [{ product_id: product, quantity: 2 }], "sale-014c"))
    .includes("could not be completed with this idempotency key"),
  "ORB-105 unauthorized replay leaks no payload-match signal");
assert((await replayError(U.cashierA, [{ product_id: product, quantity: 2 }], "sale-014c"))
    .includes("different payload"),
  "ORB-105 authorized replay with different payload keeps payload error");
const mgrReplay = (await one(U.manager,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',5000,$3,'sale-014c') as r`,
  checkoutArgs)).r;
assert(mgrReplay.idempotent_replay === true, "ORB-105 manager replay allowed");
// Previous-day own order replay: seed key on ordOld, cashier denied, manager ok.
await su(`update public.pos_orders set payload_hash=null where id=$1`, [ordOld]);
assert((await replayError(U.cashierA, [{ product_id: product, quantity: 1 }], "ord3"))
    .includes("could not be completed"),
  "ORB-105 previous-day cashier replay denied");
// Demotion: manager -> cashier narrows replay immediately; removal denies all.
await su(`update public.workspace_memberships set role='cashier'
          where workspace_id=$1 and user_id=$2`, [WS, U.manager]);
assert((await replayError(U.manager, [{ product_id: product, quantity: 1 }], "sale-014c"))
    .includes("could not be completed"),
  "ORB-105 demoted manager replay of cashier order denied");
await su(`update public.workspace_memberships set role='manager'
          where workspace_id=$1 and user_id=$2`, [WS, U.manager]);
await su(`delete from public.workspace_memberships where workspace_id=$1 and user_id=$2`,
  [WS, U.cashierB]);
await fails("ORB-105 removed member replay", U.cashierB,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',5000,$3,'sale-014c')`,
  checkoutArgs);
await fails("removed member catalogue", U.cashierB,
  `select * from public.pos_catalogue($1)`, [WS]);
await su(`insert into public.workspace_memberships(workspace_id, user_id, role)
          values($1,$2,'cashier')`, [WS, U.cashierB]);

// ---- 014C.1 ORB-103 oversell / consumption ----------------------------------
const scarce = (await suOne(`insert into public.pos_products(
    workspace_id, name, price_paise, tax_rate_basis_points, stock_quantity)
  values($1,'Scarce Tart',6000,0,1) returning id`, [WS])).id;
const scarceCat = (await as(U.cashierA,
  `select * from public.pos_catalogue($1) where product_id=$2`, [WS, scarce])).rows[0];
assert(scarceCat.stock_status === "low_stock", "ORB-103 low-stock status without quantity");
await fails("ORB-103 cashier oversell rejected server-side", U.cashierA,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',12000,$3,'scarce-over')`,
  [WS, JSON.stringify([{ product_id: scarce, quantity: 2 }]), settle[0].account_id]);
const scarceSale = (await one(U.cashierA,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',6000,$3,'scarce-1') as r`,
  [WS, JSON.stringify([{ product_id: scarce, quantity: 1 }]), settle[0].account_id])).r;
assert(scarceSale.order_id, "ORB-103 cashier checkout of tracked product works");
await one(U.cashierA,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',6000,$3,'scarce-1') as r`,
  [WS, JSON.stringify([{ product_id: scarce, quantity: 1 }]), settle[0].account_id]);
eq((await suOne(`select stock_quantity from public.pos_products where id=$1`, [scarce]))
    .stock_quantity, 0, "ORB-103/105 stock consumed exactly once across replay");
await fails("ORB-103 sold-out checkout rejected", U.cashierA,
  `select public.pos_checkout($1,$2::jsonb,0,'takeaway','cash',6000,$3,'scarce-2')`,
  [WS, JSON.stringify([{ product_id: scarce, quantity: 1 }]), settle[0].account_id]);

// ---- 014C.1 ORB-110 owner-only timezone/cutoff -------------------------------
await fails("ORB-110 admin timezone change", U.admin,
  `update public.workspaces set timezone='UTC' where id=$1`, [WS]);
await as(U.manager, `update public.workspaces set timezone='UTC' where id=$1`, [WS]);
assert((await suOne(`select timezone from public.workspaces where id=$1`, [WS]))
    .timezone === "Asia/Kolkata",
  "ORB-110 manager timezone change has no effect (update policy)");
await as(U.admin, `update public.business_profiles set display_name='014C Cafe Admin'
                   where workspace_id=$1`, [WS]);
assert(true, "ORB-110 admin other profile edit preserved");
await fails("ORB-110 admin cutoff change", U.admin,
  `update public.business_profiles set business_day_cutoff='04:00' where workspace_id=$1`, [WS]);
await as(U.admin, `update public.business_profiles
                   set display_name='014C Cafe', business_day_cutoff='00:00'
                   where workspace_id=$1`, [WS]);
assert(true, "ORB-110 admin save with unchanged cutoff allowed");
const ordDateBefore = (await suOne(
  `select business_date::text as d from public.pos_orders where id=$1`, [ordA])).d;
await as(U.owner, `update public.workspaces set timezone='UTC' where id=$1`, [WS]);
await as(U.owner, `update public.business_profiles set business_day_cutoff='04:00'
                   where workspace_id=$1`, [WS]);
assert(true, "ORB-110 owner timezone + cutoff change allowed");
const tzAudit = (await as(U.owner, `select action, before, after
  from public.audit_records where workspace_id=$1
   and action in ('workspace.timezone_changed','business_profile.cutoff_changed')
   order by created_at desc limit 2`, [WS])).rows;
assert(tzAudit.length === 2
    && tzAudit.some(r => r.action === "workspace.timezone_changed"
        && r.before.timezone === "Asia/Kolkata" && r.after.timezone === "UTC")
    && tzAudit.some(r => r.action === "business_profile.cutoff_changed"
        && r.after.business_day_cutoff.startsWith("04:00")),
  "ORB-110 timezone/cutoff changes audited with before/after");
assert((await suOne(`select business_date::text as d from public.pos_orders where id=$1`,
  [ordA])).d === ordDateBefore, "ORB-110 change is not retroactive to orders");
await as(U.owner, `update public.workspaces set timezone='Asia/Kolkata' where id=$1`, [WS]);
await as(U.owner, `update public.business_profiles set business_day_cutoff='00:00'
                   where workspace_id=$1`, [WS]);

// ---- anon -------------------------------------------------------------------
await db.query(`select set_config('test.uid', '', false)`);
await db.exec(`set role anon`);
try {
  await db.query(`select count(*) from public.pos_orders`);
  console.log("anon orders FAIL succeeded"); failed++;
} catch (e) { console.log("anon orders denied:", String(e.message).slice(0, 80)); passed++; }
try {
  await db.query(`select public.pos_dashboard_summary($1)`, [WS]);
  console.log("anon dashboard RPC FAIL succeeded"); failed++;
} catch (e) { console.log("anon dashboard RPC denied:", String(e.message).slice(0, 80)); passed++; }
try {
  await db.query(`select * from public.pos_catalogue($1)`, [WS]);
  console.log("anon catalogue FAIL succeeded"); failed++;
} catch (e) { console.log("anon catalogue denied:", String(e.message).slice(0, 80)); passed++; }
try {
  await db.query(`select * from public.pos_orders_for_caller($1)`, [WS]);
  console.log("anon orders RPC FAIL succeeded"); failed++;
} catch (e) { console.log("anon orders RPC denied:", String(e.message).slice(0, 80)); passed++; }
finally { await db.exec(`reset role`); }

console.log(`\n014C local: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
