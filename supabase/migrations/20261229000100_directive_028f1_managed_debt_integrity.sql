-- Directive 028F.1 FI-40 DRAFT migration 19 — LOCAL PREPARATION ONLY.
-- NOT applied to orbis-dev / orbis-schema-test / production. PM review required.
-- Managed legacy-debt integrity: (1) entries guard blocking ordinary
-- transfers/postings/imports into debt-linked liability accounts except
-- debt-scoped opening/proceeds/payment/reversal transactions;
-- (2) record_debt_payment reconciliation check (FI-38), signature and
-- permissions unchanged. No RLS change, no historical correction.
begin;

create or replace function public.guard_managed_debt_entry()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_debt_id uuid; v_tx record; v_orig_entry bigint;
begin
  select id into v_debt_id from public.debts
  where workspace_id = new.workspace_id and account_id = new.account_id
    and archived_at is null;
  if v_debt_id is null then return new; end if;
  select type, debt_id, reversal_of_id into v_tx from public.transactions
  where id = new.transaction_id and workspace_id = new.workspace_id;
  if v_tx.debt_id = v_debt_id
     and v_tx.type in ('opening','transfer','debt_payment','reversal') then
    return new;
  end if;
  -- Safe historical recovery: exact reversal of an original entry on this
  -- account (e.g. pre-guard incorrect transfer without debt_id). Amount must
  -- exactly negate the original; no generic exception.
  if v_tx.type = 'reversal' and v_tx.reversal_of_id is not null then
    select sum(amount_paise) into v_orig_entry from public.entries
    where workspace_id = new.workspace_id and transaction_id = v_tx.reversal_of_id
      and account_id = new.account_id;
    if v_orig_entry is not null and new.amount_paise = -v_orig_entry then
      return new;
    end if;
  end if;
  raise exception 'This account is linked to a debt. Use Record Payment to update your outstanding balance correctly.';
end $$;

-- 028G.1: trigger function must not carry default PUBLIC execute.
revoke execute on function public.guard_managed_debt_entry()
  from public, anon, authenticated;

drop trigger if exists entries_managed_debt_guard on public.entries;
create trigger entries_managed_debt_guard
  before insert on public.entries
  for each row execute function public.guard_managed_debt_entry();

create or replace function public.record_debt_payment(
  p_workspace_id uuid, p_debt_id uuid, p_from_account_id uuid,
  p_total_paise bigint, p_interest_paise bigint, p_category_id uuid,
  p_occurred_on date, p_idempotency_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_debt record; v_principal bigint; v_tx_id uuid; v_hash text; v_existing record;
begin
  if not public.is_workspace_writer(p_workspace_id) then raise exception 'not a workspace writer'; end if;
  if p_total_paise is null or p_total_paise <= 0 then raise exception 'payment must be > 0'; end if;
  if p_interest_paise is null or p_interest_paise < 0 or p_interest_paise > p_total_paise then
    raise exception 'interest must be between zero and the payment total';
  end if;
  perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_idempotency_key));
  v_hash := md5('debt_payment|' || p_debt_id || '|' || p_from_account_id || '|'
                || p_total_paise || '|' || p_interest_paise || '|'
                || coalesce(p_category_id::text, '') || '|' || p_occurred_on);
  select id, payload_hash into v_existing from public.transactions
  where workspace_id = p_workspace_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return v_existing.id;
  end if;
  select * into v_debt from public.debts
  where id = p_debt_id and workspace_id = p_workspace_id and archived_at is null
  for update;
  if not found then raise exception 'debt not found in this workspace'; end if;
  if v_debt.account_id is null then
    raise exception 'debt has no linked liability account — migrate it before recording payments';
  end if;
  -- FI-38: reject new payment into inconsistent debt/liability state.
  -- Idempotent replay above already returned; reversals unaffected.
  if (select coalesce(sum(amount_paise),0) from public.entries
      where workspace_id = p_workspace_id and account_id = v_debt.account_id)
     <> -v_debt.outstanding_paise then
    raise exception 'reconciliation required: debt outstanding does not match linked liability balance; no records were changed';
  end if;
  if not exists (select 1 from public.financial_accounts
                 where id = p_from_account_id and workspace_id = p_workspace_id
                   and kind = 'asset' and archived_at is null) then
    raise exception 'payment account must be an active asset account in this workspace';
  end if;
  if p_category_id is not null and not exists (
    select 1 from public.categories where id = p_category_id
      and workspace_id = p_workspace_id and kind = 'expense' and archived_at is null) then
    raise exception 'interest category must be an active expense category in this workspace';
  end if;
  v_principal := p_total_paise - p_interest_paise;
  if v_principal > v_debt.outstanding_paise then
    raise exception 'principal portion exceeds outstanding';
  end if;
  insert into public.transactions (workspace_id, type, category_id, occurred_on, description,
    notes, idempotency_key, payload_hash, created_by, debt_id, principal_paise, interest_paise)
  values (p_workspace_id, 'debt_payment', p_category_id, p_occurred_on,
    'Debt payment — ' || coalesce(v_debt.name, v_debt.counterparty),
    'Principal ' || v_principal || ' paise, interest ' || p_interest_paise || ' paise.',
    p_idempotency_key, v_hash, auth.uid(), p_debt_id, v_principal, p_interest_paise)
  returning id into v_tx_id;
  insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
  values (p_workspace_id, v_tx_id, p_from_account_id, -p_total_paise);
  if v_principal > 0 then
    insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
    values (p_workspace_id, v_tx_id, v_debt.account_id, v_principal);
  end if;
  update public.debts
  set outstanding_paise = outstanding_paise - v_principal,
      settled_at = case when outstanding_paise - v_principal = 0 then now() else settled_at end,
      updated_at = now()
  where id = p_debt_id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'debt.payment', 'debt', p_debt_id,
          jsonb_build_object('total_paise', p_total_paise, 'principal_paise', v_principal,
                             'interest_paise', p_interest_paise));
  return v_tx_id;
end $$;

commit;
