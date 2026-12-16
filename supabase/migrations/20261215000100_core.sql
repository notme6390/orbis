-- ORBIS core: identity, workspaces, memberships, ledger (shared by Money/POS/One).
-- Money is integer paise (bigint). Balances are always derived from entries; no balance column.
-- RLS is deny-by-default: every table enables RLS and only the policies below grant access.
-- Ledger writes go through SECURITY DEFINER RPCs that re-check membership/role in-function
-- (definer is required because transactions/entries/audit_records intentionally have no
-- direct INSERT/UPDATE/DELETE policies, so clients cannot forge or edit history).

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- profiles
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text check (display_name is null or char_length(display_name) between 1 and 120),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- workspaces
create table public.workspaces (
  id uuid primary key default gen_random_uuid(),
  type text not null check (type in ('personal', 'business')),
  name text not null check (char_length(btrim(name)) between 1 and 120),
  currency text not null default 'INR' check (currency = 'INR'), -- INR-only MVP; widen deliberately later
  timezone text not null default 'Asia/Kolkata',
  created_by uuid not null references auth.users (id),
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.workspace_memberships (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null check (role in ('owner', 'admin', 'manager', 'cashier', 'member', 'viewer')),
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
create index workspace_memberships_user_idx on public.workspace_memberships (user_id);

-- Role validity depends on workspace type, so it cannot be a plain CHECK.
-- personal: owner/member/viewer. business: owner/admin/manager/cashier.
create or replace function public.validate_membership_role()
returns trigger language plpgsql set search_path = '' as $$
declare v_type text;
begin
  select type into v_type from public.workspaces where id = new.workspace_id;
  if v_type is null then raise exception 'workspace not found'; end if;
  if v_type = 'personal' and new.role not in ('owner', 'member', 'viewer') then
    raise exception 'role % is not valid for a personal workspace', new.role;
  end if;
  if v_type = 'business' and new.role not in ('owner', 'admin', 'manager', 'cashier') then
    raise exception 'role % is not valid for a business workspace', new.role;
  end if;
  return new;
end $$;
create trigger workspace_memberships_validate_role
  before insert or update of role, workspace_id on public.workspace_memberships
  for each row execute function public.validate_membership_role();

-- ------------------------------------------------------- RLS helper functions
-- SECURITY DEFINER so policies can consult memberships without recursive RLS.
-- Fixed empty search_path + fully-qualified names prevent search_path hijacking.
-- Grants: EXECUTE to authenticated only (revoked from public/anon below).
create or replace function public.workspace_role(p_workspace_id uuid)
returns text language sql stable security definer set search_path = '' as $$
  select role from public.workspace_memberships
  where workspace_id = p_workspace_id and user_id = auth.uid()
$$;

create or replace function public.is_workspace_member(p_workspace_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.workspace_memberships
    where workspace_id = p_workspace_id and user_id = auth.uid()
  )
$$;

create or replace function public.has_workspace_role(p_workspace_id uuid, p_roles text[])
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.workspace_memberships
    where workspace_id = p_workspace_id and user_id = auth.uid() and role = any (p_roles)
  )
$$;

-- "Writer" = may post/edit financial data (not cashier, not viewer).
create or replace function public.is_workspace_writer(p_workspace_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select public.has_workspace_role(p_workspace_id, array['owner','admin','manager','member'])
$$;

revoke execute on function public.workspace_role(uuid),
  public.is_workspace_member(uuid),
  public.has_workspace_role(uuid, text[]),
  public.is_workspace_writer(uuid),
  public.validate_membership_role() from public, anon;
grant execute on function public.workspace_role(uuid),
  public.is_workspace_member(uuid),
  public.has_workspace_role(uuid, text[]),
  public.is_workspace_writer(uuid) to authenticated;

-- ------------------------------------------------------------ financial accounts
create table public.financial_accounts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  account_type text not null check (account_type in ('cash', 'bank', 'wallet', 'savings', 'credit_card')),
  kind text not null check (kind in ('asset', 'liability')),
  currency text not null default 'INR' check (currency = 'INR'),
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((account_type = 'credit_card') = (kind = 'liability')),
  unique (id, workspace_id)
);
create index financial_accounts_workspace_idx on public.financial_accounts (workspace_id) where archived_at is null;

-- ---------------------------------------------------------------- categories
create table public.categories (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  kind text not null check (kind in ('income', 'expense')),
  is_system boolean not null default false,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id)
);
create unique index categories_active_name_uidx
  on public.categories (workspace_id, kind, lower(btrim(name))) where archived_at is null;

-- ---------------------------------------------------------------- ledger
-- One header per workspace (Orbis One posts two headers linked by transfer_group_id).
-- transfer_group_id gets its FK in the One migration (owner_transfer_groups).
create table public.transactions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  type text not null check (type in (
    'opening', 'income', 'expense', 'transfer', 'refund', 'reversal',
    'sale', 'business_expense',
    'owner_draw_out', 'owner_draw_in',
    'owner_contribution_out', 'owner_contribution_in')),
  category_id uuid,
  occurred_on date not null,
  description text check (description is null or char_length(description) <= 300),
  notes text check (notes is null or char_length(notes) <= 2000),
  status text not null default 'posted' check (status in ('posted', 'reversed')),
  reversal_of_id uuid references public.transactions (id),
  related_transaction_id uuid references public.transactions (id), -- e.g. refund -> original expense
  transfer_group_id uuid,
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  payload_hash text, -- detects same-key/different-payload retries
  created_by uuid not null references auth.users (id),
  created_at timestamptz not null default now(),
  unique (workspace_id, idempotency_key),
  unique (id, workspace_id),
  foreign key (category_id, workspace_id) references public.categories (id, workspace_id),
  check (type <> 'reversal' or reversal_of_id is not null),
  check (type = 'reversal' or reversal_of_id is null)
);
create index transactions_workspace_date_idx on public.transactions (workspace_id, occurred_on desc, created_at desc);
create index transactions_transfer_group_idx on public.transactions (transfer_group_id) where transfer_group_id is not null;

create table public.entries (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  transaction_id uuid not null,
  account_id uuid not null,
  amount_paise bigint not null check (amount_paise <> 0), -- signed; liability owed = negative
  created_at timestamptz not null default now(),
  -- Composite FKs make cross-workspace entries structurally impossible.
  foreign key (transaction_id, workspace_id) references public.transactions (id, workspace_id) on delete cascade,
  foreign key (account_id, workspace_id) references public.financial_accounts (id, workspace_id)
);
create index entries_account_idx on public.entries (account_id);
create index entries_transaction_idx on public.entries (transaction_id);
create index entries_workspace_idx on public.entries (workspace_id);

-- ---------------------------------------------------------------- audit (append-only)
create table public.audit_records (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid references public.workspaces (id) on delete set null,
  actor_id uuid references auth.users (id),
  action text not null,
  entity_type text not null,
  entity_id uuid,
  before jsonb,
  after jsonb,
  created_at timestamptz not null default now()
);
create index audit_records_workspace_idx on public.audit_records (workspace_id, created_at desc);

-- Derived balances. security_invoker so the caller's RLS applies (no leak via view owner).
create view public.account_balances with (security_invoker = true) as
select a.id as account_id, a.workspace_id, a.name, a.account_type, a.kind, a.currency,
       coalesce(sum(e.amount_paise), 0)::bigint as balance_paise
from public.financial_accounts a
left join public.entries e on e.account_id = a.id
group by a.id;

-- ---------------------------------------------------------------- RLS
alter table public.profiles enable row level security;
alter table public.workspaces enable row level security;
alter table public.workspace_memberships enable row level security;
alter table public.financial_accounts enable row level security;
alter table public.categories enable row level security;
alter table public.transactions enable row level security;
alter table public.entries enable row level security;
alter table public.audit_records enable row level security;

create policy profiles_select_own on public.profiles for select to authenticated using (id = auth.uid());
create policy profiles_update_own on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());
-- INSERT via handle_new_user trigger only; no client insert/delete policy.

create policy workspaces_select_member on public.workspaces for select to authenticated
  using (public.is_workspace_member(id));
create policy workspaces_update_owner_admin on public.workspaces for update to authenticated
  using (public.has_workspace_role(id, array['owner','admin']))
  with check (public.has_workspace_role(id, array['owner','admin']));
-- INSERT/DELETE via create_workspace RPC only (workspace + owner membership must be atomic).

create policy memberships_select_member on public.workspace_memberships for select to authenticated
  using (public.is_workspace_member(workspace_id));
-- INSERT/UPDATE/DELETE via membership RPCs only (owner-gated, last-owner protected).

create policy accounts_select_member on public.financial_accounts for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy accounts_write_writer on public.financial_accounts for insert to authenticated
  with check (public.is_workspace_writer(workspace_id));
create policy accounts_update_writer on public.financial_accounts for update to authenticated
  using (public.is_workspace_writer(workspace_id)) with check (public.is_workspace_writer(workspace_id));
-- No DELETE: archive instead (history must keep its account).

create policy categories_select_member on public.categories for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy categories_write_writer on public.categories for insert to authenticated
  with check (public.is_workspace_writer(workspace_id) and is_system = false);
create policy categories_update_writer on public.categories for update to authenticated
  using (public.is_workspace_writer(workspace_id)) with check (public.is_workspace_writer(workspace_id));

-- Ledger + audit: read-only for clients. All writes via RPCs below.
create policy transactions_select_member on public.transactions for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy entries_select_member on public.entries for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy audit_select_privileged on public.audit_records for select to authenticated
  using (workspace_id is not null
         and public.has_workspace_role(workspace_id, array['owner','admin','manager']));
-- Deliberately NO insert/update/delete policies on transactions, entries, audit_records.

-- ------------------------------------------------- signup bootstrap trigger
-- SECURITY DEFINER: runs in the auth signup transaction, before the user can act.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_workspace_id uuid;
begin
  insert into public.profiles (id, display_name)
  values (new.id, nullif(new.raw_user_meta_data ->> 'display_name', ''))
  on conflict (id) do nothing;
  insert into public.workspaces (type, name, created_by)
  values ('personal', 'Personal', new.id) returning id into v_workspace_id;
  insert into public.workspace_memberships (workspace_id, user_id, role)
  values (v_workspace_id, new.id, 'owner');
  return new;
end $$;
revoke execute on function public.handle_new_user() from public, anon, authenticated;
create trigger on_auth_user_created
  after insert on auth.users for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------- RPCs
-- All RPCs: SECURITY DEFINER (see header) + explicit auth.uid() checks + fixed search_path.
-- Idempotency: same (workspace, key) + same payload_hash returns the original row;
-- same key + different payload raises. payload_hash is md5 of the canonical inputs
-- (collision resistance is not a security requirement here; it only detects misuse).

create or replace function public.create_workspace(p_type text, p_name text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  if p_type not in ('personal', 'business') then raise exception 'invalid workspace type'; end if;
  insert into public.workspaces (type, name, created_by)
  values (p_type, btrim(p_name), auth.uid()) returning id into v_id;
  insert into public.workspace_memberships (workspace_id, user_id, role)
  values (v_id, auth.uid(), 'owner');
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id)
  values (v_id, auth.uid(), 'workspace.created', 'workspace', v_id);
  return v_id;
end $$;

create or replace function public.set_workspace_member(p_workspace_id uuid, p_user_id uuid, p_role text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.has_workspace_role(p_workspace_id, array['owner']) then
    raise exception 'only the workspace owner can manage members';
  end if;
  if p_user_id = auth.uid() and p_role <> 'owner' then
    raise exception 'owner cannot demote themselves';
  end if;
  insert into public.workspace_memberships (workspace_id, user_id, role)
  values (p_workspace_id, p_user_id, p_role)
  on conflict (workspace_id, user_id) do update set role = excluded.role;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'membership.set', 'workspace_membership', p_user_id,
          jsonb_build_object('role', p_role));
end $$;

create or replace function public.remove_workspace_member(p_workspace_id uuid, p_user_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_owners int;
begin
  if not public.has_workspace_role(p_workspace_id, array['owner']) then
    raise exception 'only the workspace owner can manage members';
  end if;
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

-- Opening balance is an 'opening' transaction (excluded from income/expense reports).
-- p_opening_balance_paise is the signed stored balance: assets >= 0 normally,
-- a credit card owed amount is passed negative.
create or replace function public.create_account_with_opening(
  p_workspace_id uuid, p_name text, p_account_type text, p_kind text,
  p_opening_balance_paise bigint default 0, p_opened_on date default current_date,
  p_idempotency_key text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_account_id uuid; v_tx_id uuid; v_hash text; v_existing record;
begin
  if not public.is_workspace_writer(p_workspace_id) then raise exception 'not a workspace writer'; end if;
  v_hash := md5(p_name || '|' || p_account_type || '|' || p_kind || '|' || p_opening_balance_paise);
  if p_idempotency_key is not null then
    select t.id, t.payload_hash, e.account_id into v_existing
    from public.transactions t join public.entries e on e.transaction_id = t.id
    where t.workspace_id = p_workspace_id and t.idempotency_key = p_idempotency_key;
    if found then
      if v_existing.payload_hash is distinct from v_hash then
        raise exception 'idempotency key reused with a different payload';
      end if;
      return v_existing.account_id;
    end if;
  end if;
  insert into public.financial_accounts (workspace_id, name, account_type, kind)
  values (p_workspace_id, btrim(p_name), p_account_type, p_kind) returning id into v_account_id;
  if p_opening_balance_paise <> 0 then
    insert into public.transactions (workspace_id, type, occurred_on, description,
      idempotency_key, payload_hash, created_by)
    values (p_workspace_id, 'opening', p_opened_on, 'Opening balance',
      coalesce(p_idempotency_key, 'opening:' || v_account_id::text), v_hash, auth.uid())
    returning id into v_tx_id;
    insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
    values (p_workspace_id, v_tx_id, v_account_id, p_opening_balance_paise);
  end if;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'account.created', 'financial_account', v_account_id,
          jsonb_build_object('name', p_name, 'account_type', p_account_type,
                             'opening_balance_paise', p_opening_balance_paise));
  return v_account_id;
end $$;

-- Single-entry posting: income / expense / refund / business_expense.
-- Sign is derived from type; p_amount_paise must be > 0.
create or replace function public.post_transaction(
  p_workspace_id uuid, p_type text, p_account_id uuid, p_category_id uuid,
  p_amount_paise bigint, p_occurred_on date, p_description text,
  p_idempotency_key text, p_related_transaction_id uuid default null, p_notes text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_tx_id uuid; v_hash text; v_existing record; v_sign int; v_cat_kind text;
begin
  if not public.is_workspace_writer(p_workspace_id) then raise exception 'not a workspace writer'; end if;
  if p_type not in ('income', 'expense', 'refund', 'business_expense') then
    raise exception 'post_transaction does not accept type %', p_type;
  end if;
  if p_amount_paise is null or p_amount_paise <= 0 then raise exception 'amount must be > 0'; end if;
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
  v_hash := md5(p_type || '|' || p_account_id || '|' || coalesce(p_category_id::text, '')
                || '|' || p_amount_paise || '|' || p_occurred_on);
  select id, payload_hash into v_existing from public.transactions
  where workspace_id = p_workspace_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return v_existing.id;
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

-- Atomic internal transfer: one header, two zero-sum entries (ADR-002, no link table).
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
  v_hash := md5('transfer|' || p_from_account_id || '|' || p_to_account_id
                || '|' || p_amount_paise || '|' || p_occurred_on);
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

-- Reversal-only corrections: negating entries + link; original marked 'reversed', never edited/deleted.
-- Sale and owner-transfer headers have dedicated reversal flows and are rejected here.
create or replace function public.reverse_transaction(
  p_transaction_id uuid, p_reason text, p_idempotency_key text,
  p_occurred_on date default current_date)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_orig record; v_tx_id uuid; v_existing record;
begin
  select * into v_orig from public.transactions where id = p_transaction_id for update;
  if not found then raise exception 'transaction not found'; end if;
  if not public.is_workspace_writer(v_orig.workspace_id) then raise exception 'not a workspace writer'; end if;
  select id into v_existing from public.transactions
  where workspace_id = v_orig.workspace_id and idempotency_key = p_idempotency_key;
  if found then return v_existing.id; end if;
  if v_orig.status = 'reversed' then raise exception 'transaction already reversed'; end if;
  if v_orig.type = 'reversal' then raise exception 'a reversal cannot be reversed; post a new transaction'; end if;
  if v_orig.type in ('sale', 'owner_draw_out', 'owner_draw_in',
                     'owner_contribution_out', 'owner_contribution_in') then
    raise exception 'type % must be reversed through its dedicated flow', v_orig.type;
  end if;
  insert into public.transactions (workspace_id, type, category_id, occurred_on, description,
    notes, reversal_of_id, idempotency_key, created_by)
  values (v_orig.workspace_id, 'reversal', v_orig.category_id, p_occurred_on,
    'Reversal of ' || v_orig.type, p_reason, v_orig.id, p_idempotency_key, auth.uid())
  returning id into v_tx_id;
  insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
  select workspace_id, v_tx_id, account_id, -amount_paise
  from public.entries where transaction_id = v_orig.id;
  update public.transactions set status = 'reversed' where id = v_orig.id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_orig.workspace_id, auth.uid(), 'transaction.reversed', 'transaction', v_orig.id,
          jsonb_build_object('reversal_id', v_tx_id, 'reason', p_reason));
  return v_tx_id;
end $$;

revoke execute on function
  public.create_workspace(text, text),
  public.set_workspace_member(uuid, uuid, text),
  public.remove_workspace_member(uuid, uuid),
  public.create_account_with_opening(uuid, text, text, text, bigint, date, text),
  public.post_transaction(uuid, text, uuid, uuid, bigint, date, text, text, uuid, text),
  public.post_transfer(uuid, uuid, uuid, bigint, date, text, text),
  public.reverse_transaction(uuid, text, text, date)
  from public, anon;
grant execute on function
  public.create_workspace(text, text),
  public.set_workspace_member(uuid, uuid, text),
  public.remove_workspace_member(uuid, uuid),
  public.create_account_with_opening(uuid, text, text, text, bigint, date, text),
  public.post_transaction(uuid, text, uuid, uuid, bigint, date, text, text, uuid, text),
  public.post_transfer(uuid, uuid, uuid, bigint, date, text, text),
  public.reverse_transaction(uuid, text, text, date)
  to authenticated;
