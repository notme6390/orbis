-- ORBIS POS: business profile, catalogue, atomic checkout, invoices, expenses.
-- Prices/tax are read from the database inside pos_checkout; the client sends only
-- product IDs + quantities, so client-submitted prices cannot exist. Tax-exclusive
-- pricing (ADR-008). A completed sale posts a 'sale' ledger transaction so Orbis One
-- can derive business cash (ADR-007). Recorded payments only: no processing/verification.

create table public.business_profiles (
  workspace_id uuid primary key references public.workspaces (id) on delete cascade,
  display_name text not null check (char_length(btrim(display_name)) between 1 and 160),
  address text check (address is null or char_length(address) <= 500),
  phone text check (phone is null or char_length(phone) <= 32),
  email text check (email is null or char_length(email) <= 160),
  tax_identifier text check (tax_identifier is null or char_length(tax_identifier) <= 64), -- owner-supplied only, never invented
  logo_path text,
  receipt_footer text check (receipt_footer is null or char_length(receipt_footer) <= 300),
  business_day_cutoff time not null default '00:00',
  cashier_discount_cap_basis_points int not null default 0
    check (cashier_discount_cap_basis_points between 0 and 10000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.pos_categories (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  sort_order int not null default 0,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id)
);
create unique index pos_categories_active_name_uidx
  on public.pos_categories (workspace_id, lower(btrim(name))) where archived_at is null;

create table public.pos_products (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  category_id uuid,
  name text not null check (char_length(btrim(name)) between 1 and 160),
  sku text check (sku is null or char_length(sku) between 1 and 64),
  price_paise bigint not null check (price_paise >= 0),
  tax_rate_basis_points int not null default 0 check (tax_rate_basis_points between 0 and 10000),
  -- NULL = stock not tracked for this product; otherwise checkout decrements atomically
  -- and rejects overselling. Simple counter only: no recipes/ingredients/COGS (later phase).
  stock_quantity int check (stock_quantity is null or stock_quantity >= 0),
  is_available boolean not null default true,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  foreign key (category_id, workspace_id) references public.pos_categories (id, workspace_id)
);
create unique index pos_products_sku_uidx
  on public.pos_products (workspace_id, sku) where sku is not null and archived_at is null;
create index pos_products_workspace_idx on public.pos_products (workspace_id) where archived_at is null;

create table public.pos_orders (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  status text not null default 'completed' check (status in ('completed', 'cancelled')),
  order_type text not null default 'takeaway' check (order_type in ('dine_in', 'takeaway')),
  subtotal_paise bigint not null check (subtotal_paise >= 0),
  discount_paise bigint not null default 0 check (discount_paise >= 0),
  taxable_paise bigint not null check (taxable_paise >= 0),
  tax_paise bigint not null check (tax_paise >= 0),
  total_paise bigint not null check (total_paise >= 0),
  business_date date not null,
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  payload_hash text,
  ledger_transaction_id uuid references public.transactions (id),
  created_by uuid not null references auth.users (id),
  created_at timestamptz not null default now(),
  unique (workspace_id, idempotency_key),
  unique (id, workspace_id),
  check (taxable_paise = subtotal_paise - discount_paise),
  check (total_paise = taxable_paise + tax_paise)
);
create index pos_orders_workspace_date_idx on public.pos_orders (workspace_id, business_date desc);

create table public.pos_order_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  order_id uuid not null,
  product_id uuid not null,
  -- Snapshots: historical orders stay valid when products change or are archived.
  product_name text not null,
  unit_price_paise bigint not null check (unit_price_paise >= 0),
  quantity int not null check (quantity > 0),
  line_subtotal_paise bigint not null check (line_subtotal_paise >= 0),
  discount_allocated_paise bigint not null default 0 check (discount_allocated_paise >= 0),
  tax_rate_basis_points int not null check (tax_rate_basis_points between 0 and 10000),
  tax_paise bigint not null check (tax_paise >= 0),
  line_total_paise bigint not null check (line_total_paise >= 0),
  foreign key (order_id, workspace_id) references public.pos_orders (id, workspace_id) on delete cascade,
  foreign key (product_id, workspace_id) references public.pos_products (id, workspace_id),
  check (line_subtotal_paise = unit_price_paise * quantity),
  check (line_total_paise = line_subtotal_paise - discount_allocated_paise + tax_paise)
);
create index pos_order_items_order_idx on public.pos_order_items (order_id);

create table public.pos_payments (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  order_id uuid not null,
  method text not null check (method in ('cash', 'upi', 'card')),
  amount_paise bigint not null check (amount_paise >= 0),
  tendered_paise bigint check (tendered_paise is null or tendered_paise >= 0),
  change_paise bigint check (change_paise is null or change_paise >= 0),
  reference_note text check (reference_note is null or char_length(reference_note) <= 200), -- free text, NOT verification
  status text not null default 'recorded' check (status in ('recorded', 'voided', 'refunded')),
  recorded_by uuid not null references auth.users (id),
  created_at timestamptz not null default now(),
  foreign key (order_id, workspace_id) references public.pos_orders (id, workspace_id) on delete cascade,
  check (method = 'cash' or (tendered_paise is null and change_paise is null))
  -- No card numbers, CVVs, UPI PINs or OTPs are ever stored.
);
create index pos_payments_order_idx on public.pos_payments (order_id);

create table public.pos_invoice_sequences (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  series text not null default 'INV' check (char_length(series) between 1 and 16),
  period_key text not null default '', -- '' = never resets; e.g. '2026' or 'FY2026-27' if reset policy adopted
  next_value bigint not null default 1 check (next_value >= 1),
  primary key (workspace_id, series, period_key)
);

create table public.pos_invoices (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  order_id uuid not null unique,
  series text not null,
  period_key text not null default '',
  sequence_value bigint not null check (sequence_value >= 1),
  invoice_number text not null,
  issued_at timestamptz not null default now(),
  snapshot jsonb not null, -- business details + lines + totals exactly as issued; immutable
  status text not null default 'issued' check (status in ('issued', 'cancelled', 'credited')),
  unique (workspace_id, series, period_key, sequence_value),
  unique (workspace_id, invoice_number),
  foreign key (order_id, workspace_id) references public.pos_orders (id, workspace_id)
);

create table public.pos_expenses (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  category_label text not null check (char_length(btrim(category_label)) between 1 and 80),
  amount_paise bigint not null check (amount_paise > 0),
  expense_date date not null,
  payment_method text check (payment_method is null or payment_method in ('cash', 'upi', 'card', 'bank')),
  vendor text check (vendor is null or char_length(vendor) <= 160),
  notes text check (notes is null or char_length(notes) <= 1000),
  ledger_transaction_id uuid references public.transactions (id),
  idempotency_key text not null,
  created_by uuid not null references auth.users (id),
  created_at timestamptz not null default now(),
  unique (workspace_id, idempotency_key)
);
create index pos_expenses_workspace_date_idx on public.pos_expenses (workspace_id, expense_date desc);

-- ---------------------------------------------------------------- RLS
alter table public.business_profiles enable row level security;
alter table public.pos_categories enable row level security;
alter table public.pos_products enable row level security;
alter table public.pos_orders enable row level security;
alter table public.pos_order_items enable row level security;
alter table public.pos_payments enable row level security;
alter table public.pos_invoice_sequences enable row level security;
alter table public.pos_invoices enable row level security;
alter table public.pos_expenses enable row level security;

-- Catalogue/profile: members (incl. cashier) read; owner/admin/manager write.
create policy business_profiles_select_member on public.business_profiles for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy business_profiles_insert_owner on public.business_profiles for insert to authenticated
  with check (public.has_workspace_role(workspace_id, array['owner','admin']));
create policy business_profiles_update_owner on public.business_profiles for update to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin']))
  with check (public.has_workspace_role(workspace_id, array['owner','admin']));

create policy pos_categories_select_member on public.pos_categories for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy pos_categories_insert_manager on public.pos_categories for insert to authenticated
  with check (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy pos_categories_update_manager on public.pos_categories for update to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']))
  with check (public.has_workspace_role(workspace_id, array['owner','admin','manager']));

create policy pos_products_select_member on public.pos_products for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy pos_products_insert_manager on public.pos_products for insert to authenticated
  with check (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy pos_products_update_manager on public.pos_products for update to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']))
  with check (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
-- No DELETE: archive products with history.

-- Orders/items/payments/invoices: members read (cashier needs history/reprint);
-- NO direct writes at all — pos_checkout is the only path, so totals cannot be forged.
create policy pos_orders_select_member on public.pos_orders for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy pos_order_items_select_member on public.pos_order_items for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy pos_payments_select_member on public.pos_payments for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy pos_invoices_select_member on public.pos_invoices for select to authenticated
  using (public.is_workspace_member(workspace_id));
-- Sequences: no client policy at all (RPC-internal only).

-- Expenses: owner/admin/manager only — cashiers cannot see business expenses.
create policy pos_expenses_select_manager on public.pos_expenses for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
-- INSERT via post_pos_expense RPC only (keeps expense row + ledger entry in sync).

-- ---------------------------------------------------------------- checkout RPC
-- SECURITY DEFINER (writes tables with no client INSERT policies); role re-checked inside.
-- p_items: jsonb array of {"product_id": uuid, "quantity": int}. No prices accepted.
-- Returns jsonb {order_id, invoice_id, invoice_number, total_paise, change_paise}.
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

  v_hash := md5(p_items::text || '|' || p_discount_paise || '|' || p_payment_method
                || '|' || coalesce(p_tendered_paise::text, '') || '|' || p_settlement_account_id);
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
  where p.id in (select (item ->> 'product_id')::uuid from jsonb_array_elements(p_items) item)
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
    ((line_subtotal_paise - discount_allocated_paise) * tax_rate_basis_points + 5000) / 10000;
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
  v_business_date := ((now() at time zone 'Asia/Kolkata') - coalesce(v_cutoff, '00:00'::time))::date;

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

-- Business expense: expense row + 'business_expense' ledger entry, atomically.
create or replace function public.post_pos_expense(
  p_workspace_id uuid, p_category_label text, p_amount_paise bigint, p_expense_date date,
  p_payment_method text, p_account_id uuid, p_vendor text, p_notes text, p_idempotency_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_expense_id uuid; v_tx_id uuid; v_existing record;
begin
  if not public.has_workspace_role(p_workspace_id, array['owner','admin','manager']) then
    raise exception 'not authorized to record business expenses';
  end if;
  if p_amount_paise is null or p_amount_paise <= 0 then raise exception 'amount must be > 0'; end if;
  if not exists (select 1 from public.financial_accounts
                 where id = p_account_id and workspace_id = p_workspace_id and archived_at is null) then
    raise exception 'account not found, archived, or in another workspace';
  end if;
  select id into v_existing from public.pos_expenses
  where workspace_id = p_workspace_id and idempotency_key = p_idempotency_key;
  if found then return v_existing.id; end if;
  insert into public.transactions (workspace_id, type, occurred_on, description,
    idempotency_key, created_by)
  values (p_workspace_id, 'business_expense', p_expense_date, p_category_label,
    'pos-expense:' || p_idempotency_key, auth.uid()) returning id into v_tx_id;
  insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
  values (p_workspace_id, v_tx_id, p_account_id, -p_amount_paise);
  insert into public.pos_expenses (workspace_id, category_label, amount_paise, expense_date,
    payment_method, vendor, notes, ledger_transaction_id, idempotency_key, created_by)
  values (p_workspace_id, p_category_label, p_amount_paise, p_expense_date,
    p_payment_method, p_vendor, p_notes, v_tx_id, p_idempotency_key, auth.uid())
  returning id into v_expense_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'pos.expense_posted', 'pos_expense', v_expense_id,
          jsonb_build_object('amount_paise', p_amount_paise, 'category_label', p_category_label));
  return v_expense_id;
end $$;

revoke execute on function
  public.pos_checkout(uuid, jsonb, bigint, text, text, bigint, uuid, text, text, text),
  public.post_pos_expense(uuid, text, bigint, date, text, uuid, text, text, text)
  from public, anon;
grant execute on function
  public.pos_checkout(uuid, jsonb, bigint, text, text, bigint, uuid, text, text, text),
  public.post_pos_expense(uuid, text, bigint, date, text, uuid, text, text, text)
  to authenticated;
