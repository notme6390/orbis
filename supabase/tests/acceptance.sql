-- ORBIS acceptance checks (Money / POS / One fixtures + idempotency + isolation).
--
-- STATUS: NOT YET RUN. No Postgres/Supabase/Docker/psql is available in the
-- authoring environment, so nothing here has passed yet. Run against a real
-- local Supabase (`supabase start` + `supabase db reset`, then psql) or a
-- throwaway Supabase project — never production.
--
-- Setup before running:
--   1. Apply all migrations in supabase/migrations/ in filename order.
--   2. Create three Auth users (dashboard/API): owner, cashier, outsider.
--      The signup trigger gives each a personal workspace.
--   3. Replace the three placeholder UUIDs below with their auth.users ids.
--   4. Run this file as postgres (SQL editor / psql). It impersonates users by
--      setting request.jwt.claim.sub + role authenticated, which is how
--      Supabase's auth.uid() resolves; every assertion raises on failure.
-- The script creates fresh workspaces per run, so it is re-runnable.

begin;

create temp table _test_users (label text primary key, user_id uuid);
insert into _test_users values
  ('owner',   '00000000-0000-0000-0000-000000000001'),  -- REPLACE with owner auth id
  ('cashier', '00000000-0000-0000-0000-000000000002'),  -- REPLACE with cashier auth id
  ('outsider','00000000-0000-0000-0000-000000000003');  -- REPLACE with outsider auth id

do $$
begin
  if exists (select 1 from _test_users u
             where not exists (select 1 from auth.users a where a.id = u.user_id)) then
    raise exception 'Replace placeholder UUIDs in acceptance.sql with real auth user ids first';
  end if;
end $$;

grant select on _test_users to authenticated;

-- Helper: impersonate a test user for subsequent statements in this transaction.
create or replace function pg_temp.act_as(p_label text) returns void
language plpgsql as $$
declare v_id uuid;
begin
  select user_id into v_id from _test_users where label = p_label;
  perform set_config('request.jwt.claim.sub', v_id::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end $$;

-- ============================================================ Money fixture
-- Opening ₹10,000; income ₹30,000; expense ₹8,000 (budget ₹10,000 → 80%);
-- transfer ₹5,000 A→B. Expect A ₹27,000, B ₹5,000, combined ₹32,000.
do $$
declare
  v_ws uuid; v_a uuid; v_b uuid; v_food uuid; v_salary uuid;
  v_bal_a bigint; v_bal_b bigint; v_spent bigint; v_tx uuid; v_tx2 uuid;
begin
  perform pg_temp.act_as('owner');
  set local role authenticated;
  v_ws := public.create_workspace('personal', 'Acceptance Money');
  v_a := public.create_account_with_opening(v_ws, 'A', 'bank', 'asset', 1000000, '2026-12-01', 'acc-a');
  v_b := public.create_account_with_opening(v_ws, 'B', 'cash', 'asset', 0, '2026-12-01', 'acc-b');
  insert into public.categories (workspace_id, name, kind) values (v_ws, 'Salary', 'income')
    returning id into v_salary;
  insert into public.categories (workspace_id, name, kind) values (v_ws, 'Food', 'expense')
    returning id into v_food;
  insert into public.budgets (workspace_id, category_id, month, limit_paise)
  values (v_ws, v_food, '2026-12-01', 1000000);

  v_tx := public.post_transaction(v_ws, 'income', v_a, v_salary, 3000000, '2026-12-02', 'Salary', 'inc-1');
  -- Idempotency: same key + payload returns original, posts once.
  v_tx2 := public.post_transaction(v_ws, 'income', v_a, v_salary, 3000000, '2026-12-02', 'Salary', 'inc-1');
  if v_tx <> v_tx2 then raise exception 'FAIL idempotency: duplicate income posted'; end if;
  -- Same key, different payload must error.
  begin
    perform public.post_transaction(v_ws, 'income', v_a, v_salary, 999, '2026-12-02', 'Salary', 'inc-1');
    raise exception 'FAIL idempotency: payload mismatch accepted';
  exception when others then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;

  perform public.post_transaction(v_ws, 'expense', v_a, v_food, 800000, '2026-12-03', 'Groceries', 'exp-1');
  perform public.post_transfer(v_ws, v_a, v_b, 500000, '2026-12-04', 'To cash', 'tr-1');

  select balance_paise into v_bal_a from public.account_balances where account_id = v_a;
  select balance_paise into v_bal_b from public.account_balances where account_id = v_b;
  if v_bal_a <> 2700000 then raise exception 'FAIL money A balance % <> 2700000', v_bal_a; end if;
  if v_bal_b <> 500000 then raise exception 'FAIL money B balance % <> 500000', v_bal_b; end if;
  if v_bal_a + v_bal_b <> 3200000 then raise exception 'FAIL money combined <> 3200000'; end if;

  select coalesce(-sum(e.amount_paise), 0) into v_spent
  from public.transactions t join public.entries e on e.transaction_id = t.id
  where t.workspace_id = v_ws and t.category_id = v_food and t.type = 'expense'
    and t.occurred_on >= '2026-12-01' and t.occurred_on < '2027-01-01' and t.status = 'posted';
  if v_spent <> 800000 then raise exception 'FAIL budget spend % (expect 800000 = 80%% of 1000000)', v_spent; end if;

  -- Stash ids for isolation checks.
  create temp table _money_ids as select v_ws as ws, v_a as a;
  raise notice 'PASS money fixture';
end $$;

-- ============================================================ POS fixture
-- 2×₹120 + 1×₹110 = ₹350; −₹20 discount; 5% tax-exclusive → tax ₹16.50, total ₹346.50.
do $$
declare
  v_ws uuid; v_till uuid; v_coffee uuid; v_cake uuid; v_result jsonb; v_result2 jsonb;
begin
  perform pg_temp.act_as('owner');
  set local role authenticated;
  v_ws := public.create_workspace('business', 'Acceptance Café');
  insert into public.business_profiles (workspace_id, display_name)
  values (v_ws, 'Acceptance Café (fictional)');
  v_till := public.create_account_with_opening(v_ws, 'Till', 'cash', 'asset', 0, current_date, 'till-1');
  insert into public.pos_products (workspace_id, name, price_paise, tax_rate_basis_points)
  values (v_ws, 'Coffee', 12000, 500) returning id into v_coffee;
  insert into public.pos_products (workspace_id, name, price_paise, tax_rate_basis_points)
  values (v_ws, 'Cake', 11000, 500) returning id into v_cake;

  v_result := public.pos_checkout(v_ws,
    jsonb_build_array(
      jsonb_build_object('product_id', v_coffee, 'quantity', 2),
      jsonb_build_object('product_id', v_cake, 'quantity', 1)),
    2000, 'takeaway', 'cash', 50000, v_till, 'checkout-1');
  if (v_result ->> 'total_paise')::bigint <> 34650 then
    raise exception 'FAIL pos total % <> 34650', v_result ->> 'total_paise';
  end if;
  if (v_result ->> 'change_paise')::bigint <> 15350 then
    raise exception 'FAIL pos change % <> 15350', v_result ->> 'change_paise';
  end if;
  -- Idempotent replay returns the same invoice, posts nothing new.
  v_result2 := public.pos_checkout(v_ws,
    jsonb_build_array(
      jsonb_build_object('product_id', v_coffee, 'quantity', 2),
      jsonb_build_object('product_id', v_cake, 'quantity', 1)),
    2000, 'takeaway', 'cash', 50000, v_till, 'checkout-1');
  if v_result2 ->> 'invoice_number' <> v_result ->> 'invoice_number' then
    raise exception 'FAIL pos idempotency: second invoice issued';
  end if;
  if (select count(*) from public.pos_orders where workspace_id = v_ws) <> 1 then
    raise exception 'FAIL pos idempotency: duplicate order';
  end if;
  -- Sale posted to the business ledger (Orbis One contract).
  if (select balance_paise from public.account_balances where account_id = v_till) <> 34650 then
    raise exception 'FAIL pos ledger posting to till';
  end if;
  create temp table _pos_ids as select v_ws as ws;
  raise notice 'PASS pos fixture';
end $$;

-- ============================================================ One fixture
-- Business: +₹150,000 sales −₹100,000 expenses −₹30,000 draw = ₹20,000.
-- Personal: +₹30,000 draw −₹18,000 expenses = ₹12,000. Combined ₹32,000.
-- Consolidated external: receipts ₹150,000, outflows ₹118,000.
do $$
declare
  v_biz uuid; v_per uuid; v_biz_acct uuid; v_per_acct uuid;
  v_group uuid; v_group2 uuid; v_bal bigint; v_flows record;
begin
  perform pg_temp.act_as('owner');
  set local role authenticated;
  v_biz := public.create_workspace('business', 'Acceptance One Business');
  v_per := public.create_workspace('personal', 'Acceptance One Personal');
  v_biz_acct := public.create_account_with_opening(v_biz, 'Business Bank', 'bank', 'asset', 0, '2026-12-01', 'biz-acct');
  v_per_acct := public.create_account_with_opening(v_per, 'Personal Bank', 'bank', 'asset', 0, '2026-12-01', 'per-acct');

  perform public.post_transaction(v_biz, 'income', v_biz_acct, null, 15000000, '2026-12-05', 'Sales (fixture)', 'one-sales');
  perform public.post_transaction(v_biz, 'business_expense', v_biz_acct, null, 10000000, '2026-12-06', 'Expenses (fixture)', 'one-biz-exp');
  v_group := public.post_owner_transfer('draw', v_biz, v_biz_acct, v_per, v_per_acct,
                                        3000000, '2026-12-07', 'one-draw-1');
  v_group2 := public.post_owner_transfer('draw', v_biz, v_biz_acct, v_per, v_per_acct,
                                         3000000, '2026-12-07', 'one-draw-1');
  if v_group <> v_group2 then raise exception 'FAIL one idempotency: duplicate draw'; end if;
  perform public.post_transaction(v_per, 'expense', v_per_acct, null, 1800000, '2026-12-08', 'Personal expenses', 'one-per-exp');

  select balance_paise into v_bal from public.account_balances where account_id = v_biz_acct;
  if v_bal <> 2000000 then raise exception 'FAIL one business balance % <> 2000000', v_bal; end if;
  select balance_paise into v_bal from public.account_balances where account_id = v_per_acct;
  if v_bal <> 1200000 then raise exception 'FAIL one personal balance % <> 1200000', v_bal; end if;

  select * into v_flows from public.consolidated_external_flows(
    array[v_biz, v_per], '2026-12-01', '2027-01-01');
  if v_flows.external_receipts_paise <> 15000000 then
    raise exception 'FAIL one external receipts % <> 15000000', v_flows.external_receipts_paise;
  end if;
  if v_flows.external_outflows_paise <> 11800000 then
    raise exception 'FAIL one external outflows % <> 11800000', v_flows.external_outflows_paise;
  end if;
  create temp table _one_ids as select v_biz as biz, v_per as per;
  raise notice 'PASS one fixture';
end $$;

-- ============================================================ Isolation
-- Cashier (business member only) must see zero personal rows and zero
-- owner_transfer_groups; outsider must see nothing anywhere.
do $$
declare v_biz uuid; v_per uuid; v_money_ws uuid; n bigint;
begin
  select biz, per into v_biz, v_per from _one_ids;
  select ws into v_money_ws from _money_ids;

  -- Owner adds cashier to the One business workspace.
  perform pg_temp.act_as('owner');
  set local role authenticated;
  perform public.set_workspace_member(v_biz,
    (select user_id from _test_users where label = 'cashier'), 'cashier');

  perform pg_temp.act_as('cashier');
  select count(*) into n from public.transactions where workspace_id = v_per;
  if n <> 0 then raise exception 'FAIL isolation: cashier sees % personal transactions', n; end if;
  select count(*) into n from public.financial_accounts where workspace_id = v_per;
  if n <> 0 then raise exception 'FAIL isolation: cashier sees personal accounts'; end if;
  select count(*) into n from public.owner_transfer_groups;
  if n <> 0 then raise exception 'FAIL isolation: cashier sees owner transfer groups'; end if;
  select count(*) into n from public.pos_expenses where workspace_id = v_biz;
  if n <> 0 then raise exception 'FAIL isolation: cashier sees business expenses'; end if;
  -- Cashier attempting an owner transfer must be denied.
  begin
    perform public.post_owner_transfer('draw', v_biz,
      (select id from public.financial_accounts where workspace_id = v_biz limit 1),
      v_per, gen_random_uuid(), 100, current_date, 'cashier-draw');
    raise exception 'FAIL isolation: cashier posted owner transfer';
  exception when others then
    if sqlerrm like 'FAIL%' then raise; end if;
  end;

  perform pg_temp.act_as('outsider');
  select count(*) into n from public.transactions where workspace_id in (v_per, v_biz, v_money_ws);
  if n <> 0 then raise exception 'FAIL isolation: outsider sees transactions'; end if;
  select count(*) into n from public.workspaces where id in (v_per, v_biz, v_money_ws);
  if n <> 0 then raise exception 'FAIL isolation: outsider sees workspaces'; end if;
  raise notice 'PASS isolation checks';
end $$;

rollback; -- acceptance runs leave no data behind; change to commit to inspect
