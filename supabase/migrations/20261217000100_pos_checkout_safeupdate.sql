-- ORB-004 live acceptance fix-forward (2026-12-17).
-- pos_checkout failed on live Supabase with "UPDATE requires a WHERE clause":
-- Supabase preloads pg_safeupdate, which rejects the WHERE-less temp-table
-- tax update. Identical function otherwise; adds `where product_id is not null`.
-- Apply AFTER 20261216000100_audit_fixes.sql, then re-run
-- supabase/tests/acceptance-live.mjs.

create or replace function public.pos_checkout(
  p_workspace_id uuid, p_items jsonb, p_discount_paise bigint,
  p_order_type text, p_payment_method text, p_tendered_paise bigint,
  p_settlement_account_id uuid, p_idempotency_key text,
  p_series text default 'INV', p_period_key text default '')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text; v_hash text; v_existing record;
  v_subtotal bigint := 0; v_tax bigint := 0; v_total bigint; v_change bigint;
  v_order_id uuid; v_invoice_id uuid; v_tx_id uuid;
  v_seq bigint; v_invoice_number text; v_business_date date; v_cutoff time;
  v_cap_bp int; v_snapshot jsonb; r record;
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
         sum((item ->> 'quantity')::int) as quantity,
         p.price_paise * sum((item ->> 'quantity')::int) as line_subtotal_paise,
         0::bigint as discount_allocated_paise, 0::bigint as tax_paise
  from jsonb_array_elements(p_items) as item
  join public.pos_products p on p.id = (item ->> 'product_id')::uuid
  where p.workspace_id = p_workspace_id and p.archived_at is null and p.is_available
  group by p.id;

  if (select count(*) from _cart) <>
     (select count(distinct (item ->> 'product_id')) from jsonb_array_elements(p_items) item) then
    raise exception 'one or more products are unavailable, archived, or in another workspace';
  end if;
  if exists (select 1 from _cart where quantity is null or quantity <= 0) then
    raise exception 'quantities must be positive integers';
  end if;
  if exists (select 1 from _cart where stock_quantity is not null and stock_quantity < quantity) then
    raise exception 'insufficient stock for one or more products';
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

  -- Per-line tax, tax-exclusive, round-half-up once per line.
  update _cart set tax_paise =
    ((line_subtotal_paise - discount_allocated_paise) * tax_rate_basis_points + 5000) / 10000
  where product_id is not null; -- pg_safeupdate (Supabase) requires a WHERE clause
  select coalesce(sum(tax_paise), 0) into v_tax from _cart;
  v_total := v_subtotal - p_discount_paise + v_tax;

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
    v_subtotal - p_discount_paise, v_tax, v_total, v_business_date, p_idempotency_key,
    v_hash, v_tx_id, auth.uid()) returning id into v_order_id;

  insert into public.pos_order_items (workspace_id, order_id, product_id, product_name,
    unit_price_paise, quantity, line_subtotal_paise, discount_allocated_paise,
    tax_rate_basis_points, tax_paise, line_total_paise)
  select p_workspace_id, v_order_id, product_id, product_name, unit_price_paise, quantity,
    line_subtotal_paise, discount_allocated_paise, tax_rate_basis_points, tax_paise,
    line_subtotal_paise - discount_allocated_paise + tax_paise
  from _cart;

  update public.pos_products p set stock_quantity = p.stock_quantity - c.quantity,
         updated_at = now()
  from _cart c where p.id = c.product_id and p.stock_quantity is not null;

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
                'tax_rate_basis_points', tax_rate_basis_points, 'tax_paise', tax_paise)
              order by product_name) from _cart),
    'subtotal_paise', v_subtotal, 'discount_paise', p_discount_paise,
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

revoke execute on function
  public.pos_checkout(uuid, jsonb, bigint, text, text, bigint, uuid, text, text, text)
  from public, anon;
grant execute on function
  public.pos_checkout(uuid, jsonb, bigint, text, text, bigint, uuid, text, text, text)
  to authenticated;
