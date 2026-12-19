-- ORBIS Directive 007B.2 Stage B closure (migration 14). Fix-forward only.
-- Apply AFTER 20261219000200_directive_007b2_stage_b.sql. Do not modify or
-- reapply migrations 1-13.
--
-- Closure decisions (documented here, the SQL is the contract):
-- 1. Uncosted pool: inventory_items.uncosted_qty_milli is the quantity on
--    hand whose cost basis is unknown. It replaces the boolean as the
--    source of truth; uncosted is kept in sync as (pool > 0) by trigger,
--    which also neutralises legacy direct flag writes (e.g. the Stage B
--    refund restock path). Pool rules, all inside inv_post_movement:
--      * zero-value quantity IN  -> pool grows by the full quantity;
--      * valued quantity IN (value <> 0) -> pool unchanged (a receipt does
--        NOT clear an existing uncosted pool);
--      * quantity OUT -> pool depletes PROPORTIONALLY to the pool share of
--        on-hand (round-half-up, exact when the item empties). Proportional
--        (not FIFO) because inventory value is WAC-blended: the uncosted
--        share is blended the same way. Consuming everything empties pool.
--      * quantity reaching zero -> pool forced to 0;
--      * value-only movements (qty 0, e.g. value adjustment) -> pool
--        unchanged: assigning value does not by itself prove which units
--        it covers, so it never clears the pool.
--    stock_movements.uncosted_qty_milli is the SIGNED pool delta of that
--    movement (+ grows, - depletes), so post-migration deltas sum to the
--    pool movement since this migration. Pre-migration movements backfill
--    to 0; the opening pool is seeded from the boolean flag (full on-hand
--    where uncosted was true), so historical deltas do not sum to it.
-- 2. Stock counts snapshot expected_qty_milli per line at START. Approval
--    applies variance = counted - expected_at_start to CURRENT on-hand
--    (intervening sales/receipts stand; counted qty no longer overwrites
--    them). If applying the variance would drive current stock negative
--    the count is stale: approval raises and the count stays open for a
--    recount. Counts started before this migration have no snapshot and
--    fall back to expected = current at approval (Stage B behaviour).
-- 3. Wastage kinds are unified to the superset spoilage, expired, damaged,
--    preparation_loss, spillage, staff_meal, comp, other. The legacy SQL
--    kind 'damage' is still accepted and normalised to 'damaged' so older
--    clients/replays keep working. source_type is 'wastage:<kind>'.
--    Historical wastage movements are backfilled from their reason prefix.
-- 4. pos_recipe_archive: manager+ only, audited. Archiving the ACTIVE
--    recipe of a sellable recipe-mode product (not archived, is_available,
--    costing_mode='recipe') is rejected; draft/superseded recipes, and
--    active recipes of non-sellable products, may be archived. Archiving
--    an already-archived recipe is an idempotent no-op (no second audit).
-- 5. Legacy cutover now covers ARCHIVED products too (consistent domain:
--    every product ends with costing_mode set, exactly once). An existing
--    linked item keeps its archived_at (never resurrected); a newly
--    created item for an archived product inherits the product's
--    archived_at. Reactivating a product therefore cannot bypass cutover:
--    costing_mode is set and stock_quantity is cleared, and a still-
--    archived inventory item blocks direct checkout until a manager
--    unarchives the item itself.
-- 6. pos_sale_consumption gains known_cogs_paise + uncosted_qty_milli.
--    known_cogs_paise is the COGS attributable to ingredient lines with
--    zero uncosted quantity consumed; a line that consumed any uncosted
--    quantity contributes 0 (its WAC cost understates true cost), while
--    fully-costed lines in the same sale still count. uncosted_qty_milli
--    is the uncosted quantity consumed, allocated across cart lines.
--    Legacy tracked sales record known 0 and uncosted = quantity x 1000.
--    Historical rows backfill known = cogs where not uncosted, else 0,
--    and uncosted_qty_milli 0 (not reconstructable). Checkout is replaced
--    below (full Stage B copy with only the consumption snapshot changed)
--    so new rows populate both columns atomically.

-- ---------------------------------------------------------- uncosted pool
alter table public.inventory_items
  add column if not exists uncosted_qty_milli bigint not null default 0
    check (uncosted_qty_milli >= 0);
alter table public.stock_movements
  add column if not exists uncosted_qty_milli bigint not null default 0;

-- Seed the pool from the Stage B boolean: flagged items are treated as
-- fully uncosted (the boolean carried no quantity split).
update public.inventory_items
   set uncosted_qty_milli = on_hand_milli
 where uncosted and on_hand_milli > 0;
-- Normalise the flag to the pool (clears stale flags on zero stock).
update public.inventory_items
   set uncosted = (uncosted_qty_milli > 0)
 where uncosted is distinct from (uncosted_qty_milli > 0);

do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'inventory_items_uncosted_pool_check'
                   and conrelid = 'public.inventory_items'::regclass) then
    alter table public.inventory_items
      add constraint inventory_items_uncosted_pool_check
      check (uncosted_qty_milli <= on_hand_milli);
  end if;
end $$;

-- uncosted is derived from the pool; no writer may set it independently.
create or replace function public.sync_inventory_item_uncosted()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.uncosted := new.uncosted_qty_milli > 0;
  return new;
end $$;
revoke execute on function public.sync_inventory_item_uncosted()
  from public, anon, authenticated;
drop trigger if exists inventory_items_sync_uncosted on public.inventory_items;
create trigger inventory_items_sync_uncosted
  before insert or update on public.inventory_items
  for each row execute function public.sync_inventory_item_uncosted();

-- Direct item creation must start empty in every dimension, pool included.
drop policy if exists inventory_items_insert on public.inventory_items;
create policy inventory_items_insert on public.inventory_items for insert to authenticated
  with check (public.has_workspace_role(workspace_id, array['owner','admin','manager'])
              and created_by = auth.uid() and on_hand_milli = 0 and value_paise = 0
              and uncosted_qty_milli = 0);

-- ---------------------------------------------------------- sale consumption
alter table public.pos_sale_consumption
  add column if not exists known_cogs_paise bigint not null default 0
    check (known_cogs_paise >= 0),
  add column if not exists uncosted_qty_milli bigint not null default 0
    check (uncosted_qty_milli >= 0);
update public.pos_sale_consumption
   set known_cogs_paise = case when uncosted then 0 else cogs_paise end
 where known_cogs_paise = 0 and cogs_paise <> 0;
do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'pos_sale_consumption_known_cogs_check'
                   and conrelid = 'public.pos_sale_consumption'::regclass) then
    alter table public.pos_sale_consumption
      add constraint pos_sale_consumption_known_cogs_check
      check (known_cogs_paise <= cogs_paise);
  end if;
end $$;

-- Historical wastage source_type backfill (reason was '<kind>: <text>').
update public.stock_movements
   set source_type = 'wastage:' || case split_part(reason, ':', 1)
                       when 'damage' then 'damaged'
                       else split_part(reason, ':', 1) end
 where type = 'wastage' and source_type = 'wastage'
   and split_part(reason, ':', 1) in
       ('spoilage','damage','expired','staff_meal','comp','other');

-- ---------------------------------------------------------- reporting views
-- Columns appended only (existing column order/types preserved).
create or replace view public.inventory_valuation with (security_invoker = true) as
select i.workspace_id, i.id as item_id, i.name, i.kind, i.base_unit,
       i.on_hand_milli, i.value_paise, i.reorder_level_milli, i.par_level_milli,
       case when i.on_hand_milli > 0
         then floor(i.value_paise::numeric * 1000 / i.on_hand_milli)::bigint end
         as avg_cost_paise_per_base_unit,
       (i.reorder_level_milli is not null and i.on_hand_milli <= i.reorder_level_milli)
         as is_low_stock,
       i.uncosted_qty_milli, i.uncosted
from public.inventory_items i
where i.archived_at is null;
grant select on public.inventory_valuation to authenticated;

-- balanced keeps its Stage A meaning (qty/value). The pool columns are
-- informational: pre-migration movement deltas are 0, so the pool will
-- not reconcile to movement deltas for items seeded from the flag.
create or replace view public.inventory_reconciliation with (security_invoker = true) as
select i.workspace_id, i.id as item_id, i.name, i.on_hand_milli,
       coalesce(sum(m.qty_milli),0)::bigint as movement_qty_milli,
       i.value_paise, coalesce(sum(m.value_paise),0)::bigint as movement_value_paise,
       (i.on_hand_milli = coalesce(sum(m.qty_milli),0)
        and i.value_paise = coalesce(sum(m.value_paise),0)) as balanced,
       i.uncosted_qty_milli,
       coalesce(sum(m.uncosted_qty_milli),0)::bigint as movement_uncosted_qty_milli
from public.inventory_items i
left join public.stock_movements m on m.item_id = i.id
group by i.workspace_id, i.id, i.name, i.on_hand_milli, i.value_paise,
         i.uncosted_qty_milli;
grant select on public.inventory_reconciliation to authenticated;

-- ---------------------------------------------------------- movement helper
-- Stage B inv_post_movement plus uncosted-pool maintenance (see header).
create or replace function public.inv_post_movement(p_workspace_id uuid, p_item_id uuid,
  p_type text, p_qty_milli bigint, p_value_paise bigint, p_business_date date,
  p_reason text, p_source_type text, p_source_id uuid, p_reversal_of uuid,
  p_idempotency_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_item record; v_id uuid; v_new_qty bigint; v_pool_delta bigint := 0;
begin
  select * into v_item from public.inventory_items
   where id = p_item_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'inventory item not found in this workspace'; end if;
  v_new_qty := v_item.on_hand_milli + p_qty_milli;
  if v_new_qty < 0 then
    raise exception 'negative inventory is not permitted for %', v_item.name;
  end if;
  if v_item.value_paise + p_value_paise < 0 then
    raise exception 'negative inventory value is not permitted for %', v_item.name;
  end if;
  if v_new_qty = 0 and v_item.value_paise + p_value_paise <> 0 then
    raise exception 'zero quantity cannot retain inventory value for %', v_item.name;
  end if;
  if v_item.base_unit = 'pcs' and not v_item.allow_fractional_pieces
     and mod(abs(p_qty_milli), 1000) <> 0 then
    raise exception 'fractional pieces are not allowed for %', v_item.name;
  end if;
  -- Uncosted pool delta (proportional depletion on the way out).
  if v_new_qty = 0 then
    v_pool_delta := -v_item.uncosted_qty_milli;
  elsif p_qty_milli > 0 and p_value_paise = 0 then
    v_pool_delta := p_qty_milli;
  elsif p_qty_milli < 0 and v_item.uncosted_qty_milli > 0 then
    v_pool_delta := -least(v_item.uncosted_qty_milli,
      floor((2 * v_item.uncosted_qty_milli::numeric * (-p_qty_milli)
             + v_item.on_hand_milli) / (2 * v_item.on_hand_milli))::bigint);
  end if;
  perform set_config('orbis.suppress_direct_audit', 'on', true);
  update public.inventory_items
     set on_hand_milli = v_new_qty,
         value_paise = value_paise + p_value_paise,
         uncosted_qty_milli = uncosted_qty_milli + v_pool_delta,
         updated_at = now()
   where id = p_item_id;
  perform set_config('orbis.suppress_direct_audit', '', true);
  insert into public.stock_movements (workspace_id, item_id, type, qty_milli, value_paise,
    uncosted_qty_milli, business_date, reason, source_type, source_id, reversal_of_id,
    actor_id, idempotency_key)
  values (p_workspace_id, p_item_id, p_type, p_qty_milli, p_value_paise,
    v_pool_delta, p_business_date,
    coalesce(p_reason,''), coalesce(p_source_type,''), p_source_id, p_reversal_of,
    auth.uid(), p_idempotency_key)
  returning id into v_id;
  return v_id;
end $$;
revoke execute on function public.inv_post_movement(uuid,uuid,text,bigint,bigint,date,text,text,uuid,uuid,text)
  from public, anon, authenticated;

-- ---------------------------------------------------------- wastage
-- Unified kind superset; 'damage' accepted as a legacy alias of 'damaged'.
-- The idempotency hash keeps the raw kind so pre-migration replays match.
create or replace function public.pos_wastage_post(p_workspace_id uuid,
  p_item_id uuid, p_qty_milli bigint, p_kind text, p_date date,
  p_reason text, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_hash text; v_existing uuid; v_mov uuid; v_item record; v_cost bigint;
  v_kind text;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if coalesce(p_qty_milli, 0) <= 0 then
    raise exception 'wastage quantity must be positive';
  end if;
  v_kind := case when p_kind = 'damage' then 'damaged' else p_kind end;
  if coalesce(v_kind, '') not in ('spoilage','expired','damaged',
      'preparation_loss','spillage','staff_meal','comp','other') then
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
                              'kind', v_kind, 'idempotent_replay', true);
  end if;
  select * into v_item from public.inventory_items
   where id = p_item_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'inventory item not found in this workspace'; end if;
  if p_qty_milli > v_item.on_hand_milli then
    raise exception 'negative inventory is not permitted for %', v_item.name;
  end if;
  v_cost := public.inv_wac_cost(v_item.on_hand_milli, v_item.value_paise, p_qty_milli);
  v_mov := public.inv_post_movement(p_workspace_id, p_item_id, 'wastage', -p_qty_milli,
    -v_cost, p_date, v_kind || ': ' || btrim(p_reason), 'wastage:' || v_kind,
    null, null, p_idempotency_key);
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'pos_wastage_post', v_hash, v_mov);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.inventory_wastage', 'inventory_item', p_item_id,
          jsonb_build_object('qty_milli', p_qty_milli, 'cost_paise', v_cost,
                             'kind', v_kind, 'reason', btrim(p_reason)));
  return jsonb_build_object('movement_id', v_mov, 'cost_paise', v_cost,
                            'kind', v_kind, 'idempotent_replay', false);
end $$;

-- ---------------------------------------------------------- stock counts
-- Start snapshots expected_qty_milli (current on-hand, item rows locked in
-- id order) into each stored line. Signature and idempotency unchanged;
-- the hash still covers the caller-supplied lines only.
create or replace function public.pos_stock_count_start(p_workspace_id uuid,
  p_business_date date, p_lines jsonb, p_note text, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_hash text; v_existing uuid; v_count uuid; r record; v_lines jsonb;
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
  -- Lock counted items in id order, then snapshot expected quantities.
  perform 1 from public.inventory_items i
   where i.workspace_id = p_workspace_id
     and i.id in (select (e ->> 'item_id')::uuid
                  from jsonb_array_elements(p_lines) e)
   order by i.id for update;
  select jsonb_agg(jsonb_build_object(
           'item_id', (e ->> 'item_id')::uuid,
           'counted_qty_milli', (e ->> 'counted_qty_milli')::bigint,
           'expected_qty_milli', i.on_hand_milli) order by ord)
    into v_lines
  from jsonb_array_elements(p_lines) with ordinality as t(e, ord)
  join public.inventory_items i
    on i.id = (e ->> 'item_id')::uuid and i.workspace_id = p_workspace_id;
  insert into public.pos_stock_counts (workspace_id, business_date, note, lines,
    started_by, idempotency_key, payload_hash)
  values (p_workspace_id, p_business_date, coalesce(p_note, ''), v_lines,
          auth.uid(), p_idempotency_key, v_hash)
  returning id into v_count;
  insert into public.idempotency_keys (workspace_id, key, rpc, payload_hash, result_id)
  values (p_workspace_id, p_idempotency_key, 'pos_stock_count_start', v_hash, v_count);
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.stock_count_started', 'pos_stock_count', v_count,
          jsonb_build_object('business_date', p_business_date, 'lines', v_lines));
  return jsonb_build_object('stock_count_id', v_count, 'status', 'open',
                            'lines', v_lines, 'idempotent_replay', false);
end $$;

-- Approval applies counted - expected_at_start to CURRENT on-hand.
-- Stale counts (variance would drive current stock negative) are rejected
-- whole and stay open. Surplus into zero current stock posts at value 0,
-- so the uncosted pool grows by the surplus (no manual flag write).
create or replace function public.pos_stock_count_approve(p_count_id uuid,
  p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_ws uuid; v_count record; r record; v_item record;
  v_expected bigint; v_delta bigint; v_value bigint; v_mov uuid;
  v_variance jsonb := '[]'::jsonb;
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
           as x(item_id uuid, counted_qty_milli bigint, expected_qty_milli bigint)
           order by item_id
  loop
    select * into v_item from public.inventory_items
     where id = r.item_id and workspace_id = v_ws;
    if not found then raise exception 'counted item not found in this workspace'; end if;
    -- Pre-migration counts carry no snapshot: expected = current (Stage B).
    v_expected := coalesce(r.expected_qty_milli, v_item.on_hand_milli);
    v_delta := r.counted_qty_milli - v_expected;
    if v_item.on_hand_milli + v_delta < 0 then
      raise exception 'stock count is stale for %: counted % against expected % '
        'but current stock is %; recount required',
        v_item.name, r.counted_qty_milli, v_expected, v_item.on_hand_milli;
    end if;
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
    end if;
    v_variance := v_variance || jsonb_build_object(
      'item_id', r.item_id, 'expected_qty_milli', v_expected,
      'counted_qty_milli', r.counted_qty_milli, 'delta_qty_milli', v_delta,
      'current_qty_milli_at_approval', v_item.on_hand_milli,
      'resulting_qty_milli', v_item.on_hand_milli + v_delta,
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

-- ---------------------------------------------------------- recipe archive
create or replace function public.pos_recipe_archive(p_recipe_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_ws uuid; v_recipe record; v_product record;
begin
  select workspace_id into v_ws from public.pos_recipes where id = p_recipe_id;
  if v_ws is null then raise exception 'recipe not found'; end if;
  perform public.inv_assert_manager(v_ws);
  select * into v_recipe from public.pos_recipes where id = p_recipe_id for update;
  if v_recipe.status = 'archived' then
    return jsonb_build_object('recipe_id', p_recipe_id,
      'product_id', v_recipe.product_id, 'version', v_recipe.version,
      'status', 'archived', 'previous_status', 'archived',
      'idempotent_replay', true);
  end if;
  select * into v_product from public.pos_products
   where id = v_recipe.product_id and workspace_id = v_ws for update;
  if v_recipe.status = 'active'
     and v_product.archived_at is null and v_product.is_available
     and v_product.costing_mode = 'recipe' then
    raise exception 'cannot archive the active recipe for a sellable '
      'recipe-mode product; make the product unavailable or activate a '
      'replacement recipe first';
  end if;
  update public.pos_recipes set status = 'archived', updated_at = now()
   where id = p_recipe_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_ws, auth.uid(), 'pos.recipe_archived', 'pos_recipe', p_recipe_id,
          jsonb_build_object('product_id', v_recipe.product_id,
                             'version', v_recipe.version,
                             'previous_status', v_recipe.status));
  return jsonb_build_object('recipe_id', p_recipe_id,
    'product_id', v_recipe.product_id, 'version', v_recipe.version,
    'status', 'archived', 'previous_status', v_recipe.status,
    'idempotent_replay', false);
end $$;

-- ---------------------------------------------------------- legacy cutover
-- Stage B cutover, extended to archived products (see header point 5).
-- Exactly-once per product: only costing_mode IS NULL products are touched.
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
  -- Archived products are included: the whole catalogue is one domain.
  perform 1 from public.pos_products
   where workspace_id = p_workspace_id
   order by id for update;
  for p in select * from public.pos_products
           where workspace_id = p_workspace_id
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
        'stock_quantity', null, 'inventory_item_id', null,
        'archived', p.archived_at is not null);
    else
      v_item := p.inventory_item_id;
      v_note := null;
      if v_item is null then
        -- Prefer a live item, but an archived linked item is still the
        -- product's item: reuse it and preserve its archived_at.
        select id into v_item from public.inventory_items
         where workspace_id = p_workspace_id and product_id = p.id
         order by (archived_at is null) desc, created_at limit 1;
      end if;
      if v_item is not null then
        -- Pre-linked item already carries inventory; no opening movement
        -- (would double-count). Its archived_at is left untouched.
        v_note := 'existing_item_no_opening';
      else
        v_name := p.name; v_suffix := 0;
        while exists (select 1 from public.inventory_items
                      where workspace_id = p_workspace_id
                        and lower(btrim(name)) = lower(btrim(v_name))) loop
          v_suffix := v_suffix + 1;
          v_name := p.name || ' (finished good'
                    || case when v_suffix > 1 then ' ' || v_suffix else '' end || ')';
        end loop;
        insert into public.inventory_items (workspace_id, name, sku, kind, base_unit,
          product_id, archived_at, created_by)
        values (p_workspace_id, v_name, p.sku, 'finished_good', 'pcs',
                p.id, p.archived_at, auth.uid())
        returning id into v_item;
        -- Zero-value opening: the uncosted pool grows to the full quantity.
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
        'archived', p.archived_at is not null, 'note', v_note);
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

-- ---------------------------------------------------------- checkout
-- Full copy of the Stage B pos_checkout; the only changes are in the
-- consumption snapshot: known_cogs_paise / uncosted_qty_milli are recorded
-- per order line (header point 6), the uncosted flag now derives from the
-- pool depletion on each consumption movement, and lines jsonb carries
-- per-ingredient known_cost_paise / uncosted_qty_milli. Return payload
-- and invoice snapshot still carry NO cost data.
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
  v_cum_uncosted bigint; v_line_uncosted bigint;
  v_mov_id uuid; v_uncosted_out bigint;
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
         false as uncosted, 0::bigint as uncosted_qty_milli,
         ''::text as item_name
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
           i.uncosted_qty_milli, i.name
    from _cons_agg a join public.inventory_items i on i.id = a.item_id
    order by a.item_id
  loop
    v_cost := case when v_cons.total_qty_milli > 0
      then public.inv_wac_cost(v_cons.on_hand_milli, v_cons.value_paise,
                               v_cons.total_qty_milli)
      else 0 end;
    v_mov_id := null; v_uncosted_out := 0;
    if v_cons.total_qty_milli > 0 then
      v_mov_id := public.inv_post_movement(p_workspace_id, v_cons.item_id,
        'consumption', -v_cons.total_qty_milli, -v_cost, v_business_date,
        'POS sale ' || v_invoice_number, 'pos_order', v_order_id, null,
        p_idempotency_key || ':cons:' || v_cons.item_id);
      -- Uncosted quantity actually consumed = pool depletion on the movement.
      select -uncosted_qty_milli into v_uncosted_out
      from public.stock_movements where id = v_mov_id;
    end if;
    update _cons_agg
       set total_cost_paise = v_cost, movement_id = v_mov_id,
           uncosted_qty_milli = v_uncosted_out,
           uncosted = v_uncosted_out > 0,
           item_name = v_cons.name
     where item_id = v_cons.item_id;
  end loop;
  create temp table _cons_alloc on commit drop as
  select product_id, item_id, qty_milli, 0::bigint as cost_paise,
         0::bigint as uncosted_qty_milli, 0::bigint as known_cost_paise
  from _cons_lines;
  for v_cons in select * from _cons_agg order by item_id loop
    v_cum_qty := 0; v_cum_cost := 0; v_cum_uncosted := 0;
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
      v_line_uncosted := case
        when v_cons.total_qty_milli = 0 then 0
        when v_cum_qty = v_cons.total_qty_milli
          then v_cons.uncosted_qty_milli - v_cum_uncosted
        else floor((2 * v_cons.uncosted_qty_milli::numeric * v_cum_qty
                    + v_cons.total_qty_milli)
                   / (2 * v_cons.total_qty_milli))::bigint - v_cum_uncosted end;
      v_cum_uncosted := v_cum_uncosted + v_line_uncosted;
      update _cons_alloc
         set cost_paise = v_line_cost,
             uncosted_qty_milli = v_line_uncosted,
             known_cost_paise = case when v_line_uncosted = 0
                                     then v_line_cost else 0 end
       where product_id = v_alloc.product_id and item_id = v_alloc.item_id;
    end loop;
  end loop;
  insert into public.pos_sale_consumption (workspace_id, order_item_id, product_id,
    costing_mode, recipe_id, recipe_version, quantity, cogs_paise,
    known_cogs_paise, uncosted, uncosted_qty_milli, lines)
  select p_workspace_id, oi.id, c.product_id,
    coalesce(c.costing_mode,
             case when c.stock_quantity is not null then 'direct'
                  else 'untracked' end),
    c.recipe_id, c.recipe_version, c.quantity,
    coalesce((select sum(a.cost_paise) from _cons_alloc a
              where a.product_id = c.product_id), 0),
    case when c.costing_mode is null and c.stock_quantity is not null then 0
         else coalesce((select sum(a.known_cost_paise) from _cons_alloc a
                        where a.product_id = c.product_id), 0) end,
    case when c.costing_mode is null and c.stock_quantity is not null then true
         else coalesce((select sum(a.uncosted_qty_milli) > 0 from _cons_alloc a
                        where a.product_id = c.product_id), false) end,
    case when c.costing_mode is null and c.stock_quantity is not null
           then c.quantity::bigint * 1000
         else coalesce((select sum(a.uncosted_qty_milli) from _cons_alloc a
                        where a.product_id = c.product_id), 0) end,
    coalesce((select jsonb_agg(jsonb_build_object(
                        'item_id', a.item_id, 'name', g.item_name,
                        'qty_milli', a.qty_milli, 'cost_paise', a.cost_paise,
                        'known_cost_paise', a.known_cost_paise,
                        'uncosted_qty_milli', a.uncosted_qty_milli,
                        'movement_id', g.movement_id,
                        'uncosted', a.uncosted_qty_milli > 0)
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

-- ---------------------------------------------------------- grants
grant execute on function
  public.pos_wastage_post(uuid,uuid,bigint,text,date,text,text),
  public.pos_stock_count_start(uuid,date,jsonb,text,text),
  public.pos_stock_count_approve(uuid,text),
  public.pos_recipe_archive(uuid),
  public.pos_migrate_product_stock(uuid,date,text),
  public.pos_checkout(uuid,jsonb,bigint,text,text,bigint,uuid,text,text,text)
to authenticated;
revoke execute on function
  public.pos_wastage_post(uuid,uuid,bigint,text,date,text,text),
  public.pos_stock_count_start(uuid,date,jsonb,text,text),
  public.pos_stock_count_approve(uuid,text),
  public.pos_recipe_archive(uuid),
  public.pos_migrate_product_stock(uuid,date,text),
  public.pos_checkout(uuid,jsonb,bigint,text,text,bigint,uuid,text,text,text)
from public, anon;
