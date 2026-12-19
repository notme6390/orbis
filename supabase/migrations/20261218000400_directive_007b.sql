-- ORBIS Directive 007B.1: suppliers, staff invitations, tax-inclusive pricing.
-- Fix-forward only. Apply AFTER 20261218000300_orb_008_013.sql.
-- GST compliance is NOT claimed; tax fields are owner-configured rates only.

-- ---------------------------------------------------------- pricing modes
alter table public.pos_products
  add column if not exists pricing_mode text
  check (pricing_mode is null or pricing_mode in ('tax_exclusive','tax_inclusive'));
alter table public.business_profiles
  add column if not exists default_pricing_mode text not null default 'tax_exclusive'
  check (default_pricing_mode in ('tax_exclusive','tax_inclusive'));
alter table public.pos_order_items
  add column if not exists pricing_mode text not null default 'tax_exclusive'
  check (pricing_mode in ('tax_exclusive','tax_inclusive')),
  add column if not exists taxable_paise bigint
  check (taxable_paise is null or taxable_paise >= 0);
update public.pos_order_items
set taxable_paise = line_subtotal_paise - discount_allocated_paise
where taxable_paise is null;
-- Inclusive lines: subtotal - discount already contains tax, so the old
-- identities no longer hold. Replace with mode-aware invariants.
alter table public.pos_orders drop constraint if exists pos_orders_check;
alter table public.pos_orders drop constraint if exists pos_orders_check1;
do $$
declare c record;
begin
  for c in select conname from pg_constraint
           where conrelid = 'public.pos_orders'::regclass and contype = 'c'
             and pg_get_constraintdef(oid) like '%taxable_paise%'
  loop execute format('alter table public.pos_orders drop constraint %I', c.conname); end loop;
  for c in select conname from pg_constraint
           where conrelid = 'public.pos_order_items'::regclass and contype = 'c'
             and pg_get_constraintdef(oid) like '%line_total_paise%'
  loop execute format('alter table public.pos_order_items drop constraint %I', c.conname); end loop;
end $$;
alter table public.pos_orders
  add constraint pos_orders_total_identity check (total_paise = taxable_paise + tax_paise),
  add constraint pos_orders_taxable_bounds
    check (taxable_paise <= subtotal_paise - discount_paise + tax_paise);
alter table public.pos_order_items
  add constraint pos_order_items_total_identity
    check (taxable_paise is null or line_total_paise = taxable_paise + tax_paise),
  add constraint pos_order_items_mode_identity check (
    (pricing_mode = 'tax_exclusive'
      and line_total_paise = line_subtotal_paise - discount_allocated_paise + tax_paise)
    or (pricing_mode = 'tax_inclusive'
      and line_total_paise = line_subtotal_paise - discount_allocated_paise));


-- Refund headers/items: inclusive totals are subtotal - discount (tax inside),
-- exclusive totals add tax. Drop the exclusive-only identity, keep bounds.
do $$
declare c record; t text;
begin
  foreach t in array array['pos_refunds','pos_refund_items'] loop
    for c in select conname from pg_constraint
             where conrelid = ('public.' || t)::regclass and contype = 'c'
               and pg_get_constraintdef(oid) like '%total_paise%'
               and pg_get_constraintdef(oid) like '%subtotal_paise%'
    loop execute format('alter table public.%I drop constraint %I', t, c.conname); end loop;
  end loop;
end $$;
alter table public.pos_refunds
  add constraint pos_refunds_total_bounds
  check (total_paise between 0 and subtotal_paise - discount_paise + tax_paise);
alter table public.pos_refund_items
  add constraint pos_refund_items_total_bounds
  check (total_paise between 0 and subtotal_paise - discount_paise + tax_paise);

-- ---------------------------------------------------------- suppliers
create table public.pos_suppliers (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 160),
  contact_person text check (contact_person is null or char_length(contact_person) <= 160),
  phone text check (phone is null or char_length(phone) <= 32),
  email text check (email is null or char_length(email) <= 160),
  address text check (address is null or char_length(address) <= 500),
  category text check (category is null or char_length(category) <= 80),
  notes text check (notes is null or char_length(notes) <= 1000),
  archived_at timestamptz,
  created_by uuid not null references auth.users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id)
);
create unique index pos_suppliers_active_name_uidx
  on public.pos_suppliers (workspace_id, lower(btrim(name))) where archived_at is null;
create index pos_suppliers_workspace_idx on public.pos_suppliers (workspace_id);
alter table public.pos_suppliers enable row level security;
-- Cashiers: no access at all (confidential supplier/cost information).
create policy pos_suppliers_select on public.pos_suppliers for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
create policy pos_suppliers_insert on public.pos_suppliers for insert to authenticated
  with check (public.has_workspace_role(workspace_id, array['owner','admin','manager'])
              and created_by = auth.uid());
create policy pos_suppliers_update on public.pos_suppliers for update to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin','manager']))
  with check (public.has_workspace_role(workspace_id, array['owner','admin','manager']));
grant select, insert, update on public.pos_suppliers to authenticated;
drop trigger if exists pos_suppliers_audit_direct on public.pos_suppliers;
create trigger pos_suppliers_audit_direct
  after insert or update or delete on public.pos_suppliers
  for each row execute function public.audit_direct_change();
drop trigger if exists pos_suppliers_reject_archived on public.pos_suppliers;
create trigger pos_suppliers_reject_archived
  before insert or update or delete on public.pos_suppliers
  for each row execute function public.reject_archived_workspace_write();

alter table public.pos_expenses
  add column if not exists supplier_id uuid;
do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'pos_expenses_supplier_fk'
                   and conrelid = 'public.pos_expenses'::regclass) then
    alter table public.pos_expenses
      add constraint pos_expenses_supplier_fk
      foreign key (supplier_id, workspace_id)
      references public.pos_suppliers (id, workspace_id);
  end if;
end $$;

create or replace function public.link_expense_supplier(
  p_expense_id uuid, p_supplier_id uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_exp record;
begin
  select * into v_exp from public.pos_expenses where id = p_expense_id for update;
  if not found then raise exception 'expense not found'; end if;
  if not public.has_workspace_role(v_exp.workspace_id, array['owner','admin','manager']) then
    raise exception 'not authorized to link suppliers in this workspace';
  end if;
  if p_supplier_id is not null and not exists (
    select 1 from public.pos_suppliers
    where id = p_supplier_id and workspace_id = v_exp.workspace_id) then
    raise exception 'supplier not found in this workspace';
  end if;
  update public.pos_expenses set supplier_id = p_supplier_id where id = p_expense_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_exp.workspace_id, auth.uid(), 'pos.expense_supplier_linked', 'pos_expense',
          p_expense_id, jsonb_build_object('supplier_id', p_supplier_id));
  return p_expense_id;
end $$;

-- ---------------------------------------------------------- staff invitations
create table public.staff_invitations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  email text not null check (email = lower(btrim(email)) and char_length(email) between 3 and 160),
  role text not null check (role in ('admin','manager','cashier')), -- owner never grantable
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  invited_by uuid not null references auth.users (id),
  expires_at timestamptz not null,
  status text not null default 'pending'
    check (status in ('pending','accepted','cancelled','expired')),
  accepted_by uuid references auth.users (id),
  accepted_at timestamptz,
  created_at timestamptz not null default now(),
  unique (id, workspace_id)
);
create unique index staff_invitations_pending_email_uidx
  on public.staff_invitations (workspace_id, email) where status = 'pending';
create index staff_invitations_workspace_idx on public.staff_invitations (workspace_id, status);
alter table public.staff_invitations enable row level security;
-- Token hashes are never readable by clients: no select policy for invitees;
-- owner/admin may list pending invitations (hash column still exposed to
-- them only — hashes are not usable as tokens).
create policy staff_invitations_select on public.staff_invitations for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner','admin']));
grant select on public.staff_invitations to authenticated;

create or replace function public.can_invite_role(p_inviter text, p_target text)
returns boolean language sql immutable set search_path = '' as $$
  select case
    when p_target = 'owner' then false
    when p_inviter = 'owner' then p_target in ('admin','manager','cashier')
    when p_inviter = 'admin' then p_target in ('manager','cashier')
    else false end
$$;

create or replace function public.create_staff_invitation(
  p_workspace_id uuid, p_email text, p_role text, p_token_hash text,
  p_expires_in_days int default 7)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_email text := lower(btrim(coalesce(p_email, '')));
begin
  if not public.can_invite_role(public.workspace_role(p_workspace_id), p_role) then
    raise exception 'not authorized to invite a % in this workspace', p_role;
  end if;
  if exists (select 1 from public.workspaces
             where id = p_workspace_id and (archived_at is not null or type <> 'business')) then
    raise exception 'staff invitations require an active business workspace';
  end if;
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'invitation email is invalid'; end if;
  if coalesce(p_token_hash, '') !~ '^[0-9a-f]{64}$' then
    raise exception 'token hash required (raw tokens are never stored)';
  end if;
  if coalesce(p_expires_in_days, 7) not between 1 and 30 then
    raise exception 'expiry must be 1-30 days';
  end if;
  if exists (select 1 from public.workspace_memberships m
             join auth.users u on u.id = m.user_id
             where m.workspace_id = p_workspace_id and lower(u.email) = v_email) then
    raise exception 'this person is already a staff member';
  end if;
  insert into public.staff_invitations
    (workspace_id, email, role, token_hash, invited_by, expires_at)
  values (p_workspace_id, v_email, p_role, p_token_hash, auth.uid(),
          now() + make_interval(days => coalesce(p_expires_in_days, 7)))
  returning id into v_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'staff.invited', 'staff_invitation', v_id,
          jsonb_build_object('email', v_email, 'role', p_role));
  return v_id;
exception when unique_violation then
  raise exception 'a pending invitation already exists for this email';
end $$;

create or replace function public.accept_staff_invitation(p_token_hash text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_inv record; v_email text;
begin
  if auth.uid() is null then raise exception 'sign in to accept an invitation'; end if;
  select lower(email) into v_email from auth.users where id = auth.uid();
  select * into v_inv from public.staff_invitations
  where token_hash = p_token_hash for update;
  if not found or v_inv.status <> 'pending' then
    raise exception 'invitation is invalid or already used';
  end if;
  if v_inv.expires_at <= now() then
    update public.staff_invitations set status = 'expired' where id = v_inv.id;
    raise exception 'invitation has expired';
  end if;
  if v_inv.email is distinct from v_email then
    raise exception 'invitation was issued to a different email';
  end if;
  if exists (select 1 from public.workspaces
             where id = v_inv.workspace_id and archived_at is not null) then
    raise exception 'workspace is archived and read-only';
  end if;
  -- Re-validate inviter authority at acceptance time.
  if not exists (select 1 from public.workspace_memberships
                 where workspace_id = v_inv.workspace_id and user_id = v_inv.invited_by
                   and public.can_invite_role(role, v_inv.role)) then
    raise exception 'inviter no longer has authority to grant this role';
  end if;
  insert into public.workspace_memberships (workspace_id, user_id, role)
  values (v_inv.workspace_id, auth.uid(), v_inv.role)
  on conflict (workspace_id, user_id) do nothing;
  if not exists (select 1 from public.workspace_memberships
                 where workspace_id = v_inv.workspace_id and user_id = auth.uid()
                   and role = v_inv.role) then
    raise exception 'already a member with a different role';
  end if;
  update public.staff_invitations
  set status = 'accepted', accepted_by = auth.uid(), accepted_at = now()
  where id = v_inv.id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_inv.workspace_id, auth.uid(), 'staff.invitation_accepted',
          'staff_invitation', v_inv.id,
          jsonb_build_object('email', v_inv.email, 'role', v_inv.role));
  return v_inv.workspace_id;
end $$;

create or replace function public.cancel_staff_invitation(p_invitation_id uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_inv record;
begin
  select * into v_inv from public.staff_invitations where id = p_invitation_id for update;
  if not found or v_inv.status <> 'pending' then
    raise exception 'pending invitation not found';
  end if;
  if not public.has_workspace_role(v_inv.workspace_id, array['owner','admin']) then
    raise exception 'only owner/admin can cancel invitations';
  end if;
  update public.staff_invitations set status = 'cancelled' where id = p_invitation_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_inv.workspace_id, auth.uid(), 'staff.invitation_cancelled',
          'staff_invitation', v_inv.id, jsonb_build_object('email', v_inv.email));
  return p_invitation_id;
end $$;

create or replace function public.change_staff_role(
  p_workspace_id uuid, p_user_id uuid, p_new_role text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_current text;
begin
  if p_new_role = 'owner' then
    raise exception 'owner cannot be assigned through staff management';
  end if;
  if not public.can_invite_role(public.workspace_role(p_workspace_id), p_new_role) then
    raise exception 'not authorized to assign % in this workspace', p_new_role;
  end if;
  select role into v_current from public.workspace_memberships
  where workspace_id = p_workspace_id and user_id = p_user_id for update;
  if not found then raise exception 'staff member not found'; end if;
  if v_current = 'owner' then raise exception 'owner role cannot be changed here'; end if;
  update public.workspace_memberships set role = p_new_role
  where workspace_id = p_workspace_id and user_id = p_user_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, before, after)
  values (p_workspace_id, auth.uid(), 'staff.role_changed', 'workspace_membership', p_user_id,
          jsonb_build_object('role', v_current), jsonb_build_object('role', p_new_role));
end $$;

create or replace function public.revoke_staff_member(
  p_workspace_id uuid, p_user_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_actor text := public.workspace_role(p_workspace_id); v_target text;
begin
  if v_actor not in ('owner','admin') then
    raise exception 'only owner/admin can revoke staff';
  end if;
  select role into v_target from public.workspace_memberships
  where workspace_id = p_workspace_id and user_id = p_user_id for update;
  if not found then raise exception 'staff member not found'; end if;
  if v_target = 'owner' and (select count(*) from public.workspace_memberships
      where workspace_id = p_workspace_id and role = 'owner') <= 1 then
    raise exception 'cannot remove the last owner';
  end if;
  if v_actor = 'admin' and v_target in ('owner','admin') then
    raise exception 'admins cannot revoke owners or admins';
  end if;
  delete from public.workspace_memberships
  where workspace_id = p_workspace_id and user_id = p_user_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, before)
  values (p_workspace_id, auth.uid(), 'staff.revoked', 'workspace_membership', p_user_id,
          jsonb_build_object('role', v_target));
end $$;

revoke execute on function
  public.link_expense_supplier(uuid, uuid),
  public.can_invite_role(text, text),
  public.create_staff_invitation(uuid, text, text, text, int),
  public.accept_staff_invitation(text),
  public.cancel_staff_invitation(uuid),
  public.change_staff_role(uuid, uuid, text),
  public.revoke_staff_member(uuid, uuid)
  from public, anon;
grant execute on function
  public.link_expense_supplier(uuid, uuid),
  public.can_invite_role(text, text),
  public.create_staff_invitation(uuid, text, text, text, int),
  public.accept_staff_invitation(text),
  public.cancel_staff_invitation(uuid),
  public.change_staff_role(uuid, uuid, text),
  public.revoke_staff_member(uuid, uuid)
  to authenticated;

-- ---------------------------------------------------------- tax-inclusive checkout/refund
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
         coalesce(p.pricing_mode, (select coalesce(bp.default_pricing_mode, 'tax_exclusive')
           from public.business_profiles bp where bp.workspace_id = p_workspace_id),
           'tax_exclusive') as pricing_mode,
         sum((item ->> 'quantity')::int) as quantity,
         p.price_paise * sum((item ->> 'quantity')::int) as line_subtotal_paise,
         0::bigint as discount_allocated_paise, 0::bigint as tax_paise,
         0::bigint as taxable_paise, 0::bigint as line_total_paise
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

revoke execute on function
  public.pos_checkout(uuid, jsonb, bigint, text, text, bigint, uuid, text, text, text)
  from public, anon;
grant execute on function
  public.pos_checkout(uuid, jsonb, bigint, text, text, bigint, uuid, text, text, text)
  to authenticated;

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

revoke execute on function
  public.pos_refund_partial(uuid, jsonb, text, uuid, text, text, text, text)
  from public, anon;
grant execute on function
  public.pos_refund_partial(uuid, jsonb, text, uuid, text, text, text, text)
  to authenticated;
