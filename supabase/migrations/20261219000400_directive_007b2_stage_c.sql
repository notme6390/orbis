-- ORBIS Directive 007B.2 Stage C: profitability, One management P&L,
-- supplier ageing, stock-count observation timing, refund COGS persistence.
-- Fix-forward only. Apply AFTER 20261219000300_directive_007b2_stage_b_closure.sql.
-- Matched populations: fully-costed profit = fully-costed net revenue -
-- fully-costed COGS only. Unknown cost is never zero cost. Historical
-- snapshots only. Refunds/COGS reversals on refund business date.
-- Management reporting only: no statutory accounting / GST claim.

-- ------------------------------------------------ refund COGS persistence
alter table public.pos_refund_items
  add column if not exists cogs_restored_paise bigint not null default 0
    check (cogs_restored_paise >= 0),
  add column if not exists uncosted_restored_qty_milli bigint not null default 0
    check (uncosted_restored_qty_milli >= 0);
update public.pos_refund_items ri
   set cogs_restored_paise = m.value_paise,
       uncosted_restored_qty_milli = coalesce(m.uncosted_qty_milli, 0)
  from public.stock_movements m
 where m.id = ri.inventory_movement_id and m.type = 'refund_restock'
   and ri.cogs_restored_paise = 0;
create or replace function public.sync_refund_item_cogs()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_mov record;
begin
  if new.inventory_movement_id is not null and new.cogs_restored_paise = 0 then
    select * into v_mov from public.stock_movements
     where id = new.inventory_movement_id and type = 'refund_restock';
    if found then
      new.cogs_restored_paise := greatest(v_mov.value_paise, 0);
      new.uncosted_restored_qty_milli := coalesce(v_mov.uncosted_qty_milli, 0);
    end if;
  end if;
  return new;
end $$;
drop trigger if exists pos_refund_items_sync_cogs on public.pos_refund_items;
create trigger pos_refund_items_sync_cogs
  before insert on public.pos_refund_items
  for each row execute function public.sync_refund_item_cogs();

-- ------------------------------------------------ stock count observation
alter table public.pos_stock_counts
  add column if not exists observed_at timestamptz,
  add column if not exists observed_by uuid references auth.users (id);

create or replace function public.pos_stock_count_observe(p_count_id uuid,
  p_lines jsonb, p_observed_at timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_ws uuid; v_count record; r record; v_lines jsonb;
begin
  select workspace_id into v_ws from public.pos_stock_counts where id = p_count_id;
  if v_ws is null then raise exception 'stock count not found'; end if;
  perform public.inv_assert_manager(v_ws);
  if p_observed_at is null then raise exception 'observed_at is required'; end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array'
     or jsonb_array_length(p_lines) = 0 then
    raise exception 'observation needs at least one counted line';
  end if;
  select * into v_count from public.pos_stock_counts where id = p_count_id for update;
  if v_count.status <> 'open' then
    raise exception 'stock count is % and cannot be observed', v_count.status;
  end if;
  perform 1 from public.inventory_items i
   where i.workspace_id = v_ws
     and i.id in (select (e ->> 'item_id')::uuid from jsonb_array_elements(p_lines) e)
   order by i.id for update;
  for r in select * from jsonb_to_recordset(p_lines)
           as x(item_id uuid, counted_qty_milli bigint) loop
    if r.item_id is null or coalesce(r.counted_qty_milli, -1) < 0 then
      raise exception 'counted quantity cannot be negative';
    end if;
    if not exists (select 1 from public.inventory_items
                   where id = r.item_id and workspace_id = v_ws) then
      raise exception 'counted item not found in this workspace';
    end if;
  end loop;
  select jsonb_agg(jsonb_build_object(
           'item_id', (e ->> 'item_id')::uuid,
           'counted_qty_milli', (e ->> 'counted_qty_milli')::bigint,
           'expected_qty_milli', coalesce(
             (select (o ->> 'expected_qty_milli')::bigint
                from jsonb_array_elements(v_count.lines) o
               where (o ->> 'item_id')::uuid = (e ->> 'item_id')::uuid),
             i.on_hand_milli),
           'expected_qty_milli_at_observation', i.on_hand_milli) order by ord)
    into v_lines
  from jsonb_array_elements(p_lines) with ordinality as t(e, ord)
  join public.inventory_items i
    on i.id = (e ->> 'item_id')::uuid and i.workspace_id = v_ws;
  update public.pos_stock_counts
     set lines = v_lines, observed_at = p_observed_at, observed_by = auth.uid(),
         updated_at = now()
   where id = p_count_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_ws, auth.uid(), 'pos.stock_count_observed', 'pos_stock_count', p_count_id,
          jsonb_build_object('observed_at', p_observed_at, 'lines', v_lines));
  return jsonb_build_object('stock_count_id', p_count_id, 'status', 'open',
                            'observed_at', p_observed_at, 'lines', v_lines);
end $$;

-- Approval: variance vs expected-at-observation when observed; any
-- movement after observed_at makes the count stale (fresh count).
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
  if v_count.observed_at is not null and exists (
    select 1 from public.stock_movements m
     where m.workspace_id = v_ws
       and m.item_id in (select (e ->> 'item_id')::uuid
                           from jsonb_array_elements(v_count.lines) e)
       and m.created_at > v_count.observed_at
       and coalesce(m.source_id, '00000000-0000-0000-0000-000000000000'::uuid) <> p_count_id
  ) then
    raise exception 'stock count is stale: inventory movements after observation %; fresh count required',
      v_count.observed_at;
  end if;
  perform 1 from public.inventory_items i
   where i.workspace_id = v_ws
     and i.id in (select (e ->> 'item_id')::uuid
                  from jsonb_array_elements(v_count.lines) e)
   order by i.id for update;
  for r in select * from jsonb_to_recordset(v_count.lines)
           as x(item_id uuid, counted_qty_milli bigint, expected_qty_milli bigint,
                expected_qty_milli_at_observation bigint)
           order by item_id
  loop
    select * into v_item from public.inventory_items
     where id = r.item_id and workspace_id = v_ws;
    if not found then raise exception 'counted item not found in this workspace'; end if;
    v_expected := coalesce(r.expected_qty_milli_at_observation,
                           r.expected_qty_milli, v_item.on_hand_milli);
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
          jsonb_build_object('variance', v_variance, 'observed_at', v_count.observed_at));
  return jsonb_build_object('stock_count_id', p_count_id, 'status', 'approved',
                            'variance', v_variance, 'idempotent_replay', false);
end $$;

-- ------------------------------------------------ profitability report
create or replace function public.pos_profitability_report(p_workspace_id uuid,
  p_from_date date, p_to_date date)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if p_from_date is null or p_to_date is null or p_from_date > p_to_date then
    raise exception 'invalid report period';
  end if;
  with sale_lines as (
    select oi.product_id, oi.product_name, p.category_id, oi.quantity,
      coalesce(oi.taxable_paise, oi.line_subtotal_paise - oi.discount_allocated_paise) as revenue_paise,
      coalesce(c.known_cogs_paise, 0) as known_cogs_paise,
      case
        when c.id is null or c.costing_mode = 'untracked' then 'uncosted'
        when coalesce(c.uncosted_qty_milli, 0) = 0 and not c.uncosted then 'fully_costed'
        when coalesce(c.known_cogs_paise, 0) > 0 then 'partially_costed'
        else 'uncosted' end as costing_class
    from public.pos_orders o
    join public.pos_order_items oi on oi.order_id = o.id and oi.workspace_id = o.workspace_id
    left join public.pos_products p on p.id = oi.product_id and p.workspace_id = o.workspace_id
    left join public.pos_sale_consumption c on c.order_item_id = oi.id
    where o.workspace_id = p_workspace_id
      and o.business_date between p_from_date and p_to_date
  ), refund_lines as (
    select ri.product_id, ri.product_name, p.category_id, ri.quantity,
      case when oi.pricing_mode = 'tax_inclusive' and oi.line_total_paise > 0
        then round(coalesce(oi.taxable_paise, oi.line_subtotal_paise - oi.discount_allocated_paise)::numeric
                   * ri.total_paise / oi.line_total_paise)::bigint
        else ri.subtotal_paise - ri.discount_paise end as revenue_paise,
      coalesce(ri.cogs_restored_paise, 0) as cogs_restored_paise,
      case
        when c.id is null or c.costing_mode = 'untracked' then 'uncosted'
        when coalesce(c.uncosted_qty_milli, 0) = 0 and not c.uncosted then 'fully_costed'
        when coalesce(c.known_cogs_paise, 0) > 0 then 'partially_costed'
        else 'uncosted' end as costing_class
    from public.pos_refunds rf
    join public.pos_refund_items ri on ri.refund_id = rf.id and ri.workspace_id = rf.workspace_id
    join public.pos_order_items oi on oi.id = ri.order_item_id
    left join public.pos_products p on p.id = ri.product_id and p.workspace_id = rf.workspace_id
    left join public.pos_sale_consumption c on c.order_item_id = ri.order_item_id
    where rf.workspace_id = p_workspace_id and rf.status = 'posted'
      and rf.business_date between p_from_date and p_to_date
      and not exists (select 1 from public.pos_refund_reversals rv
                       where rv.refund_id = rf.id and rv.mode <> 'document_only')
  ), agg as (
    select
      coalesce(sum(quantity), 0) as qty_sold,
      count(*) as sale_lines,
      count(*) filter (where costing_class = 'fully_costed') as fully_lines,
      coalesce(sum(revenue_paise), 0) as gross_revenue,
      coalesce(sum(revenue_paise) filter (where costing_class = 'fully_costed'), 0) as fully_gross,
      coalesce(sum(revenue_paise) filter (where costing_class = 'partially_costed'), 0) as partial_gross,
      coalesce(sum(revenue_paise) filter (where costing_class = 'uncosted'), 0) as uncosted_gross,
      coalesce(sum(known_cogs_paise) filter (where costing_class <> 'uncosted'), 0) as known_cogs,
      coalesce(sum(known_cogs_paise) filter (where costing_class = 'fully_costed'), 0) as fully_cogs
    from sale_lines
  ), ragg as (
    select
      coalesce(sum(quantity), 0) as qty_refunded,
      coalesce(sum(revenue_paise), 0) as refund_revenue,
      coalesce(sum(revenue_paise) filter (where costing_class = 'fully_costed'), 0) as fully_refund,
      coalesce(sum(revenue_paise) filter (where costing_class = 'partially_costed'), 0) as partial_refund,
      coalesce(sum(revenue_paise) filter (where costing_class = 'uncosted'), 0) as uncosted_refund,
      coalesce(sum(cogs_restored_paise), 0) as cogs_reversed,
      coalesce(sum(cogs_restored_paise) filter (where costing_class = 'fully_costed'), 0) as fully_cogs_reversed,
      coalesce(sum(cogs_restored_paise) filter (where costing_class <> 'uncosted'), 0) as known_cogs_reversed
    from refund_lines
  )
  select jsonb_build_object(
    'workspace_id', p_workspace_id, 'from_date', p_from_date, 'to_date', p_to_date,
    'qty_sold', a.qty_sold, 'qty_refunded', r.qty_refunded,
    'sale_lines', a.sale_lines, 'fully_costed_lines', a.fully_lines,
    'gross_revenue_paise', a.gross_revenue, 'refund_revenue_paise', r.refund_revenue,
    'total_net_revenue_paise', a.gross_revenue - r.refund_revenue,
    'fully_costed_net_revenue_paise', a.fully_gross - r.fully_refund,
    'partially_costed_net_revenue_paise', a.partial_gross - r.partial_refund,
    'uncosted_net_revenue_paise', a.uncosted_gross - r.uncosted_refund,
    'known_cogs_paise', a.known_cogs - r.known_cogs_reversed,
    'fully_costed_cogs_paise', a.fully_cogs - r.fully_cogs_reversed,
    'cogs_reversed_paise', r.cogs_reversed,
    'fully_costed_gross_profit_paise',
      (a.fully_gross - r.fully_refund) - (a.fully_cogs - r.fully_cogs_reversed),
    'fully_costed_gross_margin_bps', case
      when (a.fully_gross - r.fully_refund) > 0
      then round(((a.fully_gross - r.fully_refund) - (a.fully_cogs - r.fully_cogs_reversed))::numeric
                 * 10000 / (a.fully_gross - r.fully_refund))::bigint end,
    'revenue_weighted_coverage_bps', case when a.gross_revenue > 0
      then round(a.fully_gross::numeric * 10000 / a.gross_revenue)::bigint end,
    'sale_line_coverage_bps', case when a.sale_lines > 0
      then round(a.fully_lines::numeric * 10000 / a.sale_lines)::bigint end,
    'completeness', case
      when a.sale_lines = 0 and r.refund_revenue = 0 then 'no_sales'
      when a.partial_gross - r.partial_refund = 0 and a.uncosted_gross - r.uncosted_refund = 0
           and a.fully_lines = a.sale_lines then 'complete'
      else 'incomplete' end,
    'by_product', coalesce((
      select jsonb_agg(x order by x.gross_revenue_paise desc) from (
        select s.product_id, max(s.product_name) as product_name,
          sum(s.quantity) as qty_sold,
          sum(s.revenue_paise) as gross_revenue_paise
        from sale_lines s group by s.product_id) x), '[]'::jsonb)
  ) into v_result from agg a cross join ragg r;
  return v_result;
end $$;

-- ------------------------------------------------ One management P&L
create or replace function public.management_pnl_report(p_workspace_id uuid,
  p_from_date date, p_to_date date)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_prof jsonb; v_wastage bigint; v_opex bigint; v_supplier_cash bigint;
  v_owner_net bigint; v_sale_cash bigint; v_refund_cash bigint;
  v_liabilities bigint; v_inventory bigint; v_uncosted_qty bigint;
begin
  if not public.has_workspace_role(p_workspace_id, array['owner','admin']) then
    raise exception 'business P&L is owner/admin only';
  end if;
  v_prof := public.pos_profitability_report(p_workspace_id, p_from_date, p_to_date);
  select coalesce(-sum(value_paise), 0) into v_wastage
    from public.stock_movements
   where workspace_id = p_workspace_id and type = 'wastage'
     and business_date between p_from_date and p_to_date;
  select
    coalesce(sum(case when coalesce(o.type, t.type) in ('business_expense','expense')
                      then -e.amount_paise
                      when coalesce(o.type, t.type) = 'refund' then -e.amount_paise
                      else 0 end), 0),
    coalesce(sum(case when coalesce(o.type, t.type) = 'supplier_payment'
                      then -e.amount_paise else 0 end), 0),
    coalesce(sum(case when coalesce(o.type, t.type) like 'owner\_%'
                      then e.amount_paise else 0 end), 0),
    coalesce(sum(case when coalesce(o.type, t.type) = 'sale'
                      then e.amount_paise else 0 end), 0),
    coalesce(sum(case when coalesce(o.type, t.type) = 'sale_refund'
                      then -e.amount_paise else 0 end), 0)
    into v_opex, v_supplier_cash, v_owner_net, v_sale_cash, v_refund_cash
    from public.entries e
    join public.transactions t on t.id = e.transaction_id and t.workspace_id = e.workspace_id
    left join public.transactions o on o.id = t.reversal_of_id
   where e.workspace_id = p_workspace_id
     and t.occurred_on between p_from_date and p_to_date;
  select coalesce(sum(public.supplier_outstanding_paise(p_workspace_id, s.id)), 0)
    into v_liabilities from public.pos_suppliers s
   where s.workspace_id = p_workspace_id and s.archived_at is null;
  select coalesce(sum(value_paise), 0), coalesce(sum(uncosted_qty_milli), 0)
    into v_inventory, v_uncosted_qty from public.inventory_items
   where workspace_id = p_workspace_id and archived_at is null;
  return jsonb_build_object(
    'workspace_id', p_workspace_id, 'from_date', p_from_date, 'to_date', p_to_date,
    'profitability', v_prof,
    'wastage_known_cost_paise', v_wastage,
    'operating_expenses_paise', v_opex,
    'net_operating_profit_fully_costed_basis_paise',
      (v_prof ->> 'fully_costed_gross_profit_paise')::bigint - v_wastage - v_opex,
    'cash_flow', jsonb_build_object(
      'sale_cash_paise', v_sale_cash, 'refund_cash_paise', v_refund_cash,
      'supplier_payments_paise', v_supplier_cash, 'owner_net_paise', v_owner_net),
    'balance_sheet_items', jsonb_build_object(
      'inventory_known_value_paise', v_inventory,
      'inventory_uncosted_qty_milli', v_uncosted_qty,
      'supplier_liabilities_paise', v_liabilities),
    'statutory_claim', 'Management reporting only - not statutory accounting or GST compliance.');
end $$;

-- ------------------------------------------------ supplier ageing
create or replace function public.supplier_ageing_report(p_workspace_id uuid,
  p_as_of date)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb;
begin
  perform public.inv_assert_manager(p_workspace_id);
  select coalesce(jsonb_agg(x order by x.supplier_name), '[]'::jsonb) into v_result from (
    select s.id as supplier_id, s.name as supplier_name,
      public.supplier_outstanding_paise(p_workspace_id, s.id) as outstanding_paise,
      coalesce((select jsonb_agg(jsonb_build_object(
          'receipt_id', gr.id, 'received_on', gr.received_on, 'due_on', gr.due_on,
          'total_payable_paise', gr.total_payable_paise,
          'outstanding_paise', public.receipt_open_paise(gr.id),
          'days_overdue', (p_as_of - gr.due_on),
          'bucket', case when public.receipt_open_paise(gr.id) <= 0 then 'settled'
            when (p_as_of - gr.due_on) <= 0 then 'current'
            when (p_as_of - gr.due_on) <= 30 then '1-30'
            when (p_as_of - gr.due_on) <= 60 then '31-60' else 'over-60' end)
          order by gr.due_on)
        from public.goods_receipts gr
       where gr.workspace_id = p_workspace_id and gr.supplier_id = s.id
         and gr.status = 'posted'), '[]'::jsonb) as receipts
    from public.pos_suppliers s
   where s.workspace_id = p_workspace_id and s.archived_at is null) x;
  return jsonb_build_object('as_of', p_as_of, 'suppliers', v_result);
end $$;

grant execute on function
  public.pos_stock_count_observe(uuid,jsonb,timestamptz),
  public.pos_profitability_report(uuid,date,date),
  public.management_pnl_report(uuid,date,date),
  public.supplier_ageing_report(uuid,date)
to authenticated;
revoke execute on function
  public.pos_stock_count_observe(uuid,jsonb,timestamptz),
  public.pos_profitability_report(uuid,date,date),
  public.management_pnl_report(uuid,date,date),
  public.supplier_ageing_report(uuid,date)
from public, anon;
