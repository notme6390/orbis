-- ORBIS One: owner transfers between a business workspace and a personal workspace.
-- Two workspace-scoped transaction headers + one group row, posted atomically.
-- Sole-proprietor classification only: draw = drawings (not expense/income),
-- contribution = capital introduced (not revenue/expense). See ADR-009/010.

create table public.owner_transfer_groups (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('draw', 'contribution')),
  classification text not null check (classification in ('drawings', 'capital_introduced')),
  actor_id uuid not null references auth.users (id),
  source_workspace_id uuid not null references public.workspaces (id),
  destination_workspace_id uuid not null references public.workspaces (id),
  source_account_id uuid not null,
  destination_account_id uuid not null,
  amount_paise bigint not null check (amount_paise > 0),
  currency text not null default 'INR' check (currency = 'INR'),
  occurred_on date not null,
  status text not null default 'posted' check (status in ('posted', 'reversed')),
  reversal_of_group_id uuid references public.owner_transfer_groups (id),
  reversal_reason text,
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  payload_hash text,
  created_at timestamptz not null default now(),
  unique (actor_id, idempotency_key),
  check (source_workspace_id <> destination_workspace_id),
  check ((kind = 'draw' and classification = 'drawings')
      or (kind = 'contribution' and classification = 'capital_introduced')),
  foreign key (source_account_id, source_workspace_id)
    references public.financial_accounts (id, workspace_id),
  foreign key (destination_account_id, destination_workspace_id)
    references public.financial_accounts (id, workspace_id)
);
create index owner_transfer_groups_source_idx on public.owner_transfer_groups (source_workspace_id);
create index owner_transfer_groups_destination_idx on public.owner_transfer_groups (destination_workspace_id);

alter table public.transactions
  add constraint transactions_transfer_group_fk
  foreign key (transfer_group_id) references public.owner_transfer_groups (id);

alter table public.owner_transfer_groups enable row level security;

-- The group row names BOTH workspaces/accounts, so reading it requires membership
-- in both. Business-only staff (cashier/manager/admin) can never see it, and thus
-- learn nothing about the personal workspace. No client writes: RPCs only.
create policy owner_transfer_groups_select_both on public.owner_transfer_groups
  for select to authenticated
  using (public.is_workspace_member(source_workspace_id)
         and public.is_workspace_member(destination_workspace_id));

-- Internal poster shared by post/reverse. Not granted to clients.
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
  if (select count(*) from public.financial_accounts
      where (id = p_source_account_id and workspace_id = p_source_workspace_id and archived_at is null)
         or (id = p_destination_account_id and workspace_id = p_destination_workspace_id and archived_at is null)) <> 2 then
    raise exception 'both accounts must be active accounts in their stated workspaces';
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
  text, uuid, uuid, uuid, uuid, bigint, date, text, uuid, text) from public, anon, authenticated;

create or replace function public.post_owner_transfer(
  p_kind text, p_source_workspace_id uuid, p_source_account_id uuid,
  p_destination_workspace_id uuid, p_destination_account_id uuid,
  p_amount_paise bigint, p_occurred_on date, p_idempotency_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
begin
  return public._post_owner_transfer_internal(p_kind, p_source_workspace_id, p_source_account_id,
    p_destination_workspace_id, p_destination_account_id, p_amount_paise, p_occurred_on,
    p_idempotency_key, null, null);
end $$;

-- Reversal = a new group moving the money back (same kind, sides swapped), reason required.
-- Original group/headers are marked reversed, never edited or deleted. Note: this can
-- legitimately drive a recorded balance negative if the money was already spent;
-- the UI must warn (Phase 0 decision: allow with visible flag).
create or replace function public.reverse_owner_transfer(
  p_group_id uuid, p_reason text, p_idempotency_key text,
  p_occurred_on date default current_date)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_orig record; v_new_id uuid;
begin
  if p_reason is null or btrim(p_reason) = '' then raise exception 'reversal reason is required'; end if;
  select * into v_orig from public.owner_transfer_groups where id = p_group_id for update;
  if not found then raise exception 'owner transfer group not found'; end if;
  if v_orig.status = 'reversed' then raise exception 'owner transfer already reversed'; end if;
  if v_orig.reversal_of_group_id is not null then
    raise exception 'a reversal group cannot be reversed; post a new transfer';
  end if;
  -- A draw reversal moves personal -> business, which the kind/type check in the
  -- internal poster would reject as a 'draw'. Post it as the opposite kind instead:
  -- reversing a draw is recorded as a contribution-shaped movement linked to the
  -- original group, and vice versa. Classification follows the movement direction.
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

-- Consolidated external flows for an owner of both workspaces: owner transfers and
-- openings eliminated. SECURITY INVOKER on purpose: RLS limits rows to workspaces
-- the caller belongs to, so staff calling this only ever aggregate business rows.
create or replace function public.consolidated_external_flows(
  p_workspace_ids uuid[], p_from date, p_to date)
returns table (external_receipts_paise bigint, external_outflows_paise bigint)
language sql stable security invoker set search_path = '' as $$
  select
    coalesce(sum(e.amount_paise) filter (
      where t.type in ('income', 'refund', 'sale')), 0)::bigint,
    coalesce(-sum(e.amount_paise) filter (
      where t.type in ('expense', 'business_expense')), 0)::bigint
  from public.transactions t
  join public.entries e on e.transaction_id = t.id
  where t.workspace_id = any (p_workspace_ids)
    and t.occurred_on >= p_from and t.occurred_on < p_to
    and t.status = 'posted'
$$;

revoke execute on function
  public.post_owner_transfer(text, uuid, uuid, uuid, uuid, bigint, date, text),
  public.reverse_owner_transfer(uuid, text, text, date),
  public.consolidated_external_flows(uuid[], date, date)
  from public, anon;
grant execute on function
  public.post_owner_transfer(text, uuid, uuid, uuid, uuid, bigint, date, text),
  public.reverse_owner_transfer(uuid, text, text, date),
  public.consolidated_external_flows(uuid[], date, date)
  to authenticated;
