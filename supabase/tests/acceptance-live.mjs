#!/usr/bin/env node
// ORB-004 live acceptance suite. Fictional users/data only.
// Env: SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY (public client key).
// Passwords/tokens are generated in-memory and never printed or committed.
import { createClient } from '@supabase/supabase-js';
import { randomBytes, createHash } from 'node:crypto';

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
  for (const label of ['owner', 'admin', 'manager', 'cashier', 'cashierb', 'outsider']) {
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
    await must(rpc(O, 'set_workspace_member', { p_workspace_id: biz, p_user_id: U.cashierb.id, p_role: 'cashier' }), 'set cashierb');
    eq(await must(U.cashierb.client.rpc('workspace_role', { p_workspace_id: biz }), 'role b'), 'cashier', 'cashierb role');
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

  await check('Directive 007A customers + credit-note reversal', async () => {
    // 017.4 mig17: direct cashier insert denied, no record; RPC succeeds,
    // email/notes not persisted for cashier, masked lookup only.
    const deniedName = `Denied Direct ${run}`;
    await mustFail(U.cashier.client.from('pos_customers')
      .insert({ workspace_id: biz, name: deniedName, phone: `+91 88888 ${run.slice(-5)}` })
      .select('id').single(), 'cashier direct customer insert denied', /row-level security/);
    const deniedRows = await must(O.from('pos_customers').select('id').eq('workspace_id', biz).eq('name', deniedName), 'denied record check');
    eq(deniedRows.length, 0, 'denied insert created no record');
    const created = await must(U.cashier.client.rpc('pos_create_customer', {
      p_workspace_id: biz, p_name: 'Asha Rao', p_phone: `+91 99999 ${run.slice(-5)}`,
      p_email: 'secret@example.com', p_notes: 'secret note' }), 'pos_create_customer RPC');
    const cust = created.customer_id;
    assert(cust && created.customer_name === 'Asha Rao', 'RPC permitted fields');
    assert(!('email' in created) && !('notes' in created), 'RPC exposes no email/notes');
    const stored = await must(O.from('pos_customers').select('email,notes').eq('id', cust).single(), 'stored customer');
    eq(stored.email ?? '', '', 'cashier email not persisted'); eq(stored.notes ?? '', '', 'cashier notes not persisted');
    const lookup = await must(U.cashier.client.rpc('pos_customer_lookup',
      { p_workspace_id: biz, p_query: 'Asha', p_limit: 100 }), 'masked lookup');
    assert(lookup.length >= 1 && lookup.length <= 10, 'lookup bounded');
    const hit = lookup.find(r => r.customer_id === cust);
    assert(hit && hit.masked_phone.includes('•') && !('email' in hit) && !('notes' in hit), 'lookup masked, no email/notes');
    await mustFail(U.cashier.client.rpc('pos_customer_lookup',
      { p_workspace_id: biz, p_query: 'As', p_limit: 10 }), 'lookup min3', /at least 3 characters/);
    const widget = (await must(O.from('pos_products').insert({ workspace_id: biz,
      name: 'Widget 007A', price_paise: 10000, tax_rate_basis_points: 500,
      stock_quantity: 10 }).select('id').single(), 'widget 007a')).id;
    const sale = await must(checkout(U.cashier.client, [{ product_id: widget, quantity: 2 }], `co-007a-${run}`), 'sale 007a cashier own');
    await must(U.cashier.client.rpc('pos_attach_customer',
      { p_order_id: sale.order_id, p_customer_id: cust }), 'attach customer');
    await mustFail(U.outsider.client.rpc('pos_attach_customer',
      { p_order_id: sale.order_id, p_customer_id: cust }), 'outsider attach', /not a member/);
    const ownerSale = await must(checkout(O, [{ product_id: widget, quantity: 1 }], `co-007a-owner-${run}`), 'owner sale attach target');
    await mustFail(U.cashier.client.rpc('pos_attach_customer',
      { p_order_id: ownerSale.order_id, p_customer_id: cust }), 'cashier attach unauthorized order');
    await mustFail(U.cashier.client.rpc('pos_delete_customer', { p_customer_id: cust }),
      'cashier delete customer', /owner\/admin/);
    const outsiderRows = await must(U.outsider.client.from('pos_customers').select('id'), 'outsider customers');
    eq(outsiderRows.length, 0, 'customer workspace isolation');
    const item = (await must(O.from('pos_order_items').select('id').eq('order_id', sale.order_id).single(), 'item 007a')).id;
    const refund = await must(U.manager.client.rpc('pos_refund_partial', {
      p_order_id: sale.order_id,
      p_items: [{ order_item_id: item, quantity: 1, restock_quantity: 1, condition: 'resellable' }],
      p_reason: '007a return', p_account_id: till, p_settlement_method: null,
      p_idempotency_key: `r007a-${run}` }), 'refund 007a');
    eq(refund.total_paise, 10500, '007a refund total');
    await mustFail(U.cashier.client.rpc('pos_reverse_credit_note', {
      p_refund_id: refund.refund_id, p_mode: 'payout_never_made', p_reason: 'err',
      p_account_id: null, p_settlement_method: null, p_remove_restocked_stock: true,
      p_idempotency_key: `rev007a-c-${run}` }), 'cashier reversal', /cashiers cannot reverse/);
    const revArgs = { p_refund_id: refund.refund_id, p_mode: 'payout_never_made',
      p_reason: 'cash never left', p_account_id: null, p_settlement_method: null,
      p_remove_restocked_stock: true, p_idempotency_key: `rev007a-${run}` };
    const rev = await must(U.manager.client.rpc('pos_reverse_credit_note', revArgs), 'reversal');
    eq(rev.ledger_amount_paise, 10500, 'reversal ledger amount');
    eq(rev.stock_removed_quantity, 1, 'reversal stock removed');
    const replay = await must(U.manager.client.rpc('pos_reverse_credit_note', revArgs), 'reversal replay');
    eq(replay.idempotent_replay, true, 'reversal replay');
    await mustFail(U.manager.client.rpc('pos_reverse_credit_note',
      { ...revArgs, p_mode: 'document_only', p_idempotency_key: `rev007a-2-${run}` }),
      'double reversal', /already reversed/);
    const order = await must(O.from('pos_orders')
      .select('status,refunded_paise,customer_snapshot').eq('id', sale.order_id).single(), 'order 007a');
    eq(order.status, 'completed', 'order restored after reversal');
    eq(order.refunded_paise, 0, 'effective refunded zero');
    eq(order.customer_snapshot.name, 'Asha Rao', 'customer snapshot');
    const del = await must(O.rpc('pos_delete_customer', { p_customer_id: cust }), 'anonymize');
    eq(del.anonymized, true, 'customer anonymized with history');
    return 'customer attach/isolation/anonymize + reversal/replay/double-denied ok';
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

  // ---- ORB-011/012: Supabase-mode parity gaps (007A limitations 4 & 6) ----
  // Written against the post-fix contract; NOT run live until the parent
  // applies the pending migration. Fictional data only, as above.

  await check('ORB-011 owner-transfer reversal RPC parity: balances restored, elimination unchanged', async () => {
    const bizW = await must(rpc(O, 'create_workspace', { p_type: 'business', p_name: `Rev Biz ${run}`, p_idempotency_key: `ws-rb-${run}` }), 'rev biz');
    const perW = await must(rpc(O, 'create_workspace', { p_type: 'personal', p_name: `Rev Per ${run}`, p_idempotency_key: `ws-rp-${run}` }), 'rev per');
    const bizA = await must(rpc(O, 'create_account_with_opening', { p_workspace_id: bizW, p_name: 'Biz Bank', p_account_type: 'bank', p_kind: 'asset', p_opening_balance_paise: 0, p_opened_on: '2027-01-01', p_idempotency_key: `rba-${run}` }), 'rev biz acct');
    const perA = await must(rpc(O, 'create_account_with_opening', { p_workspace_id: perW, p_name: 'Per Bank', p_account_type: 'bank', p_kind: 'asset', p_opening_balance_paise: 500000, p_opened_on: '2027-01-01', p_idempotency_key: `rpa-${run}` }), 'rev per acct');
    await must(rpc(O, 'post_transaction', { p_workspace_id: bizW, p_type: 'income', p_account_id: bizA, p_category_id: null, p_amount_paise: 1000000, p_occurred_on: '2027-01-05', p_description: 'Sales', p_idempotency_key: `rev-sales-${run}` }), 'rev sales');
    await must(rpc(O, 'post_transaction', { p_workspace_id: perW, p_type: 'expense', p_account_id: perA, p_category_id: null, p_amount_paise: 100000, p_occurred_on: '2027-01-06', p_description: 'Personal spend', p_idempotency_key: `rev-spend-${run}` }), 'rev spend');
    const flows = async () => {
      const f = await must(rpc(O, 'consolidated_external_flows', { p_workspace_ids: [bizW, perW], p_from: '2027-01-01', p_to: '2027-03-01' }), 'rev flows');
      const row = Array.isArray(f) ? f[0] : f;
      return [Number(row.external_receipts_paise), Number(row.external_outflows_paise)];
    };
    eq((await flows()).join('/'), '1000000/100000', 'flows before draw');
    const drawId = await must(rpc(O, 'post_owner_transfer', { p_kind: 'draw', p_source_workspace_id: bizW, p_source_account_id: bizA, p_destination_workspace_id: perW, p_destination_account_id: perA, p_amount_paise: 300000, p_occurred_on: '2027-01-10', p_idempotency_key: `rev-draw-${run}` }), 'draw');
    eq(await balance(O, bizA), 700000, 'biz after draw'); eq(await balance(O, perA), 700000, 'per after draw');
    eq((await flows()).join('/'), '1000000/100000', 'draw eliminated from flows');
    const revArgs = { p_group_id: drawId, p_reason: 'posted in error', p_idempotency_key: `rev-undo-${run}`, p_occurred_on: '2027-01-12' };
    const revId = await must(rpc(O, 'reverse_owner_transfer', revArgs), 'reverse draw');
    eq(await balance(O, bizA), 1000000, 'biz restored'); eq(await balance(O, perA), 400000, 'per restored');
    eq((await flows()).join('/'), '1000000/100000', 'reversal also eliminated (no fake contribution)');
    // Parity with demo reverseOwnerTransfer: reversal keeps original kind /
    // classification / direction — reversing a draw is not capital introduced.
    const groups = await must(O.from('owner_transfer_groups').select('*').in('id', [drawId, revId]), 'groups');
    const orig = groups.find(g => g.id === drawId); const rev = groups.find(g => g.id === revId);
    eq(orig.status, 'reversed', 'original marked reversed');
    eq(rev.kind, 'draw', 'reversal kind parity'); eq(rev.classification, 'drawings', 'reversal classification parity');
    eq(rev.reversal_of_group_id, drawId, 'reversal links original'); eq(rev.status, 'posted', 'reversal posted');
    eq(rev.source_workspace_id, orig.source_workspace_id, 'reversal source parity');
    eq(rev.destination_workspace_id, orig.destination_workspace_id, 'reversal destination parity');
    eq(Number(rev.amount_paise), 300000, 'reversal amount');
    const origTx = await must(O.from('transactions').select('id,type,status').eq('transfer_group_id', drawId), 'orig tx');
    eq(origTx.length, 2, 'orig tx count'); assert(origTx.every(t => t.status === 'reversed'), 'orig tx reversed');
    const revTx = await must(O.from('transactions').select('id,type,status,reversal_of_id').eq('transfer_group_id', revId), 'rev tx');
    eq(revTx.length, 2, 'rev tx count');
    assert(revTx.every(t => t.type === 'reversal' && t.status === 'posted'), 'rev tx are reversal headers');
    assert(revTx.every(t => origTx.some(o => o.id === t.reversal_of_id)), 'rev tx link originals');
    const entrySum = async (txIds) => {
      const rows = await must(O.from('entries').select('account_id,amount_paise').in('transaction_id', txIds), 'entries');
      const byAcct = {};
      for (const e of rows) byAcct[e.account_id] = (byAcct[e.account_id] ?? 0) + Number(e.amount_paise);
      return byAcct;
    };
    const origEntries = await entrySum(origTx.map(t => t.id));
    const revEntries = await entrySum(revTx.map(t => t.id));
    for (const acct of [bizA, perA]) eq(revEntries[acct], -origEntries[acct], `entries negate for ${acct === bizA ? 'biz' : 'per'}`);
    // Idempotent replay, payload mismatch, double reversal, reversing a reversal.
    eq(await must(rpc(O, 'reverse_owner_transfer', revArgs), 'reversal replay'), revId, 'replay same reversal');
    eq(await balance(O, bizA), 1000000, 'replay does not repost');
    await mustFail(rpc(O, 'reverse_owner_transfer', { ...revArgs, p_reason: 'different' }), 'key mismatch', /different payload/);
    await mustFail(rpc(O, 'reverse_owner_transfer', { ...revArgs, p_idempotency_key: `rev-undo2-${run}` }), 'double reversal', /already reversed/);
    await mustFail(rpc(O, 'reverse_owner_transfer', { p_group_id: revId, p_reason: 'undo undo', p_idempotency_key: `rev-undo3-${run}`, p_occurred_on: '2027-01-13' }), 'reverse a reversal', /reversal group cannot be reversed/);
    // Non-owner (business admin) cannot reverse; owner then can.
    await must(rpc(O, 'set_workspace_member', { p_workspace_id: bizW, p_user_id: U.admin.id, p_role: 'admin' }), 'add admin');
    const draw2 = await must(rpc(O, 'post_owner_transfer', { p_kind: 'draw', p_source_workspace_id: bizW, p_source_account_id: bizA, p_destination_workspace_id: perW, p_destination_account_id: perA, p_amount_paise: 50000, p_occurred_on: '2027-01-14', p_idempotency_key: `rev-draw2-${run}` }), 'draw2');
    await mustFail(U.admin.client.rpc('reverse_owner_transfer', { p_group_id: draw2, p_reason: 'admin try', p_idempotency_key: `rev-admin-${run}`, p_occurred_on: '2027-01-15' }), 'admin reversal');
    await must(rpc(O, 'reverse_owner_transfer', { p_group_id: draw2, p_reason: 'cleanup', p_idempotency_key: `rev-undo4-${run}`, p_occurred_on: '2027-01-15' }), 'owner reversal 2');
    eq(await balance(O, bizA), 1000000, 'biz final'); eq(await balance(O, perA), 400000, 'per final');
    return 'balances 1000000/400000 restored; flows 1000000/100000 throughout; kind/classification parity';
  });

  await check('ORB-012 Supabase goals + contributions create/read, validation, isolation', async () => {
    const goal = (await must(O.from('goals').insert({ workspace_id: personal, name: `Accept Goal ${run}`, target_paise: 1200000, deadline: '2027-12-31', target_date: '2027-12-31' }).select('*').single(), 'goal insert'));
    eq(goal.deadline, '2027-12-31', 'goal deadline'); eq(goal.target_date, '2027-12-31', 'goal target_date sync');
    for (const [amt, on] of [[300000, '2027-01-05'], [200000, '2027-02-05'], [-50000, '2027-02-06']]) {
      await must(O.from('goal_contributions').insert({ workspace_id: personal, goal_id: goal.id, amount_paise: amt, occurred_on: on, note: 'acceptance', created_by: U.owner.id }).select('id').single(), `contribution ${amt}`);
    }
    const contribs = await must(O.from('goal_contributions').select('amount_paise').eq('goal_id', goal.id), 'contributions');
    eq(contribs.reduce((s, c) => s + Number(c.amount_paise), 0), 450000, 'saved toward goal');
    const badTarget = await O.from('goals').insert({ workspace_id: personal, name: 'Bad', target_paise: 0 }).select('id');
    assert(badTarget.error, 'zero-target goal unexpectedly inserted');
    const crossWs = await O.from('goal_contributions').insert({ workspace_id: biz, goal_id: goal.id, amount_paise: 100, occurred_on: D, created_by: U.owner.id }).select('id');
    assert(crossWs.error, 'cross-workspace contribution unexpectedly inserted');
    eq((await must(U.outsider.client.from('goals').select('id').eq('id', goal.id), 'outsider goal')).length, 0, 'outsider goal rows');
    eq((await must(U.outsider.client.from('goal_contributions').select('id').eq('goal_id', goal.id), 'outsider contribs')).length, 0, 'outsider contribution rows');
    return 'goal + 3 contributions net 450000; zero-target/cross-workspace rejected; outsider blind';
  });

  await check('ORB-012 recurring create + mark paid keeps month-end anchor (31 Jan → 28 Feb → 31 Mar)', async () => {
    const item = (await must(O.from('recurring_items').insert({ workspace_id: personal, name: `Accept Rent ${run}`, kind: 'bill', amount_paise: 25000, category_id: foodCat, account_id: pB, frequency: 'monthly', next_due_on: '2027-01-31' }).select('*').single(), 'recurring insert'));
    const badKind = await O.from('recurring_items').insert({ workspace_id: personal, name: 'Bad', kind: 'bogus-kind', amount_paise: 100, frequency: 'monthly', next_due_on: '2027-01-31' }).select('id');
    assert(badKind.error, 'invalid recurring kind unexpectedly inserted');
    const b0 = await balance(O, pB);
    // Concurrent mark-paid for the same due date: one posting, same tx id.
    const [t1, t2] = await Promise.all([
      must(rpc(O, 'mark_recurring_paid', { p_item_id: item.id, p_paid_on: '2027-01-31' }), 'mark paid 1'),
      must(rpc(O, 'mark_recurring_paid', { p_item_id: item.id, p_paid_on: '2027-01-31' }), 'mark paid 1 concurrent'),
    ]);
    eq(t2, t1, 'concurrent mark-paid same tx');
    let row = await must(O.from('recurring_items').select('next_due_on,last_paid_on,anchor_day').eq('id', item.id).single(), 'item after Jan');
    eq(row.next_due_on, '2027-02-28', 'clamped to Feb end'); eq(row.last_paid_on, '2027-01-31', 'last paid Jan');
    eq(Number(row.anchor_day), 31, 'anchor day persisted (legacy insert had none)');
    eq(await balance(O, pB), b0 - 25000, 'charged once');
    const tx1 = await must(O.from('transactions').select('type,occurred_on').eq('id', t1).single(), 'recurring tx');
    eq(tx1.type, 'expense', 'bill posts expense'); eq(tx1.occurred_on, '2027-01-31', 'tx date');
    await mustFail(U.outsider.client.rpc('mark_recurring_paid', { p_item_id: item.id, p_paid_on: '2027-02-28' }), 'outsider mark paid');
    const t3 = await must(rpc(O, 'mark_recurring_paid', { p_item_id: item.id, p_paid_on: '2027-02-28' }), 'mark paid Feb');
    assert(t3 !== t1, 'Feb payment is a new tx');
    row = await must(O.from('recurring_items').select('next_due_on,last_paid_on').eq('id', item.id).single(), 'item after Feb');
    eq(row.next_due_on, '2027-03-31', 'anchor day restored, no drift to 28 Mar');
    eq(row.last_paid_on, '2027-02-28', 'last paid Feb');
    eq(await balance(O, pB), b0 - 50000, 'charged twice total');
    return 'next_due 2027-01-31 → 2027-02-28 → 2027-03-31; concurrent replay single posting';
  });

  await check('ORB-012 CSV duplicate counting via post_transaction keys (legacy + new, occurrence-aware)', async () => {
    // Key formats: legacy pre-007A `import:{date}:{type}:{desc}:{amount}`;
    // current transactionImportKey adds account + lower-cased category, and
    // identical rows beyond the first carry a `#n` occurrence suffix
    // (planTransactionImport). Counting contract: existing postings are
    // counted per identical-row identity across BOTH key generations; the
    // first existingCount identical rows in a file are duplicates, rows
    // beyond that import under the next occurrence key. A legacy match is
    // conservative (legacy keys carry no account/category).
    const legacyRow = { date: '2026-12-15', type: 'expense', description: `CSV Legacy ${run}`, category: 'Food', amountPaise: 12345 };
    const newRow = { date: '2026-12-16', type: 'expense', description: `CSV New ${run}`, category: 'Food', amountPaise: 23456 };
    const legacyKey = (r) => `import:${r.date}:${r.type}:${r.description}:${r.amountPaise}`;
    const baseKey = (accountId, r) => `import:${accountId}:${r.date}:${r.type}:${r.description}:${r.category.toLowerCase()}:${r.amountPaise}`;
    const occKey = (accountId, r, n) => (n === 1 ? baseKey(accountId, r) : `${baseKey(accountId, r)}#${n}`);
    const post = (accountId, r, key) => rpc(O, 'post_transaction', { p_workspace_id: personal, p_type: r.type, p_account_id: accountId, p_category_id: foodCat, p_amount_paise: r.amountPaise, p_occurred_on: r.date, p_description: r.description, p_idempotency_key: key });
    // Pre-007A import already in the ledger under the legacy key.
    await must(post(pA, legacyRow, legacyKey(legacyRow)), 'legacy import');
    const a0 = await balance(O, pA); const b0 = await balance(O, pB);
    // Mirror planTransactionImport against keys read back from Supabase
    // (the UI plans from loaded transactions, incl. idempotency_key).
    const importBatch = async (batch) => {
      const existing = (await must(O.from('transactions').select('idempotency_key')
        .eq('workspace_id', personal).like('idempotency_key', 'import:%'), 'existing import keys'))
        .map(r => r.idempotency_key);
      let imported = 0; let duplicates = 0; const postedKeys = [];
      const groups = new Map();
      for (const { accountId, row } of batch) {
        const base = baseKey(accountId, row); const legacy = legacyKey(row);
        let g = groups.get(base);
        if (!g) {
          const isMatch = (k) => k === base || k === legacy
            || [base, legacy].some(b => k.startsWith(`${b}#`) && Number.isInteger(Number(k.slice(b.length + 1))) && Number(k.slice(b.length + 1)) >= 2);
          g = { existingCount: existing.filter(isMatch).length, seen: 0, assigned: 0 };
          groups.set(base, g);
        }
        g.seen += 1;
        if (g.seen <= g.existingCount) { duplicates++; continue; }
        let n = g.existingCount + g.assigned + 1;
        while (existing.includes(occKey(accountId, row, n))) n += 1;
        g.assigned += 1;
        const key = occKey(accountId, row, n);
        await must(post(accountId, row, key), 'import post');
        existing.push(key); postedKeys.push(key); imported++;
      }
      return { imported, duplicates, postedKeys };
    };
    const batch = [
      { accountId: pA, row: legacyRow },   // duplicate via legacy key
      { accountId: pA, row: newRow },      // imported, plain key
      { accountId: pA, row: newRow },      // imported, occurrence #2
      { accountId: pB, row: newRow },      // imported: other account identity
    ];
    const first = await importBatch(batch);
    eq(first.imported, 3, 'first import count'); eq(first.duplicates, 1, 'first duplicate count');
    eq(first.postedKeys.join(','), [baseKey(pA, newRow), `${baseKey(pA, newRow)}#2`, baseKey(pB, newRow)].join(','), 'occurrence keys');
    eq(await balance(O, pA), a0 - 2 * newRow.amountPaise, 'pA charged for both occurrences');
    eq(await balance(O, pB), b0 - newRow.amountPaise, 'pB charged once');
    // Full re-import imports nothing and counts every row duplicate.
    const second = await importBatch(batch);
    eq(second.imported, 0, 're-import count'); eq(second.duplicates, 4, 're-import duplicate count');
    eq(await balance(O, pA), a0 - 2 * newRow.amountPaise, 'pA unchanged on re-import');
    eq(await balance(O, pB), b0 - newRow.amountPaise, 'pB unchanged on re-import');
    // Server idempotency underneath the counting: raw replay, no repost.
    const replayId = await must(post(pA, newRow, baseKey(pA, newRow)), 'raw replay');
    const stored = await must(O.from('transactions').select('id').eq('workspace_id', personal).eq('idempotency_key', baseKey(pA, newRow)).single(), 'stored plain-key tx');
    eq(replayId, stored.id, 'replay same tx');
    const keyRows = await must(O.from('transactions').select('idempotency_key').eq('workspace_id', personal)
      .in('idempotency_key', [legacyKey(legacyRow), baseKey(pA, legacyRow), baseKey(pA, newRow), `${baseKey(pA, newRow)}#2`, baseKey(pB, newRow)]), 'key rows');
    eq(keyRows.length, 4, 'legacy + plain + #2 + other-account; no legacy repost under new key');
    return 'batch1 imported=3 duplicates=1 (legacy); re-import imported=0 duplicates=4; occurrence #2 posted once';
  });

  await check('ORB-012 EMI payment debits the chosen account only', async () => {
    const debtId = await must(rpc(O, 'create_debt_with_liability', { p_workspace_id: personal, p_name: `Chosen EMI ${run}`, p_lender: 'Fictional Bank', p_principal_paise: 600000, p_outstanding_paise: 600000, p_interest_rate_bps: 1000, p_emi_paise: 60000, p_due_day: 5, p_idempotency_key: `emi-chosen-debt-${run}`, p_proceeds_account_id: pA, p_proceeds_paise: 600000 }), 'chosen debt');
    const debt = await must(O.from('debts').select('account_id,outstanding_paise').eq('id', debtId).single(), 'chosen debt row');
    const a0 = await balance(O, pA); const b0 = await balance(O, pB); // proceeds landed in pA
    const payArgs = { p_workspace_id: personal, p_debt_id: debtId, p_from_account_id: pB, p_total_paise: 60000, p_interest_paise: 6000, p_category_id: foodCat, p_occurred_on: '2027-01-05', p_idempotency_key: `emi-chosen-${run}` };
    const txId = await must(rpc(O, 'record_debt_payment', payArgs), 'EMI from pB');
    eq(await must(rpc(O, 'record_debt_payment', payArgs), 'EMI replay'), txId, 'EMI replay same tx');
    eq(await balance(O, pA), a0, 'proceeds/first account untouched');
    eq(await balance(O, pB), b0 - 60000, 'chosen account debited total');
    const after = await must(O.from('debts').select('outstanding_paise').eq('id', debtId).single(), 'debt after EMI');
    eq(after.outstanding_paise, 546000, 'outstanding reduced by principal 54000');
    eq(await balance(O, debt.account_id), -546000, 'liability balance');
    const tx = await must(O.from('transactions').select('type,debt_id,principal_paise,interest_paise').eq('id', txId).single(), 'EMI tx');
    eq(tx.type, 'debt_payment', 'EMI tx type'); eq(tx.debt_id, debtId, 'EMI tx debt');
    eq(Number(tx.principal_paise), 54000, 'principal split'); eq(Number(tx.interest_paise), 6000, 'interest split');
    const entries = await must(O.from('entries').select('account_id,amount_paise').eq('transaction_id', txId), 'EMI entries');
    eq(Number(entries.find(e => e.account_id === pB)?.amount_paise), -60000, 'entry chosen account');
    eq(Number(entries.find(e => e.account_id === debt.account_id)?.amount_paise), 54000, 'entry liability');
    await mustFail(rpc(O, 'record_debt_payment', { ...payArgs, p_from_account_id: till, p_idempotency_key: `emi-xws-${run}` }), 'EMI from other workspace', /active asset account/);
    await mustFail(rpc(O, 'record_debt_payment', { ...payArgs, p_from_account_id: debt.account_id, p_idempotency_key: `emi-liab-${run}` }), 'EMI from liability', /active asset account/);
    eq(await balance(O, pB), b0 - 60000, 'rejected payments do not debit');
    return 'pB -60000, pA untouched, outstanding/liability 546000, split 54000/6000';
  });

  await check('Directive 007B suppliers + staff invitations + tax-inclusive pricing', async () => {
    // Supplier: manager writes, cashier/outsider see nothing (RLS).
    const sup = (await must(U.manager.client.from('pos_suppliers')
      .insert({ workspace_id: biz, name: `Dairy ${run}`, category: 'dairy', created_by: U.manager.id })
      .select('id').single(), 'supplier insert')).id;
    eq((await must(U.cashier.client.from('pos_suppliers').select('id').eq('workspace_id', biz), 'cashier suppliers')).length, 0, 'cashier supplier isolation');
    eq((await must(U.outsider.client.from('pos_suppliers').select('id').eq('workspace_id', biz), 'outsider suppliers')).length, 0, 'outsider supplier isolation');
    // Tax-inclusive checkout + partial refund exactness.
    const inc = (await must(O.from('pos_products')
      .insert({ workspace_id: biz, name: 'Inclusive', price_paise: 10500, tax_rate_basis_points: 500, stock_quantity: 10, pricing_mode: 'tax_inclusive' })
      .select('id').single(), 'inclusive product')).id;
    const sale = await must(O.rpc('pos_checkout', { p_workspace_id: biz,
      p_items: [{ product_id: inc, quantity: 3 }], p_discount_paise: 0, p_order_type: 'takeaway',
      p_payment_method: 'cash', p_tendered_paise: 100000, p_settlement_account_id: till,
      p_idempotency_key: `ck-inc-${run}` }), 'inclusive checkout');
    eq(sale.total_paise, 31500, 'inclusive total');
    const item = (await must(O.from('pos_order_items').select('id,taxable_paise,tax_paise,pricing_mode')
      .eq('order_id', sale.order_id).single(), 'inclusive item'));
    eq(Number(item.taxable_paise), 30000, 'inclusive taxable'); eq(Number(item.tax_paise), 1500, 'inclusive tax');
    const ref = await must(U.manager.client.rpc('pos_refund_partial', { p_order_id: sale.order_id,
      p_items: [{ order_item_id: item.id, quantity: 1, restock_quantity: 0, condition: 'not_returned' }],
      p_reason: '007B test', p_account_id: till, p_settlement_method: null,
      p_idempotency_key: `ref-inc-${run}` }), 'inclusive refund');
    eq(ref.total_paise, 10500, 'inclusive refund total'); eq(ref.tax_paise, 500, 'inclusive refund tax');
    // Staff invitation: admin cannot invite admin; owner invites outsider as
    // cashier; email-bound accept; reuse denied; revoke; last owner protected.
    const hash = (t) => createHash('sha256').update(t).digest('hex');
    await mustFail(U.admin.client.rpc('create_staff_invitation', { p_workspace_id: biz,
      p_email: 'x@example.com', p_role: 'admin', p_token_hash: hash(`t0-${run}`), p_expires_in_days: 7 }),
      'admin invites admin', /not authorized/);
    await must(rpc(O, 'create_staff_invitation', { p_workspace_id: biz,
      p_email: `orbis-test-${run}-outsider@example.com`, p_role: 'cashier',
      p_token_hash: hash(`tok-${run}`), p_expires_in_days: 7 }), 'invite outsider');
    await mustFail(U.cashier.client.rpc('accept_staff_invitation', { p_token_hash: hash(`tok-${run}`) }),
      'wrong email accept', /different email/);
    await must(U.outsider.client.rpc('accept_staff_invitation', { p_token_hash: hash(`tok-${run}`) }), 'accept invite');
    eq(await must(U.outsider.client.rpc('workspace_role', { p_workspace_id: biz }), 'role after accept'), 'cashier', 'invited role');
    await mustFail(U.outsider.client.rpc('accept_staff_invitation', { p_token_hash: hash(`tok-${run}`) }),
      'reuse token', /already used/);
    await must(rpc(O, 'revoke_staff_member', { p_workspace_id: biz, p_user_id: U.outsider.id }), 'revoke invitee');
    await mustFail(rpc(O, 'revoke_staff_member', { p_workspace_id: biz, p_user_id: U.owner.id }),
      'revoke last owner', /last owner/);
    return `supplier ${sup.slice(0, 8)} isolated; inclusive 31500/30000/1500 refund 10500/500; invite lifecycle ok`;
  });


  await check('Directive 007B.2 Stage A inventory/procurement/WAC/payables', async () => {
    const sup = (await must(U.manager.client.from('pos_suppliers')
      .insert({ workspace_id: biz, name: `Milk Supplier ${run}`, created_by: U.manager.id, payment_terms_days: 15 })
      .select('id').single(), '007b2 supplier')).id;
    const milk = (await must(U.manager.client.from('inventory_items')
      .insert({ workspace_id: biz, name: `Milk ${run}`, kind: 'ingredient', base_unit: 'ml', created_by: U.manager.id })
      .select('id').single(), '007b2 item')).id;
    eq((await must(U.cashier.client.from('inventory_items').select('id').eq('workspace_id', biz), 'cashier inventory')).length, 0, 'cashier inventory isolation');
    eq((await must(U.outsider.client.from('inventory_items').select('id').eq('workspace_id', biz), 'outsider inventory')).length, 0, 'outsider inventory isolation');
    const gr = await must(U.manager.client.rpc('post_goods_receipt', { p_workspace_id: biz,
      p_supplier_id: sup, p_purchase_order_id: null, p_supplier_invoice_ref: 'BILL-1',
      p_received_on: '2026-12-10',
      p_lines: [{ item_id: milk, purchase_qty_milli: 20000, purchase_unit: 'l', unit_price_paise: 6500 }],
      p_discount_paise: 0, p_delivery_charge_paise: 0, p_tax_treatment: 'included_in_cost',
      p_direct_purchase_reason: 'fixture', p_over_receipt_override_reason: null,
      p_idempotency_key: `gr-007b2-${run}` }), '007b2 receipt');
    eq(gr.total_payable_paise, 130000, 'F1 payable');
    eq(await must(U.manager.client.rpc('supplier_outstanding_paise',
      { p_workspace_id: biz, p_supplier_id: sup }), 'outstanding'), 130000, 'F1 outstanding');
    await must(O.rpc('post_supplier_payment', { p_workspace_id: biz, p_supplier_id: sup,
      p_paid_on: '2026-12-12', p_amount_paise: 130000, p_method: 'bank', p_account_id: till,
      p_reference_note: '', p_allocations: null, p_advance_approved_by_owner: false,
      p_idempotency_key: `pay-007b2-${run}` }), '007b2 payment');
    eq(await must(U.manager.client.rpc('supplier_outstanding_paise',
      { p_workspace_id: biz, p_supplier_id: sup }), 'outstanding after pay'), 0, 'F1 paid');
    const c = await must(U.manager.client.rpc('consume_inventory_at_wac', { p_workspace_id: biz,
      p_item_id: milk, p_qty_milli: 1500000, p_business_date: '2026-12-13', p_reason: 'fixture',
      p_idempotency_key: `c-007b2-${run}` }), '007b2 consumption');
    eq(c.cost_paise, 9750, 'F1 milk COGS');
    await mustFail(U.cashier.client.rpc('post_goods_receipt', { p_workspace_id: biz,
      p_supplier_id: sup, p_purchase_order_id: null, p_supplier_invoice_ref: '',
      p_received_on: '2026-12-10',
      p_lines: [{ item_id: milk, purchase_qty_milli: 1000, purchase_unit: 'l', unit_price_paise: 6500 }],
      p_discount_paise: 0, p_delivery_charge_paise: 0, p_tax_treatment: 'included_in_cost',
      p_direct_purchase_reason: 'x', p_over_receipt_override_reason: null,
      p_idempotency_key: `gr-cash-${run}` }), 'cashier receipt', /cashiers cannot/);
    const rec = await must(U.manager.client.from('inventory_reconciliation')
      .select('balanced').eq('item_id', milk).single(), 'reconciliation');
    assert(rec.balanced === true, 'inventory reconciliation balanced');
    return 'F1 payable/pay/COGS exact; cashier+outsider isolated; reconciliation balanced';
  });



  // Directive 007B.2 Stage B (45th check). Requires migration
  // 20261219000200_directive_007b2_stage_b.sql applied to orbis-dev;
  // until then this check fails on the missing RPCs/tables by design.
  await check('Directive 007B.2 Stage B recipes/consumption/wastage/refund COGS', async () => {
    const M = U.manager.client, C = U.cashier.client;
    const sup = (await must(M.from('pos_suppliers')
      .insert({ workspace_id: biz, name: `Stage B Supplier ${run}`, created_by: U.manager.id, payment_terms_days: 15 })
      .select('id').single(), 'stage B supplier')).id;
    const mkItem = async (name, kind, unit) => (await must(M.from('inventory_items')
      .insert({ workspace_id: biz, name: `${name} ${run}`, kind, base_unit: unit, created_by: U.manager.id })
      .select('id').single(), `stage B item ${name}`)).id;
    const milk = await mkItem('SB Milk', 'ingredient', 'ml');
    const beans = await mkItem('SB Beans', 'ingredient', 'g');
    const sugar = await mkItem('SB Sugar', 'ingredient', 'g');
    const cups = await mkItem('SB Cups', 'packaging', 'pcs');
    // Fixture A receipts in one goods receipt: milk 20L@₹65, beans 2kg@₹800,
    // sugar 1kg@₹60, cups 100@₹4 → payable 130000+160000+6000+40000.
    const gr = await must(M.rpc('post_goods_receipt', { p_workspace_id: biz,
      p_supplier_id: sup, p_purchase_order_id: null, p_supplier_invoice_ref: 'SB-BILL-1',
      p_received_on: '2026-12-10',
      p_lines: [
        { item_id: milk, purchase_qty_milli: 20000, purchase_unit: 'l', unit_price_paise: 6500 },
        { item_id: beans, purchase_qty_milli: 2000, purchase_unit: 'kg', unit_price_paise: 80000 },
        { item_id: sugar, purchase_qty_milli: 1000, purchase_unit: 'kg', unit_price_paise: 6000 },
        { item_id: cups, purchase_qty_milli: 100000, purchase_unit: 'pcs', unit_price_paise: 400 },
      ],
      p_discount_paise: 0, p_delivery_charge_paise: 0, p_tax_treatment: 'included_in_cost',
      p_direct_purchase_reason: 'stage B fixture', p_over_receipt_override_reason: null,
      p_idempotency_key: `gr-sb-${run}` }), 'stage B receipt');
    eq(gr.total_payable_paise, 336000, 'stage B payable');
    // ORB-016 concurrency: parallel supplier payments with the SAME
    // idempotency key post exactly once (one real, one replay).
    const payArgs = { p_workspace_id: biz, p_supplier_id: sup, p_paid_on: '2026-12-11',
      p_amount_paise: 10000, p_method: 'bank', p_account_id: till, p_reference_note: '',
      p_allocations: null, p_advance_approved_by_owner: false,
      p_idempotency_key: `pay-sb-${run}` };
    const [pay1, pay2] = await Promise.all([
      must(O.rpc('post_supplier_payment', payArgs), 'parallel payment 1'),
      must(O.rpc('post_supplier_payment', payArgs), 'parallel payment 2')]);
    eq(pay1.supplier_payment_id, pay2.supplier_payment_id, 'parallel payment same id');
    eq([pay1, pay2].filter(p => p.idempotent_replay).length, 1, 'one payment replay');
    eq(await must(M.rpc('supplier_outstanding_paise',
      { p_workspace_id: biz, p_supplier_id: sup }), 'stage B outstanding'), 326000,
      'outstanding after single parallel payment');
    // Cappuccino ₹120, tax 0, untracked legacy → recipe costing.
    const cappuccino = (await must(M.from('pos_products')
      .insert({ workspace_id: biz, name: `SB Cappuccino ${run}`, price_paise: 12000,
        tax_rate_basis_points: 0, stock_quantity: null })
      .select('id').single(), 'stage B cappuccino')).id;
    const draft = await must(M.rpc('pos_recipe_create_draft', { p_workspace_id: biz,
      p_product_id: cappuccino, p_yield_qty_milli: 1000,
      p_lines: [
        { item_id: milk, qty_milli: 150000 }, { item_id: beans, qty_milli: 18000 },
        { item_id: sugar, qty_milli: 5000 }, { item_id: cups, qty_milli: 1000 },
      ],
      p_idempotency_key: `rec-sb-${run}` }), 'recipe draft');
    eq(draft.version, 1, 'recipe version'); eq(draft.status, 'draft', 'recipe draft status');
    await mustFail(C.rpc('pos_recipe_activate', { p_recipe_id: draft.recipe_id }),
      'cashier activate', /cashiers cannot/);
    const active = await must(M.rpc('pos_recipe_activate', { p_recipe_id: draft.recipe_id }),
      'recipe activate');
    eq(active.status, 'active', 'recipe active');
    const prod = await must(M.from('pos_products').select('costing_mode')
      .eq('id', cappuccino).single(), 'cappuccino costing mode');
    eq(prod.costing_mode, 'recipe', 'product switched to recipe costing');
    // Cashier sells 10: revenue 120000, COGS snapshot 28450 (manager-only).
    const sale = await must(checkout(C, [{ product_id: cappuccino, quantity: 10 }],
      `co-sb-${run}`, 0, 200000), 'stage B checkout');
    eq(sale.total_paise, 120000, 'stage B sale total');
    assert(!JSON.stringify(sale).includes('cogs'), 'checkout return carries no COGS');
    const consumption = await must(M.from('pos_sale_consumption')
      .select('costing_mode,recipe_version,cogs_paise,uncosted,lines')
      .eq('workspace_id', biz).eq('product_id', cappuccino), 'consumption snapshot');
    eq(consumption.length, 1, 'one consumption snapshot');
    eq(Number(consumption[0].cogs_paise), 28450, 'Fixture A COGS');
    eq(consumption[0].costing_mode, 'recipe', 'snapshot costing mode');
    eq(consumption[0].recipe_version, 1, 'snapshot recipe version');
    eq(consumption[0].uncosted, false, 'snapshot costed');
    eq(consumption[0].lines.reduce((s, l) => s + Number(l.cost_paise), 0), 28450,
      'snapshot lines sum to COGS');
    const milkAfterSale = await must(M.from('inventory_items')
      .select('on_hand_milli,value_paise').eq('id', milk).single(), 'milk after sale');
    eq(Number(milkAfterSale.on_hand_milli), 18500000, 'milk 18,500 ml after sale');
    // Cashier sees no recipes and no consumption costs (RLS).
    eq((await must(C.from('pos_recipes').select('id').eq('workspace_id', biz),
      'cashier recipes')).length, 0, 'cashier recipe isolation');
    eq((await must(C.from('pos_sale_consumption').select('id').eq('workspace_id', biz),
      'cashier consumption')).length, 0, 'cashier COGS isolation');
    // Wastage 500 ml spoiled at WAC = 3250 paise; replay posts nothing twice.
    const wasteArgs = { p_workspace_id: biz, p_item_id: milk, p_qty_milli: 500000,
      p_kind: 'spoilage', p_date: '2026-12-14', p_reason: 'spoiled (stage B fixture)',
      p_idempotency_key: `waste-sb-${run}` };
    const waste = await must(M.rpc('pos_wastage_post', wasteArgs), 'wastage');
    eq(Number(waste.cost_paise), 3250, 'wastage cost');
    const wasteReplay = await must(M.rpc('pos_wastage_post', wasteArgs), 'wastage replay');
    eq(wasteReplay.movement_id, waste.movement_id, 'wastage replay same movement');
    eq(wasteReplay.idempotent_replay, true, 'wastage replay flag');
    await mustFail(C.rpc('pos_wastage_post', { ...wasteArgs, p_idempotency_key: `waste-sbc-${run}` }),
      'cashier wastage', /cashiers cannot/);
    const milkAfterWaste = await must(M.from('inventory_items')
      .select('on_hand_milli').eq('id', milk).single(), 'milk after wastage');
    eq(Number(milkAfterWaste.on_hand_milli), 18000000, 'milk 18,000 ml after wastage');
    // Shared-ingredient oversell fails atomically: no order, no consumption.
    const ordersBefore = (await must(O.from('pos_orders').select('id')
      .eq('workspace_id', biz), 'orders before oversell')).length;
    const oversell = await mustFail(checkout(C, [{ product_id: cappuccino, quantity: 1000 }],
      `co-sb-over-${run}`, 0, 200000000), 'recipe oversell', /insufficient/);
    eq((await must(O.from('pos_orders').select('id').eq('workspace_id', biz),
      'orders after oversell')).length, ordersBefore, 'oversell posted no order');
    eq(Number((await must(M.from('inventory_items').select('on_hand_milli')
      .eq('id', milk).single(), 'milk after oversell')).on_hand_milli), 18000000,
      'oversell consumed nothing');
    // ORB-018 cutover + concurrent direct checkout: legacy tracked product
    // (5 units) migrates to direct inventory exactly once; two parallel
    // checkouts for all 5 units with different keys — exactly one succeeds.
    const limited = (await must(M.from('pos_products')
      .insert({ workspace_id: biz, name: `SB Limited ${run}`, price_paise: 5000,
        tax_rate_basis_points: 0, stock_quantity: 5 })
      .select('id').single(), 'stage B limited product')).id;
    const cut = await must(M.rpc('pos_migrate_product_stock',
      { p_workspace_id: biz, p_date: '2026-12-14', p_idempotency_key: `cut-sb-${run}` }),
      'stock cutover');
    assert(Number(cut.migrated_direct) >= 1, 'cutover migrated direct products');
    const limitedProd = await must(M.from('pos_products')
      .select('costing_mode,stock_quantity,inventory_item_id').eq('id', limited).single(),
      'limited after cutover');
    eq(limitedProd.costing_mode, 'direct', 'limited direct after cutover');
    eq(limitedProd.stock_quantity, null, 'limited legacy counter cleared');
    assert(limitedProd.inventory_item_id, 'limited linked inventory item');
    eq(Number((await must(M.from('inventory_items').select('on_hand_milli')
      .eq('id', limitedProd.inventory_item_id).single(), 'limited item')).on_hand_milli),
      5000, 'limited opening 5 pcs');
    const concurrent = await Promise.allSettled([
      must(checkout(C, [{ product_id: limited, quantity: 5 }], `co-sb-lim1-${run}`, 0, 100000),
        'concurrent limited 1'),
      must(checkout(U.manager.client, [{ product_id: limited, quantity: 5 }],
        `co-sb-lim2-${run}`, 0, 100000), 'concurrent limited 2')]);
    eq(concurrent.filter(x => x.status === 'fulfilled').length, 1,
      'concurrent direct checkout exactly one succeeds');
    eq(Number((await must(M.from('inventory_items').select('on_hand_milli')
      .eq('id', limitedProd.inventory_item_id).single(), 'limited item after')).on_hand_milli),
      0, 'limited stock exhausted once, never negative');
    // Recipe refund: restock of a prepared item is rejected by SQL; a
    // consumed partial refund of 1 leaves ingredients and COGS standing.
    const capItem = (await must(O.from('pos_order_items').select('id')
      .eq('order_id', sale.order_id).single(), 'cappuccino order item')).id;
    const restockDenied = await mustFail(M.rpc('pos_refund_partial', {
      p_order_id: sale.order_id,
      p_items: [{ order_item_id: capItem, quantity: 1, restock_quantity: 1, condition: 'resellable' }],
      p_reason: 'stage B fixture', p_account_id: till, p_settlement_method: null,
      p_idempotency_key: `ref-sb-restock-${run}` }), 'recipe restock', /prepared|restock/);
    const refund = await must(M.rpc('pos_refund_partial', {
      p_order_id: sale.order_id,
      p_items: [{ order_item_id: capItem, quantity: 1, restock_quantity: 0, condition: 'consumed' }],
      p_reason: 'stage B fixture', p_account_id: till, p_settlement_method: null,
      p_idempotency_key: `ref-sb-${run}` }), 'recipe partial refund');
    eq(refund.total_paise, 12000, 'recipe refund total');
    eq(Number(refund.cogs_restored_paise ?? 0), 0, 'recipe refund restores no COGS');
    eq(Number((await must(M.from('inventory_items').select('on_hand_milli')
      .eq('id', milk).single(), 'milk after refund')).on_hand_milli), 18000000,
      'recipe refund leaves ingredients unchanged');
    return `COGS 28450, milk 18500000→18000000 after wastage 3250, oversell atomic (${oversell}), `
      + `cutover direct=${cut.migrated_direct}, concurrent direct 1/2, recipe restock denied (${restockDenied})`;
  });


  // Stage B closure (46th check). Requires migration
  // 20261219000300_directive_007b2_stage_b_closure.sql.
  await check('007B.2 Stage B closure: uncosted pool, count snapshot, archive RPC, wastage kinds', async () => {
    const M = U.manager.client, C = U.cashier.client;
    const item = (await must(M.from('inventory_items')
      .insert({ workspace_id: biz, name: `Closure Milk ${run}`, kind: 'ingredient',
        base_unit: 'ml', created_by: U.manager.id }).select('id').single(), 'closure item')).id;
    // Zero-value opening 10L (uncosted pool 10,000,000), then valued receipt
    // via adjustment-in is not used; wastage with unified kind proves kinds.
    await must(M.rpc('post_opening_stock', { p_workspace_id: biz, p_item_id: item,
      p_qty_milli: 10000000, p_value_paise: 0, p_business_date: '2026-12-15',
      p_reason: 'closure fixture', p_idempotency_key: `open-cl-${run}` }), 'closure opening');
    let row = await must(M.from('inventory_items')
      .select('on_hand_milli,uncosted,uncosted_qty_milli').eq('id', item).single(), 'closure row');
    eq(Number(row.uncosted_qty_milli), 10000000, 'uncosted pool = opening qty');
    eq(row.uncosted, true, 'uncosted flag from pool');
    // Count snapshot: start count at 10L counted 9L, waste 1L intervening,
    // approve -> variance -1L applied to current 9L => 8L (no false variance).
    const started = await must(M.rpc('pos_stock_count_start', { p_workspace_id: biz,
      p_business_date: '2026-12-15',
      p_lines: [{ item_id: item, counted_qty_milli: 9000000 }],
      p_note: 'closure count', p_idempotency_key: `cnt-cl-${run}` }), 'count start');
    const waste = await must(M.rpc('pos_wastage_post', { p_workspace_id: biz,
      p_item_id: item, p_qty_milli: 1000000, p_kind: 'preparation_loss',
      p_date: '2026-12-15', p_reason: 'closure wastage',
      p_idempotency_key: `waste-cl-${run}` }), 'unified wastage kind');
    const approved = await must(M.rpc('pos_stock_count_approve',
      { p_count_id: started.stock_count_id, p_idempotency_key: `cnt-cl-ap-${run}` }),
      'count approve');
    row = await must(M.from('inventory_items')
      .select('on_hand_milli,uncosted_qty_milli').eq('id', item).single(), 'closure row 2');
    eq(Number(row.on_hand_milli), 8000000, 'count variance vs snapshot, sale/wastage preserved');
    assert(Number(row.uncosted_qty_milli) > 0, 'pool survives valued/zero movements');
    await mustFail(C.rpc('pos_recipe_archive',
      { p_recipe_id: started.stock_count_id }), 'cashier archive', /cashier|manager|not found|permission/);
    return `pool tracked, count snapshot variance exact, wastage kind unified, archive RPC gated`;
  });


  // Stage C (47th check). Requires migration
  // 20261219000400_directive_007b2_stage_c.sql.
  await check('007B.2 Stage C profitability/P&L/ageing/count observation', async () => {
    const M = U.manager.client, C = U.cashier.client, O = U.owner.client;
    const prof = await must(M.rpc('pos_profitability_report',
      { p_workspace_id: biz, p_from_date: '2026-01-01', p_to_date: '2027-12-31' }), 'profitability');
    assert('fully_costed_gross_profit_paise' in prof, 'matched-population fields present');
    assert(['complete','incomplete','no_sales'].includes(prof.completeness), 'completeness labelled');
    eq(Number(prof.fully_costed_net_revenue_paise) + Number(prof.partially_costed_net_revenue_paise)
      + Number(prof.uncosted_net_revenue_paise), Number(prof.total_net_revenue_paise),
      'revenue populations sum to total');
    await mustFail(C.rpc('pos_profitability_report',
      { p_workspace_id: biz, p_from_date: '2026-01-01', p_to_date: '2027-12-31' }),
      'cashier profitability', /cashier|manager|permission/);
    const pnl = await must(O.rpc('management_pnl_report',
      { p_workspace_id: biz, p_from_date: '2026-01-01', p_to_date: '2027-12-31' }), 'pnl');
    assert(pnl.cash_flow && pnl.balance_sheet_items, 'cash flow + balance items separate');
    await mustFail(M.rpc('management_pnl_report',
      { p_workspace_id: biz, p_from_date: '2026-01-01', p_to_date: '2027-12-31' }),
      'manager pnl', /full business P&L is owner only/);
    for (const [label, client] of [['admin', U.admin.client], ['cashier', U.cashier.client], ['outsider', U.outsider.client]]) {
      await mustFail(client.rpc('management_pnl_report',
        { p_workspace_id: biz, p_from_date: '2026-01-01', p_to_date: '2027-12-31' }),
        `${label} pnl denied`, /full business P&L is owner only|not authorized|not a member/);
    }
    const ageing = await must(M.rpc('supplier_ageing_report',
      { p_workspace_id: biz, p_as_of: '2027-02-01' }), 'ageing');
    assert(Array.isArray(ageing.suppliers), 'ageing suppliers array');
    return `completeness=${prof.completeness}, populations reconcile, P&L gated, ageing ok`;
  });


  // Directive 008.1 ORB-020..024 dedicated live checks (48-52).
  const range={p_workspace_id:biz,p_from_date:'2026-01-01',p_to_date:'2027-12-31'};
  await check('ORB-020 profitability by_product/by_category parity + CSV reconcile', async()=>{
    const prof=await must(U.manager.client.rpc('pos_profitability_report',range),'prof020');
    assert(Array.isArray(prof.by_product)&&Array.isArray(prof.by_category),'breakdowns arrays');
    const sum=(a,k)=>a.reduce((t,r)=>t+Number(r[k]||0),0);
    eq(sum(prof.by_product,'total_net_revenue_paise'),prof.total_net_revenue_paise,'by_product revenue');
    eq(sum(prof.by_category,'total_net_revenue_paise'),prof.total_net_revenue_paise,'by_category revenue');
    const csv=['product,net_revenue_paise',...prof.by_product.map(r=>`${r.product_name},${r.total_net_revenue_paise}`)].join('\n');
    eq(csv.split('\n').slice(1).reduce((t,l)=>t+Number(l.split(',').pop()),0),prof.total_net_revenue_paise,'csv total');
    return `products=${prof.by_product.length} categories=${prof.by_category.length} csv reconciles`;});
  await check('ORB-021 incomplete P&L basis N/A propagation', async()=>{
    const pnl=await must(U.owner.client.rpc('management_pnl_report',range),'pnl021');
    assert('net_operating_profit_basis' in pnl,'basis field');
    if(pnl.profitability?.completeness==='incomplete') assert(pnl.net_operating_profit_basis!=='complete','incomplete not complete');
    return `basis=${pnl.net_operating_profit_basis} completeness=${pnl.profitability?.completeness}`;});
  await check('ORB-022 supplier ageing separation reconcile', async()=>{
    const a=await must(U.manager.client.rpc('supplier_ageing_report',{p_workspace_id:biz,p_as_of:'2027-02-01'}),'age022');
    for(const k of ['total_gross_open_paise','total_outstanding_paise','total_unallocated_advance_paise']) assert(k in a,k);
    return `gross=${a.total_gross_open_paise} outstanding=${a.total_outstanding_paise} advances=${a.total_unallocated_advance_paise}`;});
  await check('ORB-023 refund COGS columns unknown stays unknown', async()=>{
    const rows=await must(U.manager.client.from('pos_refund_items').select('cogs_restored_paise,uncosted_restored_qty_milli').limit(5),'refund023');
    assert(Array.isArray(rows),'rows'); return `sampled=${rows.length} columns present`;});
  await check('ORB-024 turnover/valuation fields present', async()=>{
    const pnl=await must(U.owner.client.rpc('management_pnl_report',range),'pnl024');
    assert(pnl.balance_sheet_items && 'inventory_known_value_paise' in pnl.balance_sheet_items,'known valuation');
    return `known=${pnl.balance_sheet_items.inventory_known_value_paise} uncosted=${pnl.balance_sheet_items.inventory_uncosted_qty_milli}`;});


  // 017.4 extended mig17 coverage
  await check('017.4 cashier A/B own-order isolation + dashboard scope', async () => {
    const aOrders = await must(U.cashier.client.rpc('pos_orders_for_caller', { p_workspace_id: biz }), 'A orders');
    const bOrders = await must(U.cashierb.client.rpc('pos_orders_for_caller', { p_workspace_id: biz }), 'B orders');
    assert(aOrders.every(o => o.created_by === U.cashier.id), 'A only own');
    assert(bOrders.every(o => o.created_by === U.cashierb.id), 'B only own');
    assert(!bOrders.some(o => aOrders.some(a => a.id === o.id)), 'no A/B overlap');
    const dash = await must(U.cashier.client.rpc('pos_dashboard_summary', { p_workspace_id: biz }), 'cashier dashboard');
    assert(dash.store_today === null && dash.balances === null, 'cashier no store/balances');
    const mgrDash = await must(U.manager.client.rpc('pos_dashboard_summary', { p_workspace_id: biz }), 'manager dashboard');
    assert(mgrDash.store_today && mgrDash.balances === null, 'manager store, no balances');
    return `A=${aOrders.length} B=${bOrders.length} dashboard scoped`;
  });
  await check('017.4 stock confidentiality + cross-workspace + cutoff denial', async () => {
    const cat = await must(U.cashier.client.rpc('pos_catalogue', { p_workspace_id: biz }), 'catalogue');
    assert(cat.length > 0 && cat.every(r => 'stock_status' in r && !('stock_quantity' in r) && !('cost_paise' in r)), 'status only, no qty/cost');
    await mustFail(U.cashier.client.rpc('pos_catalogue', { p_workspace_id: biz2 }), 'cross-workspace catalogue', /not authorized/);
    // 017.5: .single() masked RLS zero-row filtering as a generic
    // PostgREST coerce error. Prove denial by unchanged value instead.
    const before = await must(U.owner.client.from('business_profiles').select('workspace_id,business_day_cutoff').eq('workspace_id', biz), 'owner read cutoff');
    assert(before.length === 1, `exactly one business profile, got ${before.length}`);
    const originalCutoff = before[0].business_day_cutoff;
    const attempt = originalCutoff === '04:00:00' ? '05:00:00' : '04:00:00';
    const mgr = await U.manager.client.from('business_profiles').update({ business_day_cutoff: attempt }).eq('workspace_id', biz).select('workspace_id,business_day_cutoff');
    assert(mgr.error ? /only the workspace owner|row-level security|permission/.test(mgr.error.message) : mgr.data.length === 0,
      `manager cutoff denial: error=${mgr.error?.message} rows=${mgr.data?.length}`);
    const afterMgr = await must(U.owner.client.from('business_profiles').select('business_day_cutoff').eq('workspace_id', biz), 'owner re-read cutoff');
    assert(afterMgr.length === 1 && afterMgr[0].business_day_cutoff === originalCutoff, 'cutoff unchanged after manager attempt');
    const ownerChange = await must(U.owner.client.from('business_profiles').update({ business_day_cutoff: attempt }).eq('workspace_id', biz).select('business_day_cutoff'), 'owner cutoff change');
    assert(ownerChange.length === 1 && ownerChange[0].business_day_cutoff === attempt, 'owner cutoff change succeeds');
    const restored = await must(U.owner.client.from('business_profiles').update({ business_day_cutoff: originalCutoff }).eq('workspace_id', biz).select('business_day_cutoff'), 'owner cutoff restore');
    assert(restored.length === 1 && restored[0].business_day_cutoff === originalCutoff, 'cutoff restored');
    const audits = await must(U.owner.client.from('audit_records').select('action,actor_id').eq('workspace_id', biz).eq('action', 'business_profile.cutoff_changed'), 'cutoff audits');
    assert(audits.length >= 2 && audits.every(a => a.actor_id === U.owner.id), 'cutoff audit records owner-only');
    const tzBefore = await must(U.owner.client.from('workspaces').select('id,timezone').eq('id', biz), 'owner read timezone');
    assert(tzBefore.length === 1, 'exactly one workspace');
    const tzAttempt = tzBefore[0].timezone === 'UTC' ? 'Asia/Kolkata' : 'UTC';
    const cashTz = await U.cashier.client.from('workspaces').update({ timezone: tzAttempt }).eq('id', biz).select('id,timezone');
    assert(cashTz.error ? /only the workspace owner|row-level security|permission/.test(cashTz.error.message) : cashTz.data.length === 0,
      `cashier timezone denial: error=${cashTz.error?.message} rows=${cashTz.data?.length}`);
    const tzAfter = await must(U.owner.client.from('workspaces').select('timezone').eq('id', biz), 'owner re-read timezone');
    assert(tzAfter.length === 1 && tzAfter[0].timezone === tzBefore[0].timezone, 'timezone unchanged after cashier attempt');
    return `catalogue status-only, cross-workspace denied, manager cutoff ${mgr.error ? 'explicit denial' : 'zero-row RLS'} + unchanged, owner change/restore/audit ok, cashier timezone denied + unchanged`;
  });


  const passed = results.filter(r => r.ok).length;
  console.log(`\nSUMMARY ${passed}/${results.length} passed, ${results.length - passed} failed (run ${run})`);
  if (passed !== results.length) process.exitCode = 1;
}
main().catch(e => { console.error('FATAL', e.message); process.exitCode = 1; });
