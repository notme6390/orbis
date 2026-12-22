-- ORBIS Directive 014C (ORB-085/ORB-095) authorization hardening. Migration 17.
-- Fix-forward only. Apply AFTER 20261219000500_directive_008_reporting.sql.
-- Migrations 1-16 are never edited. No table/column is dropped and no existing
-- RPC signature changes, so an older client keeps loading: restricted SELECTs
-- simply return fewer (or zero) rows. Known old-client degradation until the
-- client uses the new RPCs: a cashier's settlement-account picker and customer
-- list are empty (direct financial_accounts / pos_customers reads are closed),
-- and an admin's management P&L call is denied (owner-only below).
--
-- Role model implemented here (server-side RLS + SECURITY DEFINER RPCs):
--   cashier       own-created orders/items/payments/invoices for the CURRENT
--                 business day only (workspace timezone + business-profile
--                 cutoff, computed on the server); catalogue read; bounded
--                 masked customer lookup; settlement-account picker RPC;
--                 low-stock STATUS (no quantities/costs); "My sales today".
--                 No ledger headers/entries, accounts, balances, audit,
--                 refunds, expenses, suppliers, inventory or reports.
--   manager/admin operational store access incl. orders, refunds, expenses,
--                 suppliers/inventory, profitability and supplier ageing, and
--                 operational ledger types only. No full P&L, no business
--                 balances (opening/transfer/debt/owner ledger rows and the
--                 account_balances view are closed), no owner movements, no
--                 personal-workspace data, audit limited to admin staff rows.
--   owner         full access in own workspaces (unchanged).
--   member/viewer personal-workspace access as before (owner-transfer rows
--                 remain owner-only, as in migration 5).
-- CSV/export scope is derived from whatever rows/RPCs above return; there is
-- no separate export function in the database to scope.
-- Held orders: no held-order table/status exists in migrations 1-16
-- (pos_orders.status is completed/cancelled/partially_refunded/refunded;
-- held carts are client-local state), so there is no held-order surface to
-- scope here. If held orders are persisted later they need a
-- creator-or-manager rule before launch.
-- Directive 014C.1 corrective closure (ORB-103..110), same migration 17
-- (never applied anywhere; revised locally before first application, the
-- previous 014C text remains in git history at f3004c1):
--   ORB-103 cashier catalogue is pos_catalogue() only (name/category/
--           selling price/tax/availability/stock STATUS/ids); direct
--           pos_products SELECT is manager+ so stock_quantity, costing
--           mode and inventory linkage never reach a cashier.
--   ORB-104 pos_current_business_date() is the client business-date
--           source; pos_checkout uses the same helper.
--   ORB-105 pos_checkout replay respects current membership/role/history
--           scope (contract documented at the function).
--   ORB-106 cashier order reads go through pos_orders_for_caller() with
--           sanitized customer snapshots; direct pos_orders SELECT is
--           manager+; cashier-created customers are minimised by trigger
--           even on the old-client direct-insert path.
--   ORB-107 old client + this DB: cashier settlement names remain
--           readable (scoped financial_accounts policy: active asset
--           rows only, that table has no balance column), so a cached-
--           catalogue old tab can still check out; catalogue/customer/
--           order direct reads return zero rows for cashiers, so the
--           coordinated client deploy / minimum version in the 014C.1
--           report is required. Manager+ old-client reads are preserved.
--   ORB-110 workspace timezone / business-day cutoff changes are
--           owner-only (trigger + audit); admin profile edits preserved.

-- ------------------------------------------------------------ helpers
-- Current business date exactly as pos_checkout computes it (migration 14):
-- workspace timezone (default/fallback Asia/Kolkata) minus the business
-- profile cutoff. Returns NULL for non-members so RLS policies deny by
-- comparison instead of raising. Server clock is authoritative; the client
-- cannot supply a date.
create or replace function public.pos_current_business_date(p_workspace_id uuid)
returns date language plpgsql stable security definer set search_path = '' as $$
declare v_tz text; v_cutoff time;
begin
  if auth.uid() is null
     or not public.is_workspace_member(p_workspace_id) then
    return null;
  end if;
  select w.timezone into v_tz from public.workspaces w where w.id = p_workspace_id;
  if v_tz is null or not exists (
       select 1 from pg_catalog.pg_timezone_names z where z.name = v_tz) then
    v_tz := 'Asia/Kolkata';
  end if;
  select bp.business_day_cutoff into v_cutoff
    from public.business_profiles bp where bp.workspace_id = p_workspace_id;
  return ((now() at time zone v_tz) - coalesce(v_cutoff, '00:00'::time))::date;
end $$;

-- Single source of truth for order visibility, reused by the four order
-- policies and by pos_attach_customer. Manager/admin/owner: any order in the
-- workspace. Cashier: only orders they created on the current business day.
create or replace function public.can_read_pos_order(
  p_workspace_id uuid, p_created_by uuid, p_business_date date)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare v_role text;
begin
  v_role := public.workspace_role(p_workspace_id);
  if v_role in ('owner', 'admin', 'manager') then
    return true;
  end if;
  if v_role = 'cashier' then
    return p_created_by = auth.uid()
       and p_business_date = public.pos_current_business_date(p_workspace_id);
  end if;
  return false;
end $$;

-- Child-row visibility by order id. SECURITY DEFINER lookup is required:
-- direct pos_orders SELECT is manager+ (ORB-106), so an EXISTS subquery
-- in a child policy would be filtered by that policy and hide a cashier's
-- own items/payments/invoices. This helper returns only a boolean.
create or replace function public.can_read_pos_order_by_id(
  p_order_id uuid, p_workspace_id uuid)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare v_created_by uuid; v_business_date date;
begin
  select o.created_by, o.business_date into v_created_by, v_business_date
    from public.pos_orders o
   where o.id = p_order_id and o.workspace_id = p_workspace_id;
  if not found then return false; end if;
  return public.can_read_pos_order(p_workspace_id, v_created_by, v_business_date);
end $$;

-- Ledger header/entry visibility. Owner: everything. Personal member/viewer:
-- everything except owner-transfer rows (migration 5 rule). Business
-- manager/admin: operational types only, so opening balances, internal
-- transfers, debt payments and owner movements cannot be summed into a
-- business balance; a reversal is visible only when its original is
-- operational. Cashier and non-members: nothing.
create or replace function public.can_read_ledger_transaction(
  p_workspace_id uuid, p_type text, p_reversal_of_id uuid)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare v_role text; v_original_type text;
  v_operational constant text[] := array[
    'sale', 'sale_refund', 'business_expense', 'supplier_payment',
    'income', 'expense', 'refund'];
begin
  v_role := public.workspace_role(p_workspace_id);
  if v_role is null then return false; end if;
  if v_role = 'owner' then return true; end if;
  if p_type like 'owner\_%' then return false; end if;
  if v_role in ('member', 'viewer') then return true; end if;
  if v_role in ('admin', 'manager') then
    if p_type = any (v_operational) then return true; end if;
    if p_type = 'reversal' and p_reversal_of_id is not null then
      select t.type into v_original_type from public.transactions t
       where t.id = p_reversal_of_id and t.workspace_id = p_workspace_id;
      return v_original_type = any (v_operational);
    end if;
  end if;
  return false;
end $$;

-- Masked phone for customer lookup/snapshots: last two digits only.
create or replace function public.mask_customer_phone(p_phone text)
returns text language sql immutable security definer set search_path = '' as $$
  select case
    when p_phone is null or regexp_replace(p_phone, '[^0-9]', '', 'g') = '' then ''
    when char_length(regexp_replace(p_phone, '[^0-9]', '', 'g')) <= 2 then '••••'
    else '••••••' || right(regexp_replace(p_phone, '[^0-9]', '', 'g'), 2)
  end
$$;

revoke execute on function
  public.pos_current_business_date(uuid),
  public.can_read_pos_order(uuid, uuid, date),
  public.can_read_pos_order_by_id(uuid, uuid),
  public.can_read_ledger_transaction(uuid, text, uuid),
  public.mask_customer_phone(text)
  from public, anon;
-- Policy helpers must be executable by the querying (authenticated) role.
grant execute on function
  public.pos_current_business_date(uuid),
  public.can_read_pos_order(uuid, uuid, date),
  public.can_read_pos_order_by_id(uuid, uuid),
  public.can_read_ledger_transaction(uuid, text, uuid)
  to authenticated;
revoke execute on function public.mask_customer_phone(text) from authenticated;

create index if not exists pos_orders_workspace_creator_date_idx
  on public.pos_orders (workspace_id, created_by, business_date desc);

-- ------------------------------------------------------------ orders
-- Cashier: own-created + current business day. Items/payments/invoices
-- inherit visibility from their parent order (EXISTS join), so no child row
-- can outlive its order's scope.
-- Direct order rows are manager+ (ORB-106): a stored customer_snapshot
-- can be full (manager attach), and RLS cannot mask a JSON column, so
-- cashiers read orders only through pos_orders_for_caller() below, which
-- returns own-current-day rows with sanitized snapshots. Items/payments/
-- invoices keep the can_read_pos_order scope (no customer data in them;
-- invoice snapshots carry business + lines + totals only).
drop policy if exists pos_orders_select_member on public.pos_orders;
drop policy if exists pos_orders_select_scoped on public.pos_orders;
drop policy if exists pos_orders_select_manager on public.pos_orders;
create policy pos_orders_select_manager on public.pos_orders
  for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'admin', 'manager']));

drop policy if exists pos_order_items_select_member on public.pos_order_items;
drop policy if exists pos_order_items_select_scoped on public.pos_order_items;
create policy pos_order_items_select_scoped on public.pos_order_items
  for select to authenticated
  using (public.can_read_pos_order_by_id(order_id, workspace_id));

drop policy if exists pos_payments_select_member on public.pos_payments;
drop policy if exists pos_payments_select_scoped on public.pos_payments;
create policy pos_payments_select_scoped on public.pos_payments
  for select to authenticated
  using (public.can_read_pos_order_by_id(order_id, workspace_id));

drop policy if exists pos_invoices_select_member on public.pos_invoices;
drop policy if exists pos_invoices_select_scoped on public.pos_invoices;
create policy pos_invoices_select_scoped on public.pos_invoices
  for select to authenticated
  using (public.can_read_pos_order_by_id(order_id, workspace_id));

-- ------------------------------------------------------------ ledger/accounts
drop policy if exists transactions_select_member on public.transactions;
drop policy if exists transactions_select_scoped on public.transactions;
create policy transactions_select_scoped on public.transactions
  for select to authenticated
  using (public.can_read_ledger_transaction(workspace_id, type, reversal_of_id));

drop policy if exists entries_select_member on public.entries;
drop policy if exists entries_select_scoped on public.entries;
create policy entries_select_scoped on public.entries
  for select to authenticated
  using (exists (select 1 from public.transactions t
                  where t.id = entries.transaction_id
                    and t.workspace_id = entries.workspace_id
                    and public.can_read_ledger_transaction(
                          t.workspace_id, t.type, t.reversal_of_id)));

-- Account metadata: operational roles and personal members keep the full
-- list. Cashiers may read ACTIVE ASSET rows only (ORB-107): that is
-- exactly the settlement-picker identity set pos_settlement_accounts()
-- returns, and financial_accounts has no balance column (balances are
-- derived from entries, which cashiers cannot read), so this scoped row
-- policy leaks nothing beyond account names/types while keeping a
-- v1.0.0 client's settlement picker (and therefore checkout with a
-- cached catalogue) working. Liability/archived accounts stay hidden.
drop policy if exists accounts_select_member on public.financial_accounts;
drop policy if exists accounts_select_privileged on public.financial_accounts;
drop policy if exists accounts_select_scoped on public.financial_accounts;
create policy accounts_select_scoped on public.financial_accounts
  for select to authenticated
  using (public.has_workspace_role(workspace_id,
           array['owner', 'admin', 'manager', 'member', 'viewer'])
         or (public.has_workspace_role(workspace_id, array['cashier'])
             and kind = 'asset' and archived_at is null));

drop policy if exists categories_select_member on public.categories;
drop policy if exists categories_select_privileged on public.categories;
create policy categories_select_privileged on public.categories
  for select to authenticated
  using (public.has_workspace_role(workspace_id,
           array['owner', 'admin', 'manager', 'member', 'viewer']));

-- Balances: business balances are owner-only; personal balances keep the
-- member/viewer sharing model. Same columns as migration 1 (old clients
-- selecting from the view keep working, with fewer rows). security_invoker
-- is retained so entry RLS also applies underneath.
create or replace view public.account_balances with (security_invoker = true) as
select a.id as account_id, a.workspace_id, a.name, a.account_type, a.kind, a.currency,
       coalesce(sum(e.amount_paise), 0)::bigint as balance_paise
from public.financial_accounts a
join public.workspaces w on w.id = a.workspace_id
left join public.entries e on e.account_id = a.id
where public.has_workspace_role(a.workspace_id, array['owner'])
   or (w.type = 'personal'
       and public.has_workspace_role(a.workspace_id, array['member', 'viewer']))
group by a.id, w.type;

-- Audit trail carries amounts in before/after JSON: owner full; admin sees
-- staff/membership administration only; manager/cashier/member/viewer none.
drop policy if exists audit_select_privileged on public.audit_records;
drop policy if exists audit_select_owner on public.audit_records;
create policy audit_select_owner on public.audit_records
  for select to authenticated
  using (workspace_id is not null
         and (public.has_workspace_role(workspace_id, array['owner'])
              or (public.has_workspace_role(workspace_id, array['admin'])
                  and (action like 'staff.%' or action like 'membership.%'))));

-- Staff list: cashiers see only their own membership row (enough for the
-- client to resolve its workspace/role); operational/personal roles keep
-- the member list.
drop policy if exists memberships_select_member on public.workspace_memberships;
drop policy if exists memberships_select_scoped on public.workspace_memberships;
create policy memberships_select_scoped on public.workspace_memberships
  for select to authenticated
  using (user_id = auth.uid()
         or public.has_workspace_role(workspace_id,
              array['owner', 'admin', 'manager', 'member', 'viewer']));

-- ------------------------------------------------------------ personal tables
-- Budgets/goals/recurring/debts are personal-finance surfaces. Restrict to
-- personal roles so a business manager/admin/cashier can never read or write
-- them even if a row somehow exists in a business workspace, and business
-- roles grant no personal access.
drop policy if exists budgets_select_member on public.budgets;
drop policy if exists budgets_select_personal on public.budgets;
create policy budgets_select_personal on public.budgets
  for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'member', 'viewer']));
drop policy if exists budgets_insert_writer on public.budgets;
drop policy if exists budgets_insert_personal on public.budgets;
create policy budgets_insert_personal on public.budgets
  for insert to authenticated
  with check (public.has_workspace_role(workspace_id, array['owner', 'member']));
drop policy if exists budgets_update_writer on public.budgets;
drop policy if exists budgets_update_personal on public.budgets;
create policy budgets_update_personal on public.budgets
  for update to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'member']))
  with check (public.has_workspace_role(workspace_id, array['owner', 'member']));
drop policy if exists budgets_delete_writer on public.budgets;
drop policy if exists budgets_delete_personal on public.budgets;
create policy budgets_delete_personal on public.budgets
  for delete to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'member']));

drop policy if exists goals_select_member on public.goals;
drop policy if exists goals_select_personal on public.goals;
create policy goals_select_personal on public.goals
  for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'member', 'viewer']));
drop policy if exists goals_insert_writer on public.goals;
drop policy if exists goals_insert_personal on public.goals;
create policy goals_insert_personal on public.goals
  for insert to authenticated
  with check (public.has_workspace_role(workspace_id, array['owner', 'member']));
drop policy if exists goals_update_writer on public.goals;
drop policy if exists goals_update_personal on public.goals;
create policy goals_update_personal on public.goals
  for update to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'member']))
  with check (public.has_workspace_role(workspace_id, array['owner', 'member']));

drop policy if exists goal_contributions_select_member on public.goal_contributions;
drop policy if exists goal_contributions_select_personal on public.goal_contributions;
create policy goal_contributions_select_personal on public.goal_contributions
  for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'member', 'viewer']));
drop policy if exists goal_contributions_insert_writer on public.goal_contributions;
drop policy if exists goal_contributions_insert_personal on public.goal_contributions;
create policy goal_contributions_insert_personal on public.goal_contributions
  for insert to authenticated
  with check (public.has_workspace_role(workspace_id, array['owner', 'member'])
              and created_by = auth.uid());

drop policy if exists recurring_select_member on public.recurring_items;
drop policy if exists recurring_select_personal on public.recurring_items;
create policy recurring_select_personal on public.recurring_items
  for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'member', 'viewer']));
drop policy if exists recurring_insert_writer on public.recurring_items;
drop policy if exists recurring_insert_personal on public.recurring_items;
create policy recurring_insert_personal on public.recurring_items
  for insert to authenticated
  with check (public.has_workspace_role(workspace_id, array['owner', 'member']));
drop policy if exists recurring_update_writer on public.recurring_items;
drop policy if exists recurring_update_personal on public.recurring_items;
create policy recurring_update_personal on public.recurring_items
  for update to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'member']))
  with check (public.has_workspace_role(workspace_id, array['owner', 'member']));
drop policy if exists recurring_delete_writer on public.recurring_items;
drop policy if exists recurring_delete_personal on public.recurring_items;
create policy recurring_delete_personal on public.recurring_items
  for delete to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'member']));

drop policy if exists debts_select_member on public.debts;
drop policy if exists debts_select_personal on public.debts;
create policy debts_select_personal on public.debts
  for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'member', 'viewer']));
-- Debt writes remain RPC-only (migration 5 dropped the direct policies).

-- ------------------------------------------------------------ customers
-- Direct table read is manager+ (bulk/export surface closed for cashiers).
-- Cashier create is preserved two ways: the existing INSERT policy (old
-- client, no RETURNING) and pos_create_customer() (new client). Attach is
-- preserved via pos_attach_customer(), tightened below.
drop policy if exists pos_customers_select_member on public.pos_customers;
drop policy if exists pos_customers_select_manager on public.pos_customers;
create policy pos_customers_select_manager on public.pos_customers
  for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'admin', 'manager']));
-- pos_customers_insert_member / pos_customers_update_manager unchanged.

-- Bounded, masked lookup for checkout attachment. Minimum 3-character query,
-- at most 10 rows, id + name + masked phone only (no email/notes, no bulk
-- listing: an empty/short query is rejected rather than returning everyone).
create or replace function public.pos_customer_lookup(
  p_workspace_id uuid, p_query text, p_limit int default 10)
returns table (customer_id uuid, customer_name text, masked_phone text)
language plpgsql stable security definer set search_path = '' as $$
declare v_role text; v_q text; v_digits text; v_like text; v_prefix text; v_limit int;
begin
  v_role := public.workspace_role(p_workspace_id);
  if v_role is null or v_role not in ('owner', 'admin', 'manager', 'cashier')
     or not exists (select 1 from public.workspaces w
                     where w.id = p_workspace_id and w.type = 'business') then
    raise exception 'not authorized to look up customers in this workspace';
  end if;
  v_q := btrim(coalesce(p_query, ''));
  if char_length(v_q) < 3 then
    raise exception 'customer search needs at least 3 characters';
  end if;
  v_digits := regexp_replace(v_q, '[^0-9]', '', 'g');
  v_prefix := replace(replace(replace(lower(v_q), '\', '\\'), '%', '\%'), '_', '\_') || '%';
  v_like := '%' || v_prefix;
  v_limit := least(greatest(coalesce(p_limit, 10), 1), 10);
  return query
    select c.id, c.name, public.mask_customer_phone(c.phone)
      from public.pos_customers c
     where c.workspace_id = p_workspace_id
       and c.archived_at is null and c.anonymized_at is null
       and (lower(c.name) like v_like escape '\'
            or (char_length(v_digits) >= 4
                and regexp_replace(c.phone, '[^0-9]', '', 'g') like '%' || v_digits || '%'))
     order by (lower(c.name) like v_prefix escape '\') desc, c.name
     limit v_limit;
end $$;

-- Create-and-return-id for the new client (cashier cannot SELECT the row
-- back). Cashier-created records are minimised to name + phone; email/notes
-- are accepted only from owner/admin/manager.
create or replace function public.pos_create_customer(
  p_workspace_id uuid, p_name text, p_phone text default '',
  p_email text default '', p_notes text default '')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_role text; v_id uuid; v_name text; v_phone text;
begin
  v_role := public.workspace_role(p_workspace_id);
  if v_role is null or v_role not in ('owner', 'admin', 'manager', 'cashier')
     or not exists (select 1 from public.workspaces w
                     where w.id = p_workspace_id and w.type = 'business'
                       and w.archived_at is null) then
    raise exception 'not authorized to create customers in this workspace';
  end if;
  v_name := btrim(coalesce(p_name, ''));
  v_phone := btrim(coalesce(p_phone, ''));
  if char_length(v_name) < 1 or char_length(v_name) > 120
     or char_length(v_phone) > 32
     or char_length(coalesce(p_email, '')) > 160
     or char_length(coalesce(p_notes, '')) > 500 then
    raise exception 'invalid customer details';
  end if;
  begin
    insert into public.pos_customers (workspace_id, name, phone, email, notes)
    values (p_workspace_id, v_name, v_phone,
            case when v_role = 'cashier' then '' else btrim(coalesce(p_email, '')) end,
            case when v_role = 'cashier' then '' else btrim(coalesce(p_notes, '')) end)
    returning id into v_id;
  exception when unique_violation then
    raise exception 'a customer with this phone or email already exists; search and attach instead';
  end;
  return jsonb_build_object('customer_id', v_id, 'customer_name', v_name,
                            'masked_phone', public.mask_customer_phone(v_phone));
end $$;

-- Attach: manager/admin/owner any order; cashier only an order they can read
-- (own + current business day). A cashier-initiated snapshot is masked so
-- attach-then-read cannot be used to unmask a looked-up customer.
create or replace function public.pos_attach_customer(
  p_order_id uuid, p_customer_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_order record; v_customer record; v_role text;
begin
  select * into v_order from public.pos_orders where id = p_order_id for update;
  if not found then raise exception 'order not found'; end if;
  v_role := public.workspace_role(v_order.workspace_id);
  if v_role is null or v_role not in ('owner', 'admin', 'manager', 'cashier') then
    raise exception 'not a member of this workspace';
  end if;
  if v_role = 'cashier' and not public.can_read_pos_order(
       v_order.workspace_id, v_order.created_by, v_order.business_date) then
    raise exception 'cashiers can attach customers only to their own current-business-day orders';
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
      customer_snapshot = case when v_role = 'cashier'
        then jsonb_build_object('name', v_customer.name,
               'phone', public.mask_customer_phone(v_customer.phone), 'email', '')
        else jsonb_build_object('name', v_customer.name,
               'phone', v_customer.phone, 'email', v_customer.email) end
  where id = p_order_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_order.workspace_id, auth.uid(), 'pos.customer_attached', 'pos_order', p_order_id,
          jsonb_build_object('customer_id', p_customer_id));
  return jsonb_build_object('order_id', p_order_id, 'customer_id', p_customer_id);
end $$;

-- Cashier-created customers are minimised to name + phone even on the
-- old-client direct-insert path (ORB-106): email/notes supplied by a
-- cashier session are discarded at persistence, never stored. Manager+
-- creation is unchanged. auth.uid() is null for system/migration writes.
create or replace function public.minimise_cashier_customer()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is not null
     and public.workspace_role(new.workspace_id) = 'cashier' then
    new.email := '';
    new.notes := '';
  end if;
  return new;
end $$;
drop trigger if exists pos_customers_minimise_cashier on public.pos_customers;
create trigger pos_customers_minimise_cashier
  before insert or update on public.pos_customers
  for each row execute function public.minimise_cashier_customer();
revoke execute on function public.minimise_cashier_customer() from public, anon, authenticated;

-- ------------------------------------------------------------ scoped RPCs
-- Settlement picker: active asset accounts, identity fields only, no balance.
create or replace function public.pos_settlement_accounts(p_workspace_id uuid)
returns table (account_id uuid, account_name text, account_type text,
               kind text, currency text)
language plpgsql stable security definer set search_path = '' as $$
declare v_role text;
begin
  v_role := public.workspace_role(p_workspace_id);
  if v_role is null or v_role not in ('owner', 'admin', 'manager', 'cashier')
     or not exists (select 1 from public.workspaces w
                     where w.id = p_workspace_id and w.type = 'business') then
    raise exception 'not authorized in this workspace';
  end if;
  return query
    select a.id, a.name, a.account_type, a.kind, a.currency
      from public.financial_accounts a
     where a.workspace_id = p_workspace_id
       and a.kind = 'asset' and a.archived_at is null
     order by a.name;
end $$;

-- Low-stock STATUS only: no quantities, reorder levels, values or costs.
-- Inventory items use their configured reorder level; legacy-counter
-- products (costing_mode null) report out-of-stock only, because products
-- have no reorder threshold and none is invented here.
create or replace function public.pos_low_stock_status(
  p_workspace_id uuid, p_limit int default 100)
returns table (source text, item_id uuid, item_name text, stock_status text)
language plpgsql stable security definer set search_path = '' as $$
declare v_role text; v_limit int;
begin
  v_role := public.workspace_role(p_workspace_id);
  if v_role is null or v_role not in ('owner', 'admin', 'manager', 'cashier')
     or not exists (select 1 from public.workspaces w
                     where w.id = p_workspace_id and w.type = 'business') then
    raise exception 'not authorized in this workspace';
  end if;
  v_limit := least(greatest(coalesce(p_limit, 100), 1), 200);
  return query
    select s.source, s.item_id, s.item_name, s.stock_status from (
      select 'inventory_item'::text as source, i.id as item_id, i.name as item_name,
             case when i.on_hand_milli = 0 then 'out_of_stock' else 'low_stock' end
               as stock_status
        from public.inventory_items i
       where i.workspace_id = p_workspace_id and i.archived_at is null
         and i.reorder_level_milli is not null
         and i.on_hand_milli <= i.reorder_level_milli
      union all
      select 'product'::text, p.id, p.name, 'out_of_stock'::text
        from public.pos_products p
       where p.workspace_id = p_workspace_id and p.archived_at is null
         and p.is_available and p.costing_mode is null
         and p.stock_quantity is not null and p.stock_quantity = 0
    ) s
    order by (s.stock_status = 'out_of_stock') desc, s.item_name
    limit v_limit;
end $$;

-- ------------------------------------------------------------ catalogue
-- Cashier catalogue delivery (ORB-103): authoritative, not UI hiding.
-- Direct pos_products SELECT becomes manager+ because RLS is row-level
-- and cannot withhold stock_quantity / costing_mode / inventory_item_id
-- columns from a cashier while preserving them for managers on the same
-- authenticated role. Cashiers (and any business role) use pos_catalogue,
-- which returns only ids, name, category, selling price, tax, pricing
-- mode, availability and a stock STATUS derived server-side from the
-- legacy counter / direct inventory item / recipe ingredients. No
-- quantity, reorder level, cost or valuation is returned. Checkout and
-- consumption stay server-side in pos_checkout (security definer), so
-- oversell protection is unaffected. Manager+ keep direct table reads
-- (full catalogue incl. stock) exactly as before.
drop policy if exists pos_products_select_member on public.pos_products;
drop policy if exists pos_products_select_manager on public.pos_products;
create policy pos_products_select_manager on public.pos_products
  for select to authenticated
  using (public.has_workspace_role(workspace_id, array['owner', 'admin', 'manager']));

create or replace function public.pos_catalogue(p_workspace_id uuid)
returns table (product_id uuid, workspace_id uuid, category_id uuid,
               category_name text, name text, price_paise bigint,
               tax_rate_basis_points int, pricing_mode text,
               is_available boolean, stock_status text)
language plpgsql stable security definer set search_path = '' as $$
declare v_role text;
begin
  v_role := public.workspace_role(p_workspace_id);
  if v_role is null or v_role not in ('owner', 'admin', 'manager', 'cashier')
     or not exists (select 1 from public.workspaces w
                     where w.id = p_workspace_id and w.type = 'business') then
    raise exception 'not authorized in this workspace';
  end if;
  return query
    select p.id, p.workspace_id, p.category_id, c.name, p.name,
           p.price_paise, p.tax_rate_basis_points,
           coalesce(p.pricing_mode, bp.default_pricing_mode, 'tax_exclusive'),
           p.is_available,
           case
             when p.costing_mode = 'direct' then
               case when ii.id is null or ii.archived_at is not null
                         or ii.on_hand_milli <= 0 then 'out_of_stock'
                    when ii.reorder_level_milli is not null
                         and ii.on_hand_milli <= ii.reorder_level_milli
                      then 'low_stock'
                    else 'in_stock' end
             when p.costing_mode = 'recipe' then
               case when not exists (
                      select 1 from public.pos_recipes r
                       where r.product_id = p.id and r.status = 'active')
                      then 'out_of_stock'
                    when exists (
                      select 1 from public.pos_recipes r
                        join public.pos_recipe_lines rl on rl.recipe_id = r.id
                        join public.inventory_items ing on ing.id = rl.item_id
                       where r.product_id = p.id and r.status = 'active'
                         and (ing.archived_at is not null
                              or ing.on_hand_milli <= 0))
                      then 'out_of_stock'
                    when exists (
                      select 1 from public.pos_recipes r
                        join public.pos_recipe_lines rl on rl.recipe_id = r.id
                        join public.inventory_items ing on ing.id = rl.item_id
                       where r.product_id = p.id and r.status = 'active'
                         and ing.reorder_level_milli is not null
                         and ing.on_hand_milli <= ing.reorder_level_milli)
                      then 'low_stock'
                    else 'in_stock' end
             when p.costing_mode = 'untracked' then 'untracked'
             when p.stock_quantity is null then 'untracked'
             when p.stock_quantity <= 0 then 'out_of_stock'
             when p.stock_quantity <= 5 then 'low_stock'
             else 'in_stock'
           end
      from public.pos_products p
      left join public.pos_categories c
        on c.id = p.category_id and c.workspace_id = p.workspace_id
      left join public.business_profiles bp on bp.workspace_id = p.workspace_id
      left join public.inventory_items ii
        on ii.id = p.inventory_item_id and ii.workspace_id = p.workspace_id
     where p.workspace_id = p_workspace_id and p.archived_at is null
     order by c.name nulls last, p.name;
end $$;

-- Cashier order delivery (ORB-106): own-created current-business-day
-- orders with the customer snapshot sanitized to name + masked phone
-- (no email), and ledger linkage / payload hash withheld. Manager+
-- receive every order with the stored snapshot unchanged (historical
-- preservation). Direct pos_orders SELECT is manager+ (above), so there
-- is no unsanitized cashier path to a full snapshot.
create or replace function public.pos_orders_for_caller(p_workspace_id uuid)
returns table (id uuid, workspace_id uuid, status text, order_type text,
               subtotal_paise bigint, discount_paise bigint,
               taxable_paise bigint, tax_paise bigint, total_paise bigint,
               business_date date, idempotency_key text, payload_hash text,
               ledger_transaction_id uuid, created_by uuid,
               created_at timestamptz, refund_reason text,
               refund_business_date date, refunded_paise bigint,
               refunded_discount_paise bigint, refunded_tax_paise bigint,
               refund_ledger_transaction_id uuid, customer_id uuid,
               customer_snapshot jsonb)
language plpgsql stable security definer set search_path = '' as $$
declare v_role text; v_date date;
begin
  v_role := public.workspace_role(p_workspace_id);
  if v_role is null or v_role not in ('owner', 'admin', 'manager', 'cashier')
     or not exists (select 1 from public.workspaces w
                     where w.id = p_workspace_id and w.type = 'business') then
    raise exception 'not authorized in this workspace';
  end if;
  v_date := public.pos_current_business_date(p_workspace_id);
  return query
    select o.id, o.workspace_id, o.status, o.order_type, o.subtotal_paise,
           o.discount_paise, o.taxable_paise, o.tax_paise, o.total_paise,
           o.business_date, o.idempotency_key,
           case when v_role = 'cashier' then null else o.payload_hash end,
           case when v_role = 'cashier' then null
                else o.ledger_transaction_id end,
           o.created_by, o.created_at, o.refund_reason,
           o.refund_business_date, o.refunded_paise,
           o.refunded_discount_paise, o.refunded_tax_paise,
           case when v_role = 'cashier' then null
                else o.refund_ledger_transaction_id end,
           o.customer_id,
           case when o.customer_snapshot is null then null
                when v_role = 'cashier' then jsonb_build_object(
                  'name', coalesce(o.customer_snapshot ->> 'name', ''),
                  'phone', public.mask_customer_phone(
                             o.customer_snapshot ->> 'phone'),
                  'email', '')
                else o.customer_snapshot end
      from public.pos_orders o
     where o.workspace_id = p_workspace_id
       and (v_role in ('owner', 'admin', 'manager')
            or (o.created_by = auth.uid() and o.business_date = v_date))
     order by o.created_at desc;
end $$;

-- Role-scoped dashboard summary. Every role gets my_sales_today (own-created
-- orders, current business day). Manager/admin additionally get store_today
-- operational totals (no balances, no P&L). Owner additionally gets account
-- balances. Cashier store_today/balances are explicit JSON nulls so the
-- response shape is stable across roles.
create or replace function public.pos_dashboard_summary(p_workspace_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_role text; v_date date; v_tz text;
  v_my jsonb; v_store jsonb; v_balances jsonb;
begin
  v_role := public.workspace_role(p_workspace_id);
  if v_role is null or v_role not in ('owner', 'admin', 'manager', 'cashier')
     or not exists (select 1 from public.workspaces w
                     where w.id = p_workspace_id and w.type = 'business') then
    raise exception 'not authorized in this workspace';
  end if;
  v_date := public.pos_current_business_date(p_workspace_id);
  select w.timezone into v_tz from public.workspaces w where w.id = p_workspace_id;

  select jsonb_build_object(
      'order_count', count(o.id),
      'gross_total_paise', coalesce(sum(o.total_paise), 0),
      'discount_paise', coalesce(sum(o.discount_paise), 0),
      'tax_paise', coalesce(sum(o.tax_paise), 0),
      'refunded_paise', coalesce(sum(o.refunded_paise), 0),
      'net_total_paise', coalesce(sum(o.total_paise - o.refunded_paise), 0),
      'average_order_paise', case when count(o.id) > 0
        then round(sum(o.total_paise)::numeric / count(o.id))::bigint else 0 end,
      'by_payment_method', jsonb_build_object(
        'cash', coalesce((select sum(p.amount_paise) from public.pos_payments p
                           join public.pos_orders po on po.id = p.order_id
                          where po.workspace_id = p_workspace_id
                            and po.created_by = auth.uid()
                            and po.business_date = v_date
                            and po.status <> 'cancelled' and p.method = 'cash'), 0),
        'upi', coalesce((select sum(p.amount_paise) from public.pos_payments p
                           join public.pos_orders po on po.id = p.order_id
                          where po.workspace_id = p_workspace_id
                            and po.created_by = auth.uid()
                            and po.business_date = v_date
                            and po.status <> 'cancelled' and p.method = 'upi'), 0),
        'card', coalesce((select sum(p.amount_paise) from public.pos_payments p
                           join public.pos_orders po on po.id = p.order_id
                          where po.workspace_id = p_workspace_id
                            and po.created_by = auth.uid()
                            and po.business_date = v_date
                            and po.status <> 'cancelled' and p.method = 'card'), 0)))
    into v_my
    from public.pos_orders o
   where o.workspace_id = p_workspace_id and o.created_by = auth.uid()
     and o.business_date = v_date and o.status <> 'cancelled';

  if v_role in ('owner', 'admin', 'manager') then
    select jsonb_build_object(
        'order_count', count(o.id),
        'gross_total_paise', coalesce(sum(o.total_paise), 0),
        'discount_paise', coalesce(sum(o.discount_paise), 0),
        'tax_paise', coalesce(sum(o.tax_paise), 0),
        'refunded_paise', coalesce(sum(o.refunded_paise), 0),
        'net_total_paise', coalesce(sum(o.total_paise - o.refunded_paise), 0),
        'average_order_paise', case when count(o.id) > 0
          then round(sum(o.total_paise)::numeric / count(o.id))::bigint else 0 end,
        'refunds_issued_today_paise', coalesce((
          select sum(r.total_paise) from public.pos_refunds r
           where r.workspace_id = p_workspace_id and r.business_date = v_date
             and r.status = 'posted'), 0),
        'expenses_today_paise', coalesce((
          select sum(x.amount_paise) from public.pos_expenses x
           where x.workspace_id = p_workspace_id and x.expense_date = v_date), 0),
        'by_payment_method', jsonb_build_object(
          'cash', coalesce((select sum(p.amount_paise) from public.pos_payments p
                             join public.pos_orders po on po.id = p.order_id
                            where po.workspace_id = p_workspace_id
                              and po.business_date = v_date
                              and po.status <> 'cancelled' and p.method = 'cash'), 0),
          'upi', coalesce((select sum(p.amount_paise) from public.pos_payments p
                             join public.pos_orders po on po.id = p.order_id
                            where po.workspace_id = p_workspace_id
                              and po.business_date = v_date
                              and po.status <> 'cancelled' and p.method = 'upi'), 0),
          'card', coalesce((select sum(p.amount_paise) from public.pos_payments p
                             join public.pos_orders po on po.id = p.order_id
                            where po.workspace_id = p_workspace_id
                              and po.business_date = v_date
                              and po.status <> 'cancelled' and p.method = 'card'), 0)))
      into v_store
      from public.pos_orders o
     where o.workspace_id = p_workspace_id
       and o.business_date = v_date and o.status <> 'cancelled';
  end if;

  if v_role = 'owner' then
    select jsonb_build_object(
        'accounts', coalesce(jsonb_agg(jsonb_build_object(
          'account_id', a.id, 'name', a.name, 'account_type', a.account_type,
          'kind', a.kind,
          'balance_paise', coalesce((select sum(e.amount_paise)
                                       from public.entries e
                                      where e.account_id = a.id), 0))
          order by a.name), '[]'::jsonb),
        'total_asset_paise', coalesce(sum(case when a.kind = 'asset' then
          coalesce((select sum(e.amount_paise) from public.entries e
                     where e.account_id = a.id), 0) else 0 end), 0),
        'total_liability_paise', coalesce(sum(case when a.kind = 'liability' then
          coalesce((select sum(e.amount_paise) from public.entries e
                     where e.account_id = a.id), 0) else 0 end), 0))
      into v_balances
      from public.financial_accounts a
     where a.workspace_id = p_workspace_id and a.archived_at is null;
  end if;

  return jsonb_build_object(
    'workspace_id', p_workspace_id,
    'role', v_role,
    'scope', case v_role
               when 'cashier' then 'own_current_business_day'
               when 'owner' then 'owner_current_business_day'
               else 'operational_current_business_day' end,
    'business_date', v_date,
    'timezone', coalesce(v_tz, 'Asia/Kolkata'),
    'my_sales_today', v_my,
    'store_today', v_store,
    'balances', v_balances);
end $$;

-- ------------------------------------------------------------ reporting
-- Profitability + supplier ageing stay manager/admin/owner operational
-- (inv_assert_manager in migrations 12/16); only grants are re-asserted.
-- Full management P&L becomes owner-only (was owner/admin in migration 16);
-- body is otherwise identical to migration 16.
create or replace function public.management_pnl_report(p_workspace_id uuid,
  p_from_date date, p_to_date date)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_prof jsonb; v_wastage bigint; v_wastage_uncosted bigint;
  v_opex bigint; v_supplier_cash bigint;
  v_owner_net bigint; v_sale_cash bigint; v_refund_cash bigint;
  v_liabilities bigint; v_inventory bigint; v_uncosted_qty bigint;
  v_incomplete boolean;
begin
  if not public.has_workspace_role(p_workspace_id, array['owner']) then
    raise exception 'full business P&L is owner only';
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

-- receipt_open_paise was SECURITY DEFINER, granted to authenticated, with no
-- caller check: any signed-in user who knew a receipt id could read its open
-- payable. It is only called from other SECURITY DEFINER RPCs
-- (supplier_outstanding_paise, supplier ageing, supplier payment), so direct
-- execute is revoked and a manager check is added as defence in depth.
create or replace function public.receipt_open_paise(p_receipt_id uuid)
returns bigint language plpgsql stable security definer set search_path = '' as $$
declare v_workspace_id uuid; v_result bigint;
begin
  select gr.workspace_id into v_workspace_id
    from public.goods_receipts gr where gr.id = p_receipt_id;
  if v_workspace_id is null then return null; end if;
  if not public.has_workspace_role(v_workspace_id,
       array['owner', 'admin', 'manager']) then
    raise exception 'supplier payables are owner/admin/manager only';
  end if;
  select case when gr.status = 'reversed' then 0
    else gr.total_payable_paise
      - coalesce((select sum(a.amount_paise) from public.supplier_payment_allocations a
                  join public.supplier_payments p on p.id = a.supplier_payment_id
                  where a.goods_receipt_id = gr.id and p.status = 'posted'), 0)
      - coalesce((select sum(r.value_paise) from public.supplier_returns r
                  where r.goods_receipt_id = gr.id), 0)
    end
    into v_result
    from public.goods_receipts gr where gr.id = p_receipt_id;
  return v_result;
end $$;
revoke execute on function public.receipt_open_paise(uuid)
  from public, anon, authenticated;

-- ------------------------------------------------------------ checkout
-- pos_checkout re-issued from migration 14 (Stage B closure) with only
-- the ORB-104/105 changes marked inline; signature, payload hash, stock/
-- consumption, invoice numbering and return shape are unchanged.
--
-- Idempotency replay contract (ORB-105):
--   * Membership/role/archived-workspace are re-checked on every call,
--     including replays: a removed member or a caller in another
--     workspace is denied before any existing order is looked up.
--   * Cashier: replay returns the original result only for an order the
--     cashier created on the CURRENT business day (their history scope);
--     another cashier's order or a previous-day order is denied with a
--     generic error, no result/payload leak, and nothing is created.
--     A next-day retry of yesterday's sale is therefore manager-mediated.
--   * Manager/admin/owner: replay of any workspace order returns the
--     original result (demotion to cashier narrows this immediately;
--     promotion widens it).
--   * Authorized replay with a different payload keeps the existing
--     'idempotency key reused with a different payload' error.
--   * Valid replay never duplicates order/items/payment/invoice/ledger/
--     stock consumption (advisory lock + unique key, as before).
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
         o.created_by, o.business_date,
         i.id as invoice_id, i.invoice_number, p.change_paise
    into v_existing
  from public.pos_orders o
  join public.pos_invoices i on i.order_id = o.id
  join public.pos_payments p on p.order_id = o.id
  where o.workspace_id = p_workspace_id and o.idempotency_key = p_idempotency_key;
  if found then
    -- ORB-105 replay authorization, checked BEFORE the payload comparison
    -- so an unauthorized replay learns neither the result nor whether the
    -- payload matched. Current membership/role was already re-checked
    -- above (removed/non-member/archived-workspace callers never reach
    -- here); a cashier may replay only their own current-business-day
    -- order, manager/admin/owner any order in the workspace. Denial is
    -- generic and creates nothing.
    if v_role = 'cashier'
       and (v_existing.created_by <> auth.uid()
            or v_existing.business_date
               <> public.pos_current_business_date(p_workspace_id)) then
      raise exception 'checkout could not be completed with this idempotency key';
    end if;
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

  -- ORB-104: the server business date (workspace timezone + cutoff,
  -- invalid-timezone fallback) is computed by the same helper the client
  -- and the RLS scope use, so checkout, dashboard and history agree.
  v_business_date := public.pos_current_business_date(p_workspace_id);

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
    'business', (select to_jsonb(bp) - 'workspace_id'
                        - 'business_day_cutoff'
                        - 'cashier_discount_cap_basis_points'
                   from public.business_profiles bp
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

-- ------------------------------------------------- business-day settings
-- ORB-110: workspace timezone and business-day cutoff define the cashier
-- scope boundary, so CHANGING them on a business workspace is owner-only.
-- Admins keep other workspace/profile administration (name, address,
-- pricing mode, ...); a save that leaves timezone/cutoff unchanged is
-- allowed for admin. Personal workspaces are unchanged (their update
-- policy already admits only the owner in practice). Changes are audited
-- (before/after) and never retroactive: existing orders keep their
-- stored business_date. auth.uid() is null only for system/migration/
-- service writes, which bypass RLS by design and are still audited.
create or replace function public.guard_workspace_timezone_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.timezone is distinct from old.timezone and old.type = 'business' then
    if auth.uid() is not null
       and not public.has_workspace_role(old.id, array['owner']) then
      raise exception 'only the workspace owner can change the business timezone';
    end if;
    if not exists (select 1 from pg_catalog.pg_timezone_names z
                    where z.name = new.timezone) then
      raise exception 'invalid timezone %', new.timezone;
    end if;
    insert into public.audit_records
      (workspace_id, actor_id, action, entity_type, entity_id, before, after)
    values (old.id, auth.uid(), 'workspace.timezone_changed', 'workspace',
            old.id, jsonb_build_object('timezone', old.timezone),
            jsonb_build_object('timezone', new.timezone));
  end if;
  return new;
end $$;
drop trigger if exists workspaces_guard_timezone on public.workspaces;
create trigger workspaces_guard_timezone
  before update of timezone on public.workspaces
  for each row execute function public.guard_workspace_timezone_change();

create or replace function public.guard_business_day_cutoff_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    -- Initial profile creation by admin is preserved at the default
    -- cutoff; choosing a non-default cutoff is an owner decision.
    if new.business_day_cutoff <> '00:00'::time
       and auth.uid() is not null
       and not public.has_workspace_role(new.workspace_id, array['owner']) then
      raise exception 'only the workspace owner can set the business-day cutoff';
    end if;
    if new.business_day_cutoff <> '00:00'::time then
      insert into public.audit_records
        (workspace_id, actor_id, action, entity_type, entity_id, before, after)
      values (new.workspace_id, auth.uid(),
              'business_profile.cutoff_changed', 'business_profile',
              new.workspace_id, null,
              jsonb_build_object('business_day_cutoff',
                                 new.business_day_cutoff::text));
    end if;
    return new;
  end if;
  if new.business_day_cutoff is distinct from old.business_day_cutoff then
    if auth.uid() is not null
       and not public.has_workspace_role(old.workspace_id, array['owner']) then
      raise exception 'only the workspace owner can change the business-day cutoff';
    end if;
    insert into public.audit_records
      (workspace_id, actor_id, action, entity_type, entity_id, before, after)
    values (old.workspace_id, auth.uid(),
            'business_profile.cutoff_changed', 'business_profile',
            old.workspace_id,
            jsonb_build_object('business_day_cutoff',
                               old.business_day_cutoff::text),
            jsonb_build_object('business_day_cutoff',
                               new.business_day_cutoff::text));
  end if;
  return new;
end $$;
drop trigger if exists business_profiles_guard_cutoff on public.business_profiles;
create trigger business_profiles_guard_cutoff
  before insert or update of business_day_cutoff on public.business_profiles
  for each row execute function public.guard_business_day_cutoff_change();
revoke execute on function
  public.guard_workspace_timezone_change(),
  public.guard_business_day_cutoff_change()
  from public, anon, authenticated;

-- ------------------------------------------------------------ grants
revoke execute on function
  public.pos_customer_lookup(uuid, text, int),
  public.pos_create_customer(uuid, text, text, text, text),
  public.pos_attach_customer(uuid, uuid),
  public.pos_settlement_accounts(uuid),
  public.pos_low_stock_status(uuid, int),
  public.pos_catalogue(uuid),
  public.pos_orders_for_caller(uuid),
  public.pos_checkout(uuid, jsonb, bigint, text, text, bigint, uuid, text, text, text),
  public.pos_dashboard_summary(uuid),
  public.pos_profitability_report(uuid, date, date),
  public.management_pnl_report(uuid, date, date),
  public.supplier_ageing_report(uuid, date)
  from public, anon;
grant execute on function
  public.pos_customer_lookup(uuid, text, int),
  public.pos_create_customer(uuid, text, text, text, text),
  public.pos_attach_customer(uuid, uuid),
  public.pos_settlement_accounts(uuid),
  public.pos_low_stock_status(uuid, int),
  public.pos_catalogue(uuid),
  public.pos_orders_for_caller(uuid),
  public.pos_checkout(uuid, jsonb, bigint, text, text, bigint, uuid, text, text, text),
  public.pos_dashboard_summary(uuid),
  public.pos_profitability_report(uuid, date, date),
  public.management_pnl_report(uuid, date, date),
  public.supplier_ageing_report(uuid, date)
  to authenticated;

-- Views: authenticated only (RLS/invoker checks above do the row scoping);
-- anon/public get nothing on any table or view.
revoke all on public.account_balances, public.inventory_valuation,
  public.inventory_reconciliation from anon, public;
grant select on public.account_balances, public.inventory_valuation,
  public.inventory_reconciliation to authenticated;
revoke all on all tables in schema public from anon, public;
