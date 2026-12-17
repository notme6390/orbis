-- ORBIS PM audit fixes (ORB-001..007). NEW migration only; earlier migrations
-- are already uploaded and must never be edited in place.
-- STATUS: orbis-dev provisioned (ORB-004, free tier, ap-south-1) and
-- migrations 1-4 applied successfully (23 tables, RLS on all 23). First
-- attempt at this migration failed at the financial_accounts kind check
-- (42710: name already used by the original kind in ('asset','liability')
-- column check, which must be kept); fixed by renaming the new constraint
-- to financial_accounts_type_kind_check and adding drop-if-exists guards so
-- a re-run is safe whether or not earlier statements persisted. After
-- applying, run supabase/tests/acceptance.sql + the audit regression cases
-- in docs/PROJECT_STATUS.md, and only then consider production.
-- Money remains integer paise (bigint). All RPCs re-check role in-function.

-- ------------------------------------------------------------ schema alignment
-- Drop CHECK constraints by definition match (auto-generated names vary).
create or replace function pg_temp.drop_check_like(p_table text, p_like text)
returns void language plpgsql as $$
declare r record;
begin
  for r in select conname from pg_constraint
           where conrelid = ('public.' || p_table)::regclass and contype = 'c'
             and pg_get_constraintdef(oid) like p_like
  loop
    execute format('alter table public.%I drop constraint %I', p_table, r.conname);
  end loop;
end $$;

-- ORB-001: loan liability accounts + debt_payment / sale_refund ledger types.
select pg_temp.drop_check_like('financial_accounts', '%account_type%');
alter table public.financial_accounts
  drop constraint if exists financial_accounts_account_type_check;
alter table public.financial_accounts add constraint financial_accounts_account_type_check
  check (account_type in ('cash', 'bank', 'wallet', 'savings', 'credit_card', 'loan'));
select pg_temp.drop_check_like('financial_accounts', '%credit_card%kind%');
-- NOTE: financial_accounts_kind_check is the ORIGINAL kind in
-- ('asset','liability') column check from migration 1 and must be kept;
-- the type/kind consistency check therefore uses a distinct name.
alter table public.financial_accounts
  drop constraint if exists financial_accounts_type_kind_check;
alter table public.financial_accounts add constraint financial_accounts_type_kind_check
  check ((account_type in ('credit_card', 'loan')) = (kind = 'liability'));

select pg_temp.drop_check_like('transactions', '%owner_contribution_in%');
alter table public.transactions drop constraint if exists transactions_type_check;
alter table public.transactions add constraint transactions_type_check check (type in (
  'opening', 'income', 'expense', 'transfer', 'refund', 'reversal',
  'sale', 'business_expense', 'debt_payment', 'sale_refund',
  'owner_draw_out', 'owner_draw_in',
  'owner_contribution_out', 'owner_contribution_in'));
alter table public.transactions
  add column if not exists debt_id uuid,
  add column if not exists principal_paise bigint check (principal_paise is null or principal_paise >= 0),
  add column if not exists interest_paise bigint check (interest_paise is null or interest_paise >= 0);
-- Composite FKs: related/reversal targets must live in the same workspace.
alter table public.transactions drop constraint if exists transactions_related_transaction_id_fkey;
alter table public.transactions drop constraint if exists transactions_related_fk;
alter table public.transactions add constraint transactions_related_fk
  foreign key (related_transaction_id, workspace_id)
  references public.transactions (id, workspace_id);
alter table public.transactions drop constraint if exists transactions_reversal_of_id_fkey;
alter table public.transactions drop constraint if exists transactions_reversal_fk;
alter table public.transactions add constraint transactions_reversal_fk
  foreign key (reversal_of_id, workspace_id)
  references public.transactions (id, workspace_id);
alter table public.transactions drop constraint if exists transactions_refund_link_check;
alter table public.transactions add constraint transactions_refund_link_check
  check ((type = 'refund') = (related_transaction_id is not null)
         or type = 'sale_refund');

-- Debts: align columns with the app model and link the liability account.
alter table public.debts
  add column if not exists name text,
  add column if not exists lender text,
  add column if not exists interest_rate_bps int not null default 0
    check (interest_rate_bps between 0 and 100000),
  add column if not exists emi_paise bigint not null default 0 check (emi_paise >= 0),
  add column if not exists due_day int check (due_day is null or due_day between 1 and 31),
  add column if not exists archived_at timestamptz,
  add column if not exists account_id uuid;
update public.debts set name = coalesce(name, counterparty), lender = coalesce(lender, counterparty);
alter table public.debts alter column counterparty drop not null;
alter table public.debts alter column direction set default 'i_owe';
alter table public.debts drop constraint if exists debts_account_fk;
alter table public.debts add constraint debts_account_fk
  foreign key (account_id, workspace_id) references public.financial_accounts (id, workspace_id);
create unique index if not exists debts_account_uidx
  on public.debts (account_id) where account_id is not null;
alter table public.transactions drop constraint if exists transactions_debt_fk;
alter table public.transactions add constraint transactions_debt_fk
  foreign key (debt_id) references public.debts (id);
-- Debt rows are RPC-maintained only; direct client writes could desync the ledger.
drop policy if exists debts_insert_writer on public.debts;
drop policy if exists debts_update_writer on public.debts;
drop policy if exists debts_delete_writer on public.debts;

-- Personal schema/app alignment found in audit (goals/recurring).
alter table public.goals add column if not exists deadline date;
update public.goals set deadline = target_date where deadline is null;
alter table public.recurring_items
  add column if not exists last_paid_on date,
  add column if not exists archived_at timestamptz;
select pg_temp.drop_check_like('recurring_items', '%kind%income%expense%');
alter table public.recurring_items drop constraint if exists recurring_items_kind_check;
alter table public.recurring_items add constraint recurring_items_kind_check
  check (kind in ('income', 'expense', 'bill', 'subscription'));

-- POS refund support (ORB-007 + missing production refund).
select pg_temp.drop_check_like('pos_orders', '%status%completed%cancelled%');
alter table public.pos_orders drop constraint if exists pos_orders_status_check;
alter table public.pos_orders add constraint pos_orders_status_check
  check (status in ('completed', 'cancelled', 'refunded'));
alter table public.pos_orders
  add column if not exists refund_reason text,
  add column if not exists refund_business_date date,
  add column if not exists refunded_paise bigint not null default 0 check (refunded_paise >= 0),
  add column if not exists refund_ledger_transaction_id uuid references public.transactions (id);
alter table public.pos_expenses add column if not exists payload_hash text;

-- Generic idempotency registry: covers zero-opening accounts and any RPC
-- whose result is not itself a transaction row (ORB-005).
create table if not exists public.idempotency_keys (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  key text not null check (char_length(key) between 1 and 200),
  rpc text not null,
  payload_hash text not null,
  result_id uuid,
  created_at timestamptz not null default now(),
  primary key (workspace_id, key)
);
alter table public.idempotency_keys enable row level security;
-- No client policies: RPC-internal only.

-- ------------------------------------------------- immutable identity guards
create or replace function public.guard_immutable_columns()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_table_name = 'workspaces' then
    if new.type is distinct from old.type or new.created_by is distinct from old.created_by then
      raise exception 'workspace type/creator are immutable';
    end if;
  elsif tg_table_name = 'financial_accounts' then
    if new.workspace_id is distinct from old.workspace_id
       or new.account_type is distinct from old.account_type
       or new.kind is distinct from old.kind then
      raise exception 'account workspace/type/kind are immutable';
    end if;
  elsif tg_table_name = 'categories' then
    if new.workspace_id is distinct from old.workspace_id
       or new.kind is distinct from old.kind
       or new.is_system is distinct from old.is_system then
      raise exception 'category workspace/kind/is_system are immutable';
    end if;
  elsif tg_table_name = 'business_profiles' then
    if new.workspace_id is distinct from old.workspace_id then
      raise exception 'business profile workspace is immutable';
    end if;
  elsif tg_table_name in ('pos_products', 'pos_categories', 'budgets', 'goals', 'recurring_items') then
    if new.workspace_id is distinct from old.workspace_id then
      raise exception 'workspace_id is immutable';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;
revoke execute on function public.guard_immutable_columns() from public, anon, authenticated;
do $$
declare t text;
begin
  foreach t in array array['workspaces','financial_accounts','categories','business_profiles',
                           'pos_products','pos_categories','budgets','goals','recurring_items']
  loop
    execute format('drop trigger if exists %I on public.%I', t || '_guard_immutable', t);
    execute format('create trigger %I before update on public.%I
                    for each row execute function public.guard_immutable_columns()',
                   t || '_guard_immutable', t);
  end loop;
end $$;

-- ------------------------------------------- cashier ledger visibility (RLS)
-- Cashiers may read sale/sale_refund headers+entries for history/reprint, but
-- not owner draws, business expenses, or other ledger rows. Non-cashier
-- members keep full workspace read. Personal isolation is unchanged.
drop policy if exists transactions_select_member on public.transactions;
create policy transactions_select_member on public.transactions for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager','member','viewer'])
         or (public.has_workspace_role(workspace_id, array['cashier'])
             and type in ('sale', 'sale_refund')));
drop policy if exists entries_select_member on public.entries;
create policy entries_select_member on public.entries for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager','member','viewer'])
         or (public.has_workspace_role(workspace_id, array['cashier'])
             and exists (select 1 from public.transactions t
                         where t.id = entries.transaction_id
                           and t.type in ('sale', 'sale_refund'))));

-- Explicit table grants (RLS still restricts rows); anon gets nothing.
revoke all on all tables in schema public from anon, public;
grant select, insert, update, delete on
  public.profiles, public.workspaces, public.workspace_memberships,
  public.financial_accounts, public.categories, public.transactions,
  public.entries, public.audit_records, public.budgets, public.goals,
  public.goal_contributions, public.recurring_items, public.debts,
  public.business_profiles, public.pos_categories, public.pos_products,
  public.pos_orders, public.pos_order_items, public.pos_payments,
  public.pos_invoices, public.pos_expenses, public.owner_transfer_groups
  to authenticated;
grant select on public.account_balances to authenticated;
-- pos_invoice_sequences + idempotency_keys: intentionally no client grant.

-- Signup: long display_name must not abort auth signup; seed system categories.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_workspace_id uuid;
begin
  insert into public.profiles (id, display_name)
  values (new.id, nullif(left(new.raw_user_meta_data ->> 'display_name', 120), ''))
  on conflict (id) do nothing;
  insert into public.workspaces (type, name, created_by)
  values ('personal', 'Personal', new.id) returning id into v_workspace_id;
  insert into public.workspace_memberships (workspace_id, user_id, role)
  values (v_workspace_id, new.id, 'owner');
  insert into public.categories (workspace_id, name, kind, is_system) values
    (v_workspace_id, 'Salary', 'income', true), (v_workspace_id, 'Freelance', 'income', true),
    (v_workspace_id, 'Business Drawings', 'income', true), (v_workspace_id, 'Interest', 'income', true),
    (v_workspace_id, 'Gifts', 'income', true), (v_workspace_id, 'Other Income', 'income', true),
    (v_workspace_id, 'Food & Dining', 'expense', true), (v_workspace_id, 'Transport', 'expense', true),
    (v_workspace_id, 'Housing & Rent', 'expense', true), (v_workspace_id, 'Shopping', 'expense', true),
    (v_workspace_id, 'Education', 'expense', true), (v_workspace_id, 'Healthcare', 'expense', true),
    (v_workspace_id, 'Entertainment', 'expense', true), (v_workspace_id, 'Subscriptions', 'expense', true),
    (v_workspace_id, 'Utilities', 'expense', true), (v_workspace_id, 'Other Expense', 'expense', true)
  on conflict do nothing;
  return new;
end $$;

-- Last-owner race: lock the workspace row before counting owners.
create or replace function public.remove_workspace_member(p_workspace_id uuid, p_user_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_owners int;
begin
  if not public.has_workspace_role(p_workspace_id, array['owner']) then
    raise exception 'only the workspace owner can manage members';
  end if;
  perform 1 from public.workspaces where id = p_workspace_id for update;
  select count(*) into v_owners from public.workspace_memberships
  where workspace_id = p_workspace_id and role = 'owner';
  if v_owners <= 1 and exists (select 1 from public.workspace_memberships
      where workspace_id = p_workspace_id and user_id = p_user_id and role = 'owner') then
    raise exception 'cannot remove the last owner';
  end if;
  delete from public.workspace_memberships
  where workspace_id = p_workspace_id and user_id = p_user_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id)
  values (p_workspace_id, auth.uid(), 'membership.removed', 'workspace_membership', p_user_id);
end $$;

-- ------------------------------------------------------- account opening fix
-- Zero-opening idempotency persisted; liability opening sign normalized.
create or replace function public.create_account_with_opening(
  p_workspace_id uuid, p_name text, p_account_type text, p_kind text,
  p_opening_balance_paise bigint default 0, p_opened_on date default current_date,
  p_idempotency_key text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_account_id uuid; v_tx_id uuid; v_hash text; v_existing record; v_opening bigint;
begin
  if not public.is_workspace_writer(p_workspace_id) then raise exception 'not a workspace writer'; end if;
  v_opening := case when p_kind = 'liability' then -abs(p_opening_balance_paise)
                    else p_opening_balance_paise end;
  v_hash := md5('create_account|' || btrim(p_name) || '|' || p_account_type || '|' || p_kind
                || '|' || v_opening || '|' || p_opened_on);
  if p_idempotency_key is not null then
    perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_idempotency_key));
    select payload_hash, result_id into v_existing from public.idempotency_keys
    where workspace_id = p_workspace_id and key = p_idempotency_key;
    if found then
      if v_existing.payload_hash is distinct from v_hash then
        raise exception 'idempotency key reused with a different payload';
      end if;
      return v_existing.result_id;
    end if;
  end if;
  insert into public.financial_accounts (workspace_id, name, account_type, kind)
  values (p_workspace_id, btrim(p_name), p_account_type, p_kind) returning id into v_account_id;
  if v_opening <> 0 then
    insert into public.transactions (workspace_id, type, occurred_on, description,
      idempotency_key, payload_hash, created_by)
    values (p_workspace_id, 'opening', p_opened_on, 'Opening balance',
      coalesce(p_idempotency_key, 'opening:' || v_account_id::text), v_hash, auth.uid())
    returning id into v_tx_id;
    insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
    values (p_workspace_id, v_tx_id, v_account_id, v_opening);
  end if;
  if p_idempotency_key is not null then
    insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
    values (p_workspace_id, p_idempotency_key, 'create_account_with_opening', v_hash, v_account_id);
  end if;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'account.created', 'financial_account', v_account_id,
          jsonb_build_object('name', p_name, 'account_type', p_account_type,
                             'opening_balance_paise', v_opening));
  return v_account_id;
end $$;

-- ------------------------------------------- post_transaction: refund rules
create or replace function public.post_transaction(
  p_workspace_id uuid, p_type text, p_account_id uuid, p_category_id uuid,
  p_amount_paise bigint, p_occurred_on date, p_description text,
  p_idempotency_key text, p_related_transaction_id uuid default null, p_notes text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_tx_id uuid; v_hash text; v_existing record; v_sign int; v_cat_kind text;
  v_orig record; v_original_paise bigint; v_refunded_paise bigint;
begin
  if not public.is_workspace_writer(p_workspace_id) then raise exception 'not a workspace writer'; end if;
  if p_type not in ('income', 'expense', 'refund', 'business_expense') then
    raise exception 'post_transaction does not accept type %', p_type;
  end if;
  if p_idempotency_key like 'pos:%' or p_idempotency_key like 'pos-expense:%'
     or p_idempotency_key like 'owner-transfer:%' or p_idempotency_key like 'refund:%' then
    raise exception 'idempotency key prefix is reserved';
  end if;
  if p_amount_paise is null or p_amount_paise <= 0 then raise exception 'amount must be > 0'; end if;
  if p_type = 'business_expense' and not exists (
      select 1 from public.workspaces where id = p_workspace_id and type = 'business') then
    raise exception 'business_expense requires a business workspace';
  end if;
  if not exists (select 1 from public.financial_accounts
                 where id = p_account_id and workspace_id = p_workspace_id and archived_at is null) then
    raise exception 'account not found, archived, or in another workspace';
  end if;
  if p_category_id is not null then
    select kind into v_cat_kind from public.categories
    where id = p_category_id and workspace_id = p_workspace_id and archived_at is null;
    if v_cat_kind is null then raise exception 'category not found or archived'; end if;
    if (p_type = 'income' and v_cat_kind <> 'income')
       or (p_type in ('expense', 'refund', 'business_expense') and v_cat_kind <> 'expense') then
      raise exception 'category kind does not match transaction type';
    end if;
  end if;
  perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_idempotency_key));
  v_hash := md5('post_transaction|' || p_type || '|' || p_account_id || '|'
                || coalesce(p_category_id::text, '') || '|' || p_amount_paise || '|'
                || p_occurred_on || '|' || coalesce(p_description, '') || '|'
                || coalesce(p_notes, '') || '|' || coalesce(p_related_transaction_id::text, ''));
  select id, payload_hash into v_existing from public.transactions
  where workspace_id = p_workspace_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return v_existing.id;
  end if;
  -- ORB-003: refund eligibility + cumulative cap, serialized on the original.
  if p_type <> 'refund' and p_related_transaction_id is not null then
    raise exception 'only refunds may link to an original expense';
  end if;
  if p_type = 'refund' then
    if p_related_transaction_id is null then
      raise exception 'refund must link to the original expense';
    end if;
    select * into v_orig from public.transactions
    where id = p_related_transaction_id for update;
    if not found then raise exception 'original expense not found'; end if;
    if v_orig.workspace_id <> p_workspace_id then
      raise exception 'original expense is in another workspace';
    end if;
    if v_orig.type not in ('expense', 'business_expense') then
      raise exception 'refunds must link to an expense';
    end if;
    if v_orig.status <> 'posted' then
      raise exception 'original expense is not posted';
    end if;
    if p_occurred_on < v_orig.occurred_on then
      raise exception 'refund date cannot be before the original expense date';
    end if;
    if p_category_id is not null and v_orig.category_id is not null
       and p_category_id <> v_orig.category_id then
      raise exception 'refund category must match the original expense category';
    end if;
    select coalesce(-sum(amount_paise), 0) into v_original_paise
    from public.entries where transaction_id = v_orig.id;
    select coalesce(sum(e.amount_paise), 0) into v_refunded_paise
    from public.transactions t join public.entries e on e.transaction_id = t.id
    where t.type = 'refund' and t.related_transaction_id = v_orig.id and t.status = 'posted';
    if p_amount_paise > v_original_paise - v_refunded_paise then
      raise exception 'refund exceeds refundable amount remaining';
    end if;
  end if;
  v_sign := case when p_type in ('income', 'refund') then 1 else -1 end;
  insert into public.transactions (workspace_id, type, category_id, occurred_on, description,
    notes, related_transaction_id, idempotency_key, payload_hash, created_by)
  values (p_workspace_id, p_type, p_category_id, p_occurred_on, p_description,
    p_notes, p_related_transaction_id, p_idempotency_key, v_hash, auth.uid())
  returning id into v_tx_id;
  insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
  values (p_workspace_id, v_tx_id, p_account_id, v_sign * p_amount_paise);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'transaction.posted', 'transaction', v_tx_id,
          jsonb_build_object('type', p_type, 'amount_paise', p_amount_paise));
  return v_tx_id;
end $$;

-- post_transfer: full-payload hash + advisory lock (ORB-005).
create or replace function public.post_transfer(
  p_workspace_id uuid, p_from_account_id uuid, p_to_account_id uuid,
  p_amount_paise bigint, p_occurred_on date, p_description text, p_idempotency_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_tx_id uuid; v_hash text; v_existing record;
begin
  if not public.is_workspace_writer(p_workspace_id) then raise exception 'not a workspace writer'; end if;
  if p_amount_paise is null or p_amount_paise <= 0 then raise exception 'amount must be > 0'; end if;
  if p_from_account_id = p_to_account_id then raise exception 'source and destination must differ'; end if;
  if (select count(*) from public.financial_accounts
      where id in (p_from_account_id, p_to_account_id)
        and workspace_id = p_workspace_id and archived_at is null) <> 2 then
    raise exception 'both accounts must be active accounts in this workspace';
  end if;
  perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_idempotency_key));
  v_hash := md5('post_transfer|' || p_from_account_id || '|' || p_to_account_id
                || '|' || p_amount_paise || '|' || p_occurred_on
                || '|' || coalesce(p_description, ''));
  select id, payload_hash into v_existing from public.transactions
  where workspace_id = p_workspace_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return v_existing.id;
  end if;
  insert into public.transactions (workspace_id, type, occurred_on, description,
    idempotency_key, payload_hash, created_by)
  values (p_workspace_id, 'transfer', p_occurred_on, p_description,
    p_idempotency_key, v_hash, auth.uid()) returning id into v_tx_id;
  insert into public.entries (workspace_id, transaction_id, account_id, amount_paise) values
    (p_workspace_id, v_tx_id, p_from_account_id, -p_amount_paise),
    (p_workspace_id, v_tx_id, p_to_account_id,    p_amount_paise);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'transfer.posted', 'transaction', v_tx_id,
          jsonb_build_object('amount_paise', p_amount_paise));
  return v_tx_id;
end $$;

-- reverse_transaction: payload hash, active-refund guard, debt restore.
create or replace function public.reverse_transaction(
  p_transaction_id uuid, p_reason text, p_idempotency_key text,
  p_occurred_on date default current_date)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_orig record; v_tx_id uuid; v_existing record; v_hash text;
begin
  select * into v_orig from public.transactions where id = p_transaction_id for update;
  if not found then raise exception 'transaction not found'; end if;
  if not public.is_workspace_writer(v_orig.workspace_id) then raise exception 'not a workspace writer'; end if;
  perform pg_advisory_xact_lock(hashtext(v_orig.workspace_id::text), hashtext(p_idempotency_key));
  v_hash := md5('reverse_transaction|' || p_transaction_id || '|' || coalesce(p_reason, '')
                || '|' || p_occurred_on);
  select id, payload_hash into v_existing from public.transactions
  where workspace_id = v_orig.workspace_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return v_existing.id;
  end if;
  if v_orig.status = 'reversed' then raise exception 'transaction already reversed'; end if;
  if v_orig.type = 'reversal' then raise exception 'a reversal cannot be reversed; post a new transaction'; end if;
  if v_orig.type in ('sale', 'sale_refund', 'owner_draw_out', 'owner_draw_in',
                     'owner_contribution_out', 'owner_contribution_in') then
    raise exception 'type % must be reversed through its dedicated flow', v_orig.type;
  end if;
  if p_occurred_on < v_orig.occurred_on then
    raise exception 'reversal date cannot be before the original date';
  end if;
  if exists (select 1 from public.transactions
             where type = 'refund' and related_transaction_id = v_orig.id and status = 'posted') then
    raise exception 'reverse the refund(s) first — this expense has active refunds';
  end if;
  insert into public.transactions (workspace_id, type, category_id, occurred_on, description,
    notes, reversal_of_id, idempotency_key, payload_hash, created_by,
    debt_id, principal_paise, interest_paise)
  values (v_orig.workspace_id, 'reversal', v_orig.category_id, p_occurred_on,
    'Reversal of ' || v_orig.type, p_reason, v_orig.id, p_idempotency_key, v_hash, auth.uid(),
    v_orig.debt_id, v_orig.principal_paise, v_orig.interest_paise)
  returning id into v_tx_id;
  insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
  select workspace_id, v_tx_id, account_id, -amount_paise
  from public.entries where transaction_id = v_orig.id;
  update public.transactions set status = 'reversed' where id = v_orig.id;
  if v_orig.type = 'debt_payment' and v_orig.debt_id is not null then
    update public.debts
    set outstanding_paise = outstanding_paise + coalesce(v_orig.principal_paise, 0),
        settled_at = null, updated_at = now()
    where id = v_orig.debt_id;
  end if;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_orig.workspace_id, auth.uid(), 'transaction.reversed', 'transaction', v_orig.id,
          jsonb_build_object('reversal_id', v_tx_id, 'reason', p_reason));
  return v_tx_id;
end $$;

-- ------------------------------------------------------------ debt RPCs
-- [Decisions 04-06 preparation] Extended with loan-proceeds params (defaults
-- keep older callers working): new borrowing credits the proceeds asset
-- account and the liability equally; neither side is income/expense.
create or replace function public.create_debt_with_liability(
  p_workspace_id uuid, p_name text, p_lender text, p_principal_paise bigint,
  p_outstanding_paise bigint, p_interest_rate_bps int, p_emi_paise bigint,
  p_due_day int, p_idempotency_key text,
  p_proceeds_account_id uuid default null, p_proceeds_paise bigint default 0)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_account_id uuid; v_debt_id uuid; v_tx_id uuid; v_hash text; v_existing record;
begin
  if not public.is_workspace_writer(p_workspace_id) then raise exception 'not a workspace writer'; end if;
  if p_principal_paise < 0 or p_outstanding_paise < 0 then raise exception 'debt amounts cannot be negative'; end if;
  if p_outstanding_paise > p_principal_paise then raise exception 'outstanding cannot exceed principal'; end if;
  if coalesce(p_proceeds_paise, 0) < 0 then raise exception 'proceeds cannot be negative'; end if;
  if coalesce(p_proceeds_paise, 0) > 0 then
    if p_proceeds_paise <> p_outstanding_paise then
      raise exception 'new borrowing proceeds must equal the initial outstanding amount';
    end if;
    if not exists (select 1 from public.financial_accounts
                   where id = p_proceeds_account_id and workspace_id = p_workspace_id
                     and kind = 'asset' and archived_at is null) then
      raise exception 'proceeds account must be an active asset account in this workspace';
    end if;
  end if;
  perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_idempotency_key));
  v_hash := md5('create_debt|' || btrim(p_name) || '|' || coalesce(p_lender, '') || '|'
                || p_principal_paise || '|' || p_outstanding_paise || '|'
                || p_interest_rate_bps || '|' || p_emi_paise || '|' || coalesce(p_due_day::text, '')
                || '|' || coalesce(p_proceeds_account_id::text, '')
                || '|' || coalesce(p_proceeds_paise, 0));
  select payload_hash, result_id into v_existing from public.idempotency_keys
  where workspace_id = p_workspace_id and key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return v_existing.result_id;
  end if;
  insert into public.financial_accounts (workspace_id, name, account_type, kind)
  values (p_workspace_id, btrim(p_name) || ' (loan)', 'loan', 'liability')
  returning id into v_account_id;
  insert into public.debts (workspace_id, counterparty, direction, name, lender,
    principal_paise, outstanding_paise, interest_rate_bps, emi_paise, due_day, account_id)
  values (p_workspace_id, coalesce(nullif(btrim(p_lender), ''), btrim(p_name)), 'i_owe',
    btrim(p_name), p_lender, p_principal_paise, p_outstanding_paise,
    p_interest_rate_bps, p_emi_paise, p_due_day, v_account_id)
  returning id into v_debt_id;
  if p_outstanding_paise > 0 then
    insert into public.transactions (workspace_id, type, occurred_on, description,
      idempotency_key, payload_hash, created_by, debt_id)
    values (p_workspace_id,
      case when coalesce(p_proceeds_paise, 0) > 0 then 'transfer' else 'opening' end,
      (now() at time zone coalesce(
        (select timezone from public.workspaces where id = p_workspace_id),
        'Asia/Kolkata'))::date,
      case when coalesce(p_proceeds_paise, 0) > 0
           then 'Loan proceeds — ' || btrim(p_name)
           else 'Opening loan balance — ' || btrim(p_name) end,
      p_idempotency_key || ':opening', v_hash, auth.uid(), v_debt_id)
    returning id into v_tx_id;
    insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
    values (p_workspace_id, v_tx_id, v_account_id, -p_outstanding_paise);
    if coalesce(p_proceeds_paise, 0) > 0 then
      insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
      values (p_workspace_id, v_tx_id, p_proceeds_account_id, p_proceeds_paise);
    end if;
  end if;
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'create_debt_with_liability', v_hash, v_debt_id);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'debt.created', 'debt', v_debt_id,
          jsonb_build_object('outstanding_paise', p_outstanding_paise));
  return v_debt_id;
end $$;

create or replace function public.record_debt_payment(
  p_workspace_id uuid, p_debt_id uuid, p_from_account_id uuid,
  p_total_paise bigint, p_interest_paise bigint, p_category_id uuid,
  p_occurred_on date, p_idempotency_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_debt record; v_principal bigint; v_tx_id uuid; v_hash text; v_existing record;
begin
  if not public.is_workspace_writer(p_workspace_id) then raise exception 'not a workspace writer'; end if;
  if p_total_paise is null or p_total_paise <= 0 then raise exception 'payment must be > 0'; end if;
  if p_interest_paise is null or p_interest_paise < 0 or p_interest_paise > p_total_paise then
    raise exception 'interest must be between zero and the payment total';
  end if;
  perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_idempotency_key));
  v_hash := md5('debt_payment|' || p_debt_id || '|' || p_from_account_id || '|'
                || p_total_paise || '|' || p_interest_paise || '|'
                || coalesce(p_category_id::text, '') || '|' || p_occurred_on);
  select id, payload_hash into v_existing from public.transactions
  where workspace_id = p_workspace_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return v_existing.id;
  end if;
  select * into v_debt from public.debts
  where id = p_debt_id and workspace_id = p_workspace_id and archived_at is null
  for update;
  if not found then raise exception 'debt not found in this workspace'; end if;
  if v_debt.account_id is null then
    raise exception 'debt has no linked liability account — migrate it before recording payments';
  end if;
  if not exists (select 1 from public.financial_accounts
                 where id = p_from_account_id and workspace_id = p_workspace_id
                   and kind = 'asset' and archived_at is null) then
    raise exception 'payment account must be an active asset account in this workspace';
  end if;
  v_principal := p_total_paise - p_interest_paise;
  if v_principal > v_debt.outstanding_paise then
    raise exception 'principal portion exceeds outstanding';
  end if;
  insert into public.transactions (workspace_id, type, category_id, occurred_on, description,
    notes, idempotency_key, payload_hash, created_by, debt_id, principal_paise, interest_paise)
  values (p_workspace_id, 'debt_payment', p_category_id, p_occurred_on,
    'Debt payment — ' || coalesce(v_debt.name, v_debt.counterparty),
    'Principal ' || v_principal || ' paise, interest ' || p_interest_paise || ' paise.',
    p_idempotency_key, v_hash, auth.uid(), p_debt_id, v_principal, p_interest_paise)
  returning id into v_tx_id;
  insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
  values (p_workspace_id, v_tx_id, p_from_account_id, -p_total_paise);
  if v_principal > 0 then
    insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
    values (p_workspace_id, v_tx_id, v_debt.account_id, v_principal);
  end if;
  update public.debts
  set outstanding_paise = outstanding_paise - v_principal,
      settled_at = case when outstanding_paise - v_principal = 0 then now() else settled_at end,
      updated_at = now()
  where id = p_debt_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'debt.payment', 'debt', p_debt_id,
          jsonb_build_object('total_paise', p_total_paise, 'principal_paise', v_principal,
                             'interest_paise', p_interest_paise));
  return v_tx_id;
end $$;

-- ------------------------------------------------- POS expense hash fix
create or replace function public.post_pos_expense(
  p_workspace_id uuid, p_category_label text, p_amount_paise bigint, p_expense_date date,
  p_payment_method text, p_account_id uuid, p_vendor text, p_notes text, p_idempotency_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_expense_id uuid; v_tx_id uuid; v_existing record; v_hash text;
begin
  if not public.has_workspace_role(p_workspace_id, array['owner','admin','manager']) then
    raise exception 'not authorized to record business expenses';
  end if;
  if not exists (select 1 from public.workspaces
                 where id = p_workspace_id and type = 'business' and archived_at is null) then
    raise exception 'POS expenses require an active business workspace';
  end if;
  if p_amount_paise is null or p_amount_paise <= 0 then raise exception 'amount must be > 0'; end if;
  if not exists (select 1 from public.financial_accounts
                 where id = p_account_id and workspace_id = p_workspace_id and archived_at is null) then
    raise exception 'account not found, archived, or in another workspace';
  end if;
  perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_idempotency_key));
  v_hash := md5('pos_expense|' || p_category_label || '|' || p_amount_paise || '|'
                || p_expense_date || '|' || coalesce(p_payment_method, '') || '|'
                || p_account_id || '|' || coalesce(p_vendor, '') || '|' || coalesce(p_notes, ''));
  select id, payload_hash into v_existing from public.pos_expenses
  where workspace_id = p_workspace_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return v_existing.id;
  end if;
  insert into public.transactions (workspace_id, type, occurred_on, description,
    idempotency_key, payload_hash, created_by)
  values (p_workspace_id, 'business_expense', p_expense_date, p_category_label,
    'pos-expense:' || p_idempotency_key, v_hash, auth.uid()) returning id into v_tx_id;
  insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
  values (p_workspace_id, v_tx_id, p_account_id, -p_amount_paise);
  insert into public.pos_expenses (workspace_id, category_label, amount_paise, expense_date,
    payment_method, vendor, notes, ledger_transaction_id, idempotency_key, payload_hash, created_by)
  values (p_workspace_id, p_category_label, p_amount_paise, p_expense_date,
    p_payment_method, p_vendor, p_notes, v_tx_id, p_idempotency_key, v_hash, auth.uid())
  returning id into v_expense_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.expense_posted', 'pos_expense', v_expense_id,
          jsonb_build_object('amount_paise', p_amount_paise, 'category_label', p_category_label));
  return v_expense_id;
end $$;

-- ------------------------------------------- POS refund RPC (full order)
-- Partial/line refunds are a PM decision; this implements the demo semantics:
-- full-order refund, stock restored, invoice credited, sale_refund ledger
-- entry on the refund business date, original sale stays posted (ORB-007).
create or replace function public.pos_refund_order(
  p_order_id uuid, p_reason text, p_account_id uuid, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_order record; v_hash text; v_existing record; v_tx_id uuid;
  v_business_date date; v_cutoff time; v_invoice_number text;
begin
  if p_reason is null or btrim(p_reason) = '' then raise exception 'refund reason is required'; end if;
  select * into v_order from public.pos_orders where id = p_order_id for update;
  if not found then raise exception 'order not found'; end if;
  if not public.has_workspace_role(v_order.workspace_id, array['owner','admin','manager']) then
    raise exception 'cashiers cannot refund — owner/admin/manager only';
  end if;
  perform pg_advisory_xact_lock(hashtext(v_order.workspace_id::text), hashtext(p_idempotency_key));
  v_hash := md5('pos_refund|' || p_order_id || '|' || btrim(p_reason) || '|' || p_account_id);
  select payload_hash, result_id into v_existing from public.idempotency_keys
  where workspace_id = v_order.workspace_id and key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return jsonb_build_object('order_id', p_order_id, 'idempotent_replay', true);
  end if;
  if v_order.status = 'refunded' then raise exception 'order already refunded'; end if;
  if v_order.status <> 'completed' then raise exception 'only completed orders can be refunded'; end if;
  if not exists (select 1 from public.financial_accounts
                 where id = p_account_id and workspace_id = v_order.workspace_id
                   and kind = 'asset' and archived_at is null) then
    raise exception 'refund account must be an active asset account in this workspace';
  end if;
  select business_day_cutoff into v_cutoff from public.business_profiles
  where workspace_id = v_order.workspace_id;
  -- [Decisions 04-06] Workspace timezone, default Asia/Kolkata.
  v_business_date := ((now() at time zone coalesce(
      (select timezone from public.workspaces where id = v_order.workspace_id),
      'Asia/Kolkata')) - coalesce(v_cutoff, '00:00'::time))::date;
  if v_business_date < v_order.business_date then
    raise exception 'refund date cannot be before the sale date';
  end if;
  -- Lock products in ID order, then restock tracked items.
  perform 1 from public.pos_products p
  where p.workspace_id = v_order.workspace_id
    and p.id in (select product_id from public.pos_order_items where order_id = p_order_id)
  order by p.id for update;
  update public.pos_products p
  set stock_quantity = p.stock_quantity + i.quantity, updated_at = now()
  from public.pos_order_items i
  where i.order_id = p_order_id and p.id = i.product_id and p.stock_quantity is not null;
  if v_order.total_paise > 0 then
    insert into public.transactions (workspace_id, type, occurred_on, description, notes,
      related_transaction_id, idempotency_key, payload_hash, created_by)
    values (v_order.workspace_id, 'sale_refund', v_business_date,
      'POS refund', btrim(p_reason), v_order.ledger_transaction_id,
      'refund:' || p_order_id::text, v_hash, auth.uid())
    returning id into v_tx_id;
    insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
    values (v_order.workspace_id, v_tx_id, p_account_id, -v_order.total_paise);
  end if;
  update public.pos_orders
  set status = 'refunded', refund_reason = btrim(p_reason),
      refund_business_date = v_business_date, refunded_paise = total_paise,
      refund_ledger_transaction_id = v_tx_id
  where id = p_order_id;
  update public.pos_payments set status = 'refunded' where order_id = p_order_id;
  update public.pos_invoices set status = 'credited' where order_id = p_order_id
  returning invoice_number into v_invoice_number;
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (v_order.workspace_id, p_idempotency_key, 'pos_refund_order', v_hash, p_order_id);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_order.workspace_id, auth.uid(), 'pos.refund', 'pos_order', p_order_id,
          jsonb_build_object('invoice_number', v_invoice_number,
                             'total_paise', v_order.total_paise, 'reason', btrim(p_reason),
                             'refund_business_date', v_business_date));
  return jsonb_build_object('order_id', p_order_id, 'invoice_number', v_invoice_number,
    'total_paise', v_order.total_paise, 'refund_business_date', v_business_date);
end $$;

-- Owner-transfer reversal: exact retry returns the reversal (ORB-005).
create or replace function public.reverse_owner_transfer(
  p_group_id uuid, p_reason text, p_idempotency_key text,
  p_occurred_on date default current_date)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_orig record; v_new_id uuid; v_existing record;
begin
  if p_reason is null or btrim(p_reason) = '' then raise exception 'reversal reason is required'; end if;
  select id into v_existing from public.owner_transfer_groups
  where actor_id = auth.uid() and idempotency_key = p_idempotency_key;
  if found then return v_existing.id; end if;
  select * into v_orig from public.owner_transfer_groups where id = p_group_id for update;
  if not found then raise exception 'owner transfer group not found'; end if;
  if v_orig.status = 'reversed' then raise exception 'owner transfer already reversed'; end if;
  if v_orig.reversal_of_group_id is not null then
    raise exception 'a reversal group cannot be reversed; post a new transfer';
  end if;
  v_new_id := public._post_owner_transfer_internal(
    case when v_orig.kind = 'draw' then 'contribution' else 'draw' end,
    v_orig.destination_workspace_id, v_orig.destination_account_id,
    v_orig.source_workspace_id, v_orig.source_account_id,
    v_orig.amount_paise, p_occurred_on, p_idempotency_key, v_orig.id, p_reason);
  update public.owner_transfer_groups set status = 'reversed' where id = v_orig.id;
  update public.transactions set status = 'reversed' where transfer_group_id = v_orig.id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_orig.source_workspace_id, auth.uid(), 'owner_transfer.reversed',
          'owner_transfer_group', v_orig.id,
          jsonb_build_object('reversal_group_id', v_new_id, 'reason', p_reason));
  return v_new_id;
end $$;

-- Consolidated flows: sale_refund reduces receipts in the refund period;
-- debt interest is an outflow; reversed originals stay in their period and
-- their reversal entries net in the reversal period (period integrity).
create or replace function public.consolidated_external_flows(
  p_workspace_ids uuid[], p_from date, p_to date)
returns table (external_receipts_paise bigint, external_outflows_paise bigint)
language sql stable security invoker set search_path = '' as $$
  select
    coalesce(sum(e.amount_paise) filter (
      where t.type in ('income', 'sale', 'sale_refund')), 0)::bigint
    + coalesce(sum(e.amount_paise) filter (
      where t.type = 'reversal' and o.type in ('income', 'sale', 'sale_refund')), 0)::bigint,
    coalesce(-sum(e.amount_paise) filter (
      where t.type in ('expense', 'business_expense')), 0)::bigint
    - coalesce(sum(e.amount_paise) filter (where t.type = 'refund'), 0)::bigint
    - coalesce(sum(e.amount_paise) filter (
      where t.type = 'reversal' and o.type = 'refund'), 0)::bigint
    + coalesce(sum(t.interest_paise) filter (
      where t.type = 'debt_payment' and e.amount_paise < 0), 0)::bigint
    + coalesce(-sum(e.amount_paise) filter (
      where t.type = 'reversal' and o.type in ('expense', 'business_expense')), 0)::bigint
    - coalesce(sum(t.interest_paise) filter (
      where t.type = 'reversal' and o.type = 'debt_payment' and e.amount_paise > 0), 0)::bigint
  from public.transactions t
  join public.entries e on e.transaction_id = t.id
  left join public.transactions o on o.id = t.reversal_of_id
  where t.workspace_id = any (p_workspace_ids)
    and t.occurred_on >= p_from and t.occurred_on < p_to
$$;

revoke execute on function
  public.create_debt_with_liability(uuid, text, text, bigint, bigint, int, bigint, int, text, uuid, bigint),
  public.record_debt_payment(uuid, uuid, uuid, bigint, bigint, uuid, date, text),
  public.pos_refund_order(uuid, text, uuid, text)
  from public, anon;
grant execute on function
  public.create_debt_with_liability(uuid, text, text, bigint, bigint, int, bigint, int, text, uuid, bigint),
  public.record_debt_payment(uuid, uuid, uuid, bigint, bigint, uuid, date, text),
  public.pos_refund_order(uuid, text, uuid, text)
  to authenticated;
create or replace function public.pos_checkout(
  p_workspace_id uuid, p_items jsonb, p_discount_paise bigint,
  p_order_type text, p_payment_method text, p_tendered_paise bigint,
  p_settlement_account_id uuid, p_idempotency_key text,
  p_series text default 'INV', p_period_key text default '')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text; v_hash text; v_existing record;
  v_subtotal bigint := 0; v_tax bigint := 0; v_total bigint; v_change bigint;
  v_order_id uuid; v_invoice_id uuid; v_tx_id uuid;
  v_seq bigint; v_invoice_number text; v_business_date date; v_cutoff time;
  v_cap_bp int; v_snapshot jsonb; r record;
begin
  perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_idempotency_key));
  if not exists (select 1 from public.workspaces where id = p_workspace_id and type = 'business' and archived_at is null) then
    raise exception 'POS checkout requires an active business workspace';
  end if;
  if coalesce(p_series, 'INV') <> 'INV' or coalesce(p_period_key, '') <> '' then
    raise exception 'invoice series/period are server-controlled';
  end if;
  v_role := public.workspace_role(p_workspace_id);
  if v_role is null or v_role not in ('owner', 'admin', 'manager', 'cashier') then
    raise exception 'not authorized to check out in this workspace';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'cart is empty';
  end if;
  if p_discount_paise is null or p_discount_paise < 0 then raise exception 'invalid discount'; end if;
  if p_payment_method not in ('cash', 'upi', 'card') then raise exception 'invalid payment method'; end if;
  if p_order_type not in ('dine_in', 'takeaway') then raise exception 'invalid order type'; end if;
  if not exists (select 1 from public.financial_accounts
                 where id = p_settlement_account_id and workspace_id = p_workspace_id
                   and kind = 'asset' and archived_at is null) then
    raise exception 'settlement account must be an active asset account in this workspace';
  end if;

  if exists (select 1 from jsonb_array_elements(p_items) item
             where (item ->> 'quantity') is null
                or (item ->> 'quantity') !~ '^[0-9]+$'
                or (item ->> 'quantity')::bigint <= 0
                or (item ->> 'product_id') is null) then
    raise exception 'each cart line needs a product_id and a positive integer quantity';
  end if;
  -- Canonical hash over aggregated lines: reordered/split duplicates replay (ORB-005).
  select md5(coalesce(string_agg(pid || ':' || qty, ',' order by pid), '')
             || '|' || p_discount_paise || '|' || p_payment_method || '|' || p_order_type
             || '|' || coalesce(p_tendered_paise::text, '') || '|' || p_settlement_account_id)
    into v_hash
  from (select (item ->> 'product_id') as pid,
               sum((item ->> 'quantity')::bigint)::text as qty
        from jsonb_array_elements(p_items) item group by 1) agg;
  select o.id as order_id, o.payload_hash, o.total_paise,
         i.id as invoice_id, i.invoice_number, p.change_paise
    into v_existing
  from public.pos_orders o
  join public.pos_invoices i on i.order_id = o.id
  join public.pos_payments p on p.order_id = o.id
  where o.workspace_id = p_workspace_id and o.idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return jsonb_build_object('order_id', v_existing.order_id, 'invoice_id', v_existing.invoice_id,
      'invoice_number', v_existing.invoice_number, 'total_paise', v_existing.total_paise,
      'change_paise', v_existing.change_paise, 'idempotent_replay', true);
  end if;

  -- Lock product rows first so stock checks/decrements serialize across checkouts.
  perform 1 from public.pos_products p
  where p.workspace_id = p_workspace_id
    and p.id in (select (item ->> 'product_id')::uuid from jsonb_array_elements(p_items) item)
  order by p.id
  for update;

  -- Stage cart lines with DB prices (duplicate product lines are merged).
  create temp table _cart on commit drop as
  select p.id as product_id, p.name as product_name, p.price_paise as unit_price_paise,
         p.tax_rate_basis_points, p.stock_quantity,
         sum((item ->> 'quantity')::int) as quantity,
         p.price_paise * sum((item ->> 'quantity')::int) as line_subtotal_paise,
         0::bigint as discount_allocated_paise, 0::bigint as tax_paise
  from jsonb_array_elements(p_items) as item
  join public.pos_products p on p.id = (item ->> 'product_id')::uuid
  where p.workspace_id = p_workspace_id and p.archived_at is null and p.is_available
  group by p.id;

  if (select count(*) from _cart) <>
     (select count(distinct (item ->> 'product_id')) from jsonb_array_elements(p_items) item) then
    raise exception 'one or more products are unavailable, archived, or in another workspace';
  end if;
  if exists (select 1 from _cart where quantity is null or quantity <= 0) then
    raise exception 'quantities must be positive integers';
  end if;
  if exists (select 1 from _cart where stock_quantity is not null and stock_quantity < quantity) then
    raise exception 'insufficient stock for one or more products';
  end if;

  select coalesce(sum(line_subtotal_paise), 0) into v_subtotal from _cart;
  if p_discount_paise > v_subtotal then raise exception 'discount exceeds subtotal'; end if;
  if v_role = 'cashier' and p_discount_paise > 0 then
    select cashier_discount_cap_basis_points into v_cap_bp
    from public.business_profiles where workspace_id = p_workspace_id;
    if v_subtotal = 0 or p_discount_paise * 10000 > v_subtotal * coalesce(v_cap_bp, 0) then
      raise exception 'discount exceeds cashier cap';
    end if;
  end if;

  -- Allocate discount proportionally, largest-remainder, exact to the paise.
  if p_discount_paise > 0 and v_subtotal > 0 then
    with alloc as (
      select product_id,
             (p_discount_paise * line_subtotal_paise) / v_subtotal as base_alloc,
             (p_discount_paise * line_subtotal_paise) % v_subtotal as remainder
      from _cart)
    update _cart c set discount_allocated_paise = a.base_alloc
    from alloc a where a.product_id = c.product_id;
    -- Distribute leftover paise one each to largest remainders.
    declare v_leftover int;
    begin
      select (p_discount_paise - coalesce(sum(discount_allocated_paise), 0))::int
        into v_leftover from _cart;
      for r in
        select c.product_id from _cart c
        order by (p_discount_paise * c.line_subtotal_paise) % v_subtotal desc, c.product_id
        limit v_leftover
      loop
        update _cart set discount_allocated_paise = discount_allocated_paise + 1
        where product_id = r.product_id;
      end loop;
    end;
  end if;

  -- Per-line tax, tax-exclusive, round-half-up once per line.
  update _cart set tax_paise =
    ((line_subtotal_paise - discount_allocated_paise) * tax_rate_basis_points + 5000) / 10000;
  select coalesce(sum(tax_paise), 0) into v_tax from _cart;
  v_total := v_subtotal - p_discount_paise + v_tax;

  if p_payment_method = 'cash' then
    if p_tendered_paise is null or p_tendered_paise < v_total then
      raise exception 'tendered amount is less than total';
    end if;
    v_change := p_tendered_paise - v_total;
  else
    v_change := null;
  end if;

  select business_day_cutoff into v_cutoff from public.business_profiles
  where workspace_id = p_workspace_id;
  -- [Decisions 04-06] Workspace timezone, default Asia/Kolkata.
  v_business_date := ((now() at time zone coalesce(
      (select timezone from public.workspaces where id = p_workspace_id),
      'Asia/Kolkata')) - coalesce(v_cutoff, '00:00'::time))::date;

  -- Serialize invoice numbering; a rolled-back checkout consumes no number.
  insert into public.pos_invoice_sequences (workspace_id, series, period_key)
  values (p_workspace_id, p_series, p_period_key)
  on conflict (workspace_id, series, period_key) do nothing;
  select next_value into v_seq from public.pos_invoice_sequences
  where workspace_id = p_workspace_id and series = p_series and period_key = p_period_key
  for update;
  update public.pos_invoice_sequences set next_value = v_seq + 1
  where workspace_id = p_workspace_id and series = p_series and period_key = p_period_key;
  v_invoice_number := p_series || '-' || lpad(v_seq::text, 6, '0');

  -- Ledger first (sale), then order referencing it.
  if v_total > 0 then
    insert into public.transactions (workspace_id, type, occurred_on, description,
      idempotency_key, payload_hash, created_by)
    values (p_workspace_id, 'sale', v_business_date, 'POS sale ' || v_invoice_number,
      'pos:' || p_idempotency_key, v_hash, auth.uid()) returning id into v_tx_id;
    insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
    values (p_workspace_id, v_tx_id, p_settlement_account_id, v_total);
  end if;

  insert into public.pos_orders (workspace_id, order_type, subtotal_paise, discount_paise,
    taxable_paise, tax_paise, total_paise, business_date, idempotency_key, payload_hash,
    ledger_transaction_id, created_by)
  values (p_workspace_id, p_order_type, v_subtotal, p_discount_paise,
    v_subtotal - p_discount_paise, v_tax, v_total, v_business_date, p_idempotency_key,
    v_hash, v_tx_id, auth.uid()) returning id into v_order_id;

  insert into public.pos_order_items (workspace_id, order_id, product_id, product_name,
    unit_price_paise, quantity, line_subtotal_paise, discount_allocated_paise,
    tax_rate_basis_points, tax_paise, line_total_paise)
  select p_workspace_id, v_order_id, product_id, product_name, unit_price_paise, quantity,
    line_subtotal_paise, discount_allocated_paise, tax_rate_basis_points, tax_paise,
    line_subtotal_paise - discount_allocated_paise + tax_paise
  from _cart;

  update public.pos_products p set stock_quantity = p.stock_quantity - c.quantity,
         updated_at = now()
  from _cart c where p.id = c.product_id and p.stock_quantity is not null;

  insert into public.pos_payments (workspace_id, order_id, method, amount_paise,
    tendered_paise, change_paise, recorded_by)
  values (p_workspace_id, v_order_id, p_payment_method, v_total,
    case when p_payment_method = 'cash' then p_tendered_paise end, v_change, auth.uid());

  select jsonb_build_object(
    'business', (select to_jsonb(bp) - 'workspace_id' from public.business_profiles bp
                 where bp.workspace_id = p_workspace_id),
    'invoice_number', v_invoice_number, 'business_date', v_business_date,
    'items', (select jsonb_agg(jsonb_build_object(
                'product_name', product_name, 'unit_price_paise', unit_price_paise,
                'quantity', quantity, 'line_subtotal_paise', line_subtotal_paise,
                'discount_allocated_paise', discount_allocated_paise,
                'tax_rate_basis_points', tax_rate_basis_points, 'tax_paise', tax_paise)
              order by product_name) from _cart),
    'subtotal_paise', v_subtotal, 'discount_paise', p_discount_paise,
    'tax_paise', v_tax, 'total_paise', v_total, 'payment_method', p_payment_method)
  into v_snapshot;

  insert into public.pos_invoices (workspace_id, order_id, series, period_key,
    sequence_value, invoice_number, snapshot)
  values (p_workspace_id, v_order_id, p_series, p_period_key, v_seq, v_invoice_number, v_snapshot)
  returning id into v_invoice_id;

  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.checkout', 'pos_order', v_order_id,
          jsonb_build_object('invoice_number', v_invoice_number, 'total_paise', v_total,
                             'payment_method', p_payment_method));

  return jsonb_build_object('order_id', v_order_id, 'invoice_id', v_invoice_id,
    'invoice_number', v_invoice_number, 'total_paise', v_total, 'change_paise', v_change);
end $$;

revoke execute on function
  public.pos_checkout(uuid, jsonb, bigint, text, text, bigint, uuid, text, text, text)
  from public, anon;
grant execute on function
  public.pos_checkout(uuid, jsonb, bigint, text, text, bigint, uuid, text, text, text)
  to authenticated;

-- ============================================================================
-- [Decisions 04-06 preparation] Appendix added 2026-12-16 to this UNAPPLIED
-- migration. Still UNAPPLIED / UNVERIFIED LIVE — no Supabase provisioning is
-- authorized yet. Contents: archived-workspace write rejection, direct-CRUD
-- audit trail, owner-privacy RLS tightening, idempotent workspace creation,
-- atomic inventory adjustment, atomic recurring mark-paid, legacy debt
-- migration RPC, goals deadline/target_date sync.
-- ============================================================================

-- Idempotency registry: actor scope for workspace-creation keys.
alter table public.idempotency_keys add column if not exists actor_id uuid;
create unique index if not exists idempotency_keys_actor_key_uidx
  on public.idempotency_keys (actor_id, key) where actor_id is not null;

-- ------------------------------------------------- 06.1 archived workspaces
-- Every workspace-scoped table rejects INSERT/UPDATE/DELETE while its
-- workspace is archived (read-only). Exempt by design: workspaces itself
-- (owner/admin may unarchive), workspace_memberships (owner member cleanup),
-- audit_records (the archive action itself must be auditable), profiles.
create or replace function public.reject_archived_workspace_write()
returns trigger language plpgsql set search_path = '' as $$
declare v_ws uuid;
begin
  v_ws := coalesce(
    (to_jsonb(new) ->> 'workspace_id')::uuid,
    (to_jsonb(old) ->> 'workspace_id')::uuid);
  if v_ws is not null and exists (
      select 1 from public.workspaces where id = v_ws and archived_at is not null) then
    raise exception 'workspace is archived and read-only';
  end if;
  return coalesce(new, old);
end $$;
revoke execute on function public.reject_archived_workspace_write()
  from public, anon, authenticated;
do $$
declare t text;
begin
  foreach t in array array[
    'financial_accounts','categories','transactions','entries','budgets',
    'goals','goal_contributions','recurring_items','debts','business_profiles',
    'pos_categories','pos_products','pos_orders','pos_order_items',
    'pos_payments','pos_invoice_sequences','pos_invoices','pos_expenses',
    'idempotency_keys']
  loop
    execute format('drop trigger if exists %I on public.%I',
                   t || '_reject_archived', t);
    execute format('create trigger %I before insert or update or delete
                    on public.%I for each row
                    execute function public.reject_archived_workspace_write()',
                   t || '_reject_archived', t);
  end loop;
end $$;
-- Owner-transfer groups name two workspaces; both must be active.
create or replace function public.reject_archived_owner_transfer_write()
returns trigger language plpgsql set search_path = '' as $$
begin
  if exists (select 1 from public.workspaces
             where id in (new.source_workspace_id, new.destination_workspace_id)
               and archived_at is not null) then
    raise exception 'workspace is archived and read-only';
  end if;
  return new;
end $$;
revoke execute on function public.reject_archived_owner_transfer_write()
  from public, anon, authenticated;
drop trigger if exists owner_transfer_groups_reject_archived
  on public.owner_transfer_groups;
create trigger owner_transfer_groups_reject_archived
  before insert or update on public.owner_transfer_groups
  for each row execute function public.reject_archived_owner_transfer_write();

-- ------------------------------------------------------- 06.2 direct-CRUD audit
-- Financial/privileged changes made by direct table writes (budgets, goals,
-- contributions, recurring, categories, profile, catalogue, account archive,
-- workspace rename/archive) get an append-only audit record. RPC-maintained
-- stock-only product updates are skipped (checkout/refund/adjust audit
-- themselves); RPCs may set orbis.suppress_direct_audit to avoid duplicates.
create or replace function public.audit_direct_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_ws uuid; v_entity uuid; v_before jsonb; v_after jsonb;
begin
  if coalesce(current_setting('orbis.suppress_direct_audit', true), '') = 'on' then
    return coalesce(new, old);
  end if;
  if tg_table_name = 'pos_products' and tg_op = 'UPDATE'
     and (to_jsonb(new) - 'stock_quantity' - 'updated_at')
         = (to_jsonb(old) - 'stock_quantity' - 'updated_at') then
    return new; -- stock-only: audited by checkout/refund/adjust RPCs
  end if;
  v_before := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end;
  v_after := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end;
  v_ws := coalesce((v_after ->> 'workspace_id')::uuid,
                   (v_before ->> 'workspace_id')::uuid,
                   (v_after ->> 'id')::uuid, (v_before ->> 'id')::uuid);
  v_entity := coalesce((v_after ->> 'id')::uuid, (v_before ->> 'id')::uuid, v_ws);
  insert into public.audit_records
    (workspace_id, actor_id, action, entity_type, entity_id, before, after)
  values (v_ws, auth.uid(),
          tg_table_name || '.' || lower(tg_op), tg_table_name, v_entity,
          v_before, v_after);
  return coalesce(new, old);
end $$;
revoke execute on function public.audit_direct_change()
  from public, anon, authenticated;
do $$
declare t text;
begin
  foreach t in array array[
    'budgets','goals','goal_contributions','recurring_items','categories',
    'business_profiles','pos_products','pos_categories']
  loop
    execute format('drop trigger if exists %I on public.%I', t || '_audit_direct', t);
    execute format('create trigger %I after insert or update or delete
                    on public.%I for each row
                    execute function public.audit_direct_change()',
                   t || '_audit_direct', t);
  end loop;
end $$;
-- Account archive/rename and workspace rename/archive are privileged updates
-- (inserts are RPC-audited already).
drop trigger if exists financial_accounts_audit_direct on public.financial_accounts;
create trigger financial_accounts_audit_direct
  after update on public.financial_accounts
  for each row execute function public.audit_direct_change();
drop trigger if exists workspaces_audit_direct on public.workspaces;
create trigger workspaces_audit_direct
  after update on public.workspaces
  for each row execute function public.audit_direct_change();

-- ------------------------------------------------------- Decision 04 privacy
-- Owner-transfer ledger rows are visible to the workspace OWNER only:
-- admin/manager/cashier/member/viewer never see owner draws/contributions
-- (amounts included). Cashier remains sale/sale_refund only. Note: the
-- account_balances view is security_invoker, so non-owner balances exclude
-- owner-transfer entries by design under this policy.
drop policy if exists transactions_select_member on public.transactions;
create policy transactions_select_member on public.transactions for select to authenticated
  using (
    (type like 'owner\_%' and public.has_workspace_role(workspace_id, array['owner']))
    or (type not like 'owner\_%'
        and public.has_workspace_role(workspace_id,
              array['owner','admin','manager','member','viewer']))
    or (public.has_workspace_role(workspace_id, array['cashier'])
        and type in ('sale', 'sale_refund')));
drop policy if exists entries_select_member on public.entries;
create policy entries_select_member on public.entries for select to authenticated
  using (exists (
    select 1 from public.transactions t
    where t.id = entries.transaction_id
      and ((t.type like 'owner\_%'
            and public.has_workspace_role(entries.workspace_id, array['owner']))
        or (t.type not like 'owner\_%'
            and public.has_workspace_role(entries.workspace_id,
                  array['owner','admin','manager','member','viewer']))
        or (public.has_workspace_role(entries.workspace_id, array['cashier'])
            and t.type in ('sale', 'sale_refund')))));
-- Audit: owner-transfer audit rows (which carry amounts) are owner-only.
drop policy if exists audit_select_privileged on public.audit_records;
create policy audit_select_privileged on public.audit_records for select to authenticated
  using (workspace_id is not null
         and ((action like 'owner\_transfer%'
               and public.has_workspace_role(workspace_id, array['owner']))
           or (action not like 'owner\_transfer%'
               and public.has_workspace_role(workspace_id,
                     array['owner','admin','manager']))));
-- Group rows require OWNER of both workspaces (was: member of both).
drop policy if exists owner_transfer_groups_select_both
  on public.owner_transfer_groups;
create policy owner_transfer_groups_select_both
  on public.owner_transfer_groups for select to authenticated
  using (public.has_workspace_role(source_workspace_id, array['owner'])
         and public.has_workspace_role(destination_workspace_id, array['owner']));

-- ------------------------------------------------- 06.4 idempotent workspaces
drop function if exists public.create_workspace(text, text);
create or replace function public.create_workspace(
  p_type text, p_name text, p_idempotency_key text default null,
  p_timezone text default 'Asia/Kolkata')
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_hash text; v_existing record; v_tz text;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  if p_type not in ('personal', 'business') then raise exception 'invalid workspace type'; end if;
  if p_name is null or btrim(p_name) = '' then raise exception 'workspace name is required'; end if;
  v_tz := coalesce(nullif(btrim(p_timezone), ''), 'Asia/Kolkata');
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = v_tz) then
    raise exception 'invalid timezone %', v_tz;
  end if;
  v_hash := md5('create_workspace|' || p_type || '|' || btrim(p_name) || '|' || v_tz);
  if p_idempotency_key is not null then
    perform pg_advisory_xact_lock(hashtext(auth.uid()::text), hashtext(p_idempotency_key));
    select payload_hash, result_id into v_existing from public.idempotency_keys
    where actor_id = auth.uid() and key = p_idempotency_key;
    if found then
      if v_existing.payload_hash is distinct from v_hash then
        raise exception 'idempotency key reused with a different payload';
      end if;
      return v_existing.result_id;
    end if;
  end if;
  insert into public.workspaces (type, name, timezone, created_by)
  values (p_type, btrim(p_name), v_tz, auth.uid()) returning id into v_id;
  insert into public.workspace_memberships (workspace_id, user_id, role)
  values (v_id, auth.uid(), 'owner');
  if p_idempotency_key is not null then
    insert into public.idempotency_keys
      (workspace_id, key, rpc, payload_hash, result_id, actor_id)
    values (v_id, p_idempotency_key, 'create_workspace', v_hash, v_id, auth.uid());
  end if;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_id, auth.uid(), 'workspace.created', 'workspace', v_id,
          jsonb_build_object('type', p_type, 'name', btrim(p_name), 'timezone', v_tz));
  return v_id;
end $$;
revoke execute on function public.create_workspace(text, text, text, text)
  from public, anon;
grant execute on function public.create_workspace(text, text, text, text)
  to authenticated;

-- ------------------------------------------------- 06.3 atomic inventory adjust
create or replace function public.adjust_pos_inventory(
  p_workspace_id uuid, p_product_id uuid, p_delta_qty int, p_resulting_qty int,
  p_reason text, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_product record; v_hash text; v_existing record;
  v_resulting int; v_delta int;
begin
  if not public.has_workspace_role(p_workspace_id, array['owner','admin','manager']) then
    raise exception 'cashiers cannot adjust inventory — owner/admin/manager only';
  end if;
  if p_reason is null or btrim(p_reason) = '' then
    raise exception 'inventory adjustment reason is required';
  end if;
  if (p_delta_qty is null) = (p_resulting_qty is null) then
    raise exception 'provide exactly one of delta or resulting quantity';
  end if;
  perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_idempotency_key));
  v_hash := md5('inventory_adjustment|' || p_product_id || '|'
                || coalesce(p_delta_qty::text, '') || '|'
                || coalesce(p_resulting_qty::text, '') || '|' || btrim(p_reason));
  select payload_hash, result_id into v_existing from public.idempotency_keys
  where workspace_id = p_workspace_id and key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return jsonb_build_object('product_id', p_product_id, 'idempotent_replay', true);
  end if;
  select * into v_product from public.pos_products
  where id = p_product_id and workspace_id = p_workspace_id and archived_at is null
  for update;
  if not found then raise exception 'product not found in this workspace'; end if;
  if p_resulting_qty is not null then
    if p_resulting_qty < 0 then raise exception 'resulting stock cannot be negative'; end if;
    v_resulting := p_resulting_qty;
    v_delta := v_resulting - coalesce(v_product.stock_quantity, 0);
  else
    if p_delta_qty = 0 then raise exception 'stock delta cannot be zero'; end if;
    if v_product.stock_quantity is null then
      raise exception 'product stock is untracked — set an explicit resulting quantity';
    end if;
    v_delta := p_delta_qty;
    v_resulting := v_product.stock_quantity + v_delta;
    if v_resulting < 0 then raise exception 'adjustment would make stock negative'; end if;
  end if;
  update public.pos_products
  set stock_quantity = v_resulting, updated_at = now() where id = p_product_id;
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id, actor_id)
  values (p_workspace_id, p_idempotency_key, 'adjust_pos_inventory', v_hash,
          p_product_id, auth.uid());
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, before, after)
  values (p_workspace_id, auth.uid(), 'pos.inventory_adjusted', 'pos_product', p_product_id,
          jsonb_build_object('stock_quantity', v_product.stock_quantity),
          jsonb_build_object('stock_quantity', v_resulting, 'delta', v_delta,
                             'reason', btrim(p_reason)));
  return jsonb_build_object('product_id', p_product_id,
    'stock_quantity', v_resulting, 'delta', v_delta);
end $$;
revoke execute on function
  public.adjust_pos_inventory(uuid, uuid, int, int, text, text) from public, anon;
grant execute on function
  public.adjust_pos_inventory(uuid, uuid, int, int, text, text) to authenticated;

-- ------------------------------------------------- atomic recurring mark-paid
create or replace function public.mark_recurring_paid(
  p_item_id uuid, p_paid_on date default current_date)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_item record; v_tx_id uuid; v_key text; v_type text; v_sign int; v_next date;
begin
  select * into v_item from public.recurring_items where id = p_item_id for update;
  if not found then raise exception 'recurring item not found'; end if;
  if not public.is_workspace_writer(v_item.workspace_id) then
    raise exception 'not a workspace writer';
  end if;
  if v_item.archived_at is not null then raise exception 'recurring item is archived'; end if;
  if v_item.account_id is null then
    raise exception 'set an account on this item before marking it paid';
  end if;
  v_key := 'recurring:' || v_item.id::text || ':' || v_item.next_due_on::text;
  perform pg_advisory_xact_lock(hashtext(v_item.workspace_id::text), hashtext(v_key));
  select id into v_tx_id from public.transactions
  where workspace_id = v_item.workspace_id and idempotency_key = v_key;
  if found then return v_tx_id; end if; -- exact replay: schedule already advanced atomically
  v_type := case when v_item.kind = 'income' then 'income' else 'expense' end;
  v_sign := case when v_type = 'income' then 1 else -1 end;
  if not exists (select 1 from public.financial_accounts
                 where id = v_item.account_id and workspace_id = v_item.workspace_id
                   and archived_at is null) then
    raise exception 'account not found, archived, or in another workspace';
  end if;
  insert into public.transactions (workspace_id, type, category_id, occurred_on,
    description, idempotency_key, payload_hash, created_by)
  values (v_item.workspace_id, v_type, v_item.category_id, p_paid_on, v_item.name,
    v_key, md5('recurring_paid|' || v_item.id || '|' || v_item.next_due_on
               || '|' || v_item.amount_paise || '|' || p_paid_on), auth.uid())
  returning id into v_tx_id;
  insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
  values (v_item.workspace_id, v_tx_id, v_item.account_id, v_sign * v_item.amount_paise);
  v_next := (v_item.next_due_on + case v_item.frequency
               when 'weekly' then interval '7 days'
               when 'yearly' then interval '1 year'
               else interval '1 month' end)::date; -- Postgres clamps month ends
  perform set_config('orbis.suppress_direct_audit', 'on', true);
  update public.recurring_items
  set last_paid_on = p_paid_on, next_due_on = v_next, updated_at = now()
  where id = v_item.id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_item.workspace_id, auth.uid(), 'recurring.paid', 'recurring_item', v_item.id,
          jsonb_build_object('transaction_id', v_tx_id, 'paid_on', p_paid_on,
                             'next_due_on', v_next));
  return v_tx_id;
end $$;
revoke execute on function public.mark_recurring_paid(uuid, date) from public, anon;
grant execute on function public.mark_recurring_paid(uuid, date) to authenticated;

-- ------------------------------------------------- Decision 05 legacy debts
-- Idempotent: only unlinked debts are migrated; originals preserved (only
-- account_id is set); excluded opening entry replaces the unlinked-debt
-- net-worth subtraction exactly. Outstanding > principal is reported for
-- manual correction (capitalized interest deferred), never guessed.
create or replace function public.migrate_legacy_debts(p_workspace_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_debt record; v_account_id uuid; v_tx_id uuid;
  v_migrated uuid[] := '{}'; v_manual jsonb := '[]'::jsonb; v_linked int;
begin
  if not public.is_workspace_writer(p_workspace_id) then
    raise exception 'not a workspace writer';
  end if;
  select count(*) into v_linked from public.debts
  where workspace_id = p_workspace_id and account_id is not null
    and archived_at is null;
  for v_debt in
    select * from public.debts
    where workspace_id = p_workspace_id and account_id is null
      and archived_at is null
    order by created_at for update
  loop
    if v_debt.outstanding_paise > v_debt.principal_paise then
      v_manual := v_manual || jsonb_build_object(
        'debt_id', v_debt.id,
        'reason', 'outstanding exceeds principal (capitalized interest deferred)');
      continue;
    end if;
    insert into public.financial_accounts (workspace_id, name, account_type, kind)
    values (p_workspace_id,
            coalesce(v_debt.name, v_debt.counterparty, 'Loan') || ' (loan)',
            'loan', 'liability')
    returning id into v_account_id;
    update public.debts set account_id = v_account_id, updated_at = now()
    where id = v_debt.id;
    if v_debt.outstanding_paise > 0 then
      insert into public.transactions (workspace_id, type, occurred_on, description,
        notes, idempotency_key, created_by, debt_id)
      values (p_workspace_id, 'opening',
        (now() at time zone coalesce(
          (select timezone from public.workspaces where id = p_workspace_id),
          'Asia/Kolkata'))::date,
        'Opening loan balance — ' || coalesce(v_debt.name, v_debt.counterparty, 'Loan')
          || ' (legacy migration)',
        'Legacy debt migration: excluded opening entry; net worth unchanged.',
        'legacy-debt-migration:' || v_debt.id::text, auth.uid(), v_debt.id)
      returning id into v_tx_id;
      insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
      values (p_workspace_id, v_tx_id, v_account_id, -v_debt.outstanding_paise);
    end if;
    v_migrated := v_migrated || v_debt.id;
    insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
    values (p_workspace_id, auth.uid(), 'debt.legacy_migrated', 'debt', v_debt.id,
            jsonb_build_object('account_id', v_account_id,
                               'outstanding_paise', v_debt.outstanding_paise));
  end loop;
  return jsonb_build_object(
    'migrated_debt_ids', to_jsonb(v_migrated),
    'already_linked_count', v_linked,
    'manual_correction', v_manual);
end $$;
revoke execute on function public.migrate_legacy_debts(uuid) from public, anon;
grant execute on function public.migrate_legacy_debts(uuid) to authenticated;

-- ------------------------------------------------- 06.7 goals deadline sync
-- Domain/app use `deadline`; the original column is `target_date`. Keep both
-- in sync whichever side a writer sets.
create or replace function public.sync_goal_deadline()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.deadline is not null and new.target_date is null then
    new.target_date := new.deadline;
  elsif new.target_date is not null and new.deadline is null then
    new.deadline := new.target_date;
  end if;
  return new;
end $$;
revoke execute on function public.sync_goal_deadline() from public, anon, authenticated;
drop trigger if exists goals_sync_deadline on public.goals;
create trigger goals_sync_deadline before insert or update on public.goals
  for each row execute function public.sync_goal_deadline();
