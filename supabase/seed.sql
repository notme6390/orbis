-- ORBIS seed — FICTIONAL DEMO DATA ONLY. Never run against production with real users.
--
-- Prerequisite: demo auth users must already exist (created via Supabase Auth
-- dashboard/API — this file does not create auth users or passwords):
--   demo-owner@orbis.example    (owns personal + business workspaces)
--   demo-cashier@orbis.example  (cashier in the business workspace only)
-- If either user is missing, this script raises a NOTICE and does nothing.
-- It is safe to re-run: fixed UUIDs + ON CONFLICT DO NOTHING.
-- Note: the handle_new_user trigger already gave each demo user a personal
-- workspace; the seeded workspaces below are additional, clearly-named demo ones.
-- Run as the postgres/service role (SQL editor / supabase db reset), not as a client.

do $$
declare
  v_owner uuid; v_cashier uuid;
  v_personal uuid := '00000000-0000-4000-8000-000000000101';
  v_business uuid := '00000000-0000-4000-8000-000000000102';
  v_cash uuid := '00000000-0000-4000-8000-000000000201';
  v_bank uuid := '00000000-0000-4000-8000-000000000202';
  v_till uuid := '00000000-0000-4000-8000-000000000203';
begin
  select id into v_owner from auth.users where email = 'demo-owner@orbis.example';
  select id into v_cashier from auth.users where email = 'demo-cashier@orbis.example';
  if v_owner is null or v_cashier is null then
    raise notice 'ORBIS seed skipped: create demo-owner@orbis.example and demo-cashier@orbis.example in Supabase Auth first.';
    return;
  end if;

  insert into public.workspaces (id, type, name, created_by) values
    (v_personal, 'personal', 'Demo Personal (fictional)', v_owner),
    (v_business, 'business', 'Demo Café (fictional)', v_owner)
  on conflict (id) do nothing;

  insert into public.workspace_memberships (workspace_id, user_id, role) values
    (v_personal, v_owner, 'owner'),
    (v_business, v_owner, 'owner'),
    (v_business, v_cashier, 'cashier')
  on conflict do nothing;

  insert into public.business_profiles (workspace_id, display_name, receipt_footer)
  values (v_business, 'Demo Café (fictional)', 'Thank you — demo receipt')
  on conflict (workspace_id) do nothing;

  insert into public.financial_accounts (id, workspace_id, name, account_type, kind) values
    (v_cash, v_personal, 'Demo Cash', 'cash', 'asset'),
    (v_bank, v_personal, 'Demo Bank', 'bank', 'asset'),
    (v_till, v_business, 'Demo Till', 'cash', 'asset')
  on conflict (id) do nothing;

  insert into public.categories (workspace_id, name, kind, is_system) values
    (v_personal, 'Salary', 'income', true),
    (v_personal, 'Food', 'expense', true),
    (v_personal, 'Transport', 'expense', true),
    (v_business, 'Rent', 'expense', true),
    (v_business, 'Utilities', 'expense', true)
  on conflict do nothing;

  insert into public.pos_categories (id, workspace_id, name, sort_order) values
    ('00000000-0000-4000-8000-000000000301', v_business, 'Drinks', 1),
    ('00000000-0000-4000-8000-000000000302', v_business, 'Food', 2)
  on conflict (id) do nothing;

  -- Fictional menu; prices in paise (₹120.00 / ₹110.00), illustrative 5% tax.
  insert into public.pos_products (id, workspace_id, category_id, name, price_paise, tax_rate_basis_points, stock_quantity) values
    ('00000000-0000-4000-8000-000000000401', v_business, '00000000-0000-4000-8000-000000000301', 'Demo Coffee', 12000, 500, null),
    ('00000000-0000-4000-8000-000000000402', v_business, '00000000-0000-4000-8000-000000000302', 'Demo Cake', 11000, 500, 20)
  on conflict (id) do nothing;

  raise notice 'ORBIS fictional demo seed applied.';
end $$;
