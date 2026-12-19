-- Migration 11: concurrent mark_recurring_paid duplicate fix.
-- Live acceptance run mxt9452k: two concurrent calls for same due date
-- posted twice. Row lock serializes, but idempotency key derived from
-- mutable next_due_on, so second caller saw advanced date, new key,
-- and posted next period early. Replay now detected via last_paid_on
-- + existing recurring transaction for that paid date.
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
  -- Concurrent duplicate: first caller advanced next_due_on and set
  -- last_paid_on = p_paid_on before releasing the row lock.
  if v_item.last_paid_on is not null and v_item.last_paid_on = p_paid_on then
    select id into v_tx_id from public.transactions
    where workspace_id = v_item.workspace_id
      and idempotency_key like 'recurring:' || v_item.id::text || ':%'
      and occurred_on = p_paid_on
    order by created_at desc limit 1;
    if found then return v_tx_id; end if;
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
