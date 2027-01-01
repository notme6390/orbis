-- Directive 028H.5A — Owner-Transfer Concurrent Idempotency (Migration 21)
-- Fixes FI-93 caught by genuine PostgreSQL 16.16 (028H.5 run 52927363651, Scenario 13):
--   _post_owner_transfer_internal() (inherited from Migration 4 20261215000400_one.sql)
--   omitted pg_advisory_xact_lock() before its owner_transfer_groups idempotency SELECT,
--   causing 2 of 3 genuinely concurrent identical retries to raise SQLSTATE 23505
--   (owner_transfer_groups_actor_id_idempotency_key_key) instead of returning the
--   winning group_id idempotently.
-- Inspection of live Migration 9 (20261218000300_orb_008_013.sql:116-187) also revealed
--   the exact same missing advisory lock in public.reverse_owner_transfer(), AND confirmed
--   that reverse_owner_transfer() inserts type='reversal' rows directly (bypassing
--   _post_owner_transfer_internal), so Migration 20's guard_fi_counterparty_entry() Path 2
--   already permits historical pre-M20 non-liquid owner-transfer reversal recovery without
--   modifying guard_fi_counterparty_entry() or weakening FI-87.
-- Deterministic lock ordering across both functions:
--   1. pg_advisory_xact_lock(hashtext('owner_transfer|' || coalesce(auth.uid()::text, '')), hashtext(p_idempotency_key))
--   2. (reverse_owner_transfer only) row lock owner_transfer_groups FOR UPDATE
--   No function locks owner_transfer_groups before acquiring the advisory lock -> deadlock-free.
-- Additive and forward-only. Migrations 1-20 remain byte-for-byte unchanged.
-- Zero RLS policy changes, zero constraint weakening, zero historical mutation.
begin;

-- ------------------------------------------------------------------ 1. FI-93 fix: _post_owner_transfer_internal()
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
  if p_idempotency_key is null or char_length(btrim(p_idempotency_key)) = 0
     or char_length(p_idempotency_key) > 200 then
    raise exception 'idempotency key is required';
  end if;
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

  -- FI-93: serialize concurrent calls sharing (actor_id, idempotency_key) only.
  perform pg_advisory_xact_lock(
    hashtext('owner_transfer|' || coalesce(auth.uid()::text, '')),
    hashtext(p_idempotency_key)
  );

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
  from public, anon, authenticated, service_role;

-- ------------------------------------------------------------------ 2. FI-93 fix: reverse_owner_transfer()
-- Identical advisory lock acquired BEFORE both the idempotency SELECT and FOR UPDATE row lock
-- so concurrent identical reversal retries return the winning reversal group_id idempotently,
-- concurrent collisions with post_owner_transfer() sharing (actor_id, idempotency_key) serialize
-- cleanly without 23505, and lock ordering stays strictly deadlock-free.
create or replace function public.reverse_owner_transfer(
  p_group_id uuid, p_reason text, p_idempotency_key text,
  p_occurred_on date default current_date)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_orig record; v_new_id uuid; v_existing record; v_hash text; r record; v_tx uuid;
begin
  if p_reason is null or btrim(p_reason) = '' then raise exception 'reversal reason is required'; end if;
  if p_idempotency_key is null or char_length(btrim(p_idempotency_key)) = 0
     or char_length(p_idempotency_key) > 200 then
    raise exception 'idempotency key is required';
  end if;

  -- FI-93: deterministic lock order: (1) advisory(actor, key) -> (2) row(p_group_id).
  perform pg_advisory_xact_lock(
    hashtext('owner_transfer|' || coalesce(auth.uid()::text, '')),
    hashtext(p_idempotency_key)
  );

  v_hash := md5('owner_transfer_reversal|' || p_group_id || '|' || p_occurred_on
                || '|' || btrim(p_reason));
  select id, payload_hash into v_existing from public.owner_transfer_groups
  where actor_id = auth.uid() and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return v_existing.id;
  end if;
  select * into v_orig from public.owner_transfer_groups where id = p_group_id for update;
  if not found then raise exception 'owner transfer group not found'; end if;
  if not public.has_workspace_role(v_orig.source_workspace_id, array['owner'])
     or not public.has_workspace_role(v_orig.destination_workspace_id, array['owner']) then
    raise exception 'actor must be owner of both workspaces';
  end if;
  if v_orig.status = 'reversed' then raise exception 'owner transfer already reversed'; end if;
  if v_orig.reversal_of_group_id is not null then
    raise exception 'a reversal group cannot be reversed; post a new transfer';
  end if;
  if p_occurred_on < v_orig.occurred_on then
    raise exception 'reversal date cannot be before the original transfer date';
  end if;
  if (select count(*) from public.transactions where transfer_group_id = v_orig.id) <> 2 then
    raise exception 'owner transfer group does not have exactly two transaction headers';
  end if;
  insert into public.owner_transfer_groups (kind, classification, actor_id,
    source_workspace_id, destination_workspace_id, source_account_id,
    destination_account_id, amount_paise, occurred_on, reversal_of_group_id,
    reversal_reason, idempotency_key, payload_hash)
  values (v_orig.kind, v_orig.classification, auth.uid(),
    v_orig.source_workspace_id, v_orig.destination_workspace_id,
    v_orig.source_account_id, v_orig.destination_account_id,
    v_orig.amount_paise, p_occurred_on, v_orig.id, btrim(p_reason),
    p_idempotency_key, v_hash)
  returning id into v_new_id;
  for r in
    select t.id, t.workspace_id, t.description, e.account_id, e.amount_paise
    from public.transactions t
    join public.entries e on e.transaction_id = t.id
    where t.transfer_group_id = v_orig.id
  loop
    insert into public.transactions (workspace_id, type, occurred_on, description,
      notes, reversal_of_id, transfer_group_id, idempotency_key, created_by)
    values (r.workspace_id, 'reversal', p_occurred_on,
      'Reversal: ' || r.description, btrim(p_reason), r.id, v_new_id,
      p_idempotency_key || ':' || r.workspace_id::text, auth.uid())
    returning id into v_tx;
    insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
    values (r.workspace_id, v_tx, r.account_id, -r.amount_paise);
  end loop;
  update public.owner_transfer_groups set status = 'reversed' where id = v_orig.id;
  update public.transactions set status = 'reversed' where transfer_group_id = v_orig.id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_orig.source_workspace_id, auth.uid(), 'owner_transfer.reversed',
          'owner_transfer_group', v_orig.id,
          jsonb_build_object('reversal_group_id', v_new_id, 'reason', btrim(p_reason)));
  return v_new_id;
end $$;
revoke execute on function public.reverse_owner_transfer(uuid, text, text, date)
  from public, anon;
grant execute on function public.reverse_owner_transfer(uuid, text, text, date)
  to authenticated;

commit;
