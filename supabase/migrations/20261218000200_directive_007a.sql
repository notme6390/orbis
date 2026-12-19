-- ORBIS Directive 007A: customers + credit-note reversal.
-- Fix-forward only; migrations 1-7 untouched. Original invoice/refund/
-- credit-note rows remain immutable: reversal is a NEW record
-- (pos_refund_reversals), effective refund totals exclude refunds reversed
-- in payout_never_made / repayment_received modes. document_only voids the
-- document with NO ledger/stock movement and the refund stays effective.
-- Reversing a document alone never increases a cash balance.
-- Customer data is minimized (name + optional phone/email/notes),
-- workspace-isolated by RLS + composite FKs. GST not claimed.

-- ------------------------------------------------------------ customers
create table public.pos_customers (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  phone text not null default '' check (char_length(phone) <= 32),
  email text not null default '' check (char_length(email) <= 160),
  notes text not null default '' check (char_length(notes) <= 500),
  archived_at timestamptz,
  anonymized_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id)
);
create unique index pos_customers_phone_uidx on public.pos_customers (workspace_id, phone)
  where phone <> '' and archived_at is null;
create unique index pos_customers_email_uidx on public.pos_customers (workspace_id, lower(email))
  where email <> '' and archived_at is null;
create index pos_customers_search_idx on public.pos_customers (workspace_id, lower(name))
  where archived_at is null;

alter table public.pos_orders
  add column if not exists customer_id uuid,
  add column if not exists customer_snapshot jsonb;
alter table public.pos_orders
  add constraint pos_orders_customer_fk
  foreign key (customer_id, workspace_id)
  references public.pos_customers (id, workspace_id);

alter table public.pos_customers enable row level security;
-- All workspace members (incl. cashier at checkout) may read/search and
-- create customers; updates owner/admin/manager; delete owner/admin via
-- anonymize RPC (no direct delete policy).
create policy pos_customers_select_member on public.pos_customers for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager','cashier']));
create policy pos_customers_insert_member on public.pos_customers for insert to authenticated
  with check (public.has_workspace_role(workspace_id, array['owner','admin','manager','cashier']));
create policy pos_customers_update_manager on public.pos_customers for update to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']))
  with check (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
revoke all on public.pos_customers from anon, public;
grant select, insert, update on public.pos_customers to authenticated;

-- ------------------------------------------------------------ reversals
create table public.pos_refund_reversals (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  refund_id uuid not null unique,
  credit_note_id uuid not null,
  order_id uuid not null,
  mode text not null check (mode in ('document_only','payout_never_made','repayment_received')),
  reason text not null check (char_length(btrim(reason)) between 1 and 500),
  authorized_by uuid not null references auth.users (id),
  business_date date not null,
  settlement_account_id uuid,
  settlement_method text check (settlement_method is null
    or settlement_method in ('cash','upi','card','bank')),
  amount_paise bigint not null check (amount_paise >= 0),
  ledger_amount_paise bigint not null default 0 check (ledger_amount_paise >= 0),
  ledger_transaction_id uuid references public.transactions (id),
  stock_removed_quantity int not null default 0 check (stock_removed_quantity >= 0),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  payload_hash text not null,
  created_at timestamptz not null default now(),
  unique (workspace_id, idempotency_key),
  unique (id, workspace_id),
  foreign key (refund_id, workspace_id) references public.pos_refunds (id, workspace_id),
  foreign key (credit_note_id, workspace_id) references public.credit_notes (id, workspace_id),
  foreign key (order_id, workspace_id) references public.pos_orders (id, workspace_id),
  check (mode <> 'document_only' or ledger_amount_paise = 0),
  check (mode = 'document_only' or settlement_account_id is not null)
);
create index pos_refund_reversals_order_idx
  on public.pos_refund_reversals (workspace_id, order_id);
alter table public.pos_refund_reversals enable row level security;
create policy pos_refund_reversals_select_manager on public.pos_refund_reversals
  for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
revoke all on public.pos_refund_reversals from anon, public;
grant select on public.pos_refund_reversals to authenticated;

-- Archived-workspace + immutability guards (parity with migration 7).
do $$
declare t text;
begin
  foreach t in array array['pos_customers','pos_refund_reversals']
  loop
    execute format('drop trigger if exists %I on public.%I', t || '_reject_archived', t);
    execute format('create trigger %I before insert or update or delete
                    on public.%I for each row
                    execute function public.reject_archived_workspace_write()',
                   t || '_reject_archived', t);
  end loop;
end $$;
drop trigger if exists pos_refund_reversals_immutable on public.pos_refund_reversals;
create trigger pos_refund_reversals_immutable
  before update or delete on public.pos_refund_reversals
  for each row execute function public.guard_pos_refund_immutable();

-- Attach customer to an existing order (checkout UI calls immediately
-- after pos_checkout; snapshot freezes name/contact as issued).
create or replace function public.pos_attach_customer(
  p_order_id uuid, p_customer_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_order record; v_customer record;
begin
  select * into v_order from public.pos_orders where id = p_order_id for update;
  if not found then raise exception 'order not found'; end if;
  if not public.has_workspace_role(v_order.workspace_id,
      array['owner','admin','manager','cashier']) then
    raise exception 'not a member of this workspace';
  end if;
  if exists (select 1 from public.workspaces
             where id = v_order.workspace_id and archived_at is not null) then
    raise exception 'workspace is archived and read-only';
  end if;
  select * into v_customer from public.pos_customers
  where id = p_customer_id and workspace_id = v_order.workspace_id
    and archived_at is null;
  if not found then raise exception 'customer not found in this workspace'; end if;
  if v_order.customer_id is not null and v_order.customer_id <> p_customer_id then
    raise exception 'order already has a different customer';
  end if;
  update public.pos_orders
  set customer_id = p_customer_id,
      customer_snapshot = jsonb_build_object('name', v_customer.name,
        'phone', v_customer.phone, 'email', v_customer.email)
  where id = p_order_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_order.workspace_id, auth.uid(), 'pos.customer_attached', 'pos_order', p_order_id,
          jsonb_build_object('customer_id', p_customer_id));
  return jsonb_build_object('order_id', p_order_id, 'customer_id', p_customer_id);
end $$;

-- Delete = anonymize when order history exists; hard delete otherwise.
create or replace function public.pos_delete_customer(p_customer_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_customer record; v_history boolean;
begin
  select * into v_customer from public.pos_customers where id = p_customer_id for update;
  if not found then raise exception 'customer not found'; end if;
  if not public.has_workspace_role(v_customer.workspace_id, array['owner','admin']) then
    raise exception 'only owner/admin can delete customer records';
  end if;
  select exists (select 1 from public.pos_orders where customer_id = p_customer_id)
    into v_history;
  if v_history then
    update public.pos_customers
    set name = 'Deleted customer', phone = '', email = '', notes = '',
        archived_at = now(), anonymized_at = now(), updated_at = now()
    where id = p_customer_id;
  else
    delete from public.pos_customers where id = p_customer_id;
  end if;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_customer.workspace_id, auth.uid(),
          case when v_history then 'pos.customer_anonymized' else 'pos.customer_deleted' end,
          'pos_customer', p_customer_id, '{}'::jsonb);
  return jsonb_build_object('customer_id', p_customer_id, 'anonymized', v_history);
end $$;

-- Credit-note reversal RPC. See header for accounting modes.
create or replace function public.pos_reverse_credit_note(
  p_refund_id uuid, p_mode text, p_reason text, p_account_id uuid,
  p_settlement_method text, p_remove_restocked_stock boolean,
  p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_refund record; v_order record; v_hash text; v_existing record;
  v_business_date date; v_cutoff time; v_account uuid;
  v_tx_id uuid; v_ledger_amount bigint := 0; v_stock_removed int := 0;
  v_reversal_id uuid := gen_random_uuid(); r record;
  v_eff_total bigint; v_eff_discount bigint; v_eff_tax bigint; v_status text;
begin
  if p_mode not in ('document_only','payout_never_made','repayment_received') then
    raise exception 'invalid reversal mode';
  end if;
  if p_reason is null or btrim(p_reason) = '' then
    raise exception 'reversal reason is required';
  end if;
  if p_idempotency_key is null or char_length(p_idempotency_key) not between 1 and 200 then
    raise exception 'idempotency key is required';
  end if;
  select * into v_refund from public.pos_refunds where id = p_refund_id for update;
  if not found then raise exception 'refund not found'; end if;
  if not public.has_workspace_role(v_refund.workspace_id, array['owner','admin','manager']) then
    raise exception 'cashiers cannot reverse credit notes — owner/admin/manager only';
  end if;
  if exists (select 1 from public.workspaces
             where id = v_refund.workspace_id and archived_at is not null) then
    raise exception 'workspace is archived and read-only';
  end if;
  perform pg_advisory_xact_lock(hashtext(v_refund.workspace_id::text),
                                hashtext(p_idempotency_key));
  v_hash := md5('pos_refund_reversal|' || p_refund_id || '|' || p_mode || '|'
    || btrim(p_reason) || '|' || coalesce(p_account_id::text, '') || '|'
    || coalesce(p_settlement_method, '') || '|'
    || coalesce(p_remove_restocked_stock, false)::text);
  select * into v_existing from public.pos_refund_reversals
  where workspace_id = v_refund.workspace_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return jsonb_build_object('reversal_id', v_existing.id,
      'refund_id', p_refund_id, 'mode', v_existing.mode,
      'amount_paise', v_existing.amount_paise,
      'ledger_amount_paise', v_existing.ledger_amount_paise,
      'idempotent_replay', true);
  end if;
  if exists (select 1 from public.pos_refund_reversals where refund_id = p_refund_id) then
    raise exception 'credit note already reversed';
  end if;
  select * into v_order from public.pos_orders where id = v_refund.order_id for update;
  select business_day_cutoff into v_cutoff from public.business_profiles
  where workspace_id = v_refund.workspace_id;
  v_business_date := ((now() at time zone coalesce(
      (select timezone from public.workspaces where id = v_refund.workspace_id),
      'Asia/Kolkata')) - coalesce(v_cutoff, '00:00'::time))::date;
  if v_business_date < v_refund.business_date then
    raise exception 'reversal date cannot be before the refund date';
  end if;
  v_account := case when p_mode = 'payout_never_made'
                    then v_refund.settlement_account_id else p_account_id end;
  if p_mode = 'repayment_received' and p_account_id is null then
    raise exception 'repayment account is required';
  end if;
  if p_mode <> 'document_only' then
    if not exists (select 1 from public.financial_accounts
                   where id = v_account and workspace_id = v_refund.workspace_id
                     and kind = 'asset' and archived_at is null) then
      raise exception 'settlement account must be an active asset account in this workspace';
    end if;
    if v_refund.total_paise > 0 then
      insert into public.transactions (workspace_id, type, occurred_on, description,
        notes, reversal_of_id, idempotency_key, payload_hash, created_by)
      values (v_refund.workspace_id, 'reversal', v_business_date,
        case when p_mode = 'repayment_received'
             then 'Repayment received for reversed credit note ' || v_refund.credit_note_number
             else 'Correction: refund ' || v_refund.credit_note_number || ' payout never made' end,
        btrim(p_reason), v_refund.ledger_transaction_id,
        'refund-reversal:' || p_idempotency_key, v_hash, auth.uid())
      returning id into v_tx_id;
      insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
      values (v_refund.workspace_id, v_tx_id, v_account, v_refund.total_paise);
      v_ledger_amount := v_refund.total_paise;
    end if;
    if coalesce(p_remove_restocked_stock, false) then
      for r in select * from public.pos_refund_items
               where refund_id = p_refund_id and restocked_quantity > 0
               order by product_id for update
      loop
        update public.pos_products
        set stock_quantity = stock_quantity - r.restocked_quantity, updated_at = now()
        where id = r.product_id and workspace_id = v_refund.workspace_id
          and stock_quantity is not null and stock_quantity >= r.restocked_quantity;
        if not found then
          raise exception 'cannot remove restocked stock: insufficient on hand';
        end if;
        v_stock_removed := v_stock_removed + r.restocked_quantity;
      end loop;
    end if;
  end if;
  insert into public.pos_refund_reversals (id, workspace_id, refund_id,
    credit_note_id, order_id, mode, reason, authorized_by, business_date,
    settlement_account_id, settlement_method, amount_paise,
    ledger_amount_paise, ledger_transaction_id, stock_removed_quantity,
    idempotency_key, payload_hash)
  values (v_reversal_id, v_refund.workspace_id, p_refund_id,
    v_refund.credit_note_id, v_refund.order_id, p_mode, btrim(p_reason),
    auth.uid(), v_business_date,
    case when p_mode = 'document_only' then null else v_account end,
    case when p_mode = 'document_only' then null
         else coalesce(p_settlement_method, v_refund.settlement_method) end,
    v_refund.total_paise, v_ledger_amount, v_tx_id, v_stock_removed,
    p_idempotency_key, v_hash);
  if p_mode <> 'document_only' then
    select coalesce(sum(total_paise),0), coalesce(sum(discount_paise),0),
           coalesce(sum(tax_paise),0)
      into v_eff_total, v_eff_discount, v_eff_tax
    from public.pos_refunds
    where order_id = v_refund.order_id and status = 'posted'
      and id not in (select refund_id from public.pos_refund_reversals
                     where mode <> 'document_only');
    v_status := case when v_eff_total >= v_order.total_paise then 'refunded'
                     when v_eff_total > 0 then 'partially_refunded'
                     else 'completed' end;
    update public.pos_orders
    set status = v_status, refunded_paise = v_eff_total,
        refunded_discount_paise = v_eff_discount,
        refunded_tax_paise = v_eff_tax
    where id = v_refund.order_id;
    update public.pos_payments
    set status = case when v_status = 'refunded' then 'refunded'
                      when v_status = 'partially_refunded' then 'partially_refunded'
                      else 'recorded' end
    where order_id = v_refund.order_id;
    update public.pos_invoices
    set status = case when v_status = 'refunded' then 'credited'
                      when v_status = 'partially_refunded' then 'partially_credited'
                      else 'issued' end
    where order_id = v_refund.order_id;
  end if;
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id, actor_id)
  values (v_refund.workspace_id, p_idempotency_key, 'pos_reverse_credit_note',
          v_hash, v_reversal_id, auth.uid());
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_refund.workspace_id, auth.uid(), 'pos.credit_note_reversed',
          'pos_refund', p_refund_id,
          jsonb_build_object('credit_note_number', v_refund.credit_note_number,
            'mode', p_mode, 'amount_paise', v_refund.total_paise,
            'ledger_amount_paise', v_ledger_amount,
            'stock_removed_quantity', v_stock_removed,
            'reason', btrim(p_reason), 'business_date', v_business_date));
  return jsonb_build_object('reversal_id', v_reversal_id, 'refund_id', p_refund_id,
    'credit_note_number', v_refund.credit_note_number, 'mode', p_mode,
    'amount_paise', v_refund.total_paise, 'ledger_amount_paise', v_ledger_amount,
    'stock_removed_quantity', v_stock_removed, 'idempotent_replay', false);
end $$;

revoke execute on function
  public.pos_attach_customer(uuid, uuid),
  public.pos_delete_customer(uuid),
  public.pos_reverse_credit_note(uuid, text, text, uuid, text, boolean, text)
  from public, anon;
grant execute on function
  public.pos_attach_customer(uuid, uuid),
  public.pos_delete_customer(uuid),
  public.pos_reverse_credit_note(uuid, text, text, uuid, text, boolean, text)
  to authenticated;

-- Quarterly recurring advance (DB constraint already allowed 'quarterly';
-- mark_recurring_paid previously fell through to 1 month). Postgres
-- interval arithmetic clamps month ends / leap years.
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
               when 'quarterly' then interval '3 months'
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

-- pos_refund_partial / pos_refund_order recreated (fix-forward) so reversed
-- refunds no longer count toward remaining refundable quantity/amount.
create or replace function public.pos_refund_partial(
  p_order_id uuid, p_items jsonb, p_reason text, p_account_id uuid,
  p_settlement_method text, p_idempotency_key text,
  p_series text default 'CN', p_period_key text default '')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_order record; v_hash text; v_existing record; v_prior_refund record;
  v_business_date date; v_cutoff time; v_invoice_number text;
  v_settlement text; v_seq bigint; v_cn_number text;
  v_refund_id uuid := gen_random_uuid();
  v_credit_note_id uuid := gen_random_uuid();
  v_tx_id uuid; v_movement_id uuid;
  v_subtotal bigint := 0; v_discount bigint := 0; v_tax bigint := 0; v_total bigint := 0;
  v_previously bigint := 0; v_remaining bigint; v_fully boolean;
  v_items_snapshot jsonb := '[]'::jsonb; v_profile record; r record;
  v_cum_sub bigint; v_cum_disc bigint; v_cum_tax bigint;
  v_line_sub bigint; v_line_disc bigint; v_line_tax bigint; v_line_total bigint;
begin
  if p_reason is null or btrim(p_reason) = '' then
    raise exception 'refund reason is required';
  end if;
  if p_idempotency_key is null or char_length(p_idempotency_key) not between 1 and 200 then
    raise exception 'idempotency key is required';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'select at least one item to refund';
  end if;
  if p_settlement_method is not null
     and p_settlement_method not in ('cash','upi','card','bank') then
    raise exception 'invalid settlement method';
  end if;
  -- Serialize all refunds for this order (concurrent partials cannot both
  -- pass the remaining-quantity cap — Directive 006 Test C).
  select * into v_order from public.pos_orders where id = p_order_id for update;
  if not found then raise exception 'order not found'; end if;
  if not public.has_workspace_role(v_order.workspace_id, array['owner','admin','manager']) then
    raise exception 'cashiers cannot refund — owner/admin/manager only';
  end if;
  if exists (select 1 from public.workspaces
             where id = v_order.workspace_id and archived_at is not null) then
    raise exception 'workspace is archived and read-only';
  end if;
  perform pg_advisory_xact_lock(hashtext(v_order.workspace_id::text),
                                hashtext(p_idempotency_key));
  -- Canonical payload hash over aggregated selections (duplicates merged).
  select md5('pos_refund_partial|' || p_order_id || '|' || btrim(p_reason)
             || '|' || p_account_id || '|' || coalesce(p_settlement_method, '')
             || '|' || coalesce(p_series, 'CN') || '|' || coalesce(p_period_key, '')
             || '|' || coalesce(string_agg(
                  order_item_id || ':' || qty || ':' || restock_qty || ':' || condition,
                  ',' order by order_item_id), ''))
    into v_hash
  from (
    select (e ->> 'order_item_id') as order_item_id,
           sum((e ->> 'quantity')::int) as qty,
           sum(coalesce((e ->> 'restock_quantity')::int, 0)) as restock_qty,
           min(coalesce(e ->> 'condition', 'not_returned')) as condition
    from jsonb_array_elements(p_items) e
    group by e ->> 'order_item_id'
  ) agg;
  select payload_hash, result_id into v_existing from public.idempotency_keys
  where workspace_id = v_order.workspace_id and key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    select * into v_prior_refund from public.pos_refunds
    where workspace_id = v_order.workspace_id and idempotency_key = p_idempotency_key;
    if not found then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return jsonb_build_object('refund_id', v_prior_refund.id,
      'credit_note_number', v_prior_refund.credit_note_number,
      'order_id', p_order_id, 'total_paise', v_prior_refund.total_paise,
      'remaining_after_paise', v_prior_refund.remaining_after_paise,
      'refund_business_date', v_prior_refund.business_date,
      'idempotent_replay', true);
  end if;
  if v_order.status = 'refunded' then raise exception 'order already refunded'; end if;
  if v_order.status not in ('completed', 'partially_refunded') then
    raise exception 'only completed orders can be refunded';
  end if;
  select coalesce(sum(total_paise), 0) into v_previously
  from public.pos_refunds where order_id = p_order_id and status = 'posted'
    and id not in (select refund_id from public.pos_refund_reversals
                   where mode <> 'document_only');
  if v_order.refunded_paise is distinct from v_previously then
    raise exception 'legacy refund records are incomplete for this order';
  end if;
  if not exists (select 1 from public.financial_accounts
                 where id = p_account_id and workspace_id = v_order.workspace_id
                   and kind = 'asset' and archived_at is null) then
    raise exception 'refund account must be an active asset account in this workspace';
  end if;
  select business_day_cutoff into v_cutoff from public.business_profiles
  where workspace_id = v_order.workspace_id;
  v_business_date := ((now() at time zone coalesce(
      (select timezone from public.workspaces where id = v_order.workspace_id),
      'Asia/Kolkata')) - coalesce(v_cutoff, '00:00'::time))::date;
  if v_business_date < v_order.business_date then
    raise exception 'refund date cannot be before the sale date';
  end if;
  select method into v_settlement from public.pos_payments
  where order_id = p_order_id order by created_at limit 1;
  v_settlement := coalesce(p_settlement_method, v_settlement, 'cash');
  select invoice_number into v_invoice_number from public.pos_invoices
  where order_id = p_order_id;
  -- Lock order items, then products to restock (ID order, deadlock-safe).
  perform 1 from public.pos_order_items
  where order_id = p_order_id order by id for update;
  perform 1 from public.pos_products p
  where p.workspace_id = v_order.workspace_id
    and p.id in (select product_id from public.pos_order_items where order_id = p_order_id)
  order by p.id for update;

  -- Validate + compute every line first (nothing written on failure).
  for r in
    select agg.order_item_id, agg.qty, agg.restock_qty, agg.condition,
           i.product_id, i.product_name, i.unit_price_paise, i.quantity as sold_qty,
           i.line_subtotal_paise, i.discount_allocated_paise,
           i.tax_rate_basis_points, i.tax_paise,
           coalesce(prior.prior_qty, 0) as prior_qty,
           coalesce(prior.prior_sub, 0) as prior_sub,
           coalesce(prior.prior_disc, 0) as prior_disc,
           coalesce(prior.prior_tax, 0) as prior_tax
    from (
      select (e ->> 'order_item_id')::uuid as order_item_id,
             sum((e ->> 'quantity')::int) as qty,
             sum(coalesce((e ->> 'restock_quantity')::int, 0)) as restock_qty,
             min(coalesce(e ->> 'condition', 'not_returned')) as condition
      from jsonb_array_elements(p_items) e
      group by e ->> 'order_item_id'
    ) agg
    left join public.pos_order_items i
      on i.id = agg.order_item_id and i.order_id = p_order_id
    left join lateral (
      select sum(ri.quantity) as prior_qty, sum(ri.subtotal_paise) as prior_sub,
             sum(ri.discount_paise) as prior_disc, sum(ri.tax_paise) as prior_tax
      from public.pos_refund_items ri
      join public.pos_refunds rf on rf.id = ri.refund_id and rf.status = 'posted'
      and not exists (select 1 from public.pos_refund_reversals rv
                      where rv.refund_id = rf.id and rv.mode <> 'document_only')
      where ri.order_item_id = agg.order_item_id
    ) prior on true
    order by agg.order_item_id
  loop
    if r.product_id is null then
      raise exception 'refund item does not belong to this order';
    end if;
    if r.qty is null or r.qty <= 0 then
      raise exception 'refund quantity must be a positive integer';
    end if;
    if r.restock_qty < 0 or r.restock_qty > r.qty then
      raise exception 'restocked quantity must be between 0 and the refunded quantity';
    end if;
    if r.condition not in ('resellable','damaged','consumed','not_returned') then
      raise exception 'invalid return condition';
    end if;
    if r.restock_qty > 0 and r.condition <> 'resellable' then
      raise exception 'only resellable returns can be restocked';
    end if;
    if r.qty > r.sold_qty - r.prior_qty then
      raise exception 'cannot refund % x %: only % refundable',
        r.qty, r.product_name, r.sold_qty - r.prior_qty;
    end if;
    -- Cumulative round-half-up per component (numeric = exact, no overflow).
    v_cum_sub := case when r.prior_qty + r.qty = r.sold_qty then r.line_subtotal_paise
      else floor((2 * r.line_subtotal_paise::numeric * (r.prior_qty + r.qty)
                  + r.sold_qty) / (2 * r.sold_qty))::bigint end;
    v_cum_disc := case when r.prior_qty + r.qty = r.sold_qty then r.discount_allocated_paise
      else floor((2 * r.discount_allocated_paise::numeric * (r.prior_qty + r.qty)
                  + r.sold_qty) / (2 * r.sold_qty))::bigint end;
    v_cum_tax := case when r.prior_qty + r.qty = r.sold_qty then r.tax_paise
      else floor((2 * r.tax_paise::numeric * (r.prior_qty + r.qty)
                  + r.sold_qty) / (2 * r.sold_qty))::bigint end;
    v_line_sub := v_cum_sub - r.prior_sub;
    v_line_disc := v_cum_disc - r.prior_disc;
    v_line_tax := v_cum_tax - r.prior_tax;
    v_line_total := v_line_sub - v_line_disc + v_line_tax;
    if v_line_sub < 0 or v_line_disc < 0 or v_line_tax < 0 or v_line_total < 0 then
      raise exception 'refund allocation would be negative — data integrity error';
    end if;
    v_subtotal := v_subtotal + v_line_sub;
    v_discount := v_discount + v_line_disc;
    v_tax := v_tax + v_line_tax;
    v_total := v_total + v_line_total;
    v_items_snapshot := v_items_snapshot || jsonb_build_object(
      'order_item_id', r.order_item_id, 'product_id', r.product_id,
      'product_name', r.product_name, 'quantity', r.qty,
      'restocked_quantity', r.restock_qty, 'condition', r.condition,
      'unit_price_paise', r.unit_price_paise, 'subtotal_paise', v_line_sub,
      'discount_paise', v_line_disc, 'tax_rate_basis_points', r.tax_rate_basis_points,
      'tax_paise', v_line_tax, 'total_paise', v_line_total);
  end loop;
  v_remaining := v_order.total_paise - v_previously - v_total;
  if v_remaining < 0 then
    raise exception 'refund exceeds the remaining refundable amount';
  end if;
  select not exists (
    select 1 from public.pos_order_items i
    where i.order_id = p_order_id
      and i.quantity > coalesce((
        select sum(ri.quantity) from public.pos_refund_items ri
        join public.pos_refunds rf on rf.id = ri.refund_id and rf.status = 'posted'
      and not exists (select 1 from public.pos_refund_reversals rv
                      where rv.refund_id = rf.id and rv.mode <> 'document_only')
        where ri.order_item_id = i.id), 0)
        + coalesce((select (x ->> 'quantity')::int
                    from jsonb_array_elements(v_items_snapshot) x
                    where (x ->> 'order_item_id')::uuid = i.id), 0)
  ) into v_fully;
  if v_fully and v_remaining <> 0 then
    raise exception 'final refund does not reconcile to the invoice total — data integrity error';
  end if;

  -- Credit-note number: workspace series, gapless under sequence row lock.
  insert into public.pos_credit_note_sequences (workspace_id, series, period_key)
  values (v_order.workspace_id, coalesce(p_series, 'CN'), coalesce(p_period_key, ''))
  on conflict (workspace_id, series, period_key) do nothing;
  select next_value into v_seq from public.pos_credit_note_sequences
  where workspace_id = v_order.workspace_id
    and series = coalesce(p_series, 'CN')
    and period_key = coalesce(p_period_key, '')
  for update;
  update public.pos_credit_note_sequences set next_value = v_seq + 1
  where workspace_id = v_order.workspace_id
    and series = coalesce(p_series, 'CN')
    and period_key = coalesce(p_period_key, '');
  v_cn_number := coalesce(p_series, 'CN') || '-' || lpad(v_seq::text, 6, '0');

  -- Ledger: one sale_refund entry on the refund date; original sale intact.
  insert into public.transactions (workspace_id, type, occurred_on, description, notes,
    related_transaction_id, idempotency_key, payload_hash, created_by)
  values (v_order.workspace_id, 'sale_refund', v_business_date,
    'Refund ' || v_cn_number || ' for ' || coalesce(v_invoice_number, p_order_id::text),
    btrim(p_reason), v_order.ledger_transaction_id,
    'refund:' || v_refund_id::text, v_hash, auth.uid())
  returning id into v_tx_id;
  if v_total > 0 then
    insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
    values (v_order.workspace_id, v_tx_id, p_account_id, -v_total);
  end if;

  insert into public.pos_refunds (id, workspace_id, order_id, credit_note_id,
    credit_note_number, business_date, reason, authorized_by, settlement_method,
    settlement_account_id, subtotal_paise, discount_paise, tax_paise, total_paise,
    remaining_after_paise, ledger_transaction_id, idempotency_key, payload_hash)
  values (v_refund_id, v_order.workspace_id, p_order_id, v_credit_note_id,
    v_cn_number, v_business_date, btrim(p_reason), auth.uid(), v_settlement,
    p_account_id, v_subtotal, v_discount, v_tax, v_total,
    v_remaining, v_tx_id, p_idempotency_key, v_hash);

  for r in select * from jsonb_to_recordset(v_items_snapshot) as x(
      order_item_id uuid, product_id uuid, product_name text, quantity int,
      restocked_quantity int, condition text, unit_price_paise bigint,
      subtotal_paise bigint, discount_paise bigint, tax_rate_basis_points int,
      tax_paise bigint, total_paise bigint)
  loop
    v_movement_id := null;
    if r.restocked_quantity > 0 then
      v_movement_id := gen_random_uuid();
      update public.pos_products
      set stock_quantity = stock_quantity + r.restocked_quantity, updated_at = now()
      where id = r.product_id and workspace_id = v_order.workspace_id
        and stock_quantity is not null;
    end if;
    insert into public.pos_refund_items (workspace_id, refund_id, order_item_id,
      product_id, product_name, quantity, restocked_quantity, condition,
      unit_price_paise, subtotal_paise, discount_paise, tax_rate_basis_points,
      tax_paise, total_paise, inventory_movement_id)
    values (v_order.workspace_id, v_refund_id, r.order_item_id,
      r.product_id, r.product_name, r.quantity, r.restocked_quantity, r.condition,
      r.unit_price_paise, r.subtotal_paise, r.discount_paise, r.tax_rate_basis_points,
      r.tax_paise, r.total_paise, v_movement_id);
  end loop;

  select * into v_profile from public.business_profiles
  where workspace_id = v_order.workspace_id;
  insert into public.credit_notes (id, workspace_id, refund_id, order_id, series,
    period_key, sequence_value, credit_note_number, snapshot)
  values (v_credit_note_id, v_order.workspace_id, v_refund_id, p_order_id,
    coalesce(p_series, 'CN'), coalesce(p_period_key, ''), v_seq, v_cn_number,
    jsonb_build_object(
      'business', jsonb_build_object(
        'display_name', v_profile.display_name, 'address', v_profile.address,
        'phone', v_profile.phone, 'email', v_profile.email,
        'tax_identifier', v_profile.tax_identifier),
      'invoice_number', v_invoice_number, 'refund_date', v_business_date,
      'reason', btrim(p_reason), 'settlement_method', v_settlement,
      'authorized_by', auth.uid(), 'items', v_items_snapshot,
      'subtotal_paise', v_subtotal, 'discount_paise', v_discount,
      'tax_paise', v_tax, 'total_paise', v_total));

  update public.pos_orders
  set status = case when v_fully then 'refunded' else 'partially_refunded' end,
      refund_reason = btrim(p_reason), refund_business_date = v_business_date,
      refunded_paise = v_previously + v_total,
      refunded_discount_paise = refunded_discount_paise + v_discount,
      refunded_tax_paise = refunded_tax_paise + v_tax,
      refund_ledger_transaction_id = v_tx_id
  where id = p_order_id;
  update public.pos_payments
  set status = case when v_fully then 'refunded' else 'partially_refunded' end
  where order_id = p_order_id;
  update public.pos_invoices
  set status = case when v_fully then 'credited' else 'partially_credited' end
  where order_id = p_order_id;

  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id, actor_id)
  values (v_order.workspace_id, p_idempotency_key, 'pos_refund_partial', v_hash,
          v_refund_id, auth.uid());
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_order.workspace_id, auth.uid(), 'pos.refund_partial', 'pos_refund', v_refund_id,
          jsonb_build_object('credit_note_number', v_cn_number,
                             'invoice_number', v_invoice_number,
                             'total_paise', v_total, 'tax_paise', v_tax,
                             'discount_paise', v_discount,
                             'remaining_after_paise', v_remaining,
                             'settlement_method', v_settlement,
                             'reason', btrim(p_reason),
                             'refund_business_date', v_business_date,
                             'items', v_items_snapshot));
  return jsonb_build_object('refund_id', v_refund_id,
    'credit_note_id', v_credit_note_id, 'credit_note_number', v_cn_number,
    'order_id', p_order_id, 'invoice_number', v_invoice_number,
    'subtotal_paise', v_subtotal, 'discount_paise', v_discount,
    'tax_paise', v_tax, 'total_paise', v_total,
    'remaining_after_paise', v_remaining,
    'order_status', case when v_fully then 'refunded' else 'partially_refunded' end,
    'refund_business_date', v_business_date, 'idempotent_replay', false);
end $$;

-- Full-order refund compatibility wrapper (same signature as migration 5).
-- Revised inventory policy: NO restock by default (Directive 006 §7);
-- use pos_refund_partial with restock_quantity for resellable returns.
create or replace function public.pos_refund_order(
  p_order_id uuid, p_reason text, p_account_id uuid, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_items jsonb; v_result jsonb; v_invoice_number text;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
           'order_item_id', i.id,
           'quantity', i.quantity - coalesce(prior.prior_qty, 0),
           'restock_quantity', 0, 'condition', 'not_returned')
         order by i.id), '[]'::jsonb)
    into v_items
  from public.pos_order_items i
  left join lateral (
    select sum(ri.quantity) as prior_qty from public.pos_refund_items ri
    join public.pos_refunds rf on rf.id = ri.refund_id and rf.status = 'posted'
      and not exists (select 1 from public.pos_refund_reversals rv
                      where rv.refund_id = rf.id and rv.mode <> 'document_only')
    where ri.order_item_id = i.id
  ) prior on true
  where i.order_id = p_order_id and i.quantity > coalesce(prior.prior_qty, 0);
  if jsonb_array_length(v_items) = 0 then
    raise exception 'order already refunded';
  end if;
  v_result := public.pos_refund_partial(p_order_id, v_items, p_reason,
    p_account_id, null, p_idempotency_key);
  select invoice_number into v_invoice_number from public.pos_invoices
  where order_id = p_order_id;
  return v_result || jsonb_build_object('invoice_number', v_invoice_number);
end $$;

revoke execute on function
  public.pos_refund_partial(uuid, jsonb, text, uuid, text, text, text, text),
  public.pos_refund_order(uuid, text, uuid, text)
  from public, anon;
grant execute on function
  public.pos_refund_partial(uuid, jsonb, text, uuid, text, text, text, text),
  public.pos_refund_order(uuid, text, uuid, text)
  to authenticated;
