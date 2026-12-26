#!/usr/bin/env node
// Directive 028C.2C.1 genuine-JWT FI acceptance — orbis-schema-test ONLY.
// ORB-236: every Safe-to-Spend below is COMPUTED by the exact production
// TrueBalance engine+adapter (TB_MODULE = compiled snapshot.js from
// packages/personal/src/truebalance/) over a genuine JWT snapshot RPC.
// ORB-238: target guard runs before any network/auth/DB operation.
// Fictional users/data only. Env: SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, TB_MODULE.
import { randomBytes } from 'node:crypto';

const URL = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_PUBLISHABLE_KEY;
const ALLOWED = 'https://ysmspulzmnfmccfrfdnd.supabase.co'; // orbis-schema-test
if (URL !== ALLOWED) { console.error(`REFUSED target ${URL ?? '(unset)'}; only ${ALLOWED}`); process.exit(2); }
if (!KEY) { console.error('Set SUPABASE_PUBLISHABLE_KEY'); process.exit(2); }
if (!process.env.TB_MODULE) { console.error('BLOCKED: TB_MODULE (compiled production snapshot.js) required'); process.exit(2); }
const { createClient } = await import('@supabase/supabase-js'); // after guard
const { calculateFromSnapshot, tryCalculateFromSnapshot } = await import(process.env.TB_MODULE);
if (typeof calculateFromSnapshot !== 'function') { console.error('BLOCKED: TB_MODULE has no calculateFromSnapshot'); process.exit(2); }

const run = Date.now().toString(36);
const R = (n) => n * 100;
const AS_OF = '2026-01-21', HORIZON = '2026-02-21';
// Date-derived planning period (ORB-239): remaining days from the two dates.
const REMAINING_DAYS = Math.round((Date.parse(HORIZON) - Date.parse(AS_OF)) / 86400000); // 31
const results = [];
const record = (name, ok, detail = '') => { results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + String(detail).slice(0, 300) : ''}`); };
async function check(name, fn) { try { record(name, true, await fn() ?? ''); } catch (e) { record(name, false, `${e?.code ?? ''} ${e?.message || e} ${e?.details ?? ''} ${e?.hint ?? ''}`.trim()); } }
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, b, m) => assert(Number(a) === Number(b), `${m}: got ${a}, want ${b}`);
async function must(p, what) { const { data, error } = await p; if (error) throw new Error(`${what}: ${error.message}`); return data; }
// ORB-240: a denial must be a permission/RLS denial, not an infra error.
const DENIAL = /personal financial intelligence is owner-only|authentication required|permission denied for|row-level security/i;
const isDenial=(e)=>e && (e.code==='42501' || DENIAL.test(e.message||''));
async function mustDeny(p, what) { const { data, error } = await p;
  assert(error, `${what}: unexpectedly succeeded ${JSON.stringify(data)?.slice(0, 160)}`);
  assert(isDenial(error), `${what}: non-permission error rejected as evidence: ${error.code} ${error.message}`);
  return error.message; }
async function balance(c, id) { const rows = await must(c.from('account_balances').select('balance_paise').eq('account_id', id), 'balance');
  assert(rows.length === 1, `balance rows ${rows.length}`); return Number(rows[0].balance_paise); }
async function makeUser(label) {
  const client = createClient(URL, KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const email = `orbis-028c2c1-${run}-${label}@example.com`;
  const password = randomBytes(24).toString('base64url') + 'Aa1!';
  const { data, error } = await client.auth.signUp({ email, password });
  if (error) throw new Error(`signup ${label}: ${error.message}`);
  assert(data.user && data.session, `signup ${label}: no session (email confirmation on?)`);
  const login = await client.auth.signInWithPassword({ email, password });
  if (login.error) throw new Error(`login ${label}: ${login.error.message}`);
  assert(login.data.session?.access_token, `login ${label}: no JWT`);
  return { label, client, id: data.user.id };
}
// Computed TrueBalance over a genuine JWT snapshot; prints actual values.
async function computed(O, ws, label, exp) {
  const snap = await must(O.rpc('fi_truebalance_snapshot', { p_workspace_id: ws, p_as_of: AS_OF, p_horizon_end: HORIZON }), 'snapshot');
  assert(snap.snapshotMode === 'trusted_workspace' && !('safeToSpendPaise' in snap), 'snapshot contract: no client Safe-to-Spend');
  eq(snap.reconciliation?.mismatches?.length ?? -1, 0, 'reconciliation mismatches');
  const { result } = calculateFromSnapshot(snap, { remainingDays: REMAINING_DAYS });
  console.log(`COMPUTED ${label}: eligible=${result.eligibleLiquidityPaise} protected=${result.protectedObligationsPaise} ` +
    `independentReserves=${result.independentReservesPaise} uncoveredCommitments=${result.uncoveredCommitmentsPaise} ` +
    `safeToSpend=${result.safeToSpendPaise} dailyAllowance=${result.dailyAllowancePaise} remainingDays=${result.remainingDays}`);
  if (exp.safe !== undefined) eq(result.safeToSpendPaise, R(exp.safe), `${label} computed Safe-to-Spend`);
  if (exp.protected !== undefined) eq(result.protectedObligationsPaise, R(exp.protected), `${label} computed protected`);
  if (exp.eligible !== undefined) eq(result.eligibleLiquidityPaise, R(exp.eligible), `${label} computed eligible`);
  eq(result.dailyAllowancePaise, Math.floor(Math.max(result.safeToSpendPaise, 0) / REMAINING_DAYS), `${label} daily allowance`);
  return { snap, result };
}

const U = {}; let ws, biz, cash, contact, borrow;
const fixtureWs = {}; // ORB-243: workspace holding owner-visible sample per FI table
const TABLES = ['personal_contacts','financial_obligations','obligation_statements','obligation_instalments',
  'settlement_events','reserve_allocations','financial_commitments','coverage_allocations',
  'fi_legacy_payment_sync','payment_promises'];

async function main() {
  for (const label of ['owner','member','viewer','admin','manager','cashier','outsider'])
    await check(`genuine JWT signup+login ${label}`, async () => { U[label] = await makeUser(label); return 'JWT session'; });
  const O = U.owner.client;
  const newWs = async (type, name, key) => must(O.rpc('create_workspace',
    { p_type: type, p_name: `${name} ${run}`, p_idempotency_key: `${key}-${run}` }), name);
  const newCash = async (w, rupees, key) => must(O.rpc('create_account_with_opening',
    { p_workspace_id: w, p_name: 'Cash', p_account_type: 'cash', p_kind: 'asset',
      p_opening_balance_paise: R(rupees), p_opened_on: '2026-01-01', p_idempotency_key: `${key}-${run}` }), 'cash');

  await check('setup personal+business workspaces, roles, opening cash 15000', async () => {
    ws = await newWs('personal', 'FI Personal', 'fi-ws');
    biz = await newWs('business', 'FI Biz', 'fi-biz');
    await must(O.rpc('set_workspace_member', { p_workspace_id: ws, p_user_id: U.member.id, p_role: 'member' }), 'member');
    await must(O.rpc('set_workspace_member', { p_workspace_id: ws, p_user_id: U.viewer.id, p_role: 'viewer' }), 'viewer');
    for (const role of ['admin','manager','cashier'])
      await must(O.rpc('set_workspace_member', { p_workspace_id: biz, p_user_id: U[role].id, p_role: role }), role);
    cash = await newCash(ws, 15000, 'fi-cash');
    eq(await balance(O, cash), R(15000), 'opening cash');
    await computed(O, ws, 'opening', { safe: 15000, protected: 0, eligible: 15000 });
    return 'roles assigned; opening computed safe=15000';
  });

  await check('ORB-236 borrowing 30000: cash 45000 protected 30000 computed safe 15000', async () => {
    contact = await must(O.rpc('fi_create_contact', { p_workspace_id: ws, p_name: 'Fictional Asha' }), 'contact');
    borrow = await must(O.rpc('fi_create_obligation', { p_workspace_id: ws, p_direction: 'payable',
      p_principal_paise: R(30000), p_contact_id: contact, p_cash_account_id: cash, p_with_cash: true,
      p_occurred_on: '2026-01-02', p_idempotency_key: `fi-borrow-${run}` }), 'borrow');
    eq(await balance(O, cash), R(45000), 'cash after borrowing');
    await computed(O, ws, 'after-borrowing', { safe: 15000, protected: 30000, eligible: 45000 });
    return 'borrowing is liability, not income; computed safe unchanged';
  });

  await check('ORB-236 repay 10000 computed safe 15000; reversal computed safe 15000', async () => {
    const s = await must(O.rpc('fi_record_settlement', { p_workspace_id: ws, p_obligation_id: borrow,
      p_cash_account_id: cash, p_principal_paise: R(10000), p_interest_paise: 0, p_fee_paise: 0,
      p_occurred_on: '2026-01-10', p_idempotency_key: `fi-repay-${run}` }), 'repay');
    eq(await balance(O, cash), R(35000), 'cash after repay');
    await computed(O, ws, 'after-repay-10000', { safe: 15000, protected: 20000, eligible: 35000 });
    await must(O.rpc('fi_reverse_settlement', { p_workspace_id: ws, p_settlement_id: s,
      p_occurred_on: '2026-01-11', p_idempotency_key: `fi-rev-${run}` }), 'reverse');
    eq(await balance(O, cash), R(45000), 'cash restored');
    await computed(O, ws, 'after-reversal', { safe: 15000, protected: 30000, eligible: 45000 });
    return 'reversal exact';
  });

  await check('complete settlement 30000: cash 15000 protected 0 computed safe 15000', async () => {
    await must(O.rpc('fi_record_settlement', { p_workspace_id: ws, p_obligation_id: borrow,
      p_cash_account_id: cash, p_principal_paise: R(30000), p_interest_paise: 0, p_fee_paise: 0,
      p_occurred_on: '2026-01-12', p_idempotency_key: `fi-settle-${run}` }), 'settle');
    eq(await balance(O, cash), R(15000), 'cash after settlement');
    await computed(O, ws, 'after-complete-settlement', { safe: 15000, protected: 0, eligible: 15000 });
    const rows = await must(O.rpc('fi_reconcile_obligations', { p_workspace_id: ws }), 'reconcile');
    eq(rows.length, 0, 'reconciliation mismatches'); return 'settled + reconciled';
  });

  // Independent fictional fixture for the statement scenario (ORB-236).
  await check('ORB-236 statement fixture: pay 4000/6000, reverse 6000/4000, computed safe 35000 each', async () => {
    const w = fixtureWs.statement = await newWs('personal', 'FI Statement', 'fi-ws-stmt');
    const c = await newCash(w, 45000, 'fi-cash-stmt');
    const card = await must(O.rpc('fi_create_obligation', { p_workspace_id: w, p_direction: 'payable',
      p_principal_paise: R(20000), p_contact_id: null, p_cash_account_id: null, p_with_cash: false,
      p_occurred_on: '2026-01-03', p_idempotency_key: `fi-card-${run}`, p_classification: 'credit_card_statement' }), 'card');
    await must(O.rpc('fi_record_statement', { p_workspace_id: w, p_obligation_id: card, p_billed_paise: R(10000),
      p_statement_on: '2026-01-15', p_due_on: '2026-02-01', p_idempotency_key: `fi-stmt-${run}` }), 'statement');
    const state = async (label, expCash, expStmt) => {
      eq(await balance(O, c), R(expCash), `${label} cash`);
      const ob = await must(O.from('financial_obligations')
        .select('outstanding_principal_paise,statement_due_paise').eq('id', card).single(), 'obligation');
      eq(ob.statement_due_paise, R(expStmt), `${label} statement remaining`);
      const unbilled = Number(ob.outstanding_principal_paise) - Number(ob.statement_due_paise);
      console.log(`COMPUTED ${label}: cash=${expCash} outstanding=${Number(ob.outstanding_principal_paise)/100} statementRemaining=${expStmt} unbilled=${unbilled/100}`);
      await computed(O, w, label, { safe: 35000, protected: expStmt, eligible: expCash });
    };
    await state('stmt-initial', 45000, 10000);
    const pay = async (amt, key, on) => must(O.rpc('fi_record_settlement', { p_workspace_id: w, p_obligation_id: card,
      p_cash_account_id: c, p_principal_paise: R(amt), p_interest_paise: 0, p_fee_paise: 0,
      p_occurred_on: on, p_idempotency_key: `fi-cardpay-${key}-${run}` }), `pay ${amt}`);
    const s4 = await pay(4000, 'a', '2026-01-25'); await state('stmt-pay-4000', 41000, 6000);
    const s6 = await pay(6000, 'b', '2026-01-26'); await state('stmt-pay-6000', 35000, 0);
    await must(O.rpc('fi_reverse_settlement', { p_workspace_id: w, p_settlement_id: s6,
      p_occurred_on: '2026-01-27', p_idempotency_key: `fi-cardrev-b-${run}` }), 'reverse 6000');
    await state('stmt-reverse-6000', 41000, 6000);
    await must(O.rpc('fi_reverse_settlement', { p_workspace_id: w, p_settlement_id: s4,
      p_occurred_on: '2026-01-28', p_idempotency_key: `fi-cardrev-a-${run}` }), 'reverse 4000');
    await state('stmt-reverse-4000', 45000, 10000);
    const rows = await must(O.from('obligation_statements').select('billed_paise,paid_paise,status').eq('obligation_id', card), 'history');
    assert(rows.length >= 1, 'statement history preserved'); return JSON.stringify(rows);
  });

  await check('ORB-239 lending 8000 collect 8200: principal not income/expense, no netting', async () => {
    const w = fixtureWs.lending = await newWs('personal', 'FI Lending', 'fi-ws-lend');
    const c = await newCash(w, 50000, 'fi-cash-lend');
    const ct = await must(O.rpc('fi_create_contact', { p_workspace_id: w, p_name: 'Fictional Bala' }), 'contact');
    const lend = await must(O.rpc('fi_create_obligation', { p_workspace_id: w, p_direction: 'receivable',
      p_principal_paise: R(8000), p_contact_id: ct, p_cash_account_id: c, p_with_cash: true,
      p_occurred_on: '2026-01-12', p_idempotency_key: `fi-lend-${run}`, p_classification: 'personal_lending' }), 'lend');
    eq(await balance(O, c), R(42000), 'cash after lending');
    await computed(O, w, 'after-lending', { safe: 42000, protected: 0, eligible: 42000 }); // receivable excluded
    await must(O.rpc('fi_record_settlement', { p_workspace_id: w, p_obligation_id: lend,
      p_cash_account_id: c, p_principal_paise: R(8000), p_interest_paise: R(200), p_fee_paise: 0,
      p_occurred_on: '2026-01-15', p_idempotency_key: `fi-collect-${run}` }), 'collect');
    eq(await balance(O, c), R(50200), 'cash after 8200 collection');
    const summary = await must(O.rpc('fi_contact_summary', { p_workspace_id: w, p_contact_id: ct }), 'summary');
    eq(summary.receivable_outstanding_paise, 0, 'receivable settled');
    eq(summary.payable_outstanding_paise, 0, 'no payable created/netted');
    // ORB-243 reporting: exactly one interest-bearing collection tx (200);
    // principal round-trip carries no income-type transaction.
    const txs = await must(O.from('transactions').select('type,principal_paise,interest_paise').eq('workspace_id', w), 'lending txs');
    eq(txs.filter((t) => Number(t.interest_paise) > 0).reduce((a, t) => a + Number(t.interest_paise), 0), R(200), 'interest income reported once');
    eq(txs.filter((t) => t.type === 'income').length, 0, 'principal not recorded as income');
    return 'cash +200 net; 8000 principal round-trip, 200 interest only';
  });

  await check('ORB-239 emergency reserve + commitment coverage, over-coverage rejected, no double deduction', async () => {
    const w = fixtureWs.reserve = await newWs('personal', 'FI Reserve', 'fi-ws-res');
    const c = await newCash(w, 45000, 'fi-cash-res');
    const reserve = await must(O.rpc('fi_create_reserve', { p_workspace_id: w, p_amount_paise: R(5000),
      p_purpose: 'emergency', p_obligation_id: null, p_restricted_account_id: null,
      p_restricted_overlap_paise: 0, p_idempotency_key: `fi-res-${run}` }), 'reserve');
    await computed(O, w, 'emergency-reserve', { safe: 40000, eligible: 45000 });
    const commit = await must(O.rpc('fi_record_commitment', { p_workspace_id: w, p_occurrence_key: `rent-${run}`,
      p_label: 'Rent', p_amount_paise: R(5000), p_due_on: '2026-02-05', p_obligation_id: null }), 'commitment');
    await must(O.rpc('fi_allocate_coverage', { p_workspace_id: w, p_commitment_id: commit,
      p_source_obligation_id: null, p_source_reserve_id: reserve, p_amount_paise: R(5000) }), 'coverage');
    // Covered commitment must not deduct a second time beyond the reserve.
    await computed(O, w, 'covered-commitment', { safe: 40000, eligible: 45000 });
    // Capacity errors are financial, not permission denials: one call, any rejection.
    const over = await O.rpc('fi_allocate_coverage', { p_workspace_id: w, p_commitment_id: commit,
      p_source_obligation_id: null, p_source_reserve_id: reserve, p_amount_paise: R(1) });
    assert(over.error, 'over-coverage unexpectedly succeeded');
    const msg = over.error.message;
    eq(await balance(O, c), R(45000), 'cash unchanged by reserve/coverage');
    return `over-coverage rejected: ${msg}`;
  });

  await check('ORB-239 legacy debt link + legacy payment sync + legacy reversal', async () => {
    const w = fixtureWs.legacy = await newWs('personal', 'FI Legacy', 'fi-ws-leg');
    const c = await newCash(w, 45000, 'fi-cash-leg');
    const debtId = await must(O.rpc('create_debt_with_liability', { p_workspace_id: w, p_name: 'Fictional Loan',
      p_lender: 'Fictional Bank', p_principal_paise: R(20000), p_outstanding_paise: R(20000),
      p_interest_rate_bps: 1200, p_emi_paise: R(8700), p_due_day: 5,
      p_idempotency_key: `fi-debt-${run}`, p_proceeds_account_id: null, p_proceeds_paise: 0 }), 'legacy debt');
    const ob = await must(O.rpc('fi_create_obligation', { p_workspace_id: w, p_direction: 'payable',
      p_principal_paise: R(20000), p_contact_id: null, p_cash_account_id: null, p_with_cash: false,
      p_occurred_on: '2026-01-02', p_idempotency_key: `fi-leg-ob-${run}`,
      p_classification: 'emi', p_existing_debt_id: debtId }), 'link obligation');
    const tx = await must(O.rpc('record_debt_payment', { p_workspace_id: w, p_debt_id: debtId,
      p_from_account_id: c, p_total_paise: R(8700), p_interest_paise: R(700), p_category_id: null,
      p_occurred_on: '2026-02-05', p_idempotency_key: `fi-emi-${run}` }), 'legacy EMI payment');
    eq(await balance(O, c), R(36300), 'cash after legacy EMI');
    const debt = await must(O.from('debts').select('outstanding_paise').eq('id', debtId).single(), 'debt');
    eq(debt.outstanding_paise, R(12000), 'legacy outstanding synced');
    const rows = await must(O.rpc('fi_reconcile_obligations', { p_workspace_id: w }), 'reconcile');
    eq(rows.length, 0, 'reconciliation mismatches after legacy payment');
    await must(O.rpc('reverse_transaction', { p_transaction_id: tx, p_reason: '028C.2C.1 test',
      p_idempotency_key: `fi-emi-rev-${run}`, p_occurred_on: '2026-02-06' }), 'legacy reversal');
    eq(await balance(O, c), R(45000), 'cash restored by legacy reversal');
    const debt2 = await must(O.from('debts').select('outstanding_paise').eq('id', debtId).single(), 'debt restored');
    eq(debt2.outstanding_paise, R(20000), 'outstanding restored, no duplicate liability');
    await must(O.rpc('fi_create_instalment_schedule', { p_workspace_id: w, p_obligation_id: ob,
      p_instalments: [{ sequence_no: 1, due_on: '2026-03-05', principal_paise: R(20000), interest_paise: 0, fee_paise: 0 }],
      p_complete_through: '2026-03-05' }), 'instalment schedule fixture');
    assert(ob, 'obligation linked'); return 'legacy sync + reversal exact';
  });

  await check('ORB-239 missing schedule information is unavailable, never optimistic', async () => {
    const w = await newWs('personal', 'FI Missing', 'fi-ws-miss');
    await newCash(w, 45000, 'fi-cash-miss');
    const ob = await must(O.rpc('fi_create_obligation', { p_workspace_id: w, p_direction: 'payable',
      p_principal_paise: R(30000), p_contact_id: null, p_cash_account_id: null, p_with_cash: false,
      p_occurred_on: '2026-01-02', p_idempotency_key: `fi-miss-ob-${run}`, p_classification: 'emi' }), 'emi obligation');
    await must(O.rpc('fi_set_protection', { p_workspace_id: w, p_obligation_id: ob,
      p_protection_mode: 'schedule', p_protected_paise: null, p_statement_due_paise: null,
      p_statement_due_on: null }), 'schedule protection without schedule');
    const snap = await must(O.rpc('fi_truebalance_snapshot', { p_workspace_id: w, p_as_of: AS_OF, p_horizon_end: HORIZON }), 'snapshot');
    const out = tryCalculateFromSnapshot(snap, { remainingDays: REMAINING_DAYS });
    assert(out.status === 'unavailable', `expected unavailable, got ${JSON.stringify(out).slice(0, 200)}`);
    return `unavailable: ${out.code}`;
  });

  await check('ORB-239 archived workspace rejects FI writes', async () => {
    const w = await newWs('personal', 'FI Archive', 'fi-ws-arch');
    await must(O.from('workspaces').update({ archived_at: new Date().toISOString() }).eq('id', w).select('id').single(), 'archive');
    const { error } = await O.rpc('fi_create_contact', { p_workspace_id: w, p_name: 'Nope' });
    assert(error, 'archived FI write unexpectedly succeeded');
    return `archived write rejected: ${error.message}`;
  });

  let sampleWs;
  await check('ORB-240 owner-only: records exist, 6 roles denied 10 tables + RPCs, no side effects', async () => {
    // ORB-243: owner-visible sample record in ALL ten FI tables, each in
    // its fixture workspace, before any empty-result denial assertion.
    await must(O.rpc('fi_record_promise', { p_workspace_id: ws, p_obligation_id: borrow,
      p_amount_paise: R(1000), p_promised_on: '2026-02-01', p_note: 'fictional' }), 'promise fixture');
    sampleWs = { personal_contacts: ws, financial_obligations: ws, settlement_events: ws,
      payment_promises: ws, obligation_statements: fixtureWs.statement,
      reserve_allocations: fixtureWs.reserve, financial_commitments: fixtureWs.reserve,
      coverage_allocations: fixtureWs.reserve, obligation_instalments: fixtureWs.legacy,
      fi_legacy_payment_sync: fixtureWs.legacy };
    for (const t of TABLES) {
      assert(sampleWs[t], `no fixture workspace mapped for ${t}`);
      const rows = await must(O.from(t).select('id').eq('workspace_id', sampleWs[t]).limit(1), `owner sees ${t}`);
      assert(rows.length === 1, `owner fixture missing in ${t}`);
    }
    // Role fixtures in every tested workspace: member/viewer personal; business roles via biz membership already, add to fixture personal too as member-equivalents? Keep business roles only in biz and test them as outsiders to personal fixtures, labelled in matrix.
    for (const w of new Set(Object.values(sampleWs))) {
      await must(O.rpc('set_workspace_member', { p_workspace_id: w, p_user_id: U.member.id, p_role: 'member' }), 'fixture member');
      await must(O.rpc('set_workspace_member', { p_workspace_id: w, p_user_id: U.viewer.id, p_role: 'viewer' }), 'fixture viewer');
    }
    const countsBefore={}; for(const t of TABLES) countsBefore[t]=(await must(O.from(t).select('id').eq('workspace_id',sampleWs[t]),'count '+t)).length;
    const before = await balance(O, cash);
    for (const label of ['member','viewer','admin','manager','cashier','outsider']) {
      const c = U[label].client;
      // Structurally valid requests; owner equivalents above succeeded.
      for (const t of TABLES) {
        const { data, error } = await c.from(t).select('id').eq('workspace_id', sampleWs[t]).limit(1);
        assert(error || (data ?? []).length === 0, `${label} saw ${t}`);
        if (error) assert(isDenial(error), `${label} ${t} infra error rejected: ${error.code} ${error.message}`);
      }
      await mustDeny(c.rpc('fi_create_contact', { p_workspace_id: ws, p_name: 'Hack' }), `${label} fi_create_contact`);
      await mustDeny(c.rpc('fi_truebalance_snapshot', { p_workspace_id: ws, p_as_of: AS_OF, p_horizon_end: HORIZON }), `${label} snapshot`);
      await mustDeny(c.rpc('fi_record_settlement', { p_workspace_id: ws, p_obligation_id: borrow,
        p_cash_account_id: cash, p_principal_paise: R(1), p_interest_paise: 0, p_fee_paise: 0,
        p_occurred_on: '2026-01-20', p_idempotency_key: `hack-${label}-${run}` }), `${label} settlement`);
    }
    eq(await balance(O, cash), before, 'unauthorized attempts changed cash');
    for(const t of TABLES) eq((await must(O.from(t).select('id').eq('workspace_id',sampleWs[t]),'count after '+t)).length, countsBefore[t], `unauthorized attempts changed ${t}`);
    return '6 roles x 10 tables + 3 RPCs denied; cash unchanged';
  });

  // FI-G: no privileged/service-role client is used or required. The
  // publishable key alone (anon, no JWT) must not read FI tables or execute
  // the owner-only snapshot RPC; owner direct writes are also denied.
  await check('FI-G ORB-240 direct writes denied for owner; anonymous (publishable key, no service-role) denied', async () => {
    assert(!process.env.SUPABASE_SERVICE_ROLE_KEY && !process.env.SERVICE_ROLE_KEY,
      'service-role key must not be present in verification environment');
    const { error } = await O.from('personal_contacts')
      .insert({ workspace_id: ws, display_name: 'Hack', created_by: U.owner.id }).select('id');
    assert(error && isDenial(error), `owner direct insert not strict denial: ${error?.code} ${error?.message}`);
    const anon = createClient(URL, KEY, { auth: { persistSession: false } });
    // ORB-250: anonymous across ALL ten FI tables, same fixture workspace
    // as owner-positive; strict denial or zero rows only.
    for (const t of TABLES) {
      const r = await anon.from(t).select('id').eq('workspace_id', sampleWs[t]);
      assert((r.error && isDenial(r.error)) || (!r.error && (r.data ?? []).length === 0), `anon ${t} non-denial: ${r.error?.code} ${r.error?.message}`);
    }
    await mustDeny(anon.rpc('fi_truebalance_snapshot', { p_workspace_id: ws, p_as_of: AS_OF, p_horizon_end: HORIZON }), 'anon snapshot');
    return `direct write: ${error.message}`;
  });

  await check('ORB-240 removed member loses previously permitted read with existing JWT', async () => {
    // Member could read the workspace before removal (permitted read).
    const pre = await must(U.member.client.from('workspaces').select('id').eq('id', ws), 'member pre-read');
    eq(pre.length, 1, 'member permitted workspace read before removal');
    const countsBefore={}; for(const t of TABLES) countsBefore[t]=(await must(O.from(t).select('id').eq('workspace_id',sampleWs[t]),'rm count '+t)).length;
    const cashBefore = await balance(O, cash);
    // ORB-250: remove from EVERY applicable fixture workspace.
    for (const w of new Set(Object.values(sampleWs)))
      await must(O.rpc('remove_workspace_member', { p_workspace_id: w, p_user_id: U.member.id }), 'remove member '+w);
    const post = await U.member.client.from('workspaces').select('id').eq('id', ws);
    assert((post.error && isDenial(post.error)) || (!post.error && (post.data ?? []).length === 0), 'removed member workspace read not strict denial/zero');
    // ORB-250: removed member (existing JWT) across ALL ten FI tables.
    for (const t of TABLES) {
      const { data, error } = await U.member.client.from(t).select('id').eq('workspace_id', sampleWs[t]);
      assert((error && isDenial(error)) || (!error && (data ?? []).length === 0), `removed member ${t} not strict denial/zero: ${error?.code} ${error?.message}`);
    }
    eq(await balance(O, cash), cashBefore, 'removed/anon attempts changed cash');
    for(const t of TABLES) eq((await must(O.from(t).select('id').eq('workspace_id',sampleWs[t]),'rm count after '+t)).length, countsBefore[t], `removed/anon changed ${t}`);
    await mustDeny(U.member.client.rpc('fi_truebalance_snapshot', { p_workspace_id: ws, p_as_of: AS_OF, p_horizon_end: HORIZON }), 'removed snapshot');
    return 'revocation effective with existing JWT';
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n028D.1A FI JWT acceptance: ${results.length - failed.length}/${results.length} passed, ${failed.length} failed, 0 skipped, 0 blocked`);
  console.log('RESULT_JSON ' + JSON.stringify({ run, total: results.length, passed: results.length - failed.length, failed: failed.map((f) => f.name) }));
  process.exit(failed.length ? 1 : 0);
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });
