-- ORBIS Directive 008 (ORB-020..024) reporting fixes. Migration 16.
-- Fix-forward only. Apply AFTER 20261219000400_directive_007b2_stage_c.sql.
-- ORB-020: pos_profitability_report by_product/by_category full parity with
--   domain ProfitabilityRow (was summary-only by_product, no by_category).
-- ORB-021: management P&L net operating profit is NULL (N/A) when cost
--   coverage is incomplete or wastage has uncosted quantity.
-- ORB-022: supplier ageing separation — payment allocations vs linked
--   returns per receipt; gross open buckets vs unallocated advances vs
--   unlinked returns per supplier (never silently netted).
-- ORB-023/024 are domain/test fixes (refund COGS, turnover); no schema
--   change needed here. Management reporting only; no statutory/GST claim.

-- ------------------------------------------------ profitability parity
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
    select oi.product_id, oi.product_name, p.category_id,
      coalesce(cat.name, 'Uncategorised') as category_name, oi.quantity,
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
    left join public.pos_categories cat on cat.id = p.category_id and cat.workspace_id = o.workspace_id
    left join public.pos_sale_consumption c on c.order_item_id = oi.id
    where o.workspace_id = p_workspace_id
      and o.business_date between p_from_date and p_to_date
  ), refund_lines as (
    select ri.product_id, ri.product_name, p.category_id,
      coalesce(cat.name, 'Uncategorised') as category_name, ri.quantity,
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
    left join public.pos_categories cat on cat.id = p.category_id and cat.workspace_id = rf.workspace_id
    left join public.pos_sale_consumption c on c.order_item_id = ri.order_item_id
    where rf.workspace_id = p_workspace_id and rf.status = 'posted'
      and rf.business_date between p_from_date and p_to_date
      and not exists (select 1 from public.pos_refund_reversals rv
                       where rv.refund_id = rf.id and rv.mode <> 'document_only')
  ), lines as (
    select product_id, product_name, category_id, category_name,
      quantity::bigint as qty_sold, 0::bigint as qty_refunded,
      1::bigint as sale_lines,
      (costing_class = 'fully_costed')::int::bigint as fully_lines,
      revenue_paise as gross_revenue, 0::bigint as refund_revenue,
      case when costing_class = 'fully_costed' then revenue_paise else 0 end as fully_gross,
      0::bigint as fully_refund,
      case when costing_class = 'partially_costed' then revenue_paise else 0 end as partial_gross,
      0::bigint as partial_refund,
      case when costing_class = 'uncosted' then revenue_paise else 0 end as uncosted_gross,
      0::bigint as uncosted_refund,
      case when costing_class <> 'uncosted' then known_cogs_paise else 0 end as known_cogs,
      0::bigint as known_cogs_reversed,
      case when costing_class = 'fully_costed' then known_cogs_paise else 0 end as fully_cogs,
      0::bigint as fully_cogs_reversed, 0::bigint as cogs_reversed
    from sale_lines
    union all
    select product_id, product_name, category_id, category_name,
      0, quantity::bigint, 0, 0,
      0, revenue_paise, 0,
      case when costing_class = 'fully_costed' then revenue_paise else 0 end,
      0, case when costing_class = 'partially_costed' then revenue_paise else 0 end,
      0, case when costing_class = 'uncosted' then revenue_paise else 0 end,
      0, case when costing_class <> 'uncosted' then cogs_restored_paise else 0 end,
      0, case when costing_class = 'fully_costed' then cogs_restored_paise else 0 end,
      cogs_restored_paise
    from refund_lines
  ), grouped as (
    select 'product'::text as kind, product_id::text as key,
      max(product_name) as name, (array_agg(category_id))[1] as category_id,
      max(category_name) as category_name,
      sum(qty_sold) qty_sold, sum(qty_refunded) qty_refunded,
      sum(sale_lines) sale_lines, sum(fully_lines) fully_lines,
      sum(gross_revenue) gross_revenue, sum(refund_revenue) refund_revenue,
      sum(fully_gross) fully_gross, sum(fully_refund) fully_refund,
      sum(partial_gross) partial_gross, sum(partial_refund) partial_refund,
      sum(uncosted_gross) uncosted_gross, sum(uncosted_refund) uncosted_refund,
      sum(known_cogs) known_cogs, sum(known_cogs_reversed) known_cogs_reversed,
      sum(fully_cogs) fully_cogs, sum(fully_cogs_reversed) fully_cogs_reversed,
      sum(cogs_reversed) cogs_reversed
    from lines group by product_id
    union all
    select 'category', coalesce(category_id::text, '__none__'),
      max(category_name), category_id, max(category_name),
      sum(qty_sold), sum(qty_refunded), sum(sale_lines), sum(fully_lines),
      sum(gross_revenue), sum(refund_revenue), sum(fully_gross), sum(fully_refund),
      sum(partial_gross), sum(partial_refund), sum(uncosted_gross), sum(uncosted_refund),
      sum(known_cogs), sum(known_cogs_reversed), sum(fully_cogs),
      sum(fully_cogs_reversed), sum(cogs_reversed)
    from lines group by category_id
    union all
    select 'total', 'total', 'Total', null, 'Uncategorised',
      coalesce(sum(qty_sold),0), coalesce(sum(qty_refunded),0),
      coalesce(sum(sale_lines),0), coalesce(sum(fully_lines),0),
      coalesce(sum(gross_revenue),0), coalesce(sum(refund_revenue),0),
      coalesce(sum(fully_gross),0), coalesce(sum(fully_refund),0),
      coalesce(sum(partial_gross),0), coalesce(sum(partial_refund),0),
      coalesce(sum(uncosted_gross),0), coalesce(sum(uncosted_refund),0),
      coalesce(sum(known_cogs),0), coalesce(sum(known_cogs_reversed),0),
      coalesce(sum(fully_cogs),0), coalesce(sum(fully_cogs_reversed),0),
      coalesce(sum(cogs_reversed),0)
    from lines
  ), rows as (
    select kind, (gross_revenue - refund_revenue) as total_net,
      jsonb_build_object(
        'key', key,
        'product_id', case when kind = 'product' then key end,
        'name', name, 'product_name', case when kind = 'product' then name end,
        'category_id', category_id, 'category_name', category_name,
        'qty_sold', qty_sold, 'qty_refunded', qty_refunded,
        'sale_lines', sale_lines, 'fully_costed_lines', fully_lines,
        'gross_revenue_paise', gross_revenue,
        'refund_revenue_paise', refund_revenue,
        'total_net_revenue_paise', gross_revenue - refund_revenue,
        'fully_costed_net_revenue_paise', fully_gross - fully_refund,
        'partially_costed_net_revenue_paise', partial_gross - partial_refund,
        'uncosted_net_revenue_paise', uncosted_gross - uncosted_refund,
        'known_cogs_paise', known_cogs - known_cogs_reversed,
        'fully_costed_cogs_paise', fully_cogs - fully_cogs_reversed,
        'cogs_reversed_paise', cogs_reversed,
        'fully_costed_gross_profit_paise',
          (fully_gross - fully_refund) - (fully_cogs - fully_cogs_reversed),
        'fully_costed_gross_margin_bps', case
          when (fully_gross - fully_refund) > 0
          then round(((fully_gross - fully_refund) - (fully_cogs - fully_cogs_reversed))::numeric
                     * 10000 / (fully_gross - fully_refund))::bigint end,
        'revenue_weighted_coverage_bps', case when gross_revenue > 0
          then round(fully_gross::numeric * 10000 / gross_revenue)::bigint end,
        'sale_line_coverage_bps', case when sale_lines > 0
          then round(fully_lines::numeric * 10000 / sale_lines)::bigint end,
        -- Domain finalize() parity, incl. refund-only => incomplete.
        'completeness', case
          when sale_lines = 0 and refund_revenue = 0 then 'no_sales'
          when partial_gross - partial_refund = 0
               and uncosted_gross - uncosted_refund = 0
               and (gross_revenue = 0 or fully_gross = gross_revenue)
               and sale_lines > 0 and fully_lines = sale_lines then 'complete'
          else 'incomplete' end
      ) as row
    from grouped
  )
  select (select row from rows where kind = 'total')
    || jsonb_build_object(
      'workspace_id', p_workspace_id, 'from_date', p_from_date, 'to_date', p_to_date,
      'by_product', coalesce((select jsonb_agg(row order by total_net desc)
                               from rows where kind = 'product'), '[]'::jsonb),
      'by_category', coalesce((select jsonb_agg(row order by total_net desc)
                                from rows where kind = 'category'), '[]'::jsonb))
  into v_result;
  return v_result;
end $$;

-- ------------------------------------------------ One management P&L (N/A)
create or replace function public.management_pnl_report(p_workspace_id uuid,
  p_from_date date, p_to_date date)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_prof jsonb; v_wastage bigint; v_wastage_uncosted bigint;
  v_opex bigint; v_supplier_cash bigint;
  v_owner_net bigint; v_sale_cash bigint; v_refund_cash bigint;
  v_liabilities bigint; v_inventory bigint; v_uncosted_qty bigint;
  v_incomplete boolean;
begin
  if not public.has_workspace_role(p_workspace_id, array['owner','admin']) then
    raise exception 'business P&L is owner/admin only';
  end if;
  v_prof := public.pos_profitability_report(p_workspace_id, p_from_date, p_to_date);
  select coalesce(-sum(value_paise), 0),
         coalesce(-sum(uncosted_qty_milli), 0)
    into v_wastage, v_wastage_uncosted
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
  v_incomplete := (v_prof ->> 'completeness') = 'incomplete' or v_wastage_uncosted > 0;
  return jsonb_build_object(
    'workspace_id', p_workspace_id, 'from_date', p_from_date, 'to_date', p_to_date,
    'profitability', v_prof,
    'completeness', v_prof ->> 'completeness',
    'wastage_known_cost_paise', v_wastage,
    'wastage_uncosted_qty_milli', v_wastage_uncosted,
    'operating_expenses_paise', v_opex,
    -- ORB-021: NULL = N/A when incomplete; never a partial-population profit.
    'net_operating_profit_fully_costed_basis_paise', case when v_incomplete then null
      else (v_prof ->> 'fully_costed_gross_profit_paise')::bigint - v_wastage - v_opex end,
    'net_operating_profit_basis', case
      when (v_prof ->> 'completeness') = 'incomplete'
        then 'N/A: incomplete cost coverage - net operating profit cannot be stated; fully-costed gross profit covers fully-costed sales only'
      when v_wastage_uncosted > 0
        then 'N/A: uncosted wastage in period - net operating profit cannot be stated'
      else 'Fully-costed gross profit - known wastage - operating expenses (complete cost coverage)' end,
    'cash_flow', jsonb_build_object(
      'sale_cash_paise', v_sale_cash, 'refund_cash_paise', v_refund_cash,
      'supplier_payments_paise', v_supplier_cash, 'owner_net_paise', v_owner_net),
    'balance_sheet_items', jsonb_build_object(
      'inventory_known_value_paise', v_inventory,
      'inventory_uncosted_qty_milli', v_uncosted_qty,
      'supplier_liabilities_paise', v_liabilities),
    'statutory_claim', 'Management reporting only - not statutory accounting or GST compliance.');
end $$;

-- ------------------------------------------------ supplier ageing separation
create or replace function public.supplier_ageing_report(p_workspace_id uuid,
  p_as_of date)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb;
begin
  perform public.inv_assert_manager(p_workspace_id);
  if p_as_of is null then raise exception 'as-of date is required'; end if;
  with receipts as (
    select gr.supplier_id, gr.id as receipt_id, gr.received_on, gr.due_on,
      gr.total_payable_paise,
      coalesce((select sum(a.amount_paise)
                  from public.supplier_payment_allocations a
                  join public.supplier_payments p on p.id = a.supplier_payment_id
                 where a.goods_receipt_id = gr.id and p.status = 'posted'), 0)
        as payment_allocated_paise,
      coalesce((select sum(r.value_paise) from public.supplier_returns r
                 where r.goods_receipt_id = gr.id), 0) as returned_paise,
      public.receipt_open_paise(gr.id) as outstanding_paise
    from public.goods_receipts gr
    where gr.workspace_id = p_workspace_id and gr.status = 'posted'
  ), suppliers as (
    select s.id as supplier_id, s.name as supplier_name,
      public.supplier_outstanding_paise(p_workspace_id, s.id) as outstanding_paise,
      coalesce((select sum(greatest(r.outstanding_paise, 0)) from receipts r
                 where r.supplier_id = s.id), 0) as gross_open_paise,
      coalesce((select sum(greatest(r.outstanding_paise, 0)) from receipts r
                 where r.supplier_id = s.id and (p_as_of - r.due_on) <= 0), 0) as current_paise,
      coalesce((select sum(greatest(r.outstanding_paise, 0)) from receipts r
                 where r.supplier_id = s.id and (p_as_of - r.due_on) between 1 and 30), 0) as days_1_30_paise,
      coalesce((select sum(greatest(r.outstanding_paise, 0)) from receipts r
                 where r.supplier_id = s.id and (p_as_of - r.due_on) between 31 and 60), 0) as days_31_60_paise,
      coalesce((select sum(greatest(r.outstanding_paise, 0)) from receipts r
                 where r.supplier_id = s.id and (p_as_of - r.due_on) > 60), 0) as over_60_paise,
      coalesce((select sum(p.unallocated_paise) from public.supplier_payments p
                 where p.workspace_id = p_workspace_id and p.supplier_id = s.id
                   and p.status = 'posted'), 0) as unallocated_advance_paise,
      coalesce((select sum(r.value_paise) from public.supplier_returns r
                 where r.workspace_id = p_workspace_id and r.supplier_id = s.id
                   and r.goods_receipt_id is null), 0) as unlinked_returns_paise,
      coalesce((select jsonb_agg(jsonb_build_object(
          'receipt_id', r.receipt_id, 'received_on', r.received_on, 'due_on', r.due_on,
          'total_payable_paise', r.total_payable_paise,
          'payment_allocated_paise', r.payment_allocated_paise,
          'allocated_paise', r.payment_allocated_paise,
          'returned_paise', r.returned_paise,
          'outstanding_paise', r.outstanding_paise,
          'days_overdue', (p_as_of - r.due_on),
          'bucket', case when r.outstanding_paise <= 0 then 'settled'
            when (p_as_of - r.due_on) <= 0 then 'current'
            when (p_as_of - r.due_on) <= 30 then '1-30'
            when (p_as_of - r.due_on) <= 60 then '31-60' else 'over-60' end)
          order by r.due_on)
        from receipts r where r.supplier_id = s.id), '[]'::jsonb) as receipts
    from public.pos_suppliers s
   where s.workspace_id = p_workspace_id and s.archived_at is null
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'supplier_id', supplier_id, 'supplier_name', supplier_name,
      'gross_open_paise', gross_open_paise,
      'current_paise', current_paise, 'days_1_30_paise', days_1_30_paise,
      'days_31_60_paise', days_31_60_paise, 'over_60_paise', over_60_paise,
      'unallocated_advance_paise', unallocated_advance_paise,
      'unlinked_returns_paise', unlinked_returns_paise,
      'advance_paise', unallocated_advance_paise + unlinked_returns_paise,
      'net_credit_paise', greatest(-outstanding_paise, 0),
      'outstanding_paise', outstanding_paise,
      'receipts', receipts) order by supplier_name), '[]'::jsonb)
    into v_result from suppliers;
  return jsonb_build_object('as_of', p_as_of, 'suppliers', v_result,
    'total_gross_open_paise',
      coalesce((select sum((x ->> 'gross_open_paise')::bigint)
                  from jsonb_array_elements(v_result) x), 0),
    'total_unallocated_advance_paise',
      coalesce((select sum((x ->> 'unallocated_advance_paise')::bigint)
                  from jsonb_array_elements(v_result) x), 0),
    'total_unlinked_returns_paise',
      coalesce((select sum((x ->> 'unlinked_returns_paise')::bigint)
                  from jsonb_array_elements(v_result) x), 0),
    'total_outstanding_paise',
      coalesce((select sum((x ->> 'outstanding_paise')::bigint)
                  from jsonb_array_elements(v_result) x), 0));
end $$;

grant execute on function
  public.pos_profitability_report(uuid,date,date),
  public.management_pnl_report(uuid,date,date),
  public.supplier_ageing_report(uuid,date)
to authenticated;
revoke execute on function
  public.pos_profitability_report(uuid,date,date),
  public.management_pnl_report(uuid,date,date),
  public.supplier_ageing_report(uuid,date)
from public, anon;
