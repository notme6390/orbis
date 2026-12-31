-- Directive 028H.4 — Unified Financial Intelligence Database Integrity (Migration 20)
-- Addresses FI-72 (generic posting into FI counterparty balance accounts),
-- FI-72S (fi: idempotency-key prefix / settlement-reversal bypass),
-- FI-72A (archival of active pure FI counterparty balance accounts), and
-- FI-87 (owner transfers involving FI counterparty or non-liquid accounts).
-- LOCAL PREPARATION ONLY — NOT applied to orbis-schema-test, orbis-dev, or production.
-- Additive on top of frozen Migrations 1-19; preserves Migration 19 managed-debt
-- protection (entries_managed_debt_guard & FI-38), existing RPC signatures,
-- existing RLS policies (0 RLS policy changes), and historical records (no auto-repair).
begin;

-- ------------------------------------------------------------------ 1. Single-use FI entry authorization table
-- Unforgeable by clients (RLS enabled, zero policies, zero client privileges).
-- Populated only inside SECURITY DEFINER public.fi_post() (revoked from clients)
-- and atomically consumed (deleted) by public.guard_fi_counterparty_entry().
-- Immune to spoofed idempotency_key prefixes and spoofed session GUCs.
create table if not exists public.fi_entry_authorizations (
  transaction_id uuid not null,
  workspace_id uuid not null,
  account_id uuid not null,
  expected_amount_paise bigint not null check (expected_amount_paise <> 0),
  operation text not null,
  primary key (transaction_id, account_id),
  foreign key (transaction_id, workspace_id) references public.transactions (id, workspace_id) on delete cascade,
  foreign key (account_id, workspace_id) references public.financial_accounts (id, workspace_id)
);
alter table public.fi_entry_authorizations enable row level security;
revoke all on table public.fi_entry_authorizations from public, anon, authenticated;

-- ------------------------------------------------------------------ 2. Authoritative FI counterparty predicate
-- Returns true for:
--   (a) Pure FI balance accounts (financial_obligations.existing_debt_id IS NULL)
--   (b) FI balance accounts whose linked legacy debt is archived/missing
--   (c) Any account with account_type = 'receivable' (migration-18 FI mirror type)
-- Active legacy-debt-linked FI accounts remain governed by Migration 19's
-- entries_managed_debt_guard so there is zero double-guard conflict.
create or replace function public.fi_is_pure_counterparty_account(
  p_workspace_id uuid, p_account_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.financial_obligations o
    where o.workspace_id = p_workspace_id
      and o.balance_account_id = p_account_id
      and (
        o.existing_debt_id is null
        or not exists (
          select 1 from public.debts d
          where d.id = o.existing_debt_id
            and d.workspace_id = p_workspace_id
            and d.archived_at is null
        )
      )
  ) or exists (
    select 1 from public.financial_accounts a
    where a.id = p_account_id
      and a.workspace_id = p_workspace_id
      and a.account_type = 'receivable'
  );
$$;
revoke execute on function public.fi_is_pure_counterparty_account(uuid, uuid)
  from public, anon, authenticated;

-- ------------------------------------------------------------------ 3. Authoritative entries BEFORE INSERT guard (FI-72)
-- Trigger name 'entries_fi_counterparty_guard' executes before
-- 'entries_managed_debt_guard' (alphabetical trigger order).
-- Active legacy-debt-linked accounts return early to defer to Migration 19.
create or replace function public.guard_fi_counterparty_entry()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_ob_id uuid;
  v_ob_existing_debt_id uuid;
  v_ob_idem_key text;
  v_acct_type text;
  v_tx_type text;
  v_tx_reversal_of_id uuid;
  v_orig_entry bigint;
begin
  select o.id, o.existing_debt_id, o.idempotency_key
    into v_ob_id, v_ob_existing_debt_id, v_ob_idem_key
  from public.financial_obligations o
  where o.workspace_id = new.workspace_id
    and o.balance_account_id = new.account_id;

  if v_ob_id is not null and v_ob_existing_debt_id is not null then
    -- Active legacy debt stays under Migration 19 entries_managed_debt_guard.
    if exists (
      select 1 from public.debts d
      where d.id = v_ob_existing_debt_id
        and d.workspace_id = new.workspace_id
        and d.archived_at is null
    ) then
      return new;
    end if;
  end if;

  if v_ob_id is null then
    select a.account_type into v_acct_type
    from public.financial_accounts a
    where a.id = new.account_id
      and a.workspace_id = new.workspace_id;
    if v_acct_type is distinct from 'receivable' then
      return new;
    end if;
  end if;

  -- Path 1: single-use exact-bound authorization from internal public.fi_post().
  delete from public.fi_entry_authorizations
  where transaction_id = new.transaction_id
    and workspace_id = new.workspace_id
    and account_id = new.account_id
    and expected_amount_paise = new.amount_paise;
  if found then
    return new;
  end if;

  -- Path 2: safe historical recovery reversal of a pre-Migration-20 non-FI posting
  -- (e.g., incorrect transfer, income/expense, or owner transfer). Must exactly
  -- negate the original entry on this account; FI settlements and FI obligation
  -- openings are explicitly excluded (settlements use fi_reverse_settlement).
  select t.type, t.reversal_of_id
    into v_tx_type, v_tx_reversal_of_id
  from public.transactions t
  where t.id = new.transaction_id
    and t.workspace_id = new.workspace_id;

  if v_tx_type = 'reversal' and v_tx_reversal_of_id is not null then
    if not exists (
      select 1 from public.settlement_events se
      where se.workspace_id = new.workspace_id
        and se.transaction_id = v_tx_reversal_of_id
    ) and not (
      v_ob_id is not null and exists (
        select 1 from public.transactions ot
        where ot.id = v_tx_reversal_of_id
          and ot.workspace_id = new.workspace_id
          and ot.idempotency_key = 'fi:' || v_ob_idem_key || ':open'
      )
    ) then
      select sum(e.amount_paise) into v_orig_entry
      from public.entries e
      where e.workspace_id = new.workspace_id
        and e.transaction_id = v_tx_reversal_of_id
        and e.account_id = new.account_id;
      if v_orig_entry is not null and new.amount_paise = -v_orig_entry then
        return new;
      end if;
    end if;
  end if;

  raise exception 'This account is managed by Financial Intelligence. Use the People ledger workflow to record borrowing, lending, or settlements.';
end $$;
revoke execute on function public.guard_fi_counterparty_entry()
  from public, anon, authenticated;

drop trigger if exists entries_fi_counterparty_guard on public.entries;
create trigger entries_fi_counterparty_guard
  before insert on public.entries
  for each row execute function public.guard_fi_counterparty_entry();

-- ------------------------------------------------------------------ 3b. Active pure FI account archival guard (Phase A finding)
-- Reclassification of workspace_id/account_type/kind is already blocked by
-- guard_immutable_columns() (Migration 5). Archiving an active pure FI balance
-- account would remove it from fi_truebalance_snapshot().accounts while the
-- obligation remains active; block archival until settled/archived. Renaming
-- remains allowed.
create or replace function public.guard_fi_counterparty_archive()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.archived_at is null and new.archived_at is not null then
    if exists (
      select 1 from public.financial_obligations o
      where o.workspace_id = old.workspace_id
        and o.balance_account_id = old.id
        and o.existing_debt_id is null
        and o.status = 'active'
    ) then
      raise exception 'This account is linked to an active Financial Intelligence obligation and cannot be archived until settled.';
    end if;
  end if;
  return new;
end $$;
revoke execute on function public.guard_fi_counterparty_archive()
  from public, anon, authenticated;

drop trigger if exists financial_accounts_fi_archive_guard on public.financial_accounts;
create trigger financial_accounts_fi_archive_guard
  before update of archived_at on public.financial_accounts
  for each row execute function public.guard_fi_counterparty_archive();

-- ------------------------------------------------------------------ 4. Update internal public.fi_post()
-- Issues exact-bound single-use tokens in fi_entry_authorizations for pure FI
-- counterparty legs before inserting entries, and cleans up defensively after.
create or replace function public.fi_post(p_workspace_id uuid, p_type text, p_occurred_on date,
  p_description text, p_idempotency_key text,
  p_account_a uuid, p_amount_a bigint, p_account_b uuid, p_amount_b bigint, p_reversal_of uuid default null,
  p_debt_id uuid default null, p_principal_paise bigint default null, p_interest_paise bigint default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_tx uuid;
begin
  insert into public.transactions(workspace_id, type, occurred_on, description,
    reversal_of_id, idempotency_key, payload_hash, created_by, debt_id, principal_paise, interest_paise)
  values (p_workspace_id, p_type, p_occurred_on, p_description, p_reversal_of, p_idempotency_key,
    md5(p_type || '|' || p_account_a || '|' || p_amount_a || '|' || coalesce(p_account_b::text,'') || '|' || coalesce(p_amount_b::text,'')),
    auth.uid(), p_debt_id, p_principal_paise, p_interest_paise) returning id into v_tx;

  if p_amount_a <> 0 and public.fi_is_pure_counterparty_account(p_workspace_id, p_account_a) then
    insert into public.fi_entry_authorizations(transaction_id, workspace_id, account_id, expected_amount_paise, operation)
    values (v_tx, p_workspace_id, p_account_a, p_amount_a, p_type);
  end if;
  if p_account_b is not null and p_amount_b <> 0 and public.fi_is_pure_counterparty_account(p_workspace_id, p_account_b) then
    insert into public.fi_entry_authorizations(transaction_id, workspace_id, account_id, expected_amount_paise, operation)
    values (v_tx, p_workspace_id, p_account_b, p_amount_b, p_type);
  end if;

  if p_amount_a <> 0 then
    insert into public.entries(workspace_id, transaction_id, account_id, amount_paise)
    values (p_workspace_id, v_tx, p_account_a, p_amount_a);
  end if;
  if p_account_b is not null and p_amount_b <> 0 then
    insert into public.entries(workspace_id, transaction_id, account_id, amount_paise)
    values (p_workspace_id, v_tx, p_account_b, p_amount_b);
  end if;

  delete from public.fi_entry_authorizations where transaction_id = v_tx;
  return v_tx;
end $$;
revoke execute on function public.fi_post(uuid,text,date,text,text,uuid,bigint,uuid,bigint,uuid,uuid,bigint,bigint)
  from public, anon, authenticated;

-- ------------------------------------------------------------------ 5. Hardened generic posting RPCs (FI-72 + fi: prefix reserve)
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
     or p_idempotency_key like 'owner-transfer:%' or p_idempotency_key like 'refund:%'
     or p_idempotency_key like 'fi:%' then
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
  if public.fi_is_pure_counterparty_account(p_workspace_id, p_account_id) then
    raise exception 'This account is managed by Financial Intelligence. Use the People ledger workflow to record borrowing, lending, or settlements.';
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

create or replace function public.post_transfer(
  p_workspace_id uuid, p_from_account_id uuid, p_to_account_id uuid,
  p_amount_paise bigint, p_occurred_on date, p_description text, p_idempotency_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_tx_id uuid; v_hash text; v_existing record;
begin
  if not public.is_workspace_writer(p_workspace_id) then raise exception 'not a workspace writer'; end if;
  if p_idempotency_key like 'fi:%' then
    raise exception 'idempotency key prefix is reserved';
  end if;
  if p_amount_paise is null or p_amount_paise <= 0 then raise exception 'amount must be > 0'; end if;
  if p_from_account_id = p_to_account_id then raise exception 'source and destination must differ'; end if;
  if (select count(*) from public.financial_accounts
      where id in (p_from_account_id, p_to_account_id)
        and workspace_id = p_workspace_id and archived_at is null) <> 2 then
    raise exception 'both accounts must be active accounts in this workspace';
  end if;
  if public.fi_is_pure_counterparty_account(p_workspace_id, p_from_account_id)
     or public.fi_is_pure_counterparty_account(p_workspace_id, p_to_account_id) then
    raise exception 'This account is managed by Financial Intelligence. Use the People ledger workflow to record borrowing, lending, or settlements.';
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

create or replace function public.reverse_transaction(
  p_transaction_id uuid, p_reason text, p_idempotency_key text,
  p_occurred_on date default current_date)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_orig record; v_tx_id uuid; v_existing record; v_hash text;
begin
  select * into v_orig from public.transactions where id = p_transaction_id for update;
  if not found then raise exception 'transaction not found'; end if;
  if not public.is_workspace_writer(v_orig.workspace_id) then raise exception 'not a workspace writer'; end if;
  if p_idempotency_key like 'fi:%' then
    raise exception 'idempotency key prefix is reserved';
  end if;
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
  if exists (
    select 1 from public.settlement_events se
    where se.workspace_id = v_orig.workspace_id
      and se.transaction_id = v_orig.id
  ) then
    raise exception 'FI-managed settlement must be reversed through fi_reverse_settlement, not reverse_transaction';
  end if;
  if exists (
    select 1 from public.financial_obligations o
    where o.workspace_id = v_orig.workspace_id
      and o.existing_debt_id is null
      and v_orig.idempotency_key = 'fi:' || o.idempotency_key || ':open'
  ) then
    raise exception 'FI obligation creation cannot be reversed through reverse_transaction; record an offsetting settlement instead';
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

-- ------------------------------------------------------------------ 6. Hardened legacy debt RPCs (preserve Migration 19 FI-38 & ACLs)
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
    if not exists (
      select 1 from public.financial_accounts a
      where a.id = p_proceeds_account_id
        and a.workspace_id = p_workspace_id
        and a.kind = 'asset'
        and a.account_type in ('cash','bank','wallet','savings')
        and a.archived_at is null
        and not exists (select 1 from public.financial_obligations o where o.balance_account_id = a.id)
        and not exists (select 1 from public.debts d where d.account_id = a.id and d.archived_at is null)
    ) then
      raise exception 'proceeds account must be an active asset account in this workspace (cash, bank, wallet, or savings only)';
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
  -- FI-38: reject new payment into inconsistent debt/liability state.
  -- Idempotent replay above already returned; reversals unaffected.
  if (select coalesce(sum(amount_paise),0) from public.entries
      where workspace_id = p_workspace_id and account_id = v_debt.account_id)
     <> -v_debt.outstanding_paise then
    raise exception 'reconciliation required: debt outstanding does not match linked liability balance; no records were changed';
  end if;
  if not exists (
    select 1 from public.financial_accounts a
    where a.id = p_from_account_id
      and a.workspace_id = p_workspace_id
      and a.kind = 'asset'
      and a.account_type in ('cash','bank','wallet','savings')
      and a.archived_at is null
      and not exists (select 1 from public.financial_obligations o where o.balance_account_id = a.id)
      and not exists (select 1 from public.debts d where d.account_id = a.id and d.archived_at is null)
  ) then
    raise exception 'payment account must be an active asset account in this workspace (cash, bank, wallet, or savings only)';
  end if;
  if p_category_id is not null and not exists (
    select 1 from public.categories where id = p_category_id
      and workspace_id = p_workspace_id and kind = 'expense' and archived_at is null) then
    raise exception 'interest category must be an active expense category in this workspace';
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

-- ------------------------------------------------------------------ 7. FI-87 owner-transfer liquid-account eligibility
-- Validates BOTH source and destination accounts are active, in their stated
-- active workspaces, kind='asset', account_type in ('cash','bank','wallet','savings'),
-- NOT linked to any FI obligation, and NOT linked to an active managed debt.
-- reverse_owner_transfer() stays separate so historical groups remain reversible.
create or replace function public._post_owner_transfer_internal(
  p_kind text, p_source_workspace_id uuid, p_source_account_id uuid,
  p_destination_workspace_id uuid, p_destination_account_id uuid,
  p_amount_paise bigint, p_occurred_on date, p_idempotency_key text,
  p_reversal_of_group_id uuid, p_reversal_reason text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_group_id uuid; v_src_type text; v_dst_type text; v_hash text; v_existing record;
begin
  -- Owner of BOTH sides; admin/manager/cashier/member can never post or reverse.
  if not public.has_workspace_role(p_source_workspace_id, array['owner'])
     or not public.has_workspace_role(p_destination_workspace_id, array['owner']) then
    raise exception 'actor must be owner of both workspaces';
  end if;
  if p_amount_paise is null or p_amount_paise <= 0 then raise exception 'amount must be > 0'; end if;
  -- Direction must match workspace types: draw business->personal, contribution personal->business.
  if p_kind = 'draw' then
    if not exists (select 1 from public.workspaces where id = p_source_workspace_id and type = 'business')
       or not exists (select 1 from public.workspaces where id = p_destination_workspace_id and type = 'personal') then
      raise exception 'a draw moves business -> personal';
    end if;
    v_src_type := 'owner_draw_out'; v_dst_type := 'owner_draw_in';
  elsif p_kind = 'contribution' then
    if not exists (select 1 from public.workspaces where id = p_source_workspace_id and type = 'personal')
       or not exists (select 1 from public.workspaces where id = p_destination_workspace_id and type = 'business') then
      raise exception 'a contribution moves personal -> business';
    end if;
    v_src_type := 'owner_contribution_out'; v_dst_type := 'owner_contribution_in';
  else
    raise exception 'invalid owner transfer kind %', p_kind;
  end if;
  if exists (
    select 1 from public.workspaces
    where id in (p_source_workspace_id, p_destination_workspace_id)
      and archived_at is not null
  ) then
    raise exception 'workspace is archived and read-only';
  end if;
  if (select count(*) from public.financial_accounts
      where (id = p_source_account_id and workspace_id = p_source_workspace_id and archived_at is null)
         or (id = p_destination_account_id and workspace_id = p_destination_workspace_id and archived_at is null)) <> 2 then
    raise exception 'both accounts must be active accounts in their stated workspaces';
  end if;
  if (select count(*) from public.financial_accounts a
      where ((a.id = p_source_account_id and a.workspace_id = p_source_workspace_id)
          or (a.id = p_destination_account_id and a.workspace_id = p_destination_workspace_id))
        and a.archived_at is null
        and a.kind = 'asset'
        and a.account_type in ('cash','bank','wallet','savings')
        and not exists (select 1 from public.financial_obligations o where o.balance_account_id = a.id)
        and not exists (select 1 from public.debts d where d.account_id = a.id and d.archived_at is null)) <> 2 then
    raise exception 'owner transfer accounts must be active cash, bank, wallet, or savings accounts (not receivable, loan, credit card, debt, or Financial Intelligence counterparty accounts)';
  end if;

  v_hash := md5(p_kind || '|' || p_source_account_id || '|' || p_destination_account_id
                || '|' || p_amount_paise || '|' || p_occurred_on
                || '|' || coalesce(p_reversal_of_group_id::text, ''));
  select id, payload_hash into v_existing from public.owner_transfer_groups
  where actor_id = auth.uid() and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return v_existing.id;
  end if;

  insert into public.owner_transfer_groups (kind, classification, actor_id,
    source_workspace_id, destination_workspace_id, source_account_id, destination_account_id,
    amount_paise, occurred_on, reversal_of_group_id, reversal_reason,
    idempotency_key, payload_hash)
  values (p_kind,
    case when p_kind = 'draw' then 'drawings' else 'capital_introduced' end,
    auth.uid(), p_source_workspace_id, p_destination_workspace_id,
    p_source_account_id, p_destination_account_id, p_amount_paise, p_occurred_on,
    p_reversal_of_group_id, p_reversal_reason, p_idempotency_key, v_hash)
  returning id into v_group_id;

  insert into public.transactions (workspace_id, type, occurred_on, description,
    transfer_group_id, idempotency_key, created_by)
  values (p_source_workspace_id, v_src_type, p_occurred_on,
    case when p_kind = 'draw' then 'Owner draw' else 'Owner contribution' end,
    v_group_id, 'owner-transfer:' || p_idempotency_key || ':out', auth.uid());
  insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
  select p_source_workspace_id, t.id, p_source_account_id, -p_amount_paise
  from public.transactions t
  where t.workspace_id = p_source_workspace_id
    and t.idempotency_key = 'owner-transfer:' || p_idempotency_key || ':out';

  insert into public.transactions (workspace_id, type, occurred_on, description,
    transfer_group_id, idempotency_key, created_by)
  values (p_destination_workspace_id, v_dst_type, p_occurred_on,
    case when p_kind = 'draw' then 'Owner draw received' else 'Owner contribution received' end,
    v_group_id, 'owner-transfer:' || p_idempotency_key || ':in', auth.uid());
  insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
  select p_destination_workspace_id, t.id, p_destination_account_id, p_amount_paise
  from public.transactions t
  where t.workspace_id = p_destination_workspace_id
    and t.idempotency_key = 'owner-transfer:' || p_idempotency_key || ':in';

  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_source_workspace_id, auth.uid(), 'owner_transfer.posted', 'owner_transfer_group',
          v_group_id, jsonb_build_object('kind', p_kind, 'amount_paise', p_amount_paise,
                                         'reversal_of_group_id', p_reversal_of_group_id));
  return v_group_id;
end $$;
revoke execute on function public._post_owner_transfer_internal(
  text, uuid, uuid, uuid, uuid, bigint, date, text, uuid, text)
  from public, anon, authenticated;

-- ------------------------------------------------------------------ 8. Explicit privilege re-affirmation (zero widening)
revoke execute on function
  public.post_transaction(uuid, text, uuid, uuid, bigint, date, text, text, uuid, text),
  public.post_transfer(uuid, uuid, uuid, bigint, date, text, text),
  public.reverse_transaction(uuid, text, text, date),
  public.create_debt_with_liability(uuid, text, text, bigint, bigint, int, bigint, int, text, uuid, bigint),
  public.record_debt_payment(uuid, uuid, uuid, bigint, bigint, uuid, date, text)
  from public, anon;
grant execute on function
  public.post_transaction(uuid, text, uuid, uuid, bigint, date, text, text, uuid, text),
  public.post_transfer(uuid, uuid, uuid, bigint, date, text, text),
  public.reverse_transaction(uuid, text, text, date),
  public.create_debt_with_liability(uuid, text, text, bigint, bigint, int, bigint, int, text, uuid, bigint),
  public.record_debt_payment(uuid, uuid, uuid, bigint, bigint, uuid, date, text)
  to authenticated;

commit;
