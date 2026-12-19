-- ORBIS Directive 007B.2 Stage B: recipes, checkout consumption/COGS,
-- wastage, stock counts, legacy stock cutover, ORB-014/ORB-015 corrections.
-- Fix-forward only. Apply AFTER 20261219000100_directive_007b2_stage_a.sql.
-- Switch-over model: pos_products.costing_mode NULL = legacy behaviour
-- (stock_quantity counter authoritative, exactly as pre-Stage-B).
-- 'direct'   = sale consumes linked finished_good inventory item (pcs).
-- 'recipe'   = sale consumes active recipe ingredients at WAC.
-- 'untracked'= no consumption, COGS 0 (excluded from costed coverage).
-- Negative inventory is rejected (no allow-negative policy in Stage B).
-- Checkout return payload and invoice snapshot carry NO cost data;
-- COGS lives only in pos_sale_consumption (manager+ RLS, cashier denied).

-- ---------------------------------------------------------- product costing
alter table public.pos_products
  add column if not exists costing_mode text
    check (costing_mode is null or costing_mode in ('direct','recipe','untracked')),
  add column if not exists inventory_item_id uuid,
  add column if not exists stock_migrated_at timestamptz;
do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'pos_products_inventory_item_fk'
                   and conrelid = 'public.pos_products'::regclass) then
    alter table public.pos_products
      add constraint pos_products_inventory_item_fk
      foreign key (inventory_item_id, workspace_id)
      references public.inventory_items (id, workspace_id);
  end if;
end $$;

-- Uncosted: quantity on hand whose cost basis is unknown (legacy cutover
-- opening at value 0, count surplus into zero stock). Clears when the item
-- quantity reaches zero (later stock is fully receipt-costed).
alter table public.inventory_items
  add column if not exists uncosted boolean not null default false;

-- ORB-015: residual variance recorded on controlled receipt correction
-- (signed: positive = receipt value not removed, negative = excess removed).
alter table public.goods_receipts
  add column if not exists variance_paise bigint not null default 0;

-- ---------------------------------------------------------- movement types
do $$
declare c record;
begin
  for c in select conname from pg_constraint
           where conrelid = 'public.stock_movements'::regclass and contype = 'c'
             and pg_get_constraintdef(oid) like '%supplier_return%'
             and pg_get_constraintdef(oid) like '%consumption%'
  loop execute format('alter table public.stock_movements drop constraint %I', c.conname); end loop;
end $$;
alter table public.stock_movements
  add constraint stock_movements_type_check check (type in (
    'opening','receipt','receipt_reversal','supplier_return','adjustment',
    'count_variance','value_adjustment','consumption','wastage','refund_restock'));

-- ---------------------------------------------------------- recipes
create table public.pos_recipes (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  product_id uuid not null,
  version int not null check (version > 0),
  status text not null default 'draft'
    check (status in ('draft','active','superseded','archived')),
  yield_qty_milli bigint not null default 1000 check (yield_qty_milli > 0),
  created_by uuid not null references auth.users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (product_id, version),
  foreign key (product_id, workspace_id)
    references public.pos_products (id, workspace_id)
);
create unique index pos_recipes_one_active_uidx
  on public.pos_recipes (product_id) where status = 'active';
create index pos_recipes_workspace_idx on public.pos_recipes (workspace_id);

create table public.pos_recipe_lines (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  recipe_id uuid not null,
  item_id uuid not null,
  qty_milli bigint not null check (qty_milli > 0),
  name_snapshot text not null,
  base_unit_snapshot text not null check (base_unit_snapshot in ('g','ml','pcs')),
  created_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (recipe_id, item_id),
  foreign key (recipe_id, workspace_id)
    references public.pos_recipes (id, workspace_id) on delete cascade,
  foreign key (item_id, workspace_id)
    references public.inventory_items (id, workspace_id)
);

-- ---------------------------------------------------------- sale consumption
create table public.pos_sale_consumption (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  order_item_id uuid not null unique,
  product_id uuid not null,
  costing_mode text not null check (costing_mode in ('direct','recipe','untracked')),
  recipe_id uuid references public.pos_recipes (id) on delete set null,
  recipe_version int,
  quantity int not null check (quantity > 0),
  cogs_paise bigint not null default 0 check (cogs_paise >= 0),
  uncosted boolean not null default false,
  -- [{item_id,name,qty_milli,cost_paise,movement_id,uncosted}]
  lines jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  unique (id, workspace_id),
  foreign key (order_item_id, workspace_id)
    references public.pos_order_items (id, workspace_id) on delete cascade,
  foreign key (product_id, workspace_id)
    references public.pos_products (id, workspace_id)
);
create index pos_sale_consumption_workspace_idx
  on public.pos_sale_consumption (workspace_id, created_at);

-- ---------------------------------------------------------- stock counts
create table public.pos_stock_counts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  status text not null default 'open' check (status in ('open','approved','cancelled')),
  business_date date not null,
  note text not null default '',
  -- [{item_id, counted_qty_milli}] as counted at start
  lines jsonb not null default '[]'::jsonb,
  -- [{item_id, expected_qty_milli, counted_qty_milli, delta_qty_milli,
  --   value_paise, movement_id}] computed at approval vs current on-hand
  variance jsonb,
  started_by uuid not null references auth.users (id),
  approved_by uuid references auth.users (id),
  approved_at timestamptz,
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  payload_hash text not null,
  approve_idempotency_key text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (workspace_id, idempotency_key)
);

-- ---------------------------------------------------------- RLS
-- Cashier: NO access to recipes, consumption costs or stock counts.
-- Writes are RPC-only (no insert/update/delete policies), as in Stage A.
do $$
declare t text;
begin
  foreach t in array array['pos_recipes','pos_recipe_lines',
                           'pos_sale_consumption','pos_stock_counts']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop trigger if exists %I on public.%I', t || '_reject_archived', t);
    execute format('create trigger %I before insert or update or delete on public.%I
                    for each row execute function public.reject_archived_workspace_write()',
                   t || '_reject_archived', t);
    execute format('create policy %I on public.%I for select to authenticated
                    using (public.has_workspace_role(workspace_id,
                           array[''owner'',''admin'',''manager'']))',
                   t || '_select', t);
  end loop;
end $$;
grant select on public.pos_recipes, public.pos_recipe_lines,
  public.pos_sale_consumption, public.pos_stock_counts to authenticated;

-- ---------------------------------------------------------- movement helper
-- Stage A inv_post_movement, plus: uncosted flag clears at zero quantity.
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
         value_paise = value_paise + p_value_paise,
         uncosted = case when on_hand_milli + p_qty_milli = 0 then false else uncosted end,
         updated_at = now()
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

-- ---------------------------------------------------------- recipe RPCs
create or replace function public.pos_recipe_create_draft(p_workspace_id uuid,
  p_product_id uuid, p_yield_qty_milli bigint, p_lines jsonb, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_hash text; v_existing uuid; v_recipe uuid; v_version int; r record;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if coalesce(p_yield_qty_milli, 1000) <= 0 then
    raise exception 'recipe yield must be positive';
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array'
     or jsonb_array_length(p_lines) = 0 then
    raise exception 'recipe needs at least one ingredient line';
  end if;
  v_hash := md5('recipe|' || p_product_id || '|' || coalesce(p_yield_qty_milli, 1000)
                || '|' || p_lines::text);
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key,
                                      'pos_recipe_create_draft', v_hash);
  if v_existing is not null then
    select version into v_version from public.pos_recipes where id = v_existing;
    return jsonb_build_object('recipe_id', v_existing, 'version', v_version,
                              'status', 'draft', 'idempotent_replay', true);
  end if;
  perform 1 from public.pos_products
   where id = p_product_id and workspace_id = p_workspace_id and archived_at is null
   for update;
  if not found then raise exception 'product not found in this workspace'; end if;
  if exists (select 1 from jsonb_to_recordset(p_lines) as x(item_id uuid, qty_milli bigint)
             group by item_id having count(*) > 1) then
    raise exception 'recipe lines must not repeat an ingredient';
  end if;
  for r in select * from jsonb_to_recordset(p_lines) as x(item_id uuid, qty_milli bigint)
  loop
    if r.item_id is null or coalesce(r.qty_milli, 0) <= 0 then
      raise exception 'recipe line quantity must be positive';
    end if;
    if not exists (select 1 from public.inventory_items
                   where id = r.item_id and workspace_id = p_workspace_id
                     and archived_at is null) then
      raise exception 'recipe ingredient not found in this workspace';
    end if;
  end loop;
  v_version := coalesce((select max(version) from public.pos_recipes
                         where product_id = p_product_id), 0) + 1;
  insert into public.pos_recipes (workspace_id, product_id, version, status,
    yield_qty_milli, created_by)
  values (p_workspace_id, p_product_id, v_version, 'draft',
          coalesce(p_yield_qty_milli, 1000), auth.uid())
  returning id into v_recipe;
  insert into public.pos_recipe_lines (workspace_id, recipe_id, item_id, qty_milli,
    name_snapshot, base_unit_snapshot)
  select p_workspace_id, v_recipe, x.item_id, x.qty_milli, i.name, i.base_unit
  from jsonb_to_recordset(p_lines) as x(item_id uuid, qty_milli bigint)
  join public.inventory_items i on i.id = x.item_id and i.workspace_id = p_workspace_id;
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'pos_recipe_create_draft', v_hash, v_recipe);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.recipe_draft_created', 'pos_recipe', v_recipe,
          jsonb_build_object('product_id', p_product_id, 'version', v_version,
                             'yield_qty_milli', coalesce(p_yield_qty_milli, 1000),
                             'lines', p_lines));
  return jsonb_build_object('recipe_id', v_recipe, 'version', v_version,
                            'status', 'draft', 'idempotent_replay', false);
end $$;

create or replace function public.pos_recipe_activate(p_recipe_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_ws uuid; v_recipe record; v_product record;
begin
  select workspace_id into v_ws from public.pos_recipes where id = p_recipe_id;
  if v_ws is null then raise exception 'recipe not found'; end if;
  perform public.inv_assert_manager(v_ws);
  select * into v_recipe from public.pos_recipes where id = p_recipe_id for update;
  if v_recipe.status <> 'draft' then
    raise exception 'only a draft recipe can be activated (this one is %)', v_recipe.status;
  end if;
  select * into v_product from public.pos_products
   where id = v_recipe.product_id and workspace_id = v_ws for update;
  if not found or v_product.archived_at is not null then
    raise exception 'product not found in this workspace';
  end if;
  if v_product.stock_quantity is not null then
    raise exception 'migrate legacy product stock before activating a recipe';
  end if;
  update public.pos_recipes set status = 'superseded', updated_at = now()
   where product_id = v_recipe.product_id and status = 'active';
  update public.pos_recipes set status = 'active', updated_at = now()
   where id = p_recipe_id;
  update public.pos_products set costing_mode = 'recipe', updated_at = now()
   where id = v_recipe.product_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_ws, auth.uid(), 'pos.recipe_activated', 'pos_recipe', p_recipe_id,
          jsonb_build_object('product_id', v_recipe.product_id,
                             'version', v_recipe.version));
  return jsonb_build_object('recipe_id', p_recipe_id, 'product_id', v_recipe.product_id,
                            'version', v_recipe.version, 'status', 'active');
end $$;

-- ---------------------------------------------------------- wastage
create or replace function public.pos_wastage_post(p_workspace_id uuid,
  p_item_id uuid, p_qty_milli bigint, p_kind text, p_date date,
  p_reason text, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_hash text; v_existing uuid; v_mov uuid; v_item record; v_cost bigint;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if coalesce(p_qty_milli, 0) <= 0 then
    raise exception 'wastage quantity must be positive';
  end if;
  if coalesce(p_kind, '') not in ('spoilage','damage','expired','staff_meal','comp','other') then
    raise exception 'invalid wastage kind';
  end if;
  if p_date is null then raise exception 'wastage date is required'; end if;
  if coalesce(btrim(p_reason), '') = '' then
    raise exception 'wastage reason is required';
  end if;
  v_hash := md5('wastage|' || p_item_id || '|' || p_qty_milli || '|' || p_kind
                || '|' || p_date);
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key,
                                      'pos_wastage_post', v_hash);
  if v_existing is not null then
    select -value_paise into v_cost from public.stock_movements where id = v_existing;
    return jsonb_build_object('movement_id', v_existing, 'cost_paise', v_cost,
                              'idempotent_replay', true);
  end if;
  select * into v_item from public.inventory_items
   where id = p_item_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'inventory item not found in this workspace'; end if;
  if p_qty_milli > v_item.on_hand_milli then
    raise exception 'negative inventory is not permitted for %', v_item.name;
  end if;
  v_cost := public.inv_wac_cost(v_item.on_hand_milli, v_item.value_paise, p_qty_milli);
  v_mov := public.inv_post_movement(p_workspace_id, p_item_id, 'wastage', -p_qty_milli,
    -v_cost, p_date, p_kind || ': ' || btrim(p_reason), 'wastage', null, null,
    p_idempotency_key);
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'pos_wastage_post', v_hash, v_mov);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.inventory_wastage', 'inventory_item', p_item_id,
          jsonb_build_object('qty_milli', p_qty_milli, 'cost_paise', v_cost,
                             'kind', p_kind, 'reason', btrim(p_reason)));
  return jsonb_build_object('movement_id', v_mov, 'cost_paise', v_cost,
                            'idempotent_replay', false);
end $$;

-- ---------------------------------------------------------- stock counts
create or replace function public.pos_stock_count_start(p_workspace_id uuid,
  p_business_date date, p_lines jsonb, p_note text, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_hash text; v_existing uuid; v_count uuid; r record;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if p_business_date is null then raise exception 'stock count date is required'; end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array'
     or jsonb_array_length(p_lines) = 0 then
    raise exception 'stock count needs at least one counted line';
  end if;
  v_hash := md5('count|' || p_business_date || '|' || p_lines::text);
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key,
                                      'pos_stock_count_start', v_hash);
  if v_existing is not null then
    return jsonb_build_object('stock_count_id', v_existing, 'status',
      (select status from public.pos_stock_counts where id = v_existing),
      'idempotent_replay', true);
  end if;
  if exists (select 1 from jsonb_to_recordset(p_lines)
             as x(item_id uuid, counted_qty_milli bigint)
             group by item_id having count(*) > 1) then
    raise exception 'stock count lines must not repeat an item';
  end if;
  for r in select * from jsonb_to_recordset(p_lines)
           as x(item_id uuid, counted_qty_milli bigint)
  loop
    if r.item_id is null or coalesce(r.counted_qty_milli, -1) < 0 then
      raise exception 'counted quantity cannot be negative';
    end if;
    if not exists (select 1 from public.inventory_items
                   where id = r.item_id and workspace_id = p_workspace_id
                     and archived_at is null) then
      raise exception 'counted item not found in this workspace';
    end if;
  end loop;
  insert into public.pos_stock_counts (workspace_id, business_date, note, lines,
    started_by, idempotency_key, payload_hash)
  values (p_workspace_id, p_business_date, coalesce(p_note, ''), p_lines,
          auth.uid(), p_idempotency_key, v_hash)
  returning id into v_count;
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'pos_stock_count_start', v_hash, v_count);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.stock_count_started', 'pos_stock_count', v_count,
          jsonb_build_object('business_date', p_business_date, 'lines', p_lines));
  return jsonb_build_object('stock_count_id', v_count, 'status', 'open',
                            'idempotent_replay', false);
end $$;

-- Approval posts count_variance movements for counted vs CURRENT on-hand
-- (sales/receipts between count and approval are not double-counted as
-- variance beyond the approval-time difference; counted qty wins).
create or replace function public.pos_stock_count_approve(p_count_id uuid,
  p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_ws uuid; v_count record; r record; v_item record;
  v_delta bigint; v_value bigint; v_mov uuid; v_variance jsonb := '[]'::jsonb;
begin
  select workspace_id into v_ws from public.pos_stock_counts where id = p_count_id;
  if v_ws is null then raise exception 'stock count not found'; end if;
  perform public.inv_assert_manager(v_ws);
  if coalesce(btrim(p_idempotency_key), '') = '' then
    raise exception 'idempotency key is required';
  end if;
  perform pg_advisory_xact_lock(hashtext(v_ws::text), hashtext(p_idempotency_key));
  select * into v_count from public.pos_stock_counts where id = p_count_id for update;
  if v_count.status = 'approved' then
    if v_count.approve_idempotency_key = p_idempotency_key then
      return jsonb_build_object('stock_count_id', p_count_id, 'status', 'approved',
                                'variance', v_count.variance, 'idempotent_replay', true);
    end if;
    raise exception 'stock count is already approved';
  end if;
  if v_count.status <> 'open' then
    raise exception 'stock count is % and cannot be approved', v_count.status;
  end if;
  -- Deterministic item lock order.
  perform 1 from public.inventory_items i
   where i.workspace_id = v_ws
     and i.id in (select (e ->> 'item_id')::uuid
                  from jsonb_array_elements(v_count.lines) e)
   order by i.id for update;
  for r in select * from jsonb_to_recordset(v_count.lines)
           as x(item_id uuid, counted_qty_milli bigint)
           order by item_id
  loop
    select * into v_item from public.inventory_items
     where id = r.item_id and workspace_id = v_ws;
    if not found then raise exception 'counted item not found in this workspace'; end if;
    v_delta := r.counted_qty_milli - v_item.on_hand_milli;
    v_mov := null; v_value := 0;
    if v_delta < 0 then
      v_value := -public.inv_wac_cost(v_item.on_hand_milli, v_item.value_paise, -v_delta);
    elsif v_delta > 0 and v_item.on_hand_milli > 0 then
      v_value := floor((v_item.value_paise::numeric * v_delta
                        / v_item.on_hand_milli) + 0.5)::bigint;
    end if;
    if v_delta <> 0 then
      v_mov := public.inv_post_movement(v_ws, r.item_id, 'count_variance', v_delta,
        v_value, v_count.business_date,
        'stock count' || case when v_count.note <> '' then ': ' || v_count.note else '' end,
        'stock_count', p_count_id, null, p_idempotency_key || ':' || r.item_id);
      if v_delta > 0 and v_item.on_hand_milli = 0 then
        -- Surplus into zero stock has no cost basis.
        perform set_config('orbis.suppress_direct_audit', 'on', true);
        update public.inventory_items set uncosted = true, updated_at = now()
         where id = r.item_id;
        perform set_config('orbis.suppress_direct_audit', '', true);
      end if;
    end if;
    v_variance := v_variance || jsonb_build_object(
      'item_id', r.item_id, 'expected_qty_milli', v_item.on_hand_milli,
      'counted_qty_milli', r.counted_qty_milli, 'delta_qty_milli', v_delta,
      'value_paise', v_value, 'movement_id', v_mov);
  end loop;
  update public.pos_stock_counts
     set status = 'approved', variance = v_variance, approved_by = auth.uid(),
         approved_at = now(), approve_idempotency_key = p_idempotency_key,
         updated_at = now()
   where id = p_count_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_ws, auth.uid(), 'pos.stock_count_approved', 'pos_stock_count', p_count_id,
          jsonb_build_object('variance', v_variance));
  return jsonb_build_object('stock_count_id', p_count_id, 'status', 'approved',
                            'variance', v_variance, 'idempotent_replay', false);
end $$;

-- ---------------------------------------------------------- legacy cutover
-- Exactly-once per product: only costing_mode IS NULL products are touched.
-- Tracked (stock_quantity not null) -> direct finished_good pcs item +
-- opening movement at value 0 flagged uncosted (cost basis unknown; manager
-- can post a value adjustment once known). Untracked -> 'untracked'.
create or replace function public.pos_migrate_product_stock(p_workspace_id uuid,
  p_date date, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_hash text; v_existing uuid; v_prior jsonb; p record;
  v_item uuid; v_name text; v_suffix int; v_note text;
  v_direct int := 0; v_untracked int := 0; v_skipped int := 0;
  v_units bigint := 0; v_products jsonb := '[]'::jsonb; v_result jsonb;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if p_date is null then raise exception 'cutover date is required'; end if;
  v_hash := md5('cutover|' || p_date);
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key,
                                      'pos_migrate_product_stock', v_hash);
  if v_existing is not null then
    select after into v_prior from public.audit_records
     where workspace_id = p_workspace_id and action = 'pos.stock_cutover'
       and after ->> 'idempotency_key' = p_idempotency_key
     order by created_at desc limit 1;
    return coalesce(v_prior, '{}'::jsonb) || jsonb_build_object('idempotent_replay', true);
  end if;
  -- Serialize against checkout (product locks in id order there too).
  perform 1 from public.pos_products
   where workspace_id = p_workspace_id and archived_at is null
   order by id for update;
  for p in select * from public.pos_products
           where workspace_id = p_workspace_id and archived_at is null
           order by id
  loop
    if p.costing_mode is not null then
      v_skipped := v_skipped + 1;
      continue;
    end if;
    if p.stock_quantity is null then
      update public.pos_products
         set costing_mode = 'untracked', stock_migrated_at = now(), updated_at = now()
       where id = p.id;
      v_untracked := v_untracked + 1;
      v_products := v_products || jsonb_build_object(
        'product_id', p.id, 'name', p.name, 'costing_mode', 'untracked',
        'stock_quantity', null, 'inventory_item_id', null);
    else
      v_item := p.inventory_item_id;
      v_note := null;
      if v_item is null then
        select id into v_item from public.inventory_items
         where workspace_id = p_workspace_id and product_id = p.id
           and archived_at is null
         order by created_at limit 1;
      end if;
      if v_item is not null then
        -- Pre-linked item already carries inventory; no opening movement
        -- (would double-count). Reconciliation flags it for review.
        v_note := 'existing_item_no_opening';
      else
        v_name := p.name; v_suffix := 0;
        while exists (select 1 from public.inventory_items
                      where workspace_id = p_workspace_id and archived_at is null
                        and lower(btrim(name)) = lower(btrim(v_name))) loop
          v_suffix := v_suffix + 1;
          v_name := p.name || ' (finished good'
                    || case when v_suffix > 1 then ' ' || v_suffix else '' end || ')';
        end loop;
        insert into public.inventory_items (workspace_id, name, sku, kind, base_unit,
          uncosted, product_id, created_by)
        values (p_workspace_id, v_name, p.sku, 'finished_good', 'pcs',
                true, p.id, auth.uid())
        returning id into v_item;
        perform public.inv_post_movement(p_workspace_id, v_item, 'opening',
          p.stock_quantity::bigint * 1000, 0, p_date,
          'legacy stock cutover (cost basis unknown)', 'stock_cutover', p.id, null,
          p_idempotency_key || ':cut:' || p.id);
      end if;
      update public.pos_products
         set costing_mode = 'direct', inventory_item_id = v_item,
             stock_quantity = null, stock_migrated_at = now(), updated_at = now()
       where id = p.id;
      v_direct := v_direct + 1;
      v_units := v_units + p.stock_quantity;
      v_products := v_products || jsonb_build_object(
        'product_id', p.id, 'name', p.name, 'costing_mode', 'direct',
        'stock_quantity', p.stock_quantity, 'inventory_item_id', v_item,
        'note', v_note);
    end if;
  end loop;
  v_result := jsonb_build_object(
    'migrated_direct', v_direct, 'migrated_untracked', v_untracked,
    'skipped_already_migrated', v_skipped, 'total_units_migrated', v_units,
    'products', v_products, 'idempotency_key', p_idempotency_key,
    'idempotent_replay', false);
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'pos_migrate_product_stock', v_hash,
          p_workspace_id);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.stock_cutover', 'workspace', p_workspace_id,
          v_result);
  return v_result;
end $$;

-- ---------------------------------------------------------- ORB-014
-- Supplier return: cumulative exact allocation against the receipt.
-- Prior returns count toward the received-quantity cap and the payable /
-- inventory-value allocation (floor-cumulative, exact at full return).
create or replace function public.post_supplier_return(p_workspace_id uuid,
  p_supplier_id uuid, p_receipt_id uuid, p_item_id uuid, p_qty_milli bigint,
  p_returned_on date, p_reason text, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_hash text; v_existing uuid; v_ret uuid; v_mov uuid; v_item record;
  v_value bigint; v_inv_value bigint;
  v_recv_qty bigint; v_recv_payable bigint; v_recv_inv bigint;
  v_prior_qty bigint; v_prior_value bigint; v_prior_inv bigint;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if coalesce(p_qty_milli, 0) <= 0 then
    raise exception 'return quantity must be positive';
  end if;
  if coalesce(btrim(p_reason), '') = '' then
    raise exception 'supplier return reason is required';
  end if;
  v_hash := md5('sret|' || p_supplier_id || '|' || coalesce(p_receipt_id::text, '') || '|' ||
                p_item_id || '|' || p_qty_milli || '|' || p_returned_on);
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key,
                                      'post_supplier_return', v_hash);
  if v_existing is not null then
    return jsonb_build_object('supplier_return_id', v_existing, 'idempotent_replay', true);
  end if;
  if not exists (select 1 from public.pos_suppliers
                 where id = p_supplier_id and workspace_id = p_workspace_id
                   and archived_at is null) then
    raise exception 'supplier not found in this workspace';
  end if;
  if p_receipt_id is not null then
    -- Lock receipt then item: concurrent returns serialize on both.
    perform 1 from public.goods_receipts
     where id = p_receipt_id and workspace_id = p_workspace_id
       and supplier_id = p_supplier_id and status = 'posted' for update;
    if not found then
      raise exception 'receipt not found for this supplier in this workspace';
    end if;
    select * into v_item from public.inventory_items
     where id = p_item_id and workspace_id = p_workspace_id for update;
    if not found then raise exception 'inventory item not found in this workspace'; end if;
    select coalesce(sum(received_qty_milli), 0), coalesce(sum(payable_paise), 0),
           coalesce(sum(inventory_value_paise), 0)
      into v_recv_qty, v_recv_payable, v_recv_inv
    from public.goods_receipt_items
    where goods_receipt_id = p_receipt_id and item_id = p_item_id;
    if v_recv_qty = 0 then
      raise exception 'item was not on that receipt for this supplier';
    end if;
    select coalesce(sum(sr.qty_milli), 0), coalesce(sum(sr.value_paise), 0),
           coalesce(-sum(m.value_paise), 0)
      into v_prior_qty, v_prior_value, v_prior_inv
    from public.supplier_returns sr
    left join public.stock_movements m on m.id = sr.movement_id
    where sr.goods_receipt_id = p_receipt_id and sr.item_id = p_item_id;
    if v_prior_qty + p_qty_milli > v_recv_qty then
      raise exception 'cumulative return quantity exceeds received quantity';
    end if;
    v_value := (case when v_prior_qty + p_qty_milli = v_recv_qty then v_recv_payable
      else floor(v_recv_payable::numeric * (v_prior_qty + p_qty_milli)
                 / v_recv_qty)::bigint end) - v_prior_value;
    v_inv_value := (case when v_prior_qty + p_qty_milli = v_recv_qty then v_recv_inv
      else floor(v_recv_inv::numeric * (v_prior_qty + p_qty_milli)
                 / v_recv_qty)::bigint end) - v_prior_inv;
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
  v_mov := public.inv_post_movement(p_workspace_id, p_item_id, 'supplier_return',
    -p_qty_milli, -v_inv_value, p_returned_on, p_reason, 'supplier_return',
    p_receipt_id, null, p_idempotency_key);
  insert into public.supplier_returns (workspace_id, supplier_id, goods_receipt_id, item_id,
    qty_milli, value_paise, returned_on, reason, movement_id, actor_id,
    idempotency_key, payload_hash)
  values (p_workspace_id, p_supplier_id, p_receipt_id, p_item_id, p_qty_milli, v_value,
    p_returned_on, p_reason, v_mov, auth.uid(), p_idempotency_key, v_hash)
  returning id into v_ret;
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'post_supplier_return', v_hash, v_ret);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.supplier_return', 'supplier_return', v_ret,
          jsonb_build_object('value_paise', v_value, 'reason', p_reason));
  return jsonb_build_object('supplier_return_id', v_ret, 'value_paise', v_value,
                            'idempotent_replay', false);
end $$;

-- ---------------------------------------------------------- ORB-015
-- Receipt reversal with controlled correction. Default: block when any
-- receipt stock/value has been consumed. With
-- p_allow_consumed_correction=true: remove min(on-hand, receipt qty),
-- value capped at on-hand value (all of it when quantity reaches zero),
-- residual recorded in goods_receipts.variance_paise. Never negative.
-- Old 5-arg signature dropped so the correction gate cannot be bypassed.
drop function if exists public.reverse_goods_receipt(uuid, uuid, date, text, text);
create or replace function public.reverse_goods_receipt(p_workspace_id uuid,
  p_receipt_id uuid, p_business_date date, p_reason text, p_idempotency_key text,
  p_allow_consumed_correction boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_hash text; v_existing uuid; v_receipt record; r record; v_item record;
  v_remove_qty bigint; v_remove_value bigint; v_line_variance bigint;
  v_variance bigint := 0; v_corrected boolean := false;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if coalesce(btrim(p_reason), '') = '' then
    raise exception 'receipt reversal reason is required';
  end if;
  v_hash := md5('gr_rev|' || p_receipt_id || '|' || p_business_date || '|'
                || coalesce(p_allow_consumed_correction, false));
  v_existing := public.inv_idempotent(p_workspace_id, p_idempotency_key,
                                      'reverse_goods_receipt', v_hash);
  if v_existing is not null then
    return jsonb_build_object('goods_receipt_id', v_existing,
      'variance_paise', (select variance_paise from public.goods_receipts
                         where id = v_existing),
      'idempotent_replay', true);
  end if;
  select * into v_receipt from public.goods_receipts
   where id = p_receipt_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'goods receipt not found in this workspace'; end if;
  if v_receipt.status = 'reversed' then
    raise exception 'goods receipt is already reversed';
  end if;
  -- Aggregate per item (a receipt may repeat an item), lock in id order,
  -- pre-validate every line before posting anything.
  create temp table _gr_rev on commit drop as
  select item_id, sum(received_qty_milli)::bigint as qty_milli,
         sum(inventory_value_paise)::bigint as value_paise,
         (array_agg(movement_id order by id))[1] as movement_id
  from public.goods_receipt_items
  where goods_receipt_id = p_receipt_id
  group by item_id;
  perform 1 from public.inventory_items i
   where i.workspace_id = p_workspace_id
     and i.id in (select item_id from _gr_rev)
   order by i.id for update;
  for r in select * from _gr_rev order by item_id loop
    select * into v_item from public.inventory_items
     where id = r.item_id and workspace_id = p_workspace_id;
    if not found then raise exception 'inventory item not found in this workspace'; end if;
    v_remove_qty := least(v_item.on_hand_milli, r.qty_milli);
    v_remove_value := case
      when v_remove_qty = v_item.on_hand_milli then v_item.value_paise
      when v_remove_qty = r.qty_milli then least(r.value_paise, v_item.value_paise)
      else least(floor(r.value_paise::numeric * v_remove_qty / r.qty_milli)::bigint,
                 v_item.value_paise) end;
    v_line_variance := r.value_paise - v_remove_value;
    if (v_remove_qty < r.qty_milli or v_line_variance <> 0)
       and not coalesce(p_allow_consumed_correction, false) then
      raise exception 'receipt stock for % has been consumed; '
        'controlled correction requires explicit approval', v_item.name;
    end if;
    if v_remove_qty < r.qty_milli or v_line_variance <> 0 then
      v_corrected := true;
    end if;
    v_variance := v_variance + v_line_variance;
    update _gr_rev set qty_milli = v_remove_qty, value_paise = v_remove_value
     where item_id = r.item_id;
  end loop;
  for r in select * from _gr_rev order by item_id loop
    if r.qty_milli > 0 or r.value_paise <> 0 then
      perform public.inv_post_movement(p_workspace_id, r.item_id, 'receipt_reversal',
        -r.qty_milli, -r.value_paise, p_business_date, p_reason,
        'goods_receipt', p_receipt_id, r.movement_id,
        p_idempotency_key || ':' || r.item_id);
    end if;
  end loop;
  update public.purchase_order_items poi
     set received_qty_milli = greatest(0, poi.received_qty_milli - agg.qty_milli)
    from (select purchase_order_item_id, sum(received_qty_milli)::bigint as qty_milli
          from public.goods_receipt_items
          where goods_receipt_id = p_receipt_id
            and purchase_order_item_id is not null
          group by purchase_order_item_id) agg
   where poi.id = agg.purchase_order_item_id;
  update public.goods_receipts
     set status = 'reversed', reversal_reason = p_reason,
         variance_paise = v_variance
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
  values (p_workspace_id, auth.uid(), 'pos.goods_receipt_reversed', 'goods_receipt',
          p_receipt_id,
          jsonb_build_object('reason', p_reason, 'variance_paise', v_variance,
                             'consumed_correction', v_corrected));
  return jsonb_build_object('goods_receipt_id', p_receipt_id,
                            'variance_paise', v_variance,
                            'consumed_correction', v_corrected,
                            'idempotent_replay', false);
end $$;

-- ---------------------------------------------------------- checkout
-- Full copy of the Directive 007B.1 pos_checkout with Stage B consumption
-- added atomically in the same transaction. All prior behaviour preserved
-- (tax modes, discount allocation/cap, idempotency, invoice sequence,
-- ledger). Return payload unchanged: no cost data for cashiers.
create or replace function public.pos_checkout(
  p_workspace_id uuid, p_items jsonb, p_discount_paise bigint,
  p_order_type text, p_payment_method text, p_tendered_paise bigint,
  p_settlement_account_id uuid, p_idempotency_key text,
  p_series text default 'INV', p_period_key text default '')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text; v_hash text; v_existing record;
  v_subtotal bigint := 0; v_tax bigint := 0; v_taxable bigint := 0; v_total bigint; v_change bigint;
  v_default_mode text := 'tax_exclusive';
  v_order_id uuid; v_invoice_id uuid; v_tx_id uuid;
  v_seq bigint; v_invoice_number text; v_business_date date; v_cutoff time;
  v_cap_bp int; v_snapshot jsonb; r record;
  v_cons record; v_alloc record; v_cost bigint;
  v_cum_qty bigint; v_cum_cost bigint; v_line_cost bigint;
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
         p.costing_mode, p.inventory_item_id,
         rec.id as recipe_id, rec.version as recipe_version,
         rec.yield_qty_milli,
         coalesce(p.pricing_mode, (select coalesce(bp.default_pricing_mode, 'tax_exclusive')
           from public.business_profiles bp where bp.workspace_id = p_workspace_id),
           'tax_exclusive') as pricing_mode,
         sum((item ->> 'quantity')::int) as quantity,
         p.price_paise * sum((item ->> 'quantity')::int) as line_subtotal_paise,
         0::bigint as discount_allocated_paise, 0::bigint as tax_paise,
         0::bigint as taxable_paise, 0::bigint as line_total_paise
  from jsonb_array_elements(p_items) as item
  join public.pos_products p on p.id = (item ->> 'product_id')::uuid
  left join lateral (
    select r2.id, r2.version, r2.yield_qty_milli from public.pos_recipes r2
    where r2.product_id = p.id and r2.status = 'active'
      and p.costing_mode = 'recipe'
  ) rec on true
  where p.workspace_id = p_workspace_id and p.archived_at is null and p.is_available
  group by p.id, rec.id, rec.version, rec.yield_qty_milli;

  if (select count(*) from _cart) <>
     (select count(distinct (item ->> 'product_id')) from jsonb_array_elements(p_items) item) then
    raise exception 'one or more products are unavailable, archived, or in another workspace';
  end if;
  if exists (select 1 from _cart where quantity is null or quantity <= 0) then
    raise exception 'quantities must be positive integers';
  end if;
  -- Legacy (costing_mode null) lines: counter check, as before Stage B.
  if exists (select 1 from _cart where costing_mode is null
             and stock_quantity is not null and stock_quantity < quantity) then
    raise exception 'insufficient stock for one or more products';
  end if;

  -- Stage B consumption demand: direct = qty x 1000 milli-pcs of the linked
  -- item; recipe = ingredient qty scaled by quantity/yield (round-half-up
  -- to milli-base-units; exact when the recipe divides evenly).
  if exists (select 1 from _cart
             where costing_mode = 'direct' and inventory_item_id is null) then
    raise exception 'direct-costed product has no linked inventory item';
  end if;
  if exists (select 1 from _cart
             where costing_mode = 'recipe' and recipe_id is null) then
    raise exception 'recipe-costed product has no active recipe';
  end if;
  create temp table _cons_lines on commit drop as
  select c.product_id, src.item_id, src.qty_milli
  from _cart c
  join lateral (
    select c.inventory_item_id as item_id, c.quantity::bigint * 1000 as qty_milli
    where c.costing_mode = 'direct'
    union all
    select rl.item_id,
      floor((2 * rl.qty_milli::numeric * c.quantity * 1000 + c.yield_qty_milli)
            / (2 * c.yield_qty_milli))::bigint
    from public.pos_recipe_lines rl
    where rl.recipe_id = c.recipe_id and c.costing_mode = 'recipe'
  ) src on true;
  create temp table _cons_agg on commit drop as
  select item_id, sum(qty_milli)::bigint as total_qty_milli,
         0::bigint as total_cost_paise, null::uuid as movement_id,
         false as uncosted, ''::text as item_name
  from _cons_lines group by item_id;
  -- Aggregate demand across the whole cart, lock items in id order, and
  -- validate before anything posts (shared-ingredient oversell rejects
  -- the entire checkout atomically).
  perform 1 from public.inventory_items i
  where i.workspace_id = p_workspace_id
    and i.id in (select item_id from _cons_agg)
  order by i.id for update;
  if exists (select 1 from _cons_agg a
             left join public.inventory_items i
               on i.id = a.item_id and i.workspace_id = p_workspace_id
             where i.id is null or i.archived_at is not null) then
    raise exception 'inventory item for this sale is archived or missing';
  end if;
  if exists (select 1 from _cons_agg a
             join public.inventory_items i on i.id = a.item_id
             where i.on_hand_milli < a.total_qty_milli) then
    raise exception 'insufficient inventory stock for one or more items';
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

  -- Per-line tax (007B.1): discount allocated on gross first, then
  -- exclusive: tax on net; inclusive: taxable extracted from net total.
  -- Round-half-up once per line, exact numeric arithmetic.
  update _cart set
    taxable_paise = case when pricing_mode = 'tax_inclusive'
      then floor((2 * (line_subtotal_paise - discount_allocated_paise)::numeric * 10000
                  + (10000 + tax_rate_basis_points))
                 / (2 * (10000 + tax_rate_basis_points)))::bigint
      else line_subtotal_paise - discount_allocated_paise end
  where product_id is not null; -- pg_safeupdate requires a WHERE clause
  update _cart set
    tax_paise = case when pricing_mode = 'tax_inclusive'
      then (line_subtotal_paise - discount_allocated_paise) - taxable_paise
      else ((taxable_paise * tax_rate_basis_points + 5000) / 10000) end,
    line_total_paise = case when pricing_mode = 'tax_inclusive'
      then line_subtotal_paise - discount_allocated_paise
      else taxable_paise + ((taxable_paise * tax_rate_basis_points + 5000) / 10000) end
  where product_id is not null;
  select coalesce(sum(tax_paise), 0), coalesce(sum(taxable_paise), 0),
         coalesce(sum(line_total_paise), 0)
    into v_tax, v_taxable, v_total from _cart;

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
    v_taxable, v_tax, v_total, v_business_date, p_idempotency_key,
    v_hash, v_tx_id, auth.uid()) returning id into v_order_id;

  insert into public.pos_order_items (workspace_id, order_id, product_id, product_name,
    unit_price_paise, quantity, line_subtotal_paise, discount_allocated_paise,
    tax_rate_basis_points, tax_paise, line_total_paise, pricing_mode, taxable_paise)
  select p_workspace_id, v_order_id, product_id, product_name, unit_price_paise, quantity,
    line_subtotal_paise, discount_allocated_paise, tax_rate_basis_points, tax_paise,
    line_total_paise, pricing_mode, taxable_paise
  from _cart;

  update public.pos_products p set stock_quantity = p.stock_quantity - c.quantity,
         updated_at = now()
  from _cart c where p.id = c.product_id and c.costing_mode is null
    and p.stock_quantity is not null;

  -- Post one consumption movement per item at WAC on the aggregated
  -- demand, allocate its exact cost back to cart lines by cumulative
  -- round-half-up (sums to the movement cost to the paise), and snapshot
  -- COGS per order line. Costs never enter the return payload/invoice.
  for v_cons in
    select a.item_id, a.total_qty_milli, i.on_hand_milli, i.value_paise,
           i.uncosted, i.name
    from _cons_agg a join public.inventory_items i on i.id = a.item_id
    order by a.item_id
  loop
    v_cost := case when v_cons.total_qty_milli > 0
      then public.inv_wac_cost(v_cons.on_hand_milli, v_cons.value_paise,
                               v_cons.total_qty_milli)
      else 0 end;
    update _cons_agg
       set total_cost_paise = v_cost,
           uncosted = v_cons.uncosted or v_cons.value_paise = 0,
           item_name = v_cons.name
     where item_id = v_cons.item_id;
    if v_cons.total_qty_milli > 0 then
      update _cons_agg
         set movement_id = public.inv_post_movement(p_workspace_id, v_cons.item_id,
               'consumption', -v_cons.total_qty_milli, -v_cost, v_business_date,
               'POS sale ' || v_invoice_number, 'pos_order', v_order_id, null,
               p_idempotency_key || ':cons:' || v_cons.item_id)
       where item_id = v_cons.item_id;
    end if;
  end loop;
  create temp table _cons_alloc on commit drop as
  select product_id, item_id, qty_milli, 0::bigint as cost_paise from _cons_lines;
  for v_cons in select * from _cons_agg order by item_id loop
    v_cum_qty := 0; v_cum_cost := 0;
    for v_alloc in select * from _cons_lines
                   where item_id = v_cons.item_id order by product_id
    loop
      v_cum_qty := v_cum_qty + v_alloc.qty_milli;
      v_line_cost := case
        when v_cons.total_qty_milli = 0 then 0
        when v_cum_qty = v_cons.total_qty_milli
          then v_cons.total_cost_paise - v_cum_cost
        else floor((2 * v_cons.total_cost_paise::numeric * v_cum_qty
                    + v_cons.total_qty_milli)
                   / (2 * v_cons.total_qty_milli))::bigint - v_cum_cost end;
      v_cum_cost := v_cum_cost + v_line_cost;
      update _cons_alloc set cost_paise = v_line_cost
       where product_id = v_alloc.product_id and item_id = v_alloc.item_id;
    end loop;
  end loop;
  insert into public.pos_sale_consumption (workspace_id, order_item_id, product_id,
    costing_mode, recipe_id, recipe_version, quantity, cogs_paise, uncosted, lines)
  select p_workspace_id, oi.id, c.product_id,
    coalesce(c.costing_mode,
             case when c.stock_quantity is not null then 'direct'
                  else 'untracked' end),
    c.recipe_id, c.recipe_version, c.quantity,
    coalesce((select sum(a.cost_paise) from _cons_alloc a
              where a.product_id = c.product_id), 0),
    case when c.costing_mode is null and c.stock_quantity is not null then true
         else coalesce((select bool_or(g.uncosted) from _cons_lines l
                        join _cons_agg g on g.item_id = l.item_id
                        where l.product_id = c.product_id), false) end,
    coalesce((select jsonb_agg(jsonb_build_object(
                        'item_id', a.item_id, 'name', g.item_name,
                        'qty_milli', a.qty_milli, 'cost_paise', a.cost_paise,
                        'movement_id', g.movement_id, 'uncosted', g.uncosted)
                      order by a.item_id)
              from _cons_alloc a join _cons_agg g on g.item_id = a.item_id
              where a.product_id = c.product_id), '[]'::jsonb)
  from _cart c
  join public.pos_order_items oi
    on oi.order_id = v_order_id and oi.product_id = c.product_id;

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
                'tax_rate_basis_points', tax_rate_basis_points, 'tax_paise', tax_paise,
                'pricing_mode', pricing_mode, 'taxable_paise', taxable_paise,
                'line_total_paise', line_total_paise)
              order by product_name) from _cart),
    'subtotal_paise', v_subtotal, 'discount_paise', p_discount_paise, 'taxable_paise', v_taxable,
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

-- ---------------------------------------------------------- refund
-- Full copy of the Directive 007B.1 pos_refund_partial with Stage B
-- direct-goods inventory restock (refund_restock movement at cumulative
-- COGS share) and recipe no-restore. All prior behaviour preserved.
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
  v_cum_sub bigint; v_cum_disc bigint; v_cum_tax bigint; v_cum_total bigint;
  v_line_sub bigint; v_line_disc bigint; v_line_tax bigint; v_line_total bigint;
  v_cons_snap record; v_restock_item uuid; v_sold_qty int;
  v_prior_restock int; v_cum_value bigint; v_prior_value bigint;
  v_restock_value bigint; v_cogs_restored bigint := 0;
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
           i.tax_rate_basis_points, i.tax_paise, i.line_total_paise,
           coalesce(i.pricing_mode, 'tax_exclusive') as pricing_mode,
           coalesce(prior.prior_qty, 0) as prior_qty,
           coalesce(prior.prior_sub, 0) as prior_sub,
           coalesce(prior.prior_disc, 0) as prior_disc,
           coalesce(prior.prior_tax, 0) as prior_tax,
           coalesce(prior.prior_total, 0) as prior_total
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
             sum(ri.discount_paise) as prior_disc, sum(ri.tax_paise) as prior_tax,
             sum(ri.total_paise) as prior_total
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
    -- Total from cumulative line total: exact for tax-inclusive lines
    -- (subtotal - discount already contains tax) and avoids 1p drift.
    v_cum_total := case when r.prior_qty + r.qty = r.sold_qty then r.line_total_paise
      else floor((2 * r.line_total_paise::numeric * (r.prior_qty + r.qty)
                  + r.sold_qty) / (2 * r.sold_qty))::bigint end;
    v_line_total := v_cum_total - r.prior_total;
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
      'tax_paise', v_line_tax, 'total_paise', v_line_total,
      'pricing_mode', r.pricing_mode);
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
      select * into v_cons_snap from public.pos_sale_consumption
       where order_item_id = r.order_item_id;
      if found and v_cons_snap.costing_mode = 'recipe' then
        -- Prepared items: ingredients are not restored (COGS stands).
        raise exception 'prepared (recipe) items cannot be restocked into inventory';
      elsif found and v_cons_snap.costing_mode = 'direct'
            and jsonb_array_length(v_cons_snap.lines) > 0 then
        -- Direct goods: restock into inventory at the cumulative exact
        -- share of the original COGS snapshot.
        v_restock_item := (v_cons_snap.lines -> 0 ->> 'item_id')::uuid;
        select quantity into v_sold_qty from public.pos_order_items
         where id = r.order_item_id;
        select coalesce(sum(ri.restocked_quantity), 0) into v_prior_restock
        from public.pos_refund_items ri
        join public.pos_refunds rf2 on rf2.id = ri.refund_id
          and rf2.status = 'posted'
          and not exists (select 1 from public.pos_refund_reversals rv
                          where rv.refund_id = rf2.id
                            and rv.mode <> 'document_only')
        where ri.order_item_id = r.order_item_id;
        v_cum_value := case
          when v_prior_restock + r.restocked_quantity = v_sold_qty
            then v_cons_snap.cogs_paise
          else floor((2 * v_cons_snap.cogs_paise::numeric
                      * (v_prior_restock + r.restocked_quantity) + v_sold_qty)
                     / (2 * v_sold_qty))::bigint end;
        v_prior_value := case
          when v_prior_restock = 0 then 0
          when v_prior_restock = v_sold_qty then v_cons_snap.cogs_paise
          else floor((2 * v_cons_snap.cogs_paise::numeric * v_prior_restock
                      + v_sold_qty) / (2 * v_sold_qty))::bigint end;
        v_restock_value := v_cum_value - v_prior_value;
        v_movement_id := public.inv_post_movement(v_order.workspace_id,
          v_restock_item, 'refund_restock',
          r.restocked_quantity::bigint * 1000, v_restock_value, v_business_date,
          'refund restock ' || v_cn_number, 'pos_refund', v_refund_id, null,
          p_idempotency_key || ':restock:' || r.order_item_id);
        if v_cons_snap.uncosted then
          perform set_config('orbis.suppress_direct_audit', 'on', true);
          update public.inventory_items set uncosted = true, updated_at = now()
           where id = v_restock_item;
          perform set_config('orbis.suppress_direct_audit', '', true);
        end if;
        v_cogs_restored := v_cogs_restored + v_restock_value;
      else
        -- Legacy/untracked: pre-Stage-B counter restock, unchanged.
        v_movement_id := gen_random_uuid();
        update public.pos_products
        set stock_quantity = stock_quantity + r.restocked_quantity, updated_at = now()
        where id = r.product_id and workspace_id = v_order.workspace_id
          and stock_quantity is not null;
      end if;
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
                             'cogs_restored_paise', v_cogs_restored,
                             'items', v_items_snapshot));
  return jsonb_build_object('refund_id', v_refund_id,
    'credit_note_id', v_credit_note_id, 'credit_note_number', v_cn_number,
    'order_id', p_order_id, 'invoice_number', v_invoice_number,
    'subtotal_paise', v_subtotal, 'discount_paise', v_discount,
    'tax_paise', v_tax, 'total_paise', v_total,
    'remaining_after_paise', v_remaining,
    'order_status', case when v_fully then 'refunded' else 'partially_refunded' end,
    'refund_business_date', v_business_date,
    'cogs_restored_paise', v_cogs_restored, 'idempotent_replay', false);
end $$;

-- ---------------------------------------------------------- grants
grant execute on function
  public.pos_recipe_create_draft(uuid,uuid,bigint,jsonb,text),
  public.pos_recipe_activate(uuid),
  public.pos_wastage_post(uuid,uuid,bigint,text,date,text,text),
  public.pos_stock_count_start(uuid,date,jsonb,text,text),
  public.pos_stock_count_approve(uuid,text),
  public.pos_migrate_product_stock(uuid,date,text),
  public.post_supplier_return(uuid,uuid,uuid,uuid,bigint,date,text,text),
  public.reverse_goods_receipt(uuid,uuid,date,text,text,boolean),
  public.pos_checkout(uuid,jsonb,bigint,text,text,bigint,uuid,text,text,text),
  public.pos_refund_partial(uuid,jsonb,text,uuid,text,text,text,text)
to authenticated;
revoke execute on function
  public.pos_recipe_create_draft(uuid,uuid,bigint,jsonb,text),
  public.pos_recipe_activate(uuid),
  public.pos_wastage_post(uuid,uuid,bigint,text,date,text,text),
  public.pos_stock_count_start(uuid,date,jsonb,text,text),
  public.pos_stock_count_approve(uuid,text),
  public.pos_migrate_product_stock(uuid,date,text),
  public.post_supplier_return(uuid,uuid,uuid,uuid,bigint,date,text,text),
  public.reverse_goods_receipt(uuid,uuid,date,text,text,boolean),
  public.pos_checkout(uuid,jsonb,bigint,text,text,bigint,uuid,text,text,text),
  public.pos_refund_partial(uuid,jsonb,text,uuid,text,text,text,text)
from public, anon;
