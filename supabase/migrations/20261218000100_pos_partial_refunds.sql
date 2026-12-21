-- ORBIS Directive 006: partial POS refunds & credit notes.
-- New fix-forward migration; previously applied migrations are untouched.
-- Models: pos_refunds / pos_refund_items / credit_notes /
-- pos_credit_note_sequences. Writes only via pos_refund_partial RPC
-- (security definer, role re-checked inside); finalized refund records are
-- immutable (trigger). Default NO restock: stock returns only for units
-- explicitly confirmed resellable (Directive 006 §7, applies to full
-- refunds too via the pos_refund_order wrapper below).
-- Exact allocation mirrors the domain package: cumulative round-half-up of
-- each original line component (subtotal / allocated discount / tax) by
-- refunded quantity; the final eligible refund takes the exact remainder,
-- so partial refunds always sum to the invoice total to the paise.
-- GST/credit-note statutory compliance is NOT claimed (see
-- docs/audit/CREDIT_NOTE_SPECIFICATION.md).

-- ------------------------------------------------------------ status widening
alter table public.pos_orders drop constraint if exists pos_orders_status_check;
alter table public.pos_orders add constraint pos_orders_status_check
  check (status in ('completed', 'cancelled', 'partially_refunded', 'refunded'));
alter table public.pos_orders
  add column if not exists refunded_discount_paise bigint not null default 0
    check (refunded_discount_paise >= 0),
  add column if not exists refunded_tax_paise bigint not null default 0
    check (refunded_tax_paise >= 0);
alter table public.pos_payments drop constraint if exists pos_payments_status_check;
alter table public.pos_payments add constraint pos_payments_status_check
  check (status in ('recorded', 'voided', 'partially_refunded', 'refunded'));
alter table public.pos_invoices drop constraint if exists pos_invoices_status_check;
alter table public.pos_invoices add constraint pos_invoices_status_check
  check (status in ('issued', 'cancelled', 'partially_credited', 'credited'));

-- Composite-FK target for refund items.
alter table public.pos_order_items
  add constraint pos_order_items_id_workspace_key unique (id, workspace_id);

-- ------------------------------------------------------------ tables
create table public.pos_credit_note_sequences (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  series text not null default 'CN' check (char_length(series) between 1 and 16),
  period_key text not null default '', -- '' = never resets; e.g. 'FY2026-27'
  next_value bigint not null default 1 check (next_value >= 1),
  primary key (workspace_id, series, period_key)
);

create table public.pos_refunds (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  order_id uuid not null,
  credit_note_id uuid, -- FK added after credit_notes (circular), deferrable
  credit_note_number text not null,
  business_date date not null, -- refund date; original sale date is preserved
  reason text not null check (char_length(btrim(reason)) between 1 and 500),
  authorized_by uuid not null references auth.users (id),
  settlement_method text not null check (settlement_method in ('cash', 'upi', 'card', 'bank')),
  settlement_account_id uuid not null,
  subtotal_paise bigint not null check (subtotal_paise >= 0),
  discount_paise bigint not null check (discount_paise >= 0),
  tax_paise bigint not null check (tax_paise >= 0),
  total_paise bigint not null check (total_paise >= 0),
  remaining_after_paise bigint not null check (remaining_after_paise >= 0),
  ledger_transaction_id uuid references public.transactions (id),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  payload_hash text not null,
  status text not null default 'posted' check (status in ('posted')),
  created_at timestamptz not null default now(),
  unique (workspace_id, idempotency_key),
  unique (workspace_id, credit_note_number),
  unique (id, workspace_id),
  foreign key (order_id, workspace_id)
    references public.pos_orders (id, workspace_id),
  foreign key (settlement_account_id, workspace_id)
    references public.financial_accounts (id, workspace_id),
  check (total_paise = subtotal_paise - discount_paise + tax_paise)
);
create index pos_refunds_order_idx on public.pos_refunds (workspace_id, order_id);
create index pos_refunds_date_idx on public.pos_refunds (workspace_id, business_date desc);

create table public.pos_refund_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  refund_id uuid not null,
  order_item_id uuid not null,
  product_id uuid not null,
  product_name text not null, -- snapshot from the original order item
  quantity int not null check (quantity > 0),
  restocked_quantity int not null default 0
    check (restocked_quantity >= 0 and restocked_quantity <= quantity),
  condition text not null default 'not_returned'
    check (condition in ('resellable', 'damaged', 'consumed', 'not_returned')),
  unit_price_paise bigint not null check (unit_price_paise >= 0),
  subtotal_paise bigint not null check (subtotal_paise >= 0),
  discount_paise bigint not null check (discount_paise >= 0),
  tax_rate_basis_points int not null check (tax_rate_basis_points between 0 and 10000),
  tax_paise bigint not null check (tax_paise >= 0),
  total_paise bigint not null check (total_paise >= 0),
  -- Inventory movement reference for restocked units (audit detail carries it too).
  inventory_movement_id uuid,
  created_at timestamptz not null default now(),
  unique (refund_id, order_item_id),
  foreign key (refund_id, workspace_id)
    references public.pos_refunds (id, workspace_id) on delete cascade,
  foreign key (order_item_id, workspace_id)
    references public.pos_order_items (id, workspace_id),
  foreign key (product_id, workspace_id)
    references public.pos_products (id, workspace_id),
  check (total_paise = subtotal_paise - discount_paise + tax_paise),
  check (restocked_quantity = 0
         or (condition = 'resellable' and inventory_movement_id is not null))
);
create index pos_refund_items_refund_idx on public.pos_refund_items (refund_id);
create index pos_refund_items_order_item_idx on public.pos_refund_items (order_item_id);

create table public.credit_notes (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  refund_id uuid not null unique,
  order_id uuid not null,
  series text not null default 'CN',
  period_key text not null default '',
  sequence_value bigint not null check (sequence_value >= 1),
  credit_note_number text not null,
  issued_at timestamptz not null default now(),
  snapshot jsonb not null, -- business + original invoice ref + refund lines, as issued
  status text not null default 'issued' check (status in ('issued')),
  unique (workspace_id, series, period_key, sequence_value),
  unique (workspace_id, credit_note_number),
  unique (id, workspace_id),
  foreign key (refund_id, workspace_id)
    references public.pos_refunds (id, workspace_id) deferrable initially deferred,
  foreign key (order_id, workspace_id)
    references public.pos_orders (id, workspace_id)
);
alter table public.pos_refunds
  add constraint pos_refunds_credit_note_fk
  foreign key (credit_note_id, workspace_id)
  references public.credit_notes (id, workspace_id) deferrable initially deferred;

-- ------------------------------------------------------------ RLS + grants
alter table public.pos_refunds enable row level security;
alter table public.pos_refund_items enable row level security;
alter table public.credit_notes enable row level security;
alter table public.pos_credit_note_sequences enable row level security;
-- Refund amounts/history: owner/admin/manager only (Decision 04 — cashiers
-- cannot authorize refunds and do not read refund ledger detail).
create policy pos_refunds_select_manager on public.pos_refunds for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy pos_refund_items_select_manager on public.pos_refund_items for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy credit_notes_select_manager on public.credit_notes for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
-- Sequences: no client policy (RPC-internal only). No INSERT/UPDATE/DELETE
-- policies anywhere here: pos_refund_partial is the only write path.
revoke all on public.pos_refunds, public.pos_refund_items,
  public.credit_notes, public.pos_credit_note_sequences from anon, public;
grant select on public.pos_refunds, public.pos_refund_items,
  public.credit_notes to authenticated;

-- Archived workspaces reject writes (Decision 06.1 parity).
do $$
declare t text;
begin
  foreach t in array array['pos_refunds','pos_refund_items','credit_notes',
                           'pos_credit_note_sequences']
  loop
    execute format('drop trigger if exists %I on public.%I',
                   t || '_reject_archived', t);
    execute format('create trigger %I before insert or update or delete
                    on public.%I for each row
                    execute function public.reject_archived_workspace_write()',
                   t || '_reject_archived', t);
  end loop;
end $$;

-- Finalized refund records are immutable: corrections are new records,
-- never edits to history (even for the RPC owner role path).
create or replace function public.guard_pos_refund_immutable()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'finalized refund records are immutable';
end $$;
revoke execute on function public.guard_pos_refund_immutable()
  from public, anon, authenticated;
do $$
declare t text;
begin
  foreach t in array array['pos_refunds','pos_refund_items','credit_notes']
  loop
    execute format('drop trigger if exists %I on public.%I', t || '_immutable', t);
    execute format('create trigger %I before update or delete on public.%I
                    for each row execute function public.guard_pos_refund_immutable()',
                   t || '_immutable', t);
  end loop;
end $$;

-- ------------------------------------------------------------ refund RPC
-- p_items: jsonb array of {"order_item_id": uuid, "quantity": int,
--   "restock_quantity": int (default 0), "condition": text}.
-- No prices/amounts are accepted from the client: every paise derives from
-- the original pos_order_items snapshots inside this function.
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
  from public.pos_refunds where order_id = p_order_id and status = 'posted';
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
