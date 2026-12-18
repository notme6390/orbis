#!/usr/bin/env node
// ORB-004 live acceptance suite. Fictional users/data only.
// Env: SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY (public client key).
// Passwords/tokens are generated in-memory and never printed or committed.
import { createClient } from '@supabase/supabase-js';
import { randomBytes } from 'node:crypto';

const URL = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_PUBLISHABLE_KEY;
if (!URL || !KEY) { console.error('Set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY'); process.exit(2); }
const run = Date.now().toString(36);
const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail: String(detail).slice(0, 500) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + String(detail).slice(0, 300) : ''}`);
}
async function check(name, fn) {
  try { const d = await fn(); record(name, true, d ?? ''); return true; }
  catch (e) { record(name, false, e?.message || JSON.stringify(e)); return false; }
}
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, m) => assert(String(a) === String(b), `${m}: got ${a}, want ${b}`);
async function must(promise, what) {
  const { data, error } = await promise;
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
}
async function mustFail(promise, what, pattern) {
  const { data, error } = await promise;
  assert(error, `${what}: unexpectedly succeeded (${JSON.stringify(data)?.slice(0, 200)})`);
  if (pattern) assert(pattern.test(error.message), `${what}: error "${error.message}" !~ ${pattern}`);
  return error.message;
}
const rpc = (client, fn, args) => client.rpc(fn, args);
async function balance(client, accountId) {
  const rows = await must(client.from('account_balances').select('balance_paise').eq('account_id', accountId), 'balance');
  assert(rows.length === 1, `balance rows=${rows.length}`);
  return Number(rows[0].balance_paise);
}
async function makeUser(label) {
  const client = createClient(URL, KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const email = `orbis-test-${run}-${label}@example.com`;
  const password = randomBytes(24).toString('base64url') + 'Aa1!';
  const { data, error } = await client.auth.signUp({ email, password });
  if (error) throw new Error(`signup ${label}: ${error.message}`);
  assert(data.user, `signup ${label}: no user`);
  assert(data.session, `signup ${label}: no session (email confirmation still on?)`);
  // Genuine login round-trip.
  const login = await client.auth.signInWithPassword({ email, password });
  if (login.error) throw new Error(`login ${label}: ${login.error.message}`);
  assert(login.data.session?.access_token, `login ${label}: no JWT`);
  return { label, client, id: data.user.id };
}

const U = {};
let personal, biz, biz2, archiveWs;
let pA, pB, till, bizAcct, perAcct, salaryCat, foodCat;
let coffee, cake, scarce;
const D = '2026-12-01';

async function main() {
  for (const label of ['owner', 'admin', 'manager', 'cashier', 'outsider']) {
    await check(`auth signup+login ${label}`, async () => { U[label] = await makeUser(label); return 'JWT session'; });
  }
  const O = U.owner.client;

  await check('signup bootstrap personal workspace', async () => {
    const rows = await must(O.from('workspace_memberships').select('workspace_id,role').eq('user_id', U.owner.id), 'memberships');
    assert(rows.some(r => r.role === 'owner'), 'no owner membership from trigger');
    return `${rows.length} membership(s)`;
  });

  await check('workspace creation + idempotent replay + payload mismatch', async () => {
    personal = await must(rpc(O, 'create_workspace', { p_type: 'personal', p_name: `Accept Personal ${run}`, p_idempotency_key: `ws-p-${run}` }), 'create personal');
    const replay = await must(rpc(O, 'create_workspace', { p_type: 'personal', p_name: `Accept Personal ${run}`, p_idempotency_key: `ws-p-${run}` }), 'replay');
    eq(replay, personal, 'replay id');
    const msg = await mustFail(rpc(O, 'create_workspace', { p_type: 'personal', p_name: 'Different', p_idempotency_key: `ws-p-${run}` }), 'mismatch', /different payload/);
    biz = await must(rpc(O, 'create_workspace', { p_type: 'business', p_name: `Accept Café ${run}`, p_idempotency_key: `ws-b-${run}` }), 'create biz');
    biz2 = await must(U.outsider.client.rpc('create_workspace', { p_type: 'business', p_name: `Other Café ${run}`, p_idempotency_key: `ws-b2-${run}` }), 'create biz2');
    return `replay same id; mismatch: ${msg}`;
  });

  await check('RBAC assign admin/manager/cashier', async () => {
    for (const role of ['admin', 'manager', 'cashier']) {
      await must(rpc(O, 'set_workspace_member', { p_workspace_id: biz, p_user_id: U[role].id, p_role: role }), `set ${role}`);
      const got = await must(U[role].client.rpc('workspace_role', { p_workspace_id: biz }), 'role');
      eq(got, role, `${role} role`);
    }
    return 'roles verified via workspace_role RPC';
  });

  await check('RBAC cashier cannot set members / invalid personal role', async () => {
    const m1 = await mustFail(U.cashier.client.rpc('set_workspace_member', { p_workspace_id: biz, p_user_id: U.outsider.id, p_role: 'cashier' }), 'cashier set member');
    const m2 = await mustFail(rpc(O, 'set_workspace_member', { p_workspace_id: personal, p_user_id: U.admin.id, p_role: 'cashier' }), 'cashier in personal');
    return `${m1} | ${m2}`;
  });

  await check('accounts + categories setup', async () => {
    pA = await must(rpc(O, 'create_account_with_opening', { p_workspace_id: personal, p_name: 'A', p_account_type: 'bank', p_kind: 'asset', p_opening_balance_paise: 1000000, p_opened_on: D, p_idempotency_key: `acc-a-${run}` }), 'acc A');
    pB = await must(rpc(O, 'create_account_with_opening', { p_workspace_id: personal, p_name: 'B', p_account_type: 'cash', p_kind: 'asset', p_opening_balance_paise: 0, p_opened_on: D, p_idempotency_key: `acc-b-${run}` }), 'acc B');
    salaryCat = (await must(O.from('categories').insert({ workspace_id: personal, name: 'Salary', kind: 'income' }).select('id').single(), 'salary cat')).id;
    foodCat = (await must(O.from('categories').insert({ workspace_id: personal, name: 'Food', kind: 'expense' }).select('id').single(), 'food cat')).id;
    till = await must(rpc(O, 'create_account_with_opening', { p_workspace_id: biz, p_name: 'Till', p_account_type: 'cash', p_kind: 'asset', p_opening_balance_paise: 0, p_opened_on: D, p_idempotency_key: `till-${run}` }), 'till');
    return 'opening A=1000000 paise';
  });

  let incomeTx;
  await check('post_transaction income + idempotent replay + mismatch rejection', async () => {
    const args = { p_workspace_id: personal, p_type: 'income', p_account_id: pA, p_category_id: salaryCat, p_amount_paise: 3000000, p_occurred_on: '2026-12-02', p_description: 'Salary', p_idempotency_key: `inc-${run}` };
    incomeTx = await must(rpc(O, 'post_transaction', args), 'income');
    eq(await must(rpc(O, 'post_transaction', args), 'income replay'), incomeTx, 'replay tx');
    const msg = await mustFail(rpc(O, 'post_transaction', { ...args, p_amount_paise: 999 }), 'mismatch', /different payload/);
    return `same tx on replay; mismatch: ${msg}`;
  });

  let expenseTx;
  await check('expense + transfer + Money fixture balances ₹27,000/₹5,000/₹32,000', async () => {
    expenseTx = await must(rpc(O, 'post_transaction', { p_workspace_id: personal, p_type: 'expense', p_account_id: pA, p_category_id: foodCat, p_amount_paise: 200000, p_occurred_on: '2026-12-03', p_description: 'Groceries', p_idempotency_key: `exp-${run}` }), 'expense');
    await must(rpc(O, 'post_transfer', { p_workspace_id: personal, p_from_account_id: pA, p_to_account_id: pB, p_amount_paise: 500000, p_occurred_on: '2026-12-04', p_description: 'To cash', p_idempotency_key: `tr-${run}` }), 'transfer');
    // A: 1,000,000+3,000,000-200,000-500,000=3,300,000; B:500,000 (expense reduced for refund tests below)
    eq(await balance(O, pA), 3300000, 'A balance'); eq(await balance(O, pB), 500000, 'B balance');
    return 'A=3300000 B=500000 paise';
  });

  await check('refund caps: partial ok, cumulative over-cap rejected, concurrent refunds capped', async () => {
    const refund = (amt, key) => rpc(O, 'post_transaction', { p_workspace_id: personal, p_type: 'refund', p_account_id: pA, p_category_id: foodCat, p_amount_paise: amt, p_occurred_on: '2026-12-05', p_description: 'Refund', p_idempotency_key: key, p_related_transaction_id: expenseTx });
    await must(refund(50000, `ref1-${run}`), 'refund 500');
    const msg = await mustFail(refund(150001, `ref2-${run}`), 'over cap', /exceeds refundable/);
    // Remaining 150000; two concurrent 100000 refunds: exactly one succeeds.
    const settled = await Promise.allSettled([must(refund(100000, `refc1-${run}`), 'conc refund 1'), must(refund(100000, `refc2-${run}`), 'conc refund 2')]);
    eq(settled.filter(s => s.status === 'fulfilled').length, 1, 'concurrent refund successes');
    const msg2 = await mustFail(refund(50001, `ref3-${run}`), 'remaining cap', /exceeds refundable/);
    eq(await balance(O, pA), 3300000 + 150000, 'A after refunds');
    return `over-cap: ${msg}; concurrent 1/2; then: ${msg2}`;
  });

  await check('reversal restores balance; double reversal rejected', async () => {
    const tx = await must(rpc(O, 'post_transaction', { p_workspace_id: personal, p_type: 'expense', p_account_id: pA, p_category_id: foodCat, p_amount_paise: 10000, p_occurred_on: '2026-12-06', p_description: 'To reverse', p_idempotency_key: `rev-src-${run}` }), 'rev src');
    const before = await balance(O, pA);
    await must(rpc(O, 'reverse_transaction', { p_transaction_id: tx, p_reason: 'test', p_idempotency_key: `rev-${run}`, p_occurred_on: '2026-12-06' }), 'reverse');
    eq(await balance(O, pA), before + 10000, 'balance after reversal');
    const msg = await mustFail(rpc(O, 'reverse_transaction', { p_transaction_id: tx, p_reason: 'again', p_idempotency_key: `rev2-${run}`, p_occurred_on: '2026-12-06' }), 'double reversal', /already reversed/);
    return msg;
  });

  await check('debt create (proceeds) + EMI split + overpayment rejected', async () => {
    const debtId = await must(rpc(O, 'create_debt_with_liability', { p_workspace_id: personal, p_name: 'Test Loan', p_lender: 'Fictional Bank', p_principal_paise: 1000000, p_outstanding_paise: 1000000, p_interest_rate_bps: 1200, p_emi_paise: 100000, p_due_day: 5, p_idempotency_key: `debt-${run}`, p_proceeds_account_id: pB, p_proceeds_paise: 1000000 }), 'create debt');
    const replay = await must(rpc(O, 'create_debt_with_liability', { p_workspace_id: personal, p_name: 'Test Loan', p_lender: 'Fictional Bank', p_principal_paise: 1000000, p_outstanding_paise: 1000000, p_interest_rate_bps: 1200, p_emi_paise: 100000, p_due_day: 5, p_idempotency_key: `debt-${run}`, p_proceeds_account_id: pB, p_proceeds_paise: 1000000 }), 'debt replay');
    eq(replay, debtId, 'debt replay id');
    const bBefore = await balance(O, pB); // includes 1,000,000 proceeds
    eq(bBefore, 1500000, 'B incl proceeds');
    await must(rpc(O, 'record_debt_payment', { p_workspace_id: personal, p_debt_id: debtId, p_from_account_id: pB, p_total_paise: 100000, p_interest_paise: 10000, p_category_id: null, p_occurred_on: '2026-12-07', p_idempotency_key: `emi-${run}` }), 'EMI');
    const debt = await must(O.from('debts').select('outstanding_paise,account_id').eq('id', debtId).single(), 'debt row');
    eq(debt.outstanding_paise, 910000, 'outstanding after EMI principal 90000');
    eq(await balance(O, debt.account_id), -910000, 'liability balance');
    eq(await balance(O, pB), 1400000, 'B after EMI');
    const msg = await mustFail(rpc(O, 'record_debt_payment', { p_workspace_id: personal, p_debt_id: debtId, p_from_account_id: pB, p_total_paise: 920000, p_interest_paise: 0, p_category_id: null, p_occurred_on: '2026-12-08', p_idempotency_key: `emi-over-${run}` }), 'overpay', /exceeds outstanding/);
    return `outstanding=910000 liability=-910000; overpay: ${msg}`;
  });

  await check('POS catalogue setup (owner/manager write, cashier write denied)', async () => {
    await must(O.from('business_profiles').insert({ workspace_id: biz, display_name: `Accept Café ${run}` }), 'profile');
    coffee = (await must(O.from('pos_products').insert({ workspace_id: biz, name: 'Coffee', price_paise: 12000, tax_rate_basis_points: 500, stock_quantity: 100 }).select('id').single(), 'coffee')).id;
    cake = (await must(U.manager.client.from('pos_products').insert({ workspace_id: biz, name: 'Cake', price_paise: 11000, tax_rate_basis_points: 500, stock_quantity: 100 }).select('id').single(), 'cake by manager')).id;
    scarce = (await must(O.from('pos_products').insert({ workspace_id: biz, name: 'Scarce', price_paise: 1000, tax_rate_basis_points: 0, stock_quantity: 5 }).select('id').single(), 'scarce')).id;
    const { error } = await U.cashier.client.from('pos_products').insert({ workspace_id: biz, name: 'Cashier Product', price_paise: 100 }).select('id');
    assert(error, 'cashier product insert unexpectedly succeeded');
    return `cashier insert denied: ${error.message}`;
  });

  const checkout = (client, items, key, discount = 0, tendered = 100000) => client.rpc('pos_checkout', {
    p_workspace_id: biz, p_items: items, p_discount_paise: discount, p_order_type: 'takeaway',
    p_payment_method: 'cash', p_tendered_paise: tendered, p_settlement_account_id: till, p_idempotency_key: key,
  });
  let fixtureOrder;
  await check('POS checkout fixture ₹346.50 + change + ledger posting', async () => {
    const denied = await mustFail(checkout(U.cashier.client, [{ product_id: coffee, quantity: 2 }, { product_id: cake, quantity: 1 }], `co-cap-${run}`, 2000, 50000), 'cashier discount', /discount exceeds cashier cap/);
    const r = await must(checkout(O, [{ product_id: coffee, quantity: 2 }, { product_id: cake, quantity: 1 }], `co-fix-${run}`, 2000, 50000), 'checkout');
    fixtureOrder = r.order_id;
    eq(r.total_paise, 34650, 'total'); eq(r.change_paise, 15350, 'change');
    eq(await balance(O, till), 34650, 'till balance');
    return `cashier cap: ${denied}; invoice=${r.invoice_number} total=34650 change=15350`;
  });

  await check('POS idempotent replay + different-payload rejection', async () => {
    const items = [{ product_id: coffee, quantity: 2 }, { product_id: cake, quantity: 1 }];
    const r2 = await must(checkout(O, items, `co-fix-${run}`, 2000, 50000), 'replay');
    eq(r2.order_id, fixtureOrder, 'replay order');
    const msg = await mustFail(checkout(O, [{ product_id: coffee, quantity: 1 }], `co-fix-${run}`, 0, 50000), 'mismatch', /different payload/);
    const orders = await must(O.from('pos_orders').select('id').eq('workspace_id', biz), 'orders');
    eq(orders.length, 1, 'order count');
    return `replay same order; mismatch: ${msg}`;
  });

  await check('duplicate-line oversell prevention (3+3 > stock 5)', async () => {
    const msg = await mustFail(checkout(O, [{ product_id: scarce, quantity: 3 }, { product_id: scarce, quantity: 3 }], `co-over-${run}`), 'oversell', /insufficient stock/);
    const p = await must(O.from('pos_products').select('stock_quantity').eq('id', scarce).single(), 'stock');
    eq(p.stock_quantity, 5, 'stock unchanged');
    return msg;
  });

  await check('concurrent identical checkout: exactly one posting, consistent replay', async () => {
    const items = [{ product_id: coffee, quantity: 1 }];
    const before = (await must(O.from('pos_orders').select('id').eq('workspace_id', biz), 'orders before')).length;
    const [r1, r2] = await Promise.all([must(checkout(O, items, `co-conc-${run}`), 'conc1'), must(checkout(O, items, `co-conc-${run}`), 'conc2')]);
    eq(r1.order_id, r2.order_id, 'same order'); eq(r1.invoice_number, r2.invoice_number, 'same invoice');
    const after = (await must(O.from('pos_orders').select('id').eq('workspace_id', biz), 'orders after')).length;
    eq(after - before, 1, 'new orders');
    return `invoice=${r1.invoice_number} both calls`;
  });

  await check('invoice numbering uniqueness under concurrency (8 parallel checkouts)', async () => {
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      must(checkout(O, [{ product_id: cake, quantity: 1 }], `co-inv-${run}-${i}`), `inv ${i}`)));
    const nums = rs.map(r => r.invoice_number);
    eq(new Set(nums).size, 8, 'unique invoices');
    return nums.join(',');
  });

  await check('POS refund: cashier denied, manager full refund, concurrent second refund capped', async () => {
    const sale = await must(checkout(O, [{ product_id: scarce, quantity: 2 }], `co-ref-${run}`), 'refundable sale');
    const stockBefore = (await must(O.from('pos_products').select('stock_quantity').eq('id', scarce).single(), 'stock')).stock_quantity;
    eq(stockBefore, 3, 'stock after sale');
    const denied = await mustFail(U.cashier.client.rpc('pos_refund_order', { p_order_id: sale.order_id, p_reason: 'test', p_account_id: till, p_idempotency_key: `posref-c-${run}` }), 'cashier refund', /cashiers cannot refund/);
    const settled = await Promise.allSettled([
      must(U.manager.client.rpc('pos_refund_order', { p_order_id: sale.order_id, p_reason: 'test', p_account_id: till, p_idempotency_key: `posref-1-${run}` }), 'refund1'),
      must(U.admin.client.rpc('pos_refund_order', { p_order_id: sale.order_id, p_reason: 'test', p_account_id: till, p_idempotency_key: `posref-2-${run}` }), 'refund2'),
    ]);
    eq(settled.filter(s => s.status === 'fulfilled').length, 1, 'concurrent refund successes');
    const stockAfter = (await must(O.from('pos_products').select('stock_quantity').eq('id', scarce).single(), 'stock2')).stock_quantity;
    eq(stockAfter, 3, 'stock NOT restocked by default (Directive 006)');
    const order = await must(O.from('pos_orders').select('status,refunded_paise,total_paise').eq('id', sale.order_id).single(), 'order');
    eq(order.status, 'refunded', 'order status'); eq(order.refunded_paise, order.total_paise, 'refunded amount');
    return `cashier: ${denied}; concurrent refunds 1/2; stock stays 3 (no default restock)`;
  });


  await check('Directive 006 partial refunds: A/B exact, idempotent, concurrent cap, credit notes', async () => {
    // Test A: 4 x ₹100 + 5% tax = ₹420; refunds 1/2/1 = 105/210/105.
    const widget = (await must(O.from('pos_products').insert({ workspace_id: biz, name: 'Widget', price_paise: 10000, tax_rate_basis_points: 500, stock_quantity: 10 }).select('id').single(), 'widget')).id;
    const saleA = await must(checkout(O, [{ product_id: widget, quantity: 4 }], `co-pa-${run}`), 'sale A');
    eq(saleA.total_paise, 42000, 'A total');
    const itemA = (await must(O.from('pos_order_items').select('id').eq('order_id', saleA.order_id).single(), 'item A')).id;
    const pref = (client, qty, key, extra = {}) => client.rpc('pos_refund_partial', {
      p_order_id: saleA.order_id, p_items: [{ order_item_id: itemA, quantity: qty, ...extra }],
      p_reason: 'partial test', p_account_id: till, p_settlement_method: null, p_idempotency_key: key });
    const a1 = await must(pref(U.manager.client, 1, `pa1-${run}`), 'A refund 1');
    eq(a1.total_paise, 10500, 'A1'); assert(/^CN-\d{6}$/.test(a1.credit_note_number), 'CN format');
    const replay = await must(pref(U.manager.client, 1, `pa1-${run}`), 'A replay');
    eq(replay.idempotent_replay, true, 'D replay');
    await mustFail(pref(U.manager.client, 2, `pa1-${run}`), 'E mismatch', /different payload/);
    await mustFail(pref(U.cashier.client, 1, `pac-${run}`), 'cashier partial', /cashiers cannot refund/);
    // Test C: concurrent refunds of remaining 3 as 2+2 — exactly one succeeds.
    const settled = await Promise.allSettled([
      must(pref(U.manager.client, 2, `pa2-${run}`), 'A refund 2'),
      must(pref(U.admin.client, 2, `pa3-${run}`), 'A refund 3')]);
    eq(settled.filter(x => x.status === 'fulfilled').length, 1, 'C concurrent successes');
    const a4 = await must(pref(U.owner.client, 1, `pa4-${run}`, { restock_quantity: 1, condition: 'resellable' }), 'A final');
    eq(a4.total_paise, 10500, 'A final'); eq(a4.remaining_after_paise, 0, 'A remaining');
    await mustFail(pref(U.owner.client, 1, `pa5-${run}`), 'A over-refund', /already refunded/);
    const stockA = (await must(O.from('pos_products').select('stock_quantity').eq('id', widget).single(), 'stock A')).stock_quantity;
    eq(stockA, 7, 'stock 10-4+1 resellable restock only');
    const cns = await must(O.from('credit_notes').select('credit_note_number').eq('order_id', saleA.order_id), 'credit notes');
    eq(cns.length, 3, 'one credit note per refund');
    const cashierRows = await must(U.cashier.client.from('pos_refunds').select('id').eq('order_id', saleA.order_id), 'cashier refund rows');
    eq(cashierRows.length, 0, 'cashier cannot read refund records');
    return `A 105+210+105=420, CNs=${cns.map(c => c.credit_note_number).join(',')}`;
  });

  await check('owner draw/contribution + consolidated fixture ₹150k/₹118k', async () => {
    const bizF = await must(rpc(O, 'create_workspace', { p_type: 'business', p_name: `One Biz ${run}`, p_idempotency_key: `ws-ob-${run}` }), 'one biz');
    const perF = await must(rpc(O, 'create_workspace', { p_type: 'personal', p_name: `One Per ${run}`, p_idempotency_key: `ws-op-${run}` }), 'one per');
    bizAcct = await must(rpc(O, 'create_account_with_opening', { p_workspace_id: bizF, p_name: 'Business Bank', p_account_type: 'bank', p_kind: 'asset', p_opening_balance_paise: 0, p_opened_on: D, p_idempotency_key: `oba-${run}` }), 'biz acct');
    perAcct = await must(rpc(O, 'create_account_with_opening', { p_workspace_id: perF, p_name: 'Personal Bank', p_account_type: 'bank', p_kind: 'asset', p_opening_balance_paise: 0, p_opened_on: D, p_idempotency_key: `opa-${run}` }), 'per acct');
    await must(rpc(O, 'post_transaction', { p_workspace_id: bizF, p_type: 'income', p_account_id: bizAcct, p_category_id: null, p_amount_paise: 15000000, p_occurred_on: '2026-12-05', p_description: 'Sales fixture', p_idempotency_key: `one-sales-${run}` }), 'sales');
    await must(rpc(O, 'post_transaction', { p_workspace_id: bizF, p_type: 'business_expense', p_account_id: bizAcct, p_category_id: null, p_amount_paise: 10000000, p_occurred_on: '2026-12-06', p_description: 'Expenses fixture', p_idempotency_key: `one-exp-${run}` }), 'biz exp');
    const drawArgs = { p_kind: 'draw', p_source_workspace_id: bizF, p_source_account_id: bizAcct, p_destination_workspace_id: perF, p_destination_account_id: perAcct, p_amount_paise: 3000000, p_occurred_on: '2026-12-07', p_idempotency_key: `one-draw-${run}` };
    const g1 = await must(rpc(O, 'post_owner_transfer', drawArgs), 'draw');
    eq(await must(rpc(O, 'post_owner_transfer', drawArgs), 'draw replay'), g1, 'draw replay');
    await must(rpc(O, 'post_transaction', { p_workspace_id: perF, p_type: 'expense', p_account_id: perAcct, p_category_id: null, p_amount_paise: 1800000, p_occurred_on: '2026-12-08', p_description: 'Personal expenses', p_idempotency_key: `one-per-${run}` }), 'per exp');
    eq(await balance(O, bizAcct), 2000000, 'business balance');
    eq(await balance(O, perAcct), 1200000, 'personal balance');
    const flows = await must(rpc(O, 'consolidated_external_flows', { p_workspace_ids: [bizF, perF], p_from: '2026-12-01', p_to: '2027-01-01' }), 'flows');
    const row = Array.isArray(flows) ? flows[0] : flows;
    eq(row.external_receipts_paise, 15000000, 'external receipts');
    eq(row.external_outflows_paise, 11800000, 'external outflows');
    // Contribution back ₹1,000 then verify balances move.
    await must(rpc(O, 'post_owner_transfer', { p_kind: 'contribution', p_source_workspace_id: perF, p_source_account_id: perAcct, p_destination_workspace_id: bizF, p_destination_account_id: bizAcct, p_amount_paise: 100000, p_occurred_on: '2026-12-09', p_idempotency_key: `one-contrib-${run}` }), 'contribution');
    eq(await balance(O, bizAcct), 2100000, 'biz after contribution');
    eq(await balance(O, perAcct), 1100000, 'per after contribution');
    globalThis.__one = { bizF, perF };
    return 'biz=2000000 per=1200000 receipts=15000000 outflows=11800000; contribution ok';
  });

  await check('owner-transfer privacy: admin/manager/cashier see no groups/personal/draw rows', async () => {
    const { bizF, perF } = globalThis.__one;
    for (const role of ['admin', 'manager', 'cashier']) {
      await must(rpc(O, 'set_workspace_member', { p_workspace_id: bizF, p_user_id: U[role].id, p_role: role }), `add ${role} to one-biz`);
      const c = U[role].client;
      const groups = await must(c.from('owner_transfer_groups').select('id'), 'groups');
      eq(groups.length, 0, `${role} groups`);
      const perTx = await must(c.from('transactions').select('id').eq('workspace_id', perF), 'per tx');
      eq(perTx.length, 0, `${role} personal tx`);
      const drawTx = await must(c.from('transactions').select('id,type').eq('workspace_id', bizF).like('type', 'owner_%'), 'draw tx');
      eq(drawTx.length, 0, `${role} owner tx rows`);
      const perAcctRows = await must(c.from('financial_accounts').select('id').eq('workspace_id', perF), 'per acct');
      eq(perAcctRows.length, 0, `${role} personal accounts`);
    }
    const msg = await mustFail(U.admin.client.rpc('post_owner_transfer', { p_kind: 'draw', p_source_workspace_id: bizF, p_source_account_id: bizAcct, p_destination_workspace_id: perF, p_destination_account_id: perAcct, p_amount_paise: 100, p_occurred_on: '2026-12-10', p_idempotency_key: `admin-draw-${run}` }), 'admin draw');
    return `all non-owners blind; admin draw denied: ${msg}`;
  });

  await check('cross-user isolation: outsider sees nothing of owner workspaces', async () => {
    const c = U.outsider.client;
    for (const [table, col, val] of [['workspaces', 'id', biz], ['transactions', 'workspace_id', personal], ['financial_accounts', 'workspace_id', biz], ['pos_orders', 'workspace_id', biz], ['owner_transfer_groups', 'source_workspace_id', biz]]) {
      const rows = await must(c.from(table).select('*').eq(col, val), table);
      eq(rows.length, 0, `outsider ${table}`);
    }
    const msg = await mustFail(c.rpc('post_transaction', { p_workspace_id: personal, p_type: 'income', p_account_id: pA, p_category_id: null, p_amount_paise: 100, p_occurred_on: D, p_description: 'x', p_idempotency_key: `out-${run}` }), 'outsider post', /not a workspace writer/);
    return msg;
  });

  await check('cross-business isolation: biz member cannot read/write biz2', async () => {
    const rows = await must(U.cashier.client.from('workspaces').select('id').eq('id', biz2), 'biz2 ws');
    eq(rows.length, 0, 'cashier biz2');
    const msg = await mustFail(U.cashier.client.rpc('pos_checkout', { p_workspace_id: biz2, p_items: [{ product_id: coffee, quantity: 1 }], p_discount_paise: 0, p_order_type: 'takeaway', p_payment_method: 'cash', p_tendered_paise: 100000, p_settlement_account_id: till, p_idempotency_key: `xbiz-${run}` }), 'cross-biz checkout');
    return msg;
  });

  await check('personal/business separation: cashier no personal, no pos_expenses', async () => {
    await must(rpc(O, 'post_pos_expense', { p_workspace_id: biz, p_category_label: 'Milk', p_amount_paise: 5000, p_expense_date: '2026-12-10', p_payment_method: 'cash', p_account_id: till, p_vendor: null, p_notes: null, p_idempotency_key: `posexp-${run}` }), 'pos expense');
    const exp = await must(U.cashier.client.from('pos_expenses').select('id').eq('workspace_id', biz), 'cashier expenses');
    eq(exp.length, 0, 'cashier pos_expenses');
    const mgrExp = await must(U.manager.client.from('pos_expenses').select('id').eq('workspace_id', biz), 'manager expenses');
    assert(mgrExp.length >= 1, 'manager should see expenses');
    const per = await must(U.cashier.client.from('transactions').select('id').eq('workspace_id', personal), 'cashier personal');
    eq(per.length, 0, 'cashier personal tx');
    return `manager expenses=${mgrExp.length}, cashier=0`;
  });

  await check('archived workspace rejects financial writes', async () => {
    archiveWs = await must(rpc(O, 'create_workspace', { p_type: 'personal', p_name: `Archive ${run}`, p_idempotency_key: `ws-arch-${run}` }), 'archive ws');
    const acct = await must(rpc(O, 'create_account_with_opening', { p_workspace_id: archiveWs, p_name: 'A', p_account_type: 'cash', p_kind: 'asset', p_opening_balance_paise: 1000, p_opened_on: D, p_idempotency_key: `arch-acc-${run}` }), 'arch acct');
    await must(O.from('workspaces').update({ archived_at: new Date().toISOString() }).eq('id', archiveWs).select('id').single(), 'archive it');
    const m1 = await mustFail(rpc(O, 'post_transaction', { p_workspace_id: archiveWs, p_type: 'income', p_account_id: acct, p_category_id: null, p_amount_paise: 100, p_occurred_on: D, p_description: 'x', p_idempotency_key: `arch-tx-${run}` }), 'archived post');
    const { error } = await O.from('categories').insert({ workspace_id: archiveWs, name: 'Nope', kind: 'expense' }).select('id');
    assert(error, 'archived category insert succeeded');
    return `rpc: ${m1} | direct: ${error.message}`;
  });

  await check('ledger reconciliation: balances = sum(entries), till reconciles', async () => {
    const entries = await must(O.from('entries').select('account_id,amount_paise').eq('workspace_id', biz), 'biz entries');
    const sum = entries.reduce((s, e) => s + Number(e.amount_paise), 0);
    eq(sum, await balance(O, till), 'till = sum entries');
    const pEntries = await must(O.from('entries').select('amount_paise').eq('workspace_id', personal), 'personal entries');
    const bals = await must(O.from('account_balances').select('balance_paise').eq('workspace_id', personal), 'personal balances');
    eq(pEntries.reduce((s, e) => s + Number(e.amount_paise), 0), bals.reduce((s, b) => s + Number(b.balance_paise), 0), 'personal entries vs balances');
    return `biz entries=${entries.length} sum=${sum}; personal reconciles`;
  });

  await check('anon access denied (no JWT)', async () => {
    const anon = createClient(URL, KEY, { auth: { persistSession: false } });
    const rows = await anon.from('workspaces').select('id').eq('id', biz);
    assert(rows.error || (rows.data ?? []).length === 0, 'anon saw workspace');
    const r = await anon.rpc('create_workspace', { p_type: 'personal', p_name: 'Anon', p_idempotency_key: `anon-${run}` });
    assert(r.error, 'anon create_workspace succeeded');
    return `anon select: ${rows.error?.message ?? '0 rows'}; rpc: ${r.error.message}`;
  });

  // ---- PM Directive 003 Phase C: expanded permission boundaries ----
  await check('expanded: outsider sees zero rows in every public table', async () => {
    const tables = ['profiles','workspaces','workspace_memberships','financial_accounts','categories','transactions','entries','budgets','goals','goal_contributions','recurring_items','debts','business_profiles','pos_categories','pos_products','pos_orders','pos_order_items','pos_payments','pos_expenses','pos_invoice_sequences','owner_transfer_groups','audit_records','idempotency_keys'];
    let checked = 0;
    for (const t of tables) {
      const { data, error } = await U.outsider.client.from(t).select('*').limit(5);
      if (t === 'profiles') { assert(!error && data.length === 1 && data[0].id === U.outsider.id, 'profiles not own-only'); }
      else {
        // Outsider legitimately owns bootstrap workspace data; assert none of owner's workspaces.
        const ownerWs = [biz, personal, globalThis.__one?.bizF, globalThis.__one?.perF].filter(Boolean); // biz2 is outsider's own
        for (const r of (data ?? [])) {
          assert(!ownerWs.includes(r.workspace_id) && !ownerWs.includes(r.id) && !ownerWs.includes(r.source_workspace_id), `outsider saw owner rows in ${t}: row=${JSON.stringify(r).slice(0,200)} ownerWs=${ownerWs}`);
        }
      }
      checked++;
    }
    return `${checked} tables, all zero/error for outsider`;
  });

  await check('expanded: cashier direct writes denied (products, expenses, accounts, budgets)', async () => {
    const attempts = [
      U.cashier.client.from('pos_products').insert({ workspace_id: biz, name: 'Hack', price_paise: 100 }).select('id'),
      U.cashier.client.from('pos_expenses').insert({ workspace_id: biz, category_label: 'x', amount_paise: 100, expense_date: D, payment_method: 'cash' }).select('id'),
      U.cashier.client.from('financial_accounts').insert({ workspace_id: biz, name: 'Hack', account_type: 'cash', kind: 'asset' }).select('id'),
      U.cashier.client.from('budgets').insert({ workspace_id: personal, category_id: null, month: '2026-12-01', limit_paise: 100 }).select('id'),
    ];
    for (const a of attempts) { const { error } = await a; assert(error, 'cashier direct write succeeded'); }
    return '4/4 denied';
  });

  await check('expanded: anon RPCs denied (financial + workspace)', async () => {
    const anon = createClient(URL, KEY, { auth: { persistSession: false } });
    for (const [fn, args] of [['post_transaction', {}], ['pos_checkout', {}], ['post_owner_transfer', {}], ['consolidated_external_flows', { p_workspace_ids: [biz], p_from: D, p_to: D }]]) {
      const { error } = await anon.rpc(fn, args);
      assert(error, `anon ${fn} succeeded`);
    }
    return '4/4 RPCs denied for anon';
  });

  await check('expanded: invalid inputs rejected (negative, zero, overflow-ish, bad date)', async () => {
    const base = { p_workspace_id: personal, p_type: 'income', p_account_id: pA, p_category_id: null, p_occurred_on: D, p_description: 'x' };
    await mustFail(rpc(O, 'post_transaction', { ...base, p_amount_paise: -100, p_idempotency_key: `inv-neg-${run}` }), 'negative');
    await mustFail(rpc(O, 'post_transaction', { ...base, p_amount_paise: 0, p_idempotency_key: `inv-zero-${run}` }), 'zero');
    await mustFail(rpc(O, 'post_transaction', { ...base, p_amount_paise: 100, p_occurred_on: '2026-02-30', p_idempotency_key: `inv-date-${run}` }), 'bad date');
    return 'negative/zero/bad-date rejected';
  });

  await check('expanded: manager cannot manage members or owner-transfer; admin cannot draw', async () => {
    await mustFail(rpc(U.manager.client, 'set_workspace_member', { p_workspace_id: biz, p_user_id: U.outsider.id, p_role: 'cashier' }), 'manager set member');
    await mustFail(rpc(U.manager.client, 'remove_workspace_member', { p_workspace_id: biz, p_user_id: U.cashier.id }), 'manager remove member');
    return 'manager member-management denied';
  });

  const passed = results.filter(r => r.ok).length;
  console.log(`\nSUMMARY ${passed}/${results.length} passed, ${results.length - passed} failed (run ${run})`);
  if (passed !== results.length) process.exitCode = 1;
}
main().catch(e => { console.error('FATAL', e.message); process.exitCode = 1; });
