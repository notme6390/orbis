-- ORBIS ORB-008..013 fix-forward migration.
-- This section: ORB-009 recurring anchor-day drift. ORB-010 (CSV legacy
-- dedup) is domain/client only and needs no schema change.
-- Fix-forward only; earlier migrations untouched.

-- ------------------------------------------------- ORB-009 anchor day
-- Intended day-of-month for a recurring item. Without it, a clamped
-- month-end drifts permanently (31 Jan -> 28 Feb -> 28 Mar). Nullable for
-- legacy rows/clients: mark_recurring_paid falls back to the day of
-- next_due_on and persists that as the anchor on the next advance.
alter table public.recurring_items
  add column if not exists anchor_day integer;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'recurring_items_anchor_day_check'
      and conrelid = 'public.recurring_items'::regclass
  ) then
    alter table public.recurring_items
      add constraint recurring_items_anchor_day_check
      check (anchor_day is null or anchor_day between 1 and 31);
  end if;
end $$;

-- Backfill existing rows from their current due day (the best available
-- anchor; already-drifted rows keep their current day going forward).
-- Suppress the direct-CRUD audit trigger: this is a schema backfill,
-- not a user edit.
select set_config('orbis.suppress_direct_audit', 'on', false);
update public.recurring_items
set anchor_day = extract(day from next_due_on)::integer
where anchor_day is null;
select set_config('orbis.suppress_direct_audit', 'off', false);

-- mark_recurring_paid recreated (fix-forward) so the schedule advance aims
-- at anchor_day, clamped to the target month end:
--   monthly   31 Jan -> 28 Feb -> 31 Mar
--   quarterly 30 Nov -> 28 Feb (29 Feb leap) -> 30 May
--   yearly    29 Feb -> 28 Feb -> ... -> 29 Feb in the next leap year
-- Weekly advances by 7 days and ignores the anchor. Everything else
-- (writer check, idempotent replay, posting, audit) is unchanged from
-- the Directive 007A version.
create or replace function public.mark_recurring_paid(
  p_item_id uuid, p_paid_on date default current_date)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_item record; v_tx_id uuid; v_key text; v_type text; v_sign int;
  v_next date; v_anchor int; v_months int; v_month_start date; v_last_day int;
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
  v_anchor := coalesce(v_item.anchor_day,
                       extract(day from v_item.next_due_on)::integer);
  if v_item.frequency = 'weekly' then
    v_next := v_item.next_due_on + 7;
  else
    v_months := case v_item.frequency
                  when 'quarterly' then 3
                  when 'yearly' then 12
                  else 1 end;
    v_month_start := (date_trunc('month', v_item.next_due_on::timestamp)
                      + make_interval(months => v_months))::date;
    v_last_day := extract(day from (v_month_start + interval '1 month'
                                    - interval '1 day'))::integer;
    v_next := v_month_start + (least(v_anchor, v_last_day) - 1);
  end if;
  perform set_config('orbis.suppress_direct_audit', 'on', true);
  update public.recurring_items
  set last_paid_on = p_paid_on, next_due_on = v_next,
      anchor_day = v_anchor, updated_at = now()
  where id = v_item.id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_item.workspace_id, auth.uid(), 'recurring.paid', 'recurring_item', v_item.id,
          jsonb_build_object('transaction_id', v_tx_id, 'paid_on', p_paid_on,
                             'next_due_on', v_next, 'anchor_day', v_anchor));
  return v_tx_id;
end $$;
revoke execute on function public.mark_recurring_paid(uuid, date) from public, anon;
grant execute on function public.mark_recurring_paid(uuid, date) to authenticated;

-- ------------------------------------------------- ORB-011 owner reversal parity
-- Domain reverseOwnerTransfer keeps original kind/classification/direction
-- and posts type='reversal' negating headers. Previous SQL flipped
-- draw<->contribution (balances equal, classification wrong: reversing a
-- draw is not capital introduced) and returned existing group on ANY key
-- reuse. Fix-forward to domain parity + payload-mismatch rejection.
create or replace function public.reverse_owner_transfer(
  p_group_id uuid, p_reason text, p_idempotency_key text,
  p_occurred_on date default current_date)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_orig record; v_new_id uuid; v_existing record; v_hash text; r record; v_tx uuid;
begin
  if p_reason is null or btrim(p_reason) = '' then raise exception 'reversal reason is required'; end if;
  if p_idempotency_key is null or btrim(p_idempotency_key) = '' then
    raise exception 'idempotency key is required'; end if;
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
