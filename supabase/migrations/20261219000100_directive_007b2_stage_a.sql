-- ORBIS Directive 007B.2 Stage A: inventory foundation, procurement,
-- supplier payables, perpetual weighted-average costing.
-- Fix-forward only. Apply AFTER 20261218000500_recurring_concurrent_replay.sql
-- (migrations 9, 10, 11 already applied to orbis-dev; do not reapply them).
-- Posting model (design §10): PO = commitment only; goods receipt
-- capitalises inventory + payable (no expense/cash); supplier payment
-- settles payable + ONE external cash outflow (type 'supplier_payment',
-- never 'business_expense'). Quantities: integer milli-base-units
-- (g/ml/pcs). Negative inventory rejected. GST/input-credit NOT claimed;
-- purchase-tax treatment is configuration, default included in cost.
-- Stage B (recipes/checkout consumption/wastage) is NOT in this migration;
-- pos_products.stock_quantity remains authoritative for checkout until
-- Stage B switch-over (never dual-maintained by these RPCs).

-- ---------------------------------------------------------- supplier terms
alter table public.pos_suppliers
  add column if not exists payment_terms_days int not null default 0
  check (payment_terms_days between 0 and 365);

-- ---------------------------------------------------------- ledger type
alter table public.transactions drop constraint if exists transactions_type_check;
alter table public.transactions add constraint transactions_type_check check (type in (
  'opening', 'income', 'expense', 'transfer', 'refund', 'reversal',
  'sale', 'business_expense', 'debt_payment', 'sale_refund', 'supplier_payment',
  'owner_draw_out', 'owner_draw_in',
  'owner_contribution_out', 'owner_contribution_in'));

-- ---------------------------------------------------------- inventory items
create table public.inventory_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 160),
  sku text check (sku is null or char_length(sku) <= 80),
  kind text not null check (kind in ('ingredient','finished_good','packaging','consumable')),
  base_unit text not null check (base_unit in ('g','ml','pcs')),
  on_hand_milli bigint not null default 0 check (on_hand_milli >= 0),
  value_paise bigint not null default 0 check (value_paise >= 0),
  reorder_level_milli bigint check (reorder_level_milli is null or reorder_level_milli >= 0),
  par_level_milli bigint check (par_level_milli is null or par_level_milli >= 0),
  allow_fractional_pieces boolean not null default false,
  product_id uuid,
  archived_at timestamptz,
  created_by uuid not null references auth.users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  check (on_hand_milli <> 0 or value_paise = 0),
  foreign key (product_id, workspace_id) references public.pos_products (id, workspace_id)
);
create unique index inventory_items_active_name_uidx
  on public.inventory_items (workspace_id, lower(btrim(name))) where archived_at is null;
create index inventory_items_workspace_idx on public.inventory_items (workspace_id);

create table public.inventory_item_units (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  item_id uuid not null,
  unit_label text not null check (char_length(btrim(unit_label)) between 1 and 40),
  dimension text not null check (dimension in ('mass','volume','count')),
  numerator bigint not null check (numerator > 0),
  denominator bigint not null check (denominator > 0),
  created_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (item_id, unit_label),
  foreign key (item_id, workspace_id) references public.inventory_items (id, workspace_id) on delete cascade
);

create table public.stock_movements (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  item_id uuid not null,
  type text not null check (type in ('opening','receipt','receipt_reversal',
    'supplier_return','adjustment','count_variance','value_adjustment','consumption')),
  qty_milli bigint not null,
  value_paise bigint not null,
  business_date date not null,
  reason text not null default '',
  source_type text not null default '',
  source_id uuid,
  reversal_of_id uuid references public.stock_movements (id),
  actor_id uuid not null references auth.users (id),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  created_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (workspace_id, idempotency_key),
  foreign key (item_id, workspace_id) references public.inventory_items (id, workspace_id)
);
create index stock_movements_item_idx on public.stock_movements (item_id, created_at);

-- ---------------------------------------------------------- procurement
create table public.purchase_order_sequences (
  workspace_id uuid primary key references public.workspaces (id) on delete cascade,
  next_value bigint not null default 1 check (next_value >= 1)
);
create table public.purchase_orders (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  supplier_id uuid not null,
  po_number text not null,
  status text not null default 'draft' check (status in
    ('draft','sent','partially_received','received','closed','cancelled')),
  ordered_on date not null,
  expected_on date,
  notes text not null default '',
  close_reason text,
  created_by uuid not null references auth.users (id),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  payload_hash text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (workspace_id, po_number),
  unique (workspace_id, idempotency_key),
  foreign key (supplier_id, workspace_id) references public.pos_suppliers (id, workspace_id)
);
create table public.purchase_order_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  purchase_order_id uuid not null,
  item_id uuid not null,
  description_snapshot text not null,
  ordered_qty_milli bigint not null check (ordered_qty_milli > 0),
  purchase_qty_milli bigint not null check (purchase_qty_milli > 0),
  purchase_unit text not null,
  unit_price_paise bigint not null check (unit_price_paise >= 0),
  tax_rate_basis_points int not null default 0 check (tax_rate_basis_points between 0 and 10000),
  line_total_paise bigint not null check (line_total_paise >= 0),
  received_qty_milli bigint not null default 0 check (received_qty_milli >= 0),
  unique (id, workspace_id),
  foreign key (purchase_order_id, workspace_id) references public.purchase_orders (id, workspace_id) on delete cascade,
  foreign key (item_id, workspace_id) references public.inventory_items (id, workspace_id)
);

create table public.goods_receipts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  supplier_id uuid not null,
  purchase_order_id uuid,
  supplier_invoice_ref text not null default '',
  received_on date not null,
  due_on date not null,
  payment_terms_days_snapshot int not null check (payment_terms_days_snapshot between 0 and 365),
  tax_treatment text not null default 'included_in_cost'
    check (tax_treatment in ('included_in_cost','excluded_from_cost')),
  discount_paise bigint not null default 0 check (discount_paise >= 0),
  delivery_charge_paise bigint not null default 0 check (delivery_charge_paise >= 0),
  goods_paise bigint not null check (goods_paise >= 0),
  tax_paise bigint not null check (tax_paise >= 0),
  total_payable_paise bigint not null check (total_payable_paise >= 0),
  status text not null default 'posted' check (status in ('posted','reversed')),
  reversal_reason text,
  over_receipt_override_reason text,
  direct_purchase_reason text,
  received_by uuid not null references auth.users (id),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  payload_hash text not null,
  created_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (workspace_id, idempotency_key),
  foreign key (supplier_id, workspace_id) references public.pos_suppliers (id, workspace_id),
  foreign key (purchase_order_id, workspace_id) references public.purchase_orders (id, workspace_id)
);
create table public.goods_receipt_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  goods_receipt_id uuid not null,
  purchase_order_item_id uuid,
  item_id uuid not null,
  received_qty_milli bigint not null check (received_qty_milli > 0),
  purchase_qty_milli bigint not null check (purchase_qty_milli > 0),
  purchase_unit text not null,
  unit_price_paise bigint not null check (unit_price_paise >= 0),
  tax_rate_basis_points int not null default 0 check (tax_rate_basis_points between 0 and 10000),
  goods_paise bigint not null check (goods_paise >= 0),
  discount_allocated_paise bigint not null check (discount_allocated_paise >= 0),
  delivery_allocated_paise bigint not null check (delivery_allocated_paise >= 0),
  tax_paise bigint not null check (tax_paise >= 0),
  inventory_value_paise bigint not null check (inventory_value_paise >= 0),
  payable_paise bigint not null check (payable_paise >= 0),
  movement_id uuid references public.stock_movements (id),
  unique (id, workspace_id),
  foreign key (goods_receipt_id, workspace_id) references public.goods_receipts (id, workspace_id) on delete cascade,
  foreign key (purchase_order_item_id, workspace_id) references public.purchase_order_items (id, workspace_id),
  foreign key (item_id, workspace_id) references public.inventory_items (id, workspace_id)
);

create table public.supplier_payments (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  supplier_id uuid not null,
  paid_on date not null,
  amount_paise bigint not null check (amount_paise > 0),
  method text not null check (method in ('cash','upi','card','bank')),
  account_id uuid not null,
  reference_note text not null default '',
  unallocated_paise bigint not null default 0 check (unallocated_paise >= 0),
  advance_approved_by_owner boolean not null default false,
  status text not null default 'posted' check (status in ('posted','reversed')),
  reversal_reason text,
  ledger_transaction_id uuid not null,
  reversal_transaction_id uuid,
  created_by uuid not null references auth.users (id),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  payload_hash text not null,
  created_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (workspace_id, idempotency_key),
  foreign key (supplier_id, workspace_id) references public.pos_suppliers (id, workspace_id),
  foreign key (account_id, workspace_id) references public.financial_accounts (id, workspace_id),
  foreign key (ledger_transaction_id, workspace_id) references public.transactions (id, workspace_id),
  foreign key (reversal_transaction_id, workspace_id) references public.transactions (id, workspace_id)
);
create table public.supplier_payment_allocations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  supplier_payment_id uuid not null,
  goods_receipt_id uuid not null,
  amount_paise bigint not null check (amount_paise > 0),
  unique (id, workspace_id),
  unique (supplier_payment_id, goods_receipt_id),
  foreign key (supplier_payment_id, workspace_id) references public.supplier_payments (id, workspace_id) on delete cascade,
  foreign key (goods_receipt_id, workspace_id) references public.goods_receipts (id, workspace_id)
);
create table public.supplier_returns (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  supplier_id uuid not null,
  goods_receipt_id uuid,
  item_id uuid not null,
  qty_milli bigint not null check (qty_milli > 0),
  value_paise bigint not null check (value_paise >= 0),
  returned_on date not null,
  reason text not null check (char_length(btrim(reason)) > 0),
  movement_id uuid references public.stock_movements (id),
  actor_id uuid not null references auth.users (id),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  payload_hash text not null,
  created_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (workspace_id, idempotency_key),
  foreign key (supplier_id, workspace_id) references public.pos_suppliers (id, workspace_id),
  foreign key (goods_receipt_id, workspace_id) references public.goods_receipts (id, workspace_id),
  foreign key (item_id, workspace_id) references public.inventory_items (id, workspace_id)
);

-- ---------------------------------------------------------- RLS
-- Cashier: NO access to inventory costs/procurement/payables (Phase 8).
-- Writes to movements/receipts/payments/returns: RPC only (no policies).
do $$
declare t text;
begin
  foreach t in array array['inventory_items','inventory_item_units','stock_movements',
    'purchase_orders','purchase_order_items','goods_receipts','goods_receipt_items',
    'supplier_payments','supplier_payment_allocations','supplier_returns',
    'purchase_order_sequences']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop trigger if exists %I on public.%I', t || '_reject_archived', t);
    if t <> 'purchase_order_sequences' then
      execute format('create trigger %I before insert or update or delete on public.%I
                      for each row execute function public.reject_archived_workspace_write()',
                     t || '_reject_archived', t);
    end if;
  end loop;
end $$;
create policy inventory_items_select on public.inventory_items for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy inventory_items_insert on public.inventory_items for insert to authenticated
  with check (public.has_workspace_role(workspace_id, array['owner','admin','manager'])
              and created_by = auth.uid() and on_hand_milli = 0 and value_paise = 0);
create policy inventory_items_update on public.inventory_items for update to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']))
  with check (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy inventory_item_units_select on public.inventory_item_units for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy inventory_item_units_insert on public.inventory_item_units for insert to authenticated
  with check (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy stock_movements_select on public.stock_movements for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy purchase_orders_select on public.purchase_orders for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy purchase_order_items_select on public.purchase_order_items for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy goods_receipts_select on public.goods_receipts for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy goods_receipt_items_select on public.goods_receipt_items for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy supplier_payments_select on public.supplier_payments for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy supplier_payment_allocations_select on public.supplier_payment_allocations
  for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy supplier_returns_select on public.supplier_returns for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
grant select, insert, update on public.inventory_items to authenticated;
grant select, insert on public.inventory_item_units to authenticated;
grant select on public.stock_movements, public.purchase_orders, public.purchase_order_items,
  public.goods_receipts, public.goods_receipt_items, public.supplier_payments,
  public.supplier_payment_allocations, public.supplier_returns to authenticated;
-- Direct-CRUD audit for item master data (RPCs audit themselves).
drop trigger if exists inventory_items_audit_direct on public.inventory_items;
create trigger inventory_items_audit_direct
  after insert or update or delete on public.inventory_items
  for each row execute function public.audit_direct_change();

-- ---------------------------------------------------------- helpers
create or replace function public.inv_assert_manager(p_workspace_id uuid)
returns text language plpgsql stable security definer set search_path = '' as $$
declare v_role text;
begin
  if not exists (select 1 from public.workspaces
                 where id = p_workspace_id and type = 'business' and archived_at is null) then
    raise exception 'requires an active business workspace';
  end if;
  v_role := public.workspace_role(p_workspace_id);
  if v_role is null or v_role not in ('owner','admin','manager') then
    raise exception 'cashiers cannot access inventory costs or supplier procurement';
  end if;
  return v_role;
end $$;
revoke execute on function public.inv_assert_manager(uuid) from public, anon, authenticated;

-- Exact rational conversion purchase milli-units -> milli base-units.
create or replace function public.inv_convert(p_item_id uuid, p_workspace_id uuid,
  p_purchase_qty_milli bigint, p_unit text)
returns bigint language plpgsql stable security definer set search_path = '' as $$
declare v_item record; v_num bigint; v_den bigint; v_dim text; v_base_dim text; v_out numeric;
begin
  select * into v_item from public.inventory_items
   where id = p_item_id and workspace_id = p_workspace_id;
  if not found then raise exception 'inventory item not found in this workspace'; end if;
  if p_purchase_qty_milli is null or p_purchase_qty_milli <= 0 then
    raise exception 'purchase quantity must be positive';
  end if;
  select numerator, denominator into v_num, v_den from public.inventory_item_units
   where item_id = p_item_id and lower(unit_label) = lower(btrim(p_unit));
  if not found then
    v_base_dim := case v_item.base_unit when 'g' then 'mass' when 'ml' then 'volume' else 'count' end;
    select dim, num, den into v_dim, v_num, v_den from (values
      ('g','mass',1::bigint,1::bigint), ('kg','mass',1000,1),
      ('ml','volume',1,1), ('l','volume',1000,1), ('litre','volume',1000,1),
      ('pcs','count',1,1), ('pc','count',1,1), ('dozen','count',12,1)
    ) as s(unit, dim, num, den) where unit = lower(btrim(p_unit));
    if not found then
      raise exception 'unknown unit % for %; add an item-specific conversion', p_unit, v_item.name;
    end if;
    if v_dim <> v_base_dim then
      raise exception 'unit % (%) is incompatible with % (%) without an explicit conversion',
        p_unit, v_dim, v_item.base_unit, v_base_dim;
    end if;
  end if;
  v_out := p_purchase_qty_milli::numeric * v_num / v_den;
  if v_out <> trunc(v_out) then
    raise exception 'conversion is not exact in milli-base-units';
  end if;
  if v_item.base_unit = 'pcs' and not v_item.allow_fractional_pieces
     and mod(v_out::bigint, 1000) <> 0 then
    raise exception 'fractional pieces are not allowed for %', v_item.name;
  end if;
  return v_out::bigint;
end $$;
revoke execute on function public.inv_convert(uuid, uuid, bigint, text) from public, anon, authenticated;

-- Post a movement + update materialised qty/value atomically (item row locked by caller or here).
create or replace function public.inv_post_movement(p_workspace_id uuid, p_item_id uuid,
  p_type text, p_qty_milli bigint, p_value_paise bigint, p_business_date date,
  p_reason text, p_source_type text, p_source_id uuid, p_reversal_of uuid,
  p_idempotency_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_item record; v_id uuid;
begin
  select * into v_item from public.inventory_items
   where id = p_item_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'inventory item not found in this workspace'; end if;
  if v_item.on_hand_milli + p_qty_milli < 0 then
    raise exception 'negative inventory is not permitted for %', v_item.name;
  end if;
  if v_item.value_paise + p_value_paise < 0 then
    raise exception 'negative inventory value is not permitted for %', v_item.name;
  end if;
  if v_item.on_hand_milli + p_qty_milli = 0 and v_item.value_paise + p_value_paise <> 0 then
    raise exception 'zero quantity cannot retain inventory value for %', v_item.name;
  end if;
  if v_item.base_unit = 'pcs' and not v_item.allow_fractional_pieces
     and mod(abs(p_qty_milli), 1000) <> 0 then
    raise exception 'fractional pieces are not allowed for %', v_item.name;
  end if;
  perform set_config('orbis.suppress_direct_audit', 'on', true);
  update public.inventory_items
     set on_hand_milli = on_hand_milli + p_qty_milli,
         value_paise = value_paise + p_value_paise, updated_at = now()
   where id = p_item_id;
  perform set_config('orbis.suppress_direct_audit', '', true);
  insert into public.stock_movements (workspace_id, item_id, type, qty_milli, value_paise,
    business_date, reason, source_type, source_id, reversal_of_id, actor_id, idempotency_key)
  values (p_workspace_id, p_item_id, p_type, p_qty_milli, p_value_paise, p_business_date,
    coalesce(p_reason,''), coalesce(p_source_type,''), p_source_id, p_reversal_of,
    auth.uid(), p_idempotency_key)
  returning id into v_id;
  return v_id;
end $$;
revoke execute on function public.inv_post_movement(uuid,uuid,text,bigint,bigint,date,text,text,uuid,uuid,text)
  from public, anon, authenticated;

-- WAC cost of qty (residual rule: consuming all takes all value).
create or replace function public.inv_wac_cost(p_on_hand bigint, p_value bigint, p_qty bigint)
returns bigint language sql immutable set search_path = '' as $$
  select case when p_qty = p_on_hand then p_value
    else floor((p_value::numeric * p_qty / p_on_hand) + 0.5)::bigint end
$$;
revoke execute on function public.inv_wac_cost(bigint,bigint,bigint) from public, anon, authenticated;

-- Idempotency: returns existing result_id or null; raises on payload mismatch.
create or replace function public.inv_idempotent(p_workspace_id uuid, p_key text,
  p_rpc text, p_hash text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v record;
begin
  if p_key is null or char_length(btrim(p_key)) = 0 then
    raise exception 'idempotency key is required';
  end if;
  perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_key));
  select * into v from public.idempotency_keys
   where workspace_id = p_workspace_id and key = p_key;
  if found then
    if v.rpc <> p_rpc or v.payload_hash <> p_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return v.result_id;
  end if;
  return null;
end $$;
revoke execute on function public.inv_idempotent(uuid,text,text,text) from public, anon, authenticated;

-- ---------------------------------------------------------- opening / adjustment / count / value / consumption
create or replace function public.post_opening_stock(p_workspace_id uuid, p_item_id uuid,
  p_qty_milli bigint, p_value_paise bigint, p_business_date date, p_reason text,
  p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_hash text; v_existing uuid; v_mov uuid;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if p_qty_milli <= 0 or p_value_paise < 0 then raise exception 'opening qty/value invalid'; end if;
  if coalesce(btrim(p_reason),'') = '' then raise exception 'opening stock reason/source is required'; end if;
  v_hash := md5('opening|' || p_item_id || '|' || p_qty_milli || '|' || p_value_paise || '|' || p_business_date);
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key, 'post_opening_stock', v_hash);
  if v_existing is not null then
    return jsonb_build_object('movement_id', v_existing, 'idempotent_replay', true);
  end if;
  v_mov := public.inv_post_movement(p_workspace_id, p_item_id, 'opening', p_qty_milli,
    p_value_paise, p_business_date, p_reason, 'opening', null, null, p_idempotency_key);
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'post_opening_stock', v_hash, v_mov);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.inventory_opening', 'inventory_item', p_item_id,
          jsonb_build_object('qty_milli', p_qty_milli, 'value_paise', p_value_paise));
  return jsonb_build_object('movement_id', v_mov, 'idempotent_replay', false);
end $$;

create or replace function public.adjust_inventory_item(p_workspace_id uuid, p_item_id uuid,
  p_delta_qty_milli bigint, p_added_value_paise bigint, p_business_date date,
  p_reason text, p_kind text, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_hash text; v_existing uuid; v_mov uuid; v_item record; v_value bigint;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if p_delta_qty_milli = 0 then raise exception 'adjustment quantity must be non-zero'; end if;
  if coalesce(btrim(p_reason),'') = '' then raise exception 'adjustment reason is required'; end if;
  if coalesce(p_kind,'adjustment') not in ('adjustment','count_variance') then
    raise exception 'invalid adjustment kind';
  end if;
  v_hash := md5('adjust|' || p_item_id || '|' || p_delta_qty_milli || '|' ||
                coalesce(p_added_value_paise::text,'') || '|' || p_business_date || '|' || coalesce(p_kind,''));
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key, 'adjust_inventory_item', v_hash);
  if v_existing is not null then
    return jsonb_build_object('movement_id', v_existing, 'idempotent_replay', true);
  end if;
  select * into v_item from public.inventory_items
   where id = p_item_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'inventory item not found in this workspace'; end if;
  if p_delta_qty_milli < 0 then
    if -p_delta_qty_milli > v_item.on_hand_milli then
      raise exception 'negative inventory is not permitted for %', v_item.name;
    end if;
    v_value := -public.inv_wac_cost(v_item.on_hand_milli, v_item.value_paise, -p_delta_qty_milli);
  elsif v_item.on_hand_milli > 0 then
    v_value := floor((v_item.value_paise::numeric * p_delta_qty_milli / v_item.on_hand_milli) + 0.5)::bigint;
  else
    if p_added_value_paise is null or p_added_value_paise < 0 then
      raise exception 'added value is required when adjusting into zero stock';
    end if;
    v_value := p_added_value_paise;
  end if;
  v_mov := public.inv_post_movement(p_workspace_id, p_item_id, coalesce(p_kind,'adjustment'),
    p_delta_qty_milli, v_value, p_business_date, p_reason, coalesce(p_kind,'adjustment'),
    null, null, p_idempotency_key);
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'adjust_inventory_item', v_hash, v_mov);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.inventory_adjusted', 'inventory_item', p_item_id,
          jsonb_build_object('delta_qty_milli', p_delta_qty_milli, 'value_paise', v_value, 'reason', p_reason));
  return jsonb_build_object('movement_id', v_mov, 'value_paise', v_value, 'idempotent_replay', false);
end $$;

create or replace function public.post_inventory_value_adjustment(p_workspace_id uuid,
  p_item_id uuid, p_delta_value_paise bigint, p_business_date date, p_reason text,
  p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_hash text; v_existing uuid; v_mov uuid; v_item record;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if p_delta_value_paise = 0 then raise exception 'value adjustment cannot be zero'; end if;
  if coalesce(btrim(p_reason),'') = '' then raise exception 'value adjustment reason is required'; end if;
  v_hash := md5('value_adj|' || p_item_id || '|' || p_delta_value_paise || '|' || p_business_date);
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key, 'post_inventory_value_adjustment', v_hash);
  if v_existing is not null then
    return jsonb_build_object('movement_id', v_existing, 'idempotent_replay', true);
  end if;
  select * into v_item from public.inventory_items
   where id = p_item_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'inventory item not found in this workspace'; end if;
  if v_item.on_hand_milli = 0 then raise exception 'cannot adjust value of zero-quantity stock'; end if;
  v_mov := public.inv_post_movement(p_workspace_id, p_item_id, 'value_adjustment', 0,
    p_delta_value_paise, p_business_date, p_reason, 'value_adjustment', null, null, p_idempotency_key);
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'post_inventory_value_adjustment', v_hash, v_mov);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.inventory_value_adjusted', 'inventory_item', p_item_id,
          jsonb_build_object('delta_value_paise', p_delta_value_paise, 'reason', p_reason));
  return jsonb_build_object('movement_id', v_mov, 'idempotent_replay', false);
end $$;

-- WAC consumption primitive (Stage B wires checkout/recipes/wastage).
create or replace function public.consume_inventory_at_wac(p_workspace_id uuid,
  p_item_id uuid, p_qty_milli bigint, p_business_date date, p_reason text,
  p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_hash text; v_existing uuid; v_mov uuid; v_item record; v_cost bigint;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if p_qty_milli <= 0 then raise exception 'consumption quantity must be positive'; end if;
  v_hash := md5('consume|' || p_item_id || '|' || p_qty_milli || '|' || p_business_date);
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key, 'consume_inventory_at_wac', v_hash);
  if v_existing is not null then
    select -value_paise into v_cost from public.stock_movements where id = v_existing;
    return jsonb_build_object('movement_id', v_existing, 'cost_paise', v_cost, 'idempotent_replay', true);
  end if;
  select * into v_item from public.inventory_items
   where id = p_item_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'inventory item not found in this workspace'; end if;
  if p_qty_milli > v_item.on_hand_milli then
    raise exception 'negative inventory is not permitted for %', v_item.name;
  end if;
  v_cost := public.inv_wac_cost(v_item.on_hand_milli, v_item.value_paise, p_qty_milli);
  v_mov := public.inv_post_movement(p_workspace_id, p_item_id, 'consumption', -p_qty_milli,
    -v_cost, p_business_date, coalesce(p_reason,''), 'consumption', null, null, p_idempotency_key);
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'consume_inventory_at_wac', v_hash, v_mov);
  return jsonb_build_object('movement_id', v_mov, 'cost_paise', v_cost, 'idempotent_replay', false);
end $$;

-- ---------------------------------------------------------- purchase orders
create or replace function public.create_purchase_order(p_workspace_id uuid,
  p_supplier_id uuid, p_ordered_on date, p_expected_on date, p_notes text,
  p_lines jsonb, p_send boolean, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_hash text; v_existing uuid; v_po uuid; v_seq bigint; v_number text; r record; v_qty bigint;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'purchase order needs at least one line';
  end if;
  if not exists (select 1 from public.pos_suppliers
                 where id = p_supplier_id and workspace_id = p_workspace_id and archived_at is null) then
    raise exception 'supplier not found in this workspace';
  end if;
  v_hash := md5('po|' || p_supplier_id || '|' || p_ordered_on || '|' || p_lines::text || '|' || coalesce(p_send,false));
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key, 'create_purchase_order', v_hash);
  if v_existing is not null then
    select po_number into v_number from public.purchase_orders where id = v_existing;
    return jsonb_build_object('purchase_order_id', v_existing, 'po_number', v_number, 'idempotent_replay', true);
  end if;
  insert into public.purchase_order_sequences (workspace_id, next_value) values (p_workspace_id, 2)
  on conflict (workspace_id) do update set next_value = public.purchase_order_sequences.next_value + 1
  returning next_value - 1 into v_seq;
  v_number := 'PO-' || lpad(v_seq::text, 6, '0');
  insert into public.purchase_orders (workspace_id, supplier_id, po_number, status,
    ordered_on, expected_on, notes, created_by, idempotency_key, payload_hash)
  values (p_workspace_id, p_supplier_id, v_number, case when p_send then 'sent' else 'draft' end,
    p_ordered_on, p_expected_on, coalesce(p_notes,''), auth.uid(), p_idempotency_key, v_hash)
  returning id into v_po;
  for r in select * from jsonb_to_recordset(p_lines) as x(
      item_id uuid, purchase_qty_milli bigint, purchase_unit text,
      unit_price_paise bigint, tax_rate_basis_points int)
  loop
    if r.unit_price_paise is null or r.unit_price_paise < 0 then raise exception 'unit price invalid'; end if;
    v_qty := public.inv_convert(r.item_id, p_workspace_id, r.purchase_qty_milli, r.purchase_unit);
    insert into public.purchase_order_items (workspace_id, purchase_order_id, item_id,
      description_snapshot, ordered_qty_milli, purchase_qty_milli, purchase_unit,
      unit_price_paise, tax_rate_basis_points, line_total_paise)
    select p_workspace_id, v_po, r.item_id, i.name, v_qty, r.purchase_qty_milli, r.purchase_unit,
      r.unit_price_paise, coalesce(r.tax_rate_basis_points,0),
      floor((r.purchase_qty_milli::numeric * r.unit_price_paise / 1000) + 0.5)::bigint
    from public.inventory_items i where i.id = r.item_id and i.workspace_id = p_workspace_id
      and i.archived_at is null;
    if not found then raise exception 'inventory item not found or archived'; end if;
  end loop;
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'create_purchase_order', v_hash, v_po);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.purchase_order_created', 'purchase_order', v_po,
          jsonb_build_object('po_number', v_number));
  return jsonb_build_object('purchase_order_id', v_po, 'po_number', v_number, 'idempotent_replay', false);
end $$;

create or replace function public.set_purchase_order_status(p_workspace_id uuid,
  p_order_id uuid, p_status text, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_po record;
begin
  perform public.inv_assert_manager(p_workspace_id);
  select * into v_po from public.purchase_orders
   where id = p_order_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'purchase order not found in this workspace'; end if;
  if p_status = 'sent' and v_po.status <> 'draft' then
    raise exception 'only a draft purchase order can be sent';
  end if;
  if p_status = 'cancelled' and exists (select 1 from public.purchase_order_items
      where purchase_order_id = p_order_id and received_qty_milli > 0) then
    raise exception 'cannot cancel after receipt; close with a reason instead';
  end if;
  if p_status = 'closed' and coalesce(btrim(p_reason),'') = '' then
    raise exception 'closing a purchase order requires a reason';
  end if;
  if p_status not in ('sent','cancelled','closed') then raise exception 'invalid status'; end if;
  if v_po.status in ('cancelled','closed') then raise exception 'purchase order is already %', v_po.status; end if;
  update public.purchase_orders set status = p_status, close_reason = nullif(btrim(coalesce(p_reason,'')),''),
    updated_at = now() where id = p_order_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.purchase_order_' || p_status, 'purchase_order', p_order_id,
          jsonb_build_object('reason', p_reason));
  return jsonb_build_object('purchase_order_id', p_order_id, 'status', p_status);
end $$;

-- ---------------------------------------------------------- goods receipt
create or replace function public.post_goods_receipt(p_workspace_id uuid,
  p_supplier_id uuid, p_purchase_order_id uuid, p_supplier_invoice_ref text,
  p_received_on date, p_lines jsonb, p_discount_paise bigint,
  p_delivery_charge_paise bigint, p_tax_treatment text,
  p_direct_purchase_reason text, p_over_receipt_override_reason text,
  p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_hash text; v_existing uuid; v_receipt uuid; v_supplier record; v_po record;
  v_goods_total bigint; v_tax_total bigint := 0; v_payable_total bigint := 0;
  v_terms int; r record; v_mov uuid; v_tax bigint; v_inv_value bigint; v_payable bigint;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'goods receipt needs at least one line';
  end if;
  if coalesce(p_discount_paise,0) < 0 or coalesce(p_delivery_charge_paise,0) < 0 then
    raise exception 'discount/delivery cannot be negative';
  end if;
  if coalesce(p_tax_treatment,'included_in_cost') not in ('included_in_cost','excluded_from_cost') then
    raise exception 'invalid tax treatment';
  end if;
  select * into v_supplier from public.pos_suppliers
   where id = p_supplier_id and workspace_id = p_workspace_id and archived_at is null;
  if not found then raise exception 'supplier not found in this workspace'; end if;
  v_hash := md5('gr|' || p_supplier_id || '|' || coalesce(p_purchase_order_id::text,'') || '|' ||
    p_received_on || '|' || p_lines::text || '|' || coalesce(p_discount_paise,0) || '|' ||
    coalesce(p_delivery_charge_paise,0) || '|' || coalesce(p_tax_treatment,''));
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key, 'post_goods_receipt', v_hash);
  if v_existing is not null then
    select total_payable_paise into v_payable_total from public.goods_receipts where id = v_existing;
    return jsonb_build_object('goods_receipt_id', v_existing, 'total_payable_paise', v_payable_total,
      'idempotent_replay', true);
  end if;
  if p_purchase_order_id is not null then
    select * into v_po from public.purchase_orders
     where id = p_purchase_order_id and workspace_id = p_workspace_id for update;
    if not found then raise exception 'purchase order not found in this workspace'; end if;
    if v_po.supplier_id <> p_supplier_id then
      raise exception 'purchase order supplier does not match receipt supplier';
    end if;
    if v_po.status not in ('sent','partially_received') then
      raise exception 'purchase order is %; goods cannot be received against it', v_po.status;
    end if;
  elsif coalesce(btrim(p_direct_purchase_reason),'') = '' then
    raise exception 'direct purchase without a purchase order requires a reason';
  end if;
  -- Stage resolved lines (deterministic item lock order via ORDER BY in insert).
  create temp table _gr_lines on commit drop as
  select x.item_id, x.purchase_order_item_id, x.purchase_qty_milli, x.purchase_unit,
         x.unit_price_paise, coalesce(x.tax_rate_basis_points,0) as tax_bps,
         public.inv_convert(x.item_id, p_workspace_id, x.purchase_qty_milli, x.purchase_unit) as qty_milli,
         floor((x.purchase_qty_milli::numeric * x.unit_price_paise / 1000) + 0.5)::bigint as goods_paise
  from jsonb_to_recordset(p_lines) as x(item_id uuid, purchase_order_item_id uuid,
    purchase_qty_milli bigint, purchase_unit text, unit_price_paise bigint,
    tax_rate_basis_points int);
  if exists (select 1 from _gr_lines where unit_price_paise is null or unit_price_paise < 0) then
    raise exception 'unit price invalid';
  end if;
  if exists (select 1 from _gr_lines l join public.inventory_items i on i.id = l.item_id
             where i.archived_at is not null) then
    raise exception 'inventory item is archived';
  end if;
  select coalesce(sum(goods_paise),0) into v_goods_total from _gr_lines;
  if coalesce(p_discount_paise,0) > v_goods_total then
    raise exception 'purchase discount exceeds goods value';
  end if;
  if exists (select 1 from _gr_lines where goods_paise = 0)
     and coalesce(btrim(p_direct_purchase_reason),'') = ''
     and coalesce(btrim(p_over_receipt_override_reason),'') = '' then
    raise exception 'zero-value receipt lines (free samples) require a reason';
  end if;
  if p_purchase_order_id is not null then
    -- Resolve PO line per receipt line; validate + over-receipt aggregate.
    update _gr_lines l set purchase_order_item_id = poi.id
      from public.purchase_order_items poi
     where l.purchase_order_item_id is null and poi.purchase_order_id = p_purchase_order_id
       and poi.item_id = l.item_id;
    if exists (select 1 from _gr_lines l where l.purchase_order_item_id is null
        or not exists (select 1 from public.purchase_order_items poi
                       where poi.id = l.purchase_order_item_id
                         and poi.purchase_order_id = p_purchase_order_id
                         and poi.item_id = l.item_id)) then
      raise exception 'receipt line is not on the purchase order';
    end if;
    if coalesce(btrim(p_over_receipt_override_reason),'') = '' and exists (
      select 1 from (select purchase_order_item_id, sum(qty_milli) as q from _gr_lines group by 1) agg
      join public.purchase_order_items poi on poi.id = agg.purchase_order_item_id
      where poi.received_qty_milli + agg.q > poi.ordered_qty_milli) then
      raise exception 'over-receipt requires an override reason';
    end if;
  end if;
  -- Largest-remainder allocation of discount (by goods) and delivery (by discounted).
  create temp table _gr_alloc on commit drop as
  with base as (
    select *, row_number() over (order by item_id, purchase_qty_milli) as rn from _gr_lines),
  disc as (
    select rn,
      case when v_goods_total = 0 then 0
        else floor(coalesce(p_discount_paise,0)::numeric * goods_paise / v_goods_total)::bigint end as base_alloc,
      case when v_goods_total = 0 then 0
        else (coalesce(p_discount_paise,0)::numeric * goods_paise / v_goods_total)
             - floor(coalesce(p_discount_paise,0)::numeric * goods_paise / v_goods_total) end as rem
    from base),
  disc_ranked as (
    select rn, base_alloc + case when row_number() over (order by rem desc, rn)
        <= coalesce(p_discount_paise,0) - (select coalesce(sum(base_alloc),0) from disc)
      then 1 else 0 end as discount_alloc from disc),
  with_disc as (
    select b.*, d.discount_alloc, b.goods_paise - d.discount_alloc as taxable from base b
    join disc_ranked d using (rn)),
  del_base as (
    select rn,
      case when (select sum(taxable) from with_disc) = 0
        then case when rn = 1 then coalesce(p_delivery_charge_paise,0) else 0 end
        else floor(coalesce(p_delivery_charge_paise,0)::numeric * taxable
                   / (select sum(taxable) from with_disc))::bigint end as base_alloc,
      case when (select sum(taxable) from with_disc) = 0 then 0
        else (coalesce(p_delivery_charge_paise,0)::numeric * taxable
              / (select sum(taxable) from with_disc))
             - floor(coalesce(p_delivery_charge_paise,0)::numeric * taxable
                     / (select sum(taxable) from with_disc)) end as rem
    from with_disc),
  del_ranked as (
    select rn, base_alloc + case when (select sum(taxable) from with_disc) > 0
        and row_number() over (order by rem desc, rn)
          <= coalesce(p_delivery_charge_paise,0) - (select coalesce(sum(base_alloc),0) from del_base)
      then 1 else 0 end as delivery_alloc from del_base)
  select w.*, dr.delivery_alloc from with_disc w join del_ranked dr using (rn);
  v_terms := coalesce(v_supplier.payment_terms_days, 0);
  insert into public.goods_receipts (workspace_id, supplier_id, purchase_order_id,
    supplier_invoice_ref, received_on, due_on, payment_terms_days_snapshot, tax_treatment,
    discount_paise, delivery_charge_paise, goods_paise, tax_paise, total_payable_paise,
    over_receipt_override_reason, direct_purchase_reason, received_by, idempotency_key, payload_hash)
  values (p_workspace_id, p_supplier_id, p_purchase_order_id, coalesce(p_supplier_invoice_ref,''),
    p_received_on, p_received_on + v_terms, v_terms,
    coalesce(p_tax_treatment,'included_in_cost'), coalesce(p_discount_paise,0),
    coalesce(p_delivery_charge_paise,0), v_goods_total, 0, 0,
    nullif(btrim(coalesce(p_over_receipt_override_reason,'')),''),
    nullif(btrim(coalesce(p_direct_purchase_reason,'')),''), auth.uid(), p_idempotency_key, v_hash)
  returning id into v_receipt;
  for r in select * from _gr_alloc order by item_id, rn loop
    v_tax := floor((r.taxable::numeric * r.tax_bps / 10000) + 0.5)::bigint;
    v_inv_value := r.taxable + r.delivery_alloc
      + case when coalesce(p_tax_treatment,'included_in_cost') = 'included_in_cost' then v_tax else 0 end;
    v_payable := r.taxable + r.delivery_alloc + v_tax;
    v_tax_total := v_tax_total + v_tax;
    v_payable_total := v_payable_total + v_payable;
    v_mov := public.inv_post_movement(p_workspace_id, r.item_id, 'receipt', r.qty_milli,
      v_inv_value, p_received_on, coalesce(nullif(p_supplier_invoice_ref,''),'goods receipt'),
      'goods_receipt', v_receipt, null, p_idempotency_key || ':' || r.rn);
    insert into public.goods_receipt_items (workspace_id, goods_receipt_id,
      purchase_order_item_id, item_id, received_qty_milli, purchase_qty_milli, purchase_unit,
      unit_price_paise, tax_rate_basis_points, goods_paise, discount_allocated_paise,
      delivery_allocated_paise, tax_paise, inventory_value_paise, payable_paise, movement_id)
    values (p_workspace_id, v_receipt, r.purchase_order_item_id, r.item_id, r.qty_milli,
      r.purchase_qty_milli, r.purchase_unit, r.unit_price_paise, r.tax_bps, r.goods_paise,
      r.discount_alloc, r.delivery_alloc, v_tax, v_inv_value, v_payable, v_mov);
    if r.purchase_order_item_id is not null then
      update public.purchase_order_items
         set received_qty_milli = received_qty_milli + r.qty_milli
       where id = r.purchase_order_item_id;
    end if;
  end loop;
  update public.goods_receipts set tax_paise = v_tax_total, total_payable_paise = v_payable_total
   where id = v_receipt;
  if p_purchase_order_id is not null then
    update public.purchase_orders set
      status = case when exists (select 1 from public.purchase_order_items
                                 where purchase_order_id = p_purchase_order_id
                                   and received_qty_milli < ordered_qty_milli)
                    then 'partially_received' else 'received' end,
      updated_at = now()
     where id = p_purchase_order_id;
  end if;
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'post_goods_receipt', v_hash, v_receipt);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.goods_receipt_posted', 'goods_receipt', v_receipt,
          jsonb_build_object('total_payable_paise', v_payable_total,
                             'supplier_invoice_ref', p_supplier_invoice_ref));
  return jsonb_build_object('goods_receipt_id', v_receipt,
    'total_payable_paise', v_payable_total, 'tax_paise', v_tax_total, 'idempotent_replay', false);
end $$;

create or replace function public.reverse_goods_receipt(p_workspace_id uuid,
  p_receipt_id uuid, p_business_date date, p_reason text, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_hash text; v_existing uuid; v_receipt record; r record;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if coalesce(btrim(p_reason),'') = '' then raise exception 'receipt reversal reason is required'; end if;
  v_hash := md5('gr_rev|' || p_receipt_id || '|' || p_business_date);
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key, 'reverse_goods_receipt', v_hash);
  if v_existing is not null then
    return jsonb_build_object('goods_receipt_id', v_existing, 'idempotent_replay', true);
  end if;
  select * into v_receipt from public.goods_receipts
   where id = p_receipt_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'goods receipt not found in this workspace'; end if;
  if v_receipt.status = 'reversed' then raise exception 'goods receipt is already reversed'; end if;
  for r in select * from public.goods_receipt_items
           where goods_receipt_id = p_receipt_id order by item_id loop
    perform public.inv_post_movement(p_workspace_id, r.item_id, 'receipt_reversal',
      -r.received_qty_milli, -r.inventory_value_paise, p_business_date, p_reason,
      'goods_receipt', p_receipt_id, r.movement_id, p_idempotency_key || ':' || r.id);
    if r.purchase_order_item_id is not null then
      update public.purchase_order_items
         set received_qty_milli = greatest(0, received_qty_milli - r.received_qty_milli)
       where id = r.purchase_order_item_id;
    end if;
  end loop;
  update public.goods_receipts set status = 'reversed', reversal_reason = p_reason
   where id = p_receipt_id;
  if v_receipt.purchase_order_id is not null then
    update public.purchase_orders set
      status = case when exists (select 1 from public.purchase_order_items
                                 where purchase_order_id = v_receipt.purchase_order_id
                                   and received_qty_milli > 0)
                    then 'partially_received' else 'sent' end,
      updated_at = now()
     where id = v_receipt.purchase_order_id and status in ('received','partially_received');
  end if;
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'reverse_goods_receipt', v_hash, p_receipt_id);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.goods_receipt_reversed', 'goods_receipt', p_receipt_id,
          jsonb_build_object('reason', p_reason));
  return jsonb_build_object('goods_receipt_id', p_receipt_id, 'idempotent_replay', false);
end $$;

create or replace function public.post_supplier_return(p_workspace_id uuid,
  p_supplier_id uuid, p_receipt_id uuid, p_item_id uuid, p_qty_milli bigint,
  p_returned_on date, p_reason text, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_hash text; v_existing uuid; v_ret uuid; v_mov uuid; v_line record;
  v_value bigint; v_inv_value bigint; v_item record;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if p_qty_milli <= 0 then raise exception 'return quantity must be positive'; end if;
  if coalesce(btrim(p_reason),'') = '' then raise exception 'supplier return reason is required'; end if;
  v_hash := md5('sret|' || p_supplier_id || '|' || coalesce(p_receipt_id::text,'') || '|' ||
                p_item_id || '|' || p_qty_milli || '|' || p_returned_on);
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key, 'post_supplier_return', v_hash);
  if v_existing is not null then
    return jsonb_build_object('supplier_return_id', v_existing, 'idempotent_replay', true);
  end if;
  if not exists (select 1 from public.pos_suppliers
                 where id = p_supplier_id and workspace_id = p_workspace_id and archived_at is null) then
    raise exception 'supplier not found in this workspace';
  end if;
  if p_receipt_id is not null then
    select gri.* into v_line from public.goods_receipt_items gri
    join public.goods_receipts gr on gr.id = gri.goods_receipt_id
    where gri.goods_receipt_id = p_receipt_id and gri.item_id = p_item_id
      and gr.workspace_id = p_workspace_id and gr.supplier_id = p_supplier_id
      and gr.status = 'posted' limit 1;
    if not found then raise exception 'item was not on that receipt for this supplier'; end if;
    if p_qty_milli > v_line.received_qty_milli then
      raise exception 'return quantity exceeds received quantity';
    end if;
    v_value := case when p_qty_milli = v_line.received_qty_milli then v_line.payable_paise
      else floor(v_line.payable_paise::numeric * p_qty_milli / v_line.received_qty_milli)::bigint end;
    v_inv_value := case when p_qty_milli = v_line.received_qty_milli then v_line.inventory_value_paise
      else floor(v_line.inventory_value_paise::numeric * p_qty_milli / v_line.received_qty_milli)::bigint end;
  else
    select * into v_item from public.inventory_items
     where id = p_item_id and workspace_id = p_workspace_id for update;
    if not found then raise exception 'inventory item not found in this workspace'; end if;
    if p_qty_milli > v_item.on_hand_milli then
      raise exception 'negative inventory is not permitted for %', v_item.name;
    end if;
    v_value := public.inv_wac_cost(v_item.on_hand_milli, v_item.value_paise, p_qty_milli);
    v_inv_value := v_value;
  end if;
  v_mov := public.inv_post_movement(p_workspace_id, p_item_id, 'supplier_return', -p_qty_milli,
    -v_inv_value, p_returned_on, p_reason, 'supplier_return', p_receipt_id, null, p_idempotency_key);
  insert into public.supplier_returns (workspace_id, supplier_id, goods_receipt_id, item_id,
    qty_milli, value_paise, returned_on, reason, movement_id, actor_id, idempotency_key, payload_hash)
  values (p_workspace_id, p_supplier_id, p_receipt_id, p_item_id, p_qty_milli, v_value,
    p_returned_on, p_reason, v_mov, auth.uid(), p_idempotency_key, v_hash)
  returning id into v_ret;
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'post_supplier_return', v_hash, v_ret);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.supplier_return', 'supplier_return', v_ret,
          jsonb_build_object('value_paise', v_value, 'reason', p_reason));
  return jsonb_build_object('supplier_return_id', v_ret, 'value_paise', v_value, 'idempotent_replay', false);
end $$;

-- ---------------------------------------------------------- payables & payments
create or replace function public.receipt_open_paise(p_receipt_id uuid)
returns bigint language sql stable security definer set search_path = '' as $$
  select case when gr.status = 'reversed' then 0
    else gr.total_payable_paise
      - coalesce((select sum(a.amount_paise) from public.supplier_payment_allocations a
                  join public.supplier_payments p on p.id = a.supplier_payment_id
                  where a.goods_receipt_id = gr.id and p.status = 'posted'), 0)
      - coalesce((select sum(r.value_paise) from public.supplier_returns r
                  where r.goods_receipt_id = gr.id), 0)
    end
  from public.goods_receipts gr where gr.id = p_receipt_id
$$;
revoke execute on function public.receipt_open_paise(uuid) from public, anon;
grant execute on function public.receipt_open_paise(uuid) to authenticated;

create or replace function public.supplier_outstanding_paise(p_workspace_id uuid, p_supplier_id uuid)
returns bigint language plpgsql stable security definer set search_path = '' as $$
declare v bigint;
begin
  perform public.inv_assert_manager(p_workspace_id);
  select coalesce(sum(public.receipt_open_paise(gr.id)),0)
       - coalesce((select sum(p.unallocated_paise) from public.supplier_payments p
                   where p.workspace_id = p_workspace_id and p.supplier_id = p_supplier_id
                     and p.status = 'posted'),0)
       - coalesce((select sum(r.value_paise) from public.supplier_returns r
                   where r.workspace_id = p_workspace_id and r.supplier_id = p_supplier_id
                     and r.goods_receipt_id is null),0)
    into v
  from public.goods_receipts gr
  where gr.workspace_id = p_workspace_id and gr.supplier_id = p_supplier_id;
  return v;
end $$;

create or replace function public.post_supplier_payment(p_workspace_id uuid,
  p_supplier_id uuid, p_paid_on date, p_amount_paise bigint, p_method text,
  p_account_id uuid, p_reference_note text, p_allocations jsonb,
  p_advance_approved_by_owner boolean, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text; v_hash text; v_existing uuid; v_payment uuid; v_txn uuid;
  v_allocated bigint := 0; v_unallocated bigint; r record; v_amt bigint;
begin
  v_role := public.inv_assert_manager(p_workspace_id);
  if p_amount_paise is null or p_amount_paise <= 0 then raise exception 'payment amount must be positive'; end if;
  if p_method not in ('cash','upi','card','bank') then raise exception 'invalid payment method'; end if;
  if not exists (select 1 from public.pos_suppliers
                 where id = p_supplier_id and workspace_id = p_workspace_id and archived_at is null) then
    raise exception 'supplier not found in this workspace';
  end if;
  if not exists (select 1 from public.financial_accounts
                 where id = p_account_id and workspace_id = p_workspace_id
                   and kind = 'asset' and archived_at is null) then
    raise exception 'supplier payments must be recorded from an active asset account';
  end if;
  v_hash := md5('spay|' || p_supplier_id || '|' || p_paid_on || '|' || p_amount_paise || '|' ||
                p_method || '|' || p_account_id || '|' || coalesce(p_allocations::text,''));
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key, 'post_supplier_payment', v_hash);
  if v_existing is not null then
    return jsonb_build_object('supplier_payment_id', v_existing, 'idempotent_replay', true);
  end if;
  -- Lock supplier receipts to serialize allocation against concurrent payments.
  perform 1 from public.goods_receipts
   where workspace_id = p_workspace_id and supplier_id = p_supplier_id
   order by due_on, received_on, id for update;
  create temp table _sp_alloc (goods_receipt_id uuid, amount_paise bigint) on commit drop;
  if p_allocations is not null and jsonb_typeof(p_allocations) = 'array'
     and jsonb_array_length(p_allocations) > 0 then
    for r in select * from jsonb_to_recordset(p_allocations)
             as x(goods_receipt_id uuid, amount_paise bigint) loop
      if r.amount_paise is null or r.amount_paise <= 0 then raise exception 'allocation must be positive'; end if;
      if not exists (select 1 from public.goods_receipts
                     where id = r.goods_receipt_id and workspace_id = p_workspace_id
                       and supplier_id = p_supplier_id) then
        raise exception 'allocation receipt not found for this supplier';
      end if;
      if r.amount_paise > public.receipt_open_paise(r.goods_receipt_id) then
        raise exception 'allocation exceeds receipt open amount';
      end if;
      insert into _sp_alloc values (r.goods_receipt_id, r.amount_paise);
    end loop;
  else
    v_unallocated := p_amount_paise;
    for r in select id, public.receipt_open_paise(id) as open_paise
             from public.goods_receipts
             where workspace_id = p_workspace_id and supplier_id = p_supplier_id
               and status = 'posted'
             order by due_on, received_on, id loop
      exit when v_unallocated <= 0;
      v_amt := least(v_unallocated, r.open_paise);
      if v_amt > 0 then
        insert into _sp_alloc values (r.id, v_amt);
        v_unallocated := v_unallocated - v_amt;
      end if;
    end loop;
  end if;
  select coalesce(sum(amount_paise),0) into v_allocated from _sp_alloc;
  if v_allocated > p_amount_paise then raise exception 'allocations exceed payment amount'; end if;
  v_unallocated := p_amount_paise - v_allocated;
  if v_unallocated > 0 and not (coalesce(p_advance_approved_by_owner,false) and v_role = 'owner') then
    raise exception 'overpayment creates a supplier advance and requires explicit owner approval';
  end if;
  insert into public.transactions (workspace_id, type, category_id, occurred_on, description,
    notes, status, idempotency_key, payload_hash, created_by)
  values (p_workspace_id, 'supplier_payment', null, p_paid_on,
    'Supplier payment', coalesce(p_reference_note,''), 'posted',
    p_idempotency_key, v_hash, auth.uid())
  returning id into v_txn;
  insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
  values (p_workspace_id, v_txn, p_account_id, -p_amount_paise);
  insert into public.supplier_payments (workspace_id, supplier_id, paid_on, amount_paise,
    method, account_id, reference_note, unallocated_paise, advance_approved_by_owner,
    ledger_transaction_id, created_by, idempotency_key, payload_hash)
  values (p_workspace_id, p_supplier_id, p_paid_on, p_amount_paise, p_method, p_account_id,
    coalesce(p_reference_note,''), v_unallocated, coalesce(p_advance_approved_by_owner,false),
    v_txn, auth.uid(), p_idempotency_key, v_hash)
  returning id into v_payment;
  insert into public.supplier_payment_allocations (workspace_id, supplier_payment_id,
    goods_receipt_id, amount_paise)
  select p_workspace_id, v_payment, goods_receipt_id, amount_paise from _sp_alloc;
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'post_supplier_payment', v_hash, v_payment);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.supplier_payment', 'supplier_payment', v_payment,
          jsonb_build_object('amount_paise', p_amount_paise, 'unallocated_paise', v_unallocated));
  return jsonb_build_object('supplier_payment_id', v_payment,
    'unallocated_paise', v_unallocated, 'idempotent_replay', false);
end $$;

create or replace function public.reverse_supplier_payment(p_workspace_id uuid,
  p_payment_id uuid, p_business_date date, p_reason text, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_hash text; v_existing uuid; v_payment record; v_txn uuid;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if coalesce(btrim(p_reason),'') = '' then raise exception 'payment reversal reason is required'; end if;
  v_hash := md5('spay_rev|' || p_payment_id || '|' || p_business_date);
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key, 'reverse_supplier_payment', v_hash);
  if v_existing is not null then
    return jsonb_build_object('supplier_payment_id', v_existing, 'idempotent_replay', true);
  end if;
  select * into v_payment from public.supplier_payments
   where id = p_payment_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'supplier payment not found in this workspace'; end if;
  if v_payment.status = 'reversed' then raise exception 'supplier payment is already reversed'; end if;
  insert into public.transactions (workspace_id, type, category_id, occurred_on, description,
    notes, status, reversal_of_id, idempotency_key, payload_hash, created_by)
  values (p_workspace_id, 'reversal', null, p_business_date, 'Supplier payment reversal',
    p_reason, 'posted', v_payment.ledger_transaction_id, p_idempotency_key, v_hash, auth.uid())
  returning id into v_txn;
  insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
  values (p_workspace_id, v_txn, v_payment.account_id, v_payment.amount_paise);
  update public.transactions set status = 'reversed' where id = v_payment.ledger_transaction_id;
  update public.supplier_payments set status = 'reversed', reversal_reason = p_reason,
    reversal_transaction_id = v_txn where id = p_payment_id;
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'reverse_supplier_payment', v_hash, p_payment_id);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.supplier_payment_reversed', 'supplier_payment',
          p_payment_id, jsonb_build_object('reason', p_reason));
  return jsonb_build_object('supplier_payment_id', p_payment_id, 'idempotent_replay', false);
end $$;

-- ---------------------------------------------------------- reporting views
create view public.inventory_valuation with (security_invoker = true) as
select i.workspace_id, i.id as item_id, i.name, i.kind, i.base_unit,
       i.on_hand_milli, i.value_paise, i.reorder_level_milli, i.par_level_milli,
       case when i.on_hand_milli > 0
         then floor(i.value_paise::numeric * 1000 / i.on_hand_milli)::bigint end
         as avg_cost_paise_per_base_unit,
       (i.reorder_level_milli is not null and i.on_hand_milli <= i.reorder_level_milli)
         as is_low_stock
from public.inventory_items i
where i.archived_at is null;
grant select on public.inventory_valuation to authenticated;

-- Reconciliation: materialised qty/value vs signed movement sums.
create view public.inventory_reconciliation with (security_invoker = true) as
select i.workspace_id, i.id as item_id, i.name, i.on_hand_milli,
       coalesce(sum(m.qty_milli),0)::bigint as movement_qty_milli,
       i.value_paise, coalesce(sum(m.value_paise),0)::bigint as movement_value_paise,
       (i.on_hand_milli = coalesce(sum(m.qty_milli),0)
        and i.value_paise = coalesce(sum(m.value_paise),0)) as balanced
from public.inventory_items i
left join public.stock_movements m on m.item_id = i.id
group by i.workspace_id, i.id, i.name, i.on_hand_milli, i.value_paise;
grant select on public.inventory_reconciliation to authenticated;

grant execute on function
  public.post_opening_stock(uuid,uuid,bigint,bigint,date,text,text),
  public.adjust_inventory_item(uuid,uuid,bigint,bigint,date,text,text,text),
  public.post_inventory_value_adjustment(uuid,uuid,bigint,date,text,text),
  public.consume_inventory_at_wac(uuid,uuid,bigint,date,text,text),
  public.create_purchase_order(uuid,uuid,date,date,text,jsonb,boolean,text),
  public.set_purchase_order_status(uuid,uuid,text,text),
  public.post_goods_receipt(uuid,uuid,uuid,text,date,jsonb,bigint,bigint,text,text,text,text),
  public.reverse_goods_receipt(uuid,uuid,date,text,text),
  public.post_supplier_return(uuid,uuid,uuid,uuid,bigint,date,text,text),
  public.supplier_outstanding_paise(uuid,uuid),
  public.post_supplier_payment(uuid,uuid,date,bigint,text,uuid,text,jsonb,boolean,text),
  public.reverse_supplier_payment(uuid,uuid,date,text,text)
to authenticated;
revoke execute on function
  public.post_opening_stock(uuid,uuid,bigint,bigint,date,text,text),
  public.adjust_inventory_item(uuid,uuid,bigint,bigint,date,text,text,text),
  public.post_inventory_value_adjustment(uuid,uuid,bigint,date,text,text),
  public.consume_inventory_at_wac(uuid,uuid,bigint,date,text,text),
  public.create_purchase_order(uuid,uuid,date,date,text,jsonb,boolean,text),
  public.set_purchase_order_status(uuid,uuid,text,text),
  public.post_goods_receipt(uuid,uuid,uuid,text,date,jsonb,bigint,bigint,text,text,text,text),
  public.reverse_goods_receipt(uuid,uuid,date,text,text),
  public.post_supplier_return(uuid,uuid,uuid,uuid,bigint,date,text,text),
  public.supplier_outstanding_paise(uuid,uuid),
  public.post_supplier_payment(uuid,uuid,date,bigint,text,uuid,text,jsonb,boolean,text),
  public.reverse_supplier_payment(uuid,uuid,date,text,text)
from public, anon;
