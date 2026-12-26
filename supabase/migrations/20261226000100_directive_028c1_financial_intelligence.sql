-- Directive 028C.1 migration 18 (PROVISIONAL, local only — not applied to any
-- connected database). Personal Financial Intelligence foundation.
-- Owner-only personal surfaces; reuses existing ledger (transactions/entries)
-- and financial_accounts. No second ledger, no destructive backfill.
-- Money is integer paise (bigint). Outstanding principal authority = linked
-- liability/receivable account ledger balance; outstanding_principal_paise is
-- a transactionally maintained cache reconciled by fi_reconcile_obligations().

-- Receivable asset account type (asset side, mirror of loan liability).
alter table public.financial_accounts drop constraint if exists financial_accounts_account_type_check;
alter table public.financial_accounts add constraint financial_accounts_account_type_check
  check (account_type in ('cash','bank','wallet','savings','credit_card','loan','receivable'));
alter table public.financial_accounts drop constraint if exists financial_accounts_type_kind_check;
alter table public.financial_accounts add constraint financial_accounts_type_kind_check
  check ((account_type in ('credit_card','loan')) = (kind = 'liability'));
alter table public.debts add constraint debts_id_workspace_unique unique (id, workspace_id);

-- ------------------------------------------------------------------ tables
create table public.personal_contacts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  display_name text not null check (char_length(btrim(display_name)) between 1 and 120),
  phone text check (phone is null or char_length(phone) between 5 and 20),
  email text check (email is null or email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  notes text check (notes is null or char_length(notes) <= 1000),
  archived_at timestamptz,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id)
);
-- Names are NOT unique: duplicate contacts are allowed and never auto-merged.
create index personal_contacts_ws_idx on public.personal_contacts(workspace_id) where archived_at is null;

create table public.financial_obligations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  contact_id uuid,
  direction text not null check (direction in ('payable','receivable')),
  classification text not null default 'personal_borrowing' check (classification in
    ('personal_borrowing','personal_lending','long_term_loan','emi','credit_card_statement','immediately_payable','other')),
  protection_mode text not null default 'full' check (protection_mode in
    ('full','explicit_partial','schedule','statement','accelerated')),
  principal_paise bigint not null check (principal_paise > 0),
  outstanding_principal_paise bigint not null check (outstanding_principal_paise >= 0),
  interest_payable_paise bigint not null default 0 check (interest_payable_paise >= 0),
  fees_payable_paise bigint not null default 0 check (fees_payable_paise >= 0),
  status text not null default 'active' check (status in ('active','settled','archived')),
  -- Exactly one balance account: loan liability for payable, receivable asset for receivable.
  balance_account_id uuid not null,
  existing_debt_id uuid,
  due_on date,
  protected_paise bigint check (protected_paise is null or protected_paise >= 0),
  statement_due_paise bigint check (statement_due_paise is null or statement_due_paise >= 0),
  statement_due_on date,
  schedule_completeness text not null default 'incomplete' check (schedule_completeness in
    ('complete','verified_empty','incomplete','unavailable')),
  schedule_complete_through date,
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  payload_hash text not null,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (workspace_id, idempotency_key),
  foreign key (contact_id, workspace_id) references public.personal_contacts(id, workspace_id),
  foreign key (balance_account_id, workspace_id) references public.financial_accounts(id, workspace_id),
  foreign key (existing_debt_id, workspace_id) references public.debts(id, workspace_id),
  check (outstanding_principal_paise <= principal_paise or classification in ('long_term_loan','emi')),
  check (status <> 'settled' or (outstanding_principal_paise = 0 and interest_payable_paise = 0 and fees_payable_paise = 0))
);
create unique index financial_obligations_debt_uidx on public.financial_obligations(existing_debt_id)
  where existing_debt_id is not null;
create unique index financial_obligations_account_uidx on public.financial_obligations(balance_account_id);
create index financial_obligations_ws_idx on public.financial_obligations(workspace_id, direction, status);
create index financial_obligations_contact_idx on public.financial_obligations(contact_id);

-- ORB-227 credit-card statement lifecycle. Historical statement rows are
-- never overwritten: rollover supersedes the previous current statement
-- (preserving billed/paid/remaining-at-supersede) and inserts a new one.
-- financial_obligations.statement_due_paise is a transactionally maintained
-- cache of the CURRENT statement remaining (billed - paid); the statement
-- row is authoritative. Unbilled = total payable - current remaining.
create table public.obligation_statements (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  obligation_id uuid not null,
  billed_paise bigint not null check (billed_paise >= 0),
  paid_paise bigint not null default 0 check (paid_paise >= 0),
  statement_on date not null,
  due_on date,
  status text not null default 'current' check (status in ('current','superseded')),
  superseded_remaining_paise bigint check (superseded_remaining_paise is null or superseded_remaining_paise >= 0),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  payload_hash text not null,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (workspace_id, idempotency_key),
  foreign key (obligation_id, workspace_id) references public.financial_obligations(id, workspace_id) on delete cascade,
  check (paid_paise <= billed_paise),
  check ((status = 'superseded') = (superseded_remaining_paise is not null))
);
create unique index obligation_statements_current_uidx on public.obligation_statements(obligation_id)
  where status = 'current';
create index obligation_statements_obligation_idx on public.obligation_statements(obligation_id, created_at);

create table public.obligation_instalments (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  obligation_id uuid not null,
  sequence_no int not null check (sequence_no > 0),
  due_on date not null,
  principal_paise bigint not null default 0 check (principal_paise >= 0),
  interest_paise bigint not null default 0 check (interest_paise >= 0),
  fee_paise bigint not null default 0 check (fee_paise >= 0),
  paid_principal_paise bigint not null default 0 check (paid_principal_paise >= 0),
  paid_interest_paise bigint not null default 0 check (paid_interest_paise >= 0),
  paid_fee_paise bigint not null default 0 check (paid_fee_paise >= 0),
  created_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (obligation_id, sequence_no),
  foreign key (obligation_id, workspace_id) references public.financial_obligations(id, workspace_id) on delete cascade,
  check (principal_paise + interest_paise + fee_paise > 0),
  check (paid_principal_paise <= principal_paise),
  check (paid_interest_paise <= interest_paise),
  check (paid_fee_paise <= fee_paise)
);

create table public.settlement_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  obligation_id uuid not null,
  principal_paise bigint not null default 0 check (principal_paise >= 0),
  interest_paise bigint not null default 0 check (interest_paise >= 0),
  fee_paise bigint not null default 0 check (fee_paise >= 0),
  cash_account_id uuid not null,
  transaction_id uuid,
  reversal_of_id uuid,
  -- ORB-194 complete-reversal record: amounts actually deducted from payable
  -- interest/fees, instalment allocation, reserves/coverage released by
  -- this settlement (reactivated on reversal, never guessed).
  interest_deducted_paise bigint not null default 0 check (interest_deducted_paise >= 0),
  fee_deducted_paise bigint not null default 0 check (fee_deducted_paise >= 0),
  instalment_allocation jsonb not null default '[]'::jsonb,
  -- ORB-227 exact statement allocation provenance (never reconstructed).
  statement_id uuid,
  statement_principal_paise bigint not null default 0 check (statement_principal_paise >= 0),
  statement_interest_paise bigint not null default 0 check (statement_interest_paise >= 0),
  statement_fee_paise bigint not null default 0 check (statement_fee_paise >= 0),
  unbilled_principal_paise bigint not null default 0 check (unbilled_principal_paise >= 0),
  released_reserve_ids jsonb not null default '[]'::jsonb,
  released_coverage_ids jsonb not null default '[]'::jsonb,
  status text not null default 'posted' check (status in ('posted','reversed')),
  occurred_on date not null,
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  payload_hash text not null,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (workspace_id, idempotency_key),
  foreign key (obligation_id, workspace_id) references public.financial_obligations(id, workspace_id),
  foreign key (cash_account_id, workspace_id) references public.financial_accounts(id, workspace_id),
  foreign key (transaction_id, workspace_id) references public.transactions(id, workspace_id),
  foreign key (reversal_of_id, workspace_id) references public.settlement_events(id, workspace_id),
  foreign key (statement_id, workspace_id) references public.obligation_statements(id, workspace_id),
  check (statement_principal_paise + unbilled_principal_paise <= principal_paise),
  check (statement_interest_paise <= interest_paise),
  check (statement_fee_paise <= fee_paise),
  check (statement_id is not null or (statement_principal_paise = 0 and statement_interest_paise = 0
    and statement_fee_paise = 0 and unbilled_principal_paise = 0)),
  check (principal_paise + interest_paise + fee_paise > 0),
  check (reversal_of_id is null or reversal_of_id <> id)
);
-- A settlement can be reversed at most once.
create unique index settlement_events_reversal_uidx on public.settlement_events(reversal_of_id)
  where reversal_of_id is not null;
create index settlement_events_obligation_idx on public.settlement_events(obligation_id, created_at);

create table public.reserve_allocations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  purpose text not null default 'other' check (purpose in ('emergency','goal','obligation','other')),
  amount_paise bigint not null check (amount_paise > 0),
  released_paise bigint not null default 0 check (released_paise >= 0),
  status text not null default 'active' check (status in ('active','released')),
  obligation_id uuid,
  statement_id uuid,
  goal_id uuid,
  restricted_account_id uuid,
  restricted_overlap_paise bigint not null default 0 check (restricted_overlap_paise >= 0),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  payload_hash text not null,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (workspace_id, idempotency_key),
  foreign key (obligation_id, workspace_id) references public.financial_obligations(id, workspace_id),
  foreign key (statement_id, workspace_id) references public.obligation_statements(id, workspace_id),
  foreign key (goal_id, workspace_id) references public.goals(id, workspace_id),
  foreign key (restricted_account_id, workspace_id) references public.financial_accounts(id, workspace_id),
  check (released_paise <= amount_paise),
  check (restricted_overlap_paise <= amount_paise),
  check (restricted_overlap_paise = 0 or restricted_account_id is not null),
  check (status <> 'released' or released_paise = amount_paise)
);
create index reserve_allocations_ws_idx on public.reserve_allocations(workspace_id, status);

create table public.financial_commitments (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  occurrence_key text not null check (char_length(occurrence_key) between 1 and 200),
  label text not null check (char_length(btrim(label)) between 1 and 120),
  amount_paise bigint not null check (amount_paise > 0),
  due_on date not null,
  obligation_id uuid,
  status text not null default 'upcoming' check (status in ('upcoming','paid','cancelled')),
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (workspace_id, occurrence_key),
  foreign key (obligation_id, workspace_id) references public.financial_obligations(id, workspace_id)
);

create table public.coverage_allocations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  commitment_id uuid not null,
  source_obligation_id uuid,
  source_reserve_id uuid,
  amount_paise bigint not null check (amount_paise > 0),
  status text not null default 'active' check (status in ('active','released')),
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  unique (id, workspace_id),
  foreign key (commitment_id, workspace_id) references public.financial_commitments(id, workspace_id) on delete cascade,
  foreign key (source_obligation_id, workspace_id) references public.financial_obligations(id, workspace_id),
  foreign key (source_reserve_id, workspace_id) references public.reserve_allocations(id, workspace_id),
  check ((source_obligation_id is null) <> (source_reserve_id is null))
);
create index coverage_allocations_commitment_idx on public.coverage_allocations(commitment_id) where status = 'active';

-- ORB-222 exact allocation provenance for legacy Money debt payments.
-- Recorded by trigger at payment time so a later legacy reversal restores
-- instalments/interest/reserves/coverage exactly, never by reconstruction.
create table public.fi_legacy_payment_sync (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  transaction_id uuid not null unique,
  obligation_id uuid not null,
  principal_paise bigint not null default 0 check (principal_paise >= 0),
  interest_paise bigint not null default 0 check (interest_paise >= 0),
  interest_deducted_paise bigint not null default 0 check (interest_deducted_paise >= 0),
  instalment_allocation jsonb not null default '[]'::jsonb,
  statement_id uuid,
  statement_principal_paise bigint not null default 0 check (statement_principal_paise >= 0),
  statement_interest_paise bigint not null default 0 check (statement_interest_paise >= 0),
  unbilled_principal_paise bigint not null default 0 check (unbilled_principal_paise >= 0),
  released_reserve_ids jsonb not null default '[]'::jsonb,
  released_coverage_ids jsonb not null default '[]'::jsonb,
  reversal_transaction_id uuid unique,
  restored_at timestamptz,
  created_at timestamptz not null default now(),
  unique (id, workspace_id),
  foreign key (transaction_id, workspace_id) references public.transactions(id, workspace_id),
  foreign key (obligation_id, workspace_id) references public.financial_obligations(id, workspace_id),
  foreign key (statement_id, workspace_id) references public.obligation_statements(id, workspace_id),
  foreign key (reversal_transaction_id, workspace_id) references public.transactions(id, workspace_id),
  check ((restored_at is null) = (reversal_transaction_id is null))
);
create index fi_legacy_payment_sync_obligation_idx on public.fi_legacy_payment_sync(obligation_id);

create table public.payment_promises (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  obligation_id uuid not null,
  contact_id uuid,
  amount_paise bigint not null check (amount_paise > 0),
  promised_on date not null,
  status text not null default 'promised' check (status in ('promised','kept','broken','cancelled')),
  note text check (note is null or char_length(note) <= 300),
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  foreign key (obligation_id, workspace_id) references public.financial_obligations(id, workspace_id) on delete cascade,
  foreign key (contact_id, workspace_id) references public.personal_contacts(id, workspace_id)
);

-- ------------------------------------------------------------------ security
-- Owner-only initial release: SELECT for the personal-workspace owner only;
-- no direct INSERT/UPDATE/DELETE policies (writes via SECURITY DEFINER RPCs
-- that re-validate role). Member/viewer/business roles get nothing here.
do $$
declare t text;
begin
  foreach t in array array['personal_contacts','financial_obligations','obligation_instalments',
    'settlement_events','obligation_statements','reserve_allocations','financial_commitments','coverage_allocations','payment_promises','fi_legacy_payment_sync']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format($p$create policy %I on public.%I for select to authenticated
      using (public.has_workspace_role(workspace_id, array['owner'])
             and exists (select 1 from public.workspaces w
                         where w.id = workspace_id and w.type = 'personal'))$p$,
      t || '_owner_select', t);
  end loop;
end $$;

create or replace function public.fi_require_personal_owner(p_workspace_id uuid, p_allow_archived boolean default false)
returns void language plpgsql stable security definer set search_path = '' as $$
declare v_type text; v_archived timestamptz;
begin
  if auth.uid() is null then raise exception 'authentication required'; end if;
  select type, archived_at into v_type, v_archived from public.workspaces where id = p_workspace_id;
  if v_type is null then raise exception 'workspace not found'; end if;
  if v_type <> 'personal' then raise exception 'financial intelligence requires a personal workspace'; end if;
  if not public.has_workspace_role(p_workspace_id, array['owner']) then
    raise exception 'personal financial intelligence is owner-only';
  end if;
  if v_archived is not null and not p_allow_archived then
    raise exception 'workspace is archived (read/export only)';
  end if;
end $$;

create or replace function public.fi_require_idempotency_key(p_key text)
returns void language plpgsql immutable set search_path = '' as $$
begin
  if p_key is null or char_length(btrim(p_key)) = 0 or char_length(p_key) > 200 then
    raise exception 'a non-empty idempotency key (max 200 chars) is required';
  end if;
end $$;
revoke execute on function public.fi_require_idempotency_key(text) from public, anon, authenticated;

-- Internal ledger poster: two-entry balanced posting on existing ledger.
create or replace function public.fi_post(p_workspace_id uuid, p_type text, p_occurred_on date,
  p_description text, p_idempotency_key text,
  p_account_a uuid, p_amount_a bigint, p_account_b uuid, p_amount_b bigint, p_reversal_of uuid default null,
  p_debt_id uuid default null, p_principal_paise bigint default null, p_interest_paise bigint default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_tx uuid;
begin
  insert into public.transactions(workspace_id, type, occurred_on, description,
    reversal_of_id, idempotency_key, payload_hash, created_by, debt_id, principal_paise, interest_paise)
  values (p_workspace_id, p_type, p_occurred_on, p_description, p_reversal_of, p_idempotency_key,
    md5(p_type || '|' || p_account_a || '|' || p_amount_a || '|' || coalesce(p_account_b::text,'') || '|' || coalesce(p_amount_b::text,'')),
    auth.uid(), p_debt_id, p_principal_paise, p_interest_paise) returning id into v_tx;
  if p_amount_a <> 0 then
    insert into public.entries(workspace_id, transaction_id, account_id, amount_paise)
    values (p_workspace_id, v_tx, p_account_a, p_amount_a);
  end if;
  if p_account_b is not null and p_amount_b <> 0 then
    insert into public.entries(workspace_id, transaction_id, account_id, amount_paise)
    values (p_workspace_id, v_tx, p_account_b, p_amount_b);
  end if;
  return v_tx;
end $$;
revoke execute on function public.fi_post(uuid,text,date,text,text,uuid,bigint,uuid,bigint,uuid,uuid,bigint,bigint) from public, anon, authenticated;
revoke execute on function public.fi_require_personal_owner(uuid,boolean) from public, anon;

-- ------------------------------------------------------------------ contacts
create or replace function public.fi_create_contact(p_workspace_id uuid, p_name text,
  p_phone text default null, p_email text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  insert into public.personal_contacts(workspace_id, display_name, phone, email, created_by)
  values (p_workspace_id, btrim(p_name), nullif(btrim(coalesce(p_phone,'')),''), nullif(btrim(coalesce(p_email,'')),''), auth.uid())
  returning id into v_id;
  insert into public.audit_records(workspace_id, actor_id, action, entity_type, entity_id)
  values (p_workspace_id, auth.uid(), 'fi.contact.create', 'personal_contact', v_id);
  return v_id;
end $$;

create or replace function public.fi_archive_contact(p_workspace_id uuid, p_contact_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  update public.personal_contacts set archived_at = now(), updated_at = now()
  where id = p_contact_id and workspace_id = p_workspace_id and archived_at is null;
  if not found then raise exception 'contact not found or already archived'; end if;
  insert into public.audit_records(workspace_id, actor_id, action, entity_type, entity_id)
  values (p_workspace_id, auth.uid(), 'fi.contact.archive', 'personal_contact', p_contact_id);
end $$;

create or replace function public.fi_contact_summary(p_workspace_id uuid, p_contact_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v jsonb;
begin
  perform public.fi_require_personal_owner(p_workspace_id, true);
  select jsonb_build_object(
    'contact_id', p_contact_id,
    'payable_outstanding_paise', coalesce(sum(outstanding_principal_paise) filter (where direction='payable' and status='active'),0),
    'receivable_outstanding_paise', coalesce(sum(outstanding_principal_paise) filter (where direction='receivable' and status='active'),0),
    'obligations', count(*))
  into v from public.financial_obligations
  where workspace_id = p_workspace_id and contact_id = p_contact_id;
  return v; -- payable/receivable reported separately, never netted
end $$;

-- ------------------------------------------------------------------ obligations
-- Borrowing with cash receipt: cash +P / loan liability -P (not income).
-- Pre-existing borrowing: opening liability -P only. Lending: cash -P /
-- receivable +P (not expense). Existing-debt link: metadata only, reuses the
-- debt's liability account, posts nothing (no duplicate liability).
create or replace function public.fi_create_obligation(
  p_workspace_id uuid, p_direction text, p_principal_paise bigint,
  p_contact_id uuid, p_cash_account_id uuid, p_with_cash boolean,
  p_occurred_on date, p_idempotency_key text,
  p_classification text default 'personal_borrowing',
  p_existing_debt_id uuid default null, p_due_on date default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_hash text; v_existing record; v_account uuid; v_debt record; v_cash record;
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  perform public.fi_require_idempotency_key(p_idempotency_key);
  if p_direction not in ('payable','receivable') then raise exception 'invalid direction'; end if;
  if p_principal_paise is null or p_principal_paise <= 0 then raise exception 'principal must be > 0'; end if;
  perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_idempotency_key));
  v_hash := md5('fi_obligation|' || p_direction || '|' || p_principal_paise || '|' ||
    coalesce(p_contact_id::text,'') || '|' || coalesce(p_cash_account_id::text,'') || '|' ||
    p_with_cash || '|' || p_occurred_on || '|' || coalesce(p_existing_debt_id::text,'') || '|' ||
    coalesce(p_classification,'') || '|' || coalesce(p_due_on::text,''));
  select id, payload_hash into v_existing from public.financial_obligations
  where workspace_id = p_workspace_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash <> v_hash then raise exception 'idempotency key reused with a different payload'; end if;
    return v_existing.id;
  end if;
  if p_contact_id is not null and not exists (select 1 from public.personal_contacts
      where id = p_contact_id and workspace_id = p_workspace_id and archived_at is null) then
    raise exception 'contact not found, archived, or in another workspace';
  end if;
  if p_with_cash then
    select * into v_cash from public.financial_accounts
    where id = p_cash_account_id and workspace_id = p_workspace_id and archived_at is null;
    if not found or v_cash.kind <> 'asset' or v_cash.account_type not in ('cash','bank','wallet','savings') then
      raise exception 'cash account must be an active liquid asset account in this workspace';
    end if;
  end if;
  if p_existing_debt_id is not null then
    if p_with_cash then raise exception 'linking an existing debt cannot post new cash'; end if;
    select * into v_debt from public.debts where id = p_existing_debt_id and workspace_id = p_workspace_id;
    if not found then raise exception 'existing debt not found in this workspace'; end if;
    if v_debt.account_id is null then raise exception 'existing debt has no liability account to reuse'; end if;
    -- One authoritative principal: the linked debt's outstanding must equal
    -- the obligation principal being registered; direction and account kind
    -- must agree (a loan liability can never become a receivable asset).
    if p_direction = 'payable' and v_debt.direction <> 'i_owe' then
      raise exception 'payable obligation cannot link a debt owed to the user';
    end if;
    if p_direction = 'receivable' and v_debt.direction <> 'owed_to_me' then
      raise exception 'receivable obligation cannot link a debt the user owes';
    end if;
    if v_debt.outstanding_paise <> p_principal_paise then
      raise exception 'existing debt outstanding % does not match obligation principal % (inconsistent linkage rejected)',
        v_debt.outstanding_paise, p_principal_paise;
    end if;
    if not exists (select 1 from public.financial_accounts a where a.id = v_debt.account_id
        and a.workspace_id = p_workspace_id
        and ((p_direction = 'payable' and a.kind = 'liability' and a.account_type in ('loan','credit_card'))
          or (p_direction = 'receivable' and a.kind = 'asset' and a.account_type = 'receivable'))) then
      raise exception 'existing debt account kind does not match obligation direction';
    end if;
    v_account := v_debt.account_id; -- reuse; no duplicate liability, no posting
  else
    insert into public.financial_accounts(workspace_id, name, account_type, kind)
    values (p_workspace_id,
      case when p_direction='payable' then 'Borrowing (liability)' else 'Lending (receivable)' end,
      case when p_direction='payable' then 'loan' else 'receivable' end,
      case when p_direction='payable' then 'liability' else 'asset' end)
    returning id into v_account;
  end if;
  insert into public.financial_obligations(workspace_id, contact_id, direction, classification,
    principal_paise, outstanding_principal_paise, balance_account_id, existing_debt_id, due_on,
    idempotency_key, payload_hash, created_by)
  values (p_workspace_id, p_contact_id, p_direction, p_classification, p_principal_paise,
    p_principal_paise, v_account, p_existing_debt_id, p_due_on, p_idempotency_key, v_hash, auth.uid())
  returning id into v_id;
  if p_existing_debt_id is null then
    if p_direction = 'payable' then
      perform public.fi_post(p_workspace_id,
        case when p_with_cash then 'transfer' else 'opening' end, p_occurred_on,
        'Borrowing recorded — not income', 'fi:' || p_idempotency_key || ':open',
        v_account, -p_principal_paise,
        case when p_with_cash then p_cash_account_id end,
        case when p_with_cash then p_principal_paise else 0 end);
    else
      if not p_with_cash then raise exception 'lending requires a cash account'; end if;
      perform public.fi_post(p_workspace_id, 'transfer', p_occurred_on,
        'Lending recorded — not expense', 'fi:' || p_idempotency_key || ':open',
        p_cash_account_id, -p_principal_paise, v_account, p_principal_paise);
    end if;
  end if;
  insert into public.audit_records(workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'fi.obligation.create', 'financial_obligation', v_id,
    jsonb_build_object('direction', p_direction, 'principal_paise', p_principal_paise));
  return v_id;
end $$;


-- ORB-195 deterministic instalment allocation: oldest due first (sequence
-- tiebreak), principal/interest/fee allocated to matching unpaid components.
-- Returns allocation jsonb recorded on the settlement for exact reversal.
create or replace function public.fi_allocate_instalments(p_obligation_id uuid,
  p_principal bigint, p_interest bigint, p_fee bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_alloc jsonb := '[]'::jsonb; v_inst record;
  v_rp bigint := p_principal; v_ri bigint := p_interest; v_rf bigint := p_fee;
  v_ap bigint; v_ai bigint; v_af bigint;
begin
  for v_inst in select * from public.obligation_instalments
      where obligation_id = p_obligation_id
        and (paid_principal_paise < principal_paise or paid_interest_paise < interest_paise
             or paid_fee_paise < fee_paise)
      order by due_on, sequence_no for update loop
    exit when v_rp = 0 and v_ri = 0 and v_rf = 0;
    v_ap := least(v_rp, v_inst.principal_paise - v_inst.paid_principal_paise);
    v_ai := least(v_ri, v_inst.interest_paise - v_inst.paid_interest_paise);
    v_af := least(v_rf, v_inst.fee_paise - v_inst.paid_fee_paise);
    if v_ap + v_ai + v_af > 0 then
      update public.obligation_instalments set
        paid_principal_paise = paid_principal_paise + v_ap,
        paid_interest_paise = paid_interest_paise + v_ai,
        paid_fee_paise = paid_fee_paise + v_af where id = v_inst.id;
      v_alloc := v_alloc || jsonb_build_object('instalment_id', v_inst.id,
        'principal_paise', v_ap, 'interest_paise', v_ai, 'fee_paise', v_af);
      v_rp := v_rp - v_ap; v_ri := v_ri - v_ai; v_rf := v_rf - v_af;
    end if;
  end loop;
  return v_alloc; -- unallocated remainder (no schedule) is legitimate
end $$;
revoke execute on function public.fi_allocate_instalments(uuid,bigint,bigint,bigint) from public, anon, authenticated;


-- ORB-212/213: effective protected amount = what the engine actually
-- deducts for this obligation, so coverage can never exceed it.
create or replace function public.fi_effective_protected_paise(p_obligation_id uuid, p_horizon_end date default null)
returns bigint language plpgsql stable security definer set search_path = '' as $$
declare v_ob record; v_amount bigint; v_linked bigint;
begin
  select * into v_ob from public.financial_obligations where id = p_obligation_id;
  if not found or v_ob.status <> 'active' or v_ob.direction <> 'payable' then return 0; end if;
  if v_ob.protection_mode = 'explicit_partial' then
    v_amount := least(coalesce(v_ob.protected_paise,0),
      v_ob.outstanding_principal_paise + v_ob.interest_payable_paise + v_ob.fees_payable_paise);
  elsif v_ob.protection_mode = 'schedule' then
    -- ORB-223 parity with the engine: schedule protection is overdue +
    -- unpaid instalments due through the horizon. Allocation-time callers
    -- pass the commitment due date (never later than a calculation horizon
    -- that counts that commitment), so SQL-allocated coverage is always
    -- within the engine pool. No horizon: bound by verified completeness.
    select coalesce(sum((principal_paise-paid_principal_paise)
      + (interest_paise-paid_interest_paise) + (fee_paise-paid_fee_paise)),0)
      into v_amount from public.obligation_instalments
      where obligation_id = p_obligation_id
        and due_on <= coalesce(p_horizon_end, v_ob.schedule_complete_through, 'infinity'::date);
    v_amount := greatest(v_amount, 0);
  elsif v_ob.protection_mode = 'statement' then
    -- ORB-028C.2A Task B parity with engine: statement due after the
    -- horizon protects only overdue; due on/before horizon or missing due
    -- date protects max(statement due, overdue), never double-counted.
    select coalesce(sum((principal_paise-paid_principal_paise)
      + (interest_paise-paid_interest_paise) + (fee_paise-paid_fee_paise)),0)
      into v_amount from public.obligation_instalments
      where obligation_id = p_obligation_id and due_on < current_date;
    -- Overdue statement remaining is itself overdue (ORB-227); it is the
    -- same money as any overdue instalments, so greatest(), never sum.
    if v_ob.statement_due_on is not null and v_ob.statement_due_on < current_date then
      v_amount := greatest(v_amount, coalesce(v_ob.statement_due_paise, 0));
    end if;
    v_amount := greatest(v_amount, 0);
    if v_ob.statement_due_on is null or p_horizon_end is null
       or v_ob.statement_due_on <= p_horizon_end then
      v_amount := greatest(coalesce(v_ob.statement_due_paise, 0), v_amount);
    end if;
  else
    v_amount := v_ob.outstanding_principal_paise + v_ob.interest_payable_paise + v_ob.fees_payable_paise;
  end if;
  -- Engine capacity = max(protected, total active linked allocations).
  select coalesce(sum(amount_paise - released_paise),0) into v_linked
    from public.reserve_allocations
    where obligation_id = p_obligation_id and status = 'active';
  return greatest(v_amount, v_linked);
end $$;
revoke execute on function public.fi_effective_protected_paise(uuid,date) from public, anon, authenticated;

-- ORB-196 coverage rebalance: after repayment/release/reversal a source's
-- capacity may shrink; release newest active coverage beyond capacity so
-- duplicate economic coverage can never persist. Returns released ids.
create or replace function public.fi_rebalance_coverage(p_workspace_id uuid,
  p_obligation_id uuid, p_reserve_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_capacity bigint; v_used bigint := 0; v_row record; v_released jsonb := '[]'::jsonb;
begin
  if p_obligation_id is not null then
    v_capacity := public.fi_effective_protected_paise(p_obligation_id);
  elsif p_reserve_id is not null then
    select case when status = 'active' then amount_paise - released_paise else 0 end
      into v_capacity from public.reserve_allocations where id = p_reserve_id;
  else return v_released; end if;
  v_capacity := coalesce(v_capacity, 0);
  for v_row in select * from public.coverage_allocations
      where workspace_id = p_workspace_id and status = 'active'
        and ((p_obligation_id is not null and source_obligation_id = p_obligation_id)
          or (p_reserve_id is not null and source_reserve_id = p_reserve_id))
      order by created_at, id for update loop
    if v_used + v_row.amount_paise <= v_capacity then
      v_used := v_used + v_row.amount_paise;
    else
      update public.coverage_allocations set status = 'released' where id = v_row.id;
      v_released := v_released || to_jsonb(v_row.id);
    end if;
  end loop;
  return v_released;
end $$;
revoke execute on function public.fi_rebalance_coverage(uuid,uuid,uuid) from public, anon, authenticated;

-- Settlement: row-locked obligation; overpayment rejected, never clamped.
-- Payable: cash -(P+I+F), liability +P (interest/fees = expense portion).
-- Receivable: cash +(P+I+F), receivable -P (interest = income portion).
create or replace function public.fi_record_settlement(
  p_workspace_id uuid, p_obligation_id uuid, p_cash_account_id uuid,
  p_principal_paise bigint, p_interest_paise bigint, p_fee_paise bigint,
  p_occurred_on date, p_idempotency_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_ob record; v_id uuid; v_hash text; v_existing record; v_total bigint; v_tx uuid;
  v_alloc jsonb; v_rel_reserves jsonb := '[]'::jsonb; v_rel_coverage jsonb := '[]'::jsonb;
  v_int_deducted bigint; v_fee_deducted bigint;
  v_stmt record; v_stmt_remaining bigint; v_alloc_left bigint;
  v_st_principal bigint := 0; v_st_interest bigint := 0; v_st_fee bigint := 0;
  v_unbilled_principal bigint := 0; v_statement_completed boolean := false;
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  perform public.fi_require_idempotency_key(p_idempotency_key);
  if coalesce(p_principal_paise,0) < 0 or coalesce(p_interest_paise,0) < 0 or coalesce(p_fee_paise,0) < 0
     or coalesce(p_principal_paise,0)+coalesce(p_interest_paise,0)+coalesce(p_fee_paise,0) <= 0 then
    raise exception 'settlement components must be >= 0 with a positive total';
  end if;
  perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_idempotency_key));
  v_hash := md5('fi_settlement|' || p_obligation_id || '|' || p_cash_account_id || '|' ||
    p_principal_paise || '|' || p_interest_paise || '|' || p_fee_paise || '|' || p_occurred_on);
  select id, payload_hash into v_existing from public.settlement_events
  where workspace_id = p_workspace_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash <> v_hash then raise exception 'idempotency key reused with a different payload'; end if;
    return v_existing.id;
  end if;
  select * into v_ob from public.financial_obligations
  where id = p_obligation_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'obligation not found in this workspace'; end if;
  if v_ob.status <> 'active' then raise exception 'obligation is not active (%)', v_ob.status; end if;
  if p_principal_paise > v_ob.outstanding_principal_paise then
    raise exception 'principal settlement % exceeds outstanding % (rejected, not clamped)',
      p_principal_paise, v_ob.outstanding_principal_paise;
  end if;
  if not exists (select 1 from public.financial_accounts where id = p_cash_account_id
      and workspace_id = p_workspace_id and archived_at is null and kind = 'asset'
      and account_type in ('cash','bank','wallet','savings')) then
    raise exception 'cash account must be an active liquid asset account in this workspace';
  end if;
  v_total := p_principal_paise + p_interest_paise + p_fee_paise;
  -- ORB-227 deterministic statement allocation: interest, then fees, then
  -- principal against the current statement remaining; excess principal is
  -- unbilled. Allocation provenance is recorded on the settlement event.
  select * into v_stmt from public.obligation_statements
  where obligation_id = p_obligation_id and status = 'current' for update;
  if found then
    v_stmt_remaining := v_stmt.billed_paise - v_stmt.paid_paise;
    if v_ob.statement_due_paise is distinct from v_stmt_remaining then
      raise exception 'RECONCILIATION_REQUIRED: statement cache % disagrees with current statement remaining %',
        v_ob.statement_due_paise, v_stmt_remaining;
    end if;
    if v_stmt_remaining > v_ob.outstanding_principal_paise + v_ob.interest_payable_paise + v_ob.fees_payable_paise then
      raise exception 'RECONCILIATION_REQUIRED: statement remaining % exceeds total payable', v_stmt_remaining;
    end if;
    v_alloc_left := v_stmt_remaining;
    v_st_interest := least(p_interest_paise, v_alloc_left); v_alloc_left := v_alloc_left - v_st_interest;
    v_st_fee := least(p_fee_paise, v_alloc_left); v_alloc_left := v_alloc_left - v_st_fee;
    v_st_principal := least(p_principal_paise, v_alloc_left); v_alloc_left := v_alloc_left - v_st_principal;
    v_unbilled_principal := p_principal_paise - v_st_principal;
    v_statement_completed := v_stmt_remaining > 0 and v_alloc_left = 0;
  elsif v_ob.protection_mode = 'statement' or v_ob.classification = 'credit_card_statement' then
    raise exception 'RECONCILIATION_REQUIRED: statement obligation has no recorded current statement; record it with fi_record_statement before settlement (allocation is never estimated)';
  end if;
  if v_ob.direction = 'payable' then
    v_tx := public.fi_post(p_workspace_id, 'debt_payment', p_occurred_on,
      'Obligation repayment', 'fi:' || p_idempotency_key,
      p_cash_account_id, -v_total, v_ob.balance_account_id, p_principal_paise, null,
      v_ob.existing_debt_id, p_principal_paise, p_interest_paise + p_fee_paise);
  else
    v_tx := public.fi_post(p_workspace_id, 'transfer', p_occurred_on,
      'Receivable collection — principal is not income', 'fi:' || p_idempotency_key,
      p_cash_account_id, v_total, v_ob.balance_account_id, -p_principal_paise, null,
      v_ob.existing_debt_id, p_principal_paise, p_interest_paise + p_fee_paise);
  end if;
  v_alloc := public.fi_allocate_instalments(p_obligation_id, p_principal_paise, p_interest_paise, p_fee_paise);
  v_int_deducted := least(p_interest_paise, v_ob.interest_payable_paise);
  v_fee_deducted := least(p_fee_paise, v_ob.fees_payable_paise);
  insert into public.settlement_events(workspace_id, obligation_id, principal_paise, interest_paise,
    fee_paise, cash_account_id, transaction_id, occurred_on, idempotency_key, payload_hash, created_by,
    interest_deducted_paise, fee_deducted_paise, instalment_allocation,
    statement_id, statement_principal_paise, statement_interest_paise, statement_fee_paise,
    unbilled_principal_paise)
  values (p_workspace_id, p_obligation_id, p_principal_paise, p_interest_paise, p_fee_paise,
    p_cash_account_id, v_tx, p_occurred_on, p_idempotency_key, v_hash, auth.uid(),
    v_int_deducted, v_fee_deducted, v_alloc,
    v_stmt.id, v_st_principal, v_st_interest, v_st_fee, v_unbilled_principal)
  returning id into v_id;
  update public.financial_obligations set
    outstanding_principal_paise = outstanding_principal_paise - p_principal_paise,
    interest_payable_paise = greatest(interest_payable_paise - p_interest_paise, 0),
    fees_payable_paise = greatest(fees_payable_paise - p_fee_paise, 0),
    status = case when outstanding_principal_paise - p_principal_paise = 0
                   and greatest(interest_payable_paise - p_interest_paise,0) = 0
                   and greatest(fees_payable_paise - p_fee_paise,0) = 0
                  then 'settled' else 'active' end,
    updated_at = now()
  where id = p_obligation_id;
  if v_stmt.id is not null then
    update public.obligation_statements set
      paid_paise = paid_paise + v_st_principal + v_st_interest + v_st_fee, updated_at = now()
    where id = v_stmt.id;
    update public.financial_obligations set
      statement_due_paise = v_stmt_remaining - (v_st_principal + v_st_interest + v_st_fee),
      updated_at = now() where id = p_obligation_id;
  end if;
  -- Existing-debt synchronization (ORB-192): one authoritative principal.
  if v_ob.existing_debt_id is not null then
    update public.debts set
      outstanding_paise = greatest(outstanding_paise - p_principal_paise, 0),
      settled_at = case when outstanding_paise - p_principal_paise = 0 then now() else settled_at end,
      updated_at = now() where id = v_ob.existing_debt_id;
  end if;
  -- Transactional reserve release on full settlement; released ids recorded
  -- on the settlement so reversal reactivates exactly these (ORB-194).
  if (select status from public.financial_obligations where id = p_obligation_id) = 'settled' then
    select coalesce(jsonb_agg(id), '[]'::jsonb) into v_rel_reserves
      from public.reserve_allocations where obligation_id = p_obligation_id and status = 'active';
    update public.reserve_allocations set released_paise = amount_paise, status = 'released', updated_at = now()
    where obligation_id = p_obligation_id and status = 'active';
  elsif v_statement_completed then
    -- Statement completed but unbilled liability remains: release only
    -- reserves explicitly linked to this statement (recorded for reversal).
    select coalesce(jsonb_agg(id), '[]'::jsonb) into v_rel_reserves
      from public.reserve_allocations where statement_id = v_stmt.id and status = 'active';
    update public.reserve_allocations set released_paise = amount_paise, status = 'released', updated_at = now()
    where statement_id = v_stmt.id and status = 'active';
  end if;
  v_rel_coverage := public.fi_rebalance_coverage(p_workspace_id, p_obligation_id, null);
  update public.settlement_events set released_reserve_ids = v_rel_reserves,
    released_coverage_ids = v_rel_coverage where id = v_id;
  insert into public.audit_records(workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'fi.settlement.record', 'settlement_event', v_id,
    jsonb_build_object('principal_paise', p_principal_paise, 'interest_paise', p_interest_paise, 'fee_paise', p_fee_paise));
  return v_id;
end $$;

create or replace function public.fi_reverse_settlement(
  p_workspace_id uuid, p_settlement_id uuid, p_occurred_on date, p_idempotency_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_ev record; v_ob record; v_id uuid; v_total bigint; v_tx uuid; v_existing record; v_hash text;
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  perform public.fi_require_idempotency_key(p_idempotency_key);
  perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_idempotency_key));
  v_hash := md5('fi_reversal|' || p_settlement_id || '|' || p_occurred_on);
  select id, payload_hash into v_existing from public.settlement_events
  where workspace_id = p_workspace_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash <> v_hash then raise exception 'idempotency key reused with a different payload'; end if;
    return v_existing.id;
  end if;
  select * into v_ev from public.settlement_events
  where id = p_settlement_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'settlement not found in this workspace'; end if;
  if v_ev.reversal_of_id is not null then raise exception 'a reversal cannot be reversed'; end if;
  if v_ev.status <> 'posted' then raise exception 'settlement already reversed'; end if;
  select * into v_ob from public.financial_obligations where id = v_ev.obligation_id for update;
  v_total := v_ev.principal_paise + v_ev.interest_paise + v_ev.fee_paise;
  if v_ob.direction = 'payable' then
    v_tx := public.fi_post(p_workspace_id, 'reversal', p_occurred_on, 'Repayment reversal',
      'fi:' || p_idempotency_key, v_ev.cash_account_id, v_total, v_ob.balance_account_id, -v_ev.principal_paise, v_ev.transaction_id,
      v_ob.existing_debt_id, v_ev.principal_paise, v_ev.interest_paise + v_ev.fee_paise);
  else
    v_tx := public.fi_post(p_workspace_id, 'reversal', p_occurred_on, 'Collection reversal',
      'fi:' || p_idempotency_key, v_ev.cash_account_id, -v_total, v_ob.balance_account_id, v_ev.principal_paise, v_ev.transaction_id,
      v_ob.existing_debt_id, v_ev.principal_paise, v_ev.interest_paise + v_ev.fee_paise);
  end if;
  insert into public.settlement_events(workspace_id, obligation_id, principal_paise, interest_paise,
    fee_paise, cash_account_id, transaction_id, reversal_of_id, occurred_on, idempotency_key, payload_hash, created_by,
    statement_id, statement_principal_paise, statement_interest_paise, statement_fee_paise, unbilled_principal_paise)
  values (p_workspace_id, v_ev.obligation_id, v_ev.principal_paise, v_ev.interest_paise, v_ev.fee_paise,
    v_ev.cash_account_id, v_tx, p_settlement_id, p_occurred_on, p_idempotency_key, v_hash, auth.uid(),
    v_ev.statement_id, v_ev.statement_principal_paise, v_ev.statement_interest_paise,
    v_ev.statement_fee_paise, v_ev.unbilled_principal_paise)
  returning id into v_id;
  update public.settlement_events set status = 'reversed' where id = p_settlement_id;
  -- ORB-194 complete restore: principal, deducted interest/fees, instalment
  -- allocations, reserves and coverage released by the original settlement.
  update public.financial_obligations set
    outstanding_principal_paise = outstanding_principal_paise + v_ev.principal_paise,
    interest_payable_paise = interest_payable_paise + v_ev.interest_deducted_paise,
    fees_payable_paise = fees_payable_paise + v_ev.fee_deducted_paise,
    status = 'active', updated_at = now() where id = v_ob.id;
  update public.obligation_instalments i set
    paid_principal_paise = i.paid_principal_paise - (a->>'principal_paise')::bigint,
    paid_interest_paise = i.paid_interest_paise - (a->>'interest_paise')::bigint,
    paid_fee_paise = i.paid_fee_paise - (a->>'fee_paise')::bigint
  from jsonb_array_elements(v_ev.instalment_allocation) a
  where i.id = (a->>'instalment_id')::uuid;
  -- ORB-227 statement restore from exact provenance. If the allocated
  -- statement was superseded by a later rollover, its historical paid
  -- amount is restored but it does not become current again; the reversed
  -- amount returns to unbilled relative to the new current statement and
  -- the obligation cache (current remaining) is left untouched.
  if v_ev.statement_id is not null then
    update public.obligation_statements set
      paid_paise = paid_paise - (v_ev.statement_principal_paise + v_ev.statement_interest_paise + v_ev.statement_fee_paise),
      updated_at = now() where id = v_ev.statement_id;
    if not found then raise exception 'RECONCILIATION_REQUIRED: allocated statement record missing'; end if;
    update public.financial_obligations o set
      statement_due_paise = st.billed_paise - st.paid_paise, updated_at = now()
    from public.obligation_statements st
    where o.id = v_ob.id and st.id = v_ev.statement_id and st.status = 'current';
  end if;
  -- ORB-213: reactivation must not overallocate capacity reallocated since
  -- release; conflict rejects the whole reversal atomically.
  if exists (select 1 from public.reserve_allocations r
      where r.id in (select (jsonb_array_elements_text(v_ev.released_reserve_ids))::uuid)
        and r.status = 'released' and r.restricted_account_id is not null
        and (select coalesce(sum(r2.restricted_overlap_paise),0) from public.reserve_allocations r2
             where r2.restricted_account_id = r.restricted_account_id and r2.status = 'active')
            + r.restricted_overlap_paise
            > coalesce((select balance_paise from public.account_balances
                        where account_id = r.restricted_account_id), 0)) then
    raise exception 'reversal would overallocate restricted funds already reallocated; resolve allocations first';
  end if;
  if exists (select 1 from public.coverage_allocations ca
      where ca.id in (select (jsonb_array_elements_text(v_ev.released_coverage_ids))::uuid)
        and ca.status = 'released' and ca.source_obligation_id is not null
        and (select coalesce(sum(ca2.amount_paise),0) from public.coverage_allocations ca2
             where ca2.source_obligation_id = ca.source_obligation_id and ca2.status = 'active')
            + (select coalesce(sum(ca3.amount_paise),0) from public.coverage_allocations ca3
               where ca3.source_obligation_id = ca.source_obligation_id and ca3.status = 'released'
                 and ca3.id in (select (jsonb_array_elements_text(v_ev.released_coverage_ids))::uuid))
            > public.fi_effective_protected_paise(ca.source_obligation_id)) then
    raise exception 'reversal would overallocate coverage capacity already reallocated; resolve allocations first';
  end if;
  update public.reserve_allocations set released_paise = 0, status = 'active', updated_at = now()
  where id in (select (jsonb_array_elements_text(v_ev.released_reserve_ids))::uuid)
    and status = 'released';
  update public.coverage_allocations set status = 'active'
  where id in (select (jsonb_array_elements_text(v_ev.released_coverage_ids))::uuid)
    and status = 'released';
  if v_ob.existing_debt_id is not null then
    update public.debts set outstanding_paise = outstanding_paise + v_ev.principal_paise,
      settled_at = null, updated_at = now() where id = v_ob.existing_debt_id;
  end if;
  insert into public.audit_records(workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'fi.settlement.reverse', 'settlement_event', v_id,
    jsonb_build_object('reversal_of', p_settlement_id, 'principal_paise', v_ev.principal_paise,
      'interest_paise', v_ev.interest_paise, 'fee_paise', v_ev.fee_paise));
  return v_id;
end $$;

-- ------------------------------------------------------------------ reserves/commitments
create or replace function public.fi_create_reserve(p_workspace_id uuid, p_amount_paise bigint,
  p_purpose text, p_obligation_id uuid, p_restricted_account_id uuid, p_restricted_overlap_paise bigint,
  p_idempotency_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_hash text; v_existing record;
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  perform public.fi_require_idempotency_key(p_idempotency_key);
  if p_amount_paise is null or p_amount_paise <= 0 then raise exception 'reserve amount must be > 0'; end if;
  perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_idempotency_key));
  v_hash := md5('fi_reserve|' || p_amount_paise || '|' || p_purpose || '|' || coalesce(p_obligation_id::text,'')
    || '|' || coalesce(p_restricted_account_id::text,'') || '|' || coalesce(p_restricted_overlap_paise,0));
  select id, payload_hash into v_existing from public.reserve_allocations
  where workspace_id = p_workspace_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash <> v_hash then raise exception 'idempotency key reused with a different payload'; end if;
    return v_existing.id;
  end if;
  if coalesce(p_restricted_overlap_paise,0) < 0 or coalesce(p_restricted_overlap_paise,0) > p_amount_paise then
    raise exception 'restricted overlap must be between 0 and the reserve amount';
  end if;
  if coalesce(p_restricted_overlap_paise,0) > 0 then
    if p_restricted_account_id is null then raise exception 'restricted overlap requires a restricted account'; end if;
    -- Overlap claims are bounded by the authoritative restricted balance:
    -- total active overlap on an account never exceeds its ledger balance.
    if (select coalesce(sum(restricted_overlap_paise),0) from public.reserve_allocations
        where restricted_account_id = p_restricted_account_id and status = 'active')
       + p_restricted_overlap_paise
       > coalesce((select balance_paise from public.account_balances where account_id = p_restricted_account_id), 0) then
      raise exception 'restricted overlap exceeds the restricted account balance';
    end if;
  end if;
  if p_obligation_id is not null and not exists (select 1 from public.financial_obligations
      where id = p_obligation_id and workspace_id = p_workspace_id
        and status = 'active' and direction = 'payable') then
    raise exception 'linked reserve requires an active payable obligation in this workspace';
  end if;
  insert into public.reserve_allocations(workspace_id, purpose, amount_paise, obligation_id, statement_id,
    restricted_account_id, restricted_overlap_paise, idempotency_key, payload_hash, created_by)
  values (p_workspace_id, p_purpose, p_amount_paise, p_obligation_id,
    (select id from public.obligation_statements
     where obligation_id = p_obligation_id and status = 'current'),
    p_restricted_account_id,
    coalesce(p_restricted_overlap_paise,0), p_idempotency_key, v_hash, auth.uid())
  returning id into v_id;
  return v_id;
end $$;

create or replace function public.fi_release_reserve(p_workspace_id uuid, p_reserve_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  update public.reserve_allocations set released_paise = amount_paise, status = 'released', updated_at = now()
  where id = p_reserve_id and workspace_id = p_workspace_id and status = 'active';
  if not found then raise exception 'active reserve not found'; end if;
  perform public.fi_rebalance_coverage(p_workspace_id, null, p_reserve_id);
end $$;

create or replace function public.fi_record_commitment(p_workspace_id uuid, p_occurrence_key text,
  p_label text, p_amount_paise bigint, p_due_on date, p_obligation_id uuid default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  if p_obligation_id is not null and not exists (select 1 from public.financial_obligations
      where id = p_obligation_id and workspace_id = p_workspace_id) then
    raise exception 'commitment obligation not found in this workspace';
  end if;
  insert into public.financial_commitments(workspace_id, occurrence_key, label, amount_paise, due_on, obligation_id, created_by)
  values (p_workspace_id, p_occurrence_key, p_label, p_amount_paise, p_due_on, p_obligation_id, auth.uid())
  on conflict (workspace_id, occurrence_key) do nothing returning id into v_id;
  if v_id is null then
    select id into v_id from public.financial_commitments
    where workspace_id = p_workspace_id and occurrence_key = p_occurrence_key
      and label = p_label and amount_paise = p_amount_paise and due_on = p_due_on
      and obligation_id is not distinct from p_obligation_id;
    if v_id is null then
      raise exception 'commitment occurrence % already exists with a different payload', p_occurrence_key;
    end if;
  end if;
  return v_id;
end $$;

-- Coverage capacity is capped under row locks: total active coverage from a
-- source never exceeds its protected amount; commitment coverage never
-- exceeds the commitment amount.
create or replace function public.fi_allocate_coverage(p_workspace_id uuid, p_commitment_id uuid,
  p_source_obligation_id uuid, p_source_reserve_id uuid, p_amount_paise bigint)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_commit record; v_capacity bigint; v_used bigint; v_id uuid;
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  if (p_source_obligation_id is null) = (p_source_reserve_id is null) then
    raise exception 'exactly one coverage source is required';
  end if;
  if p_amount_paise is null or p_amount_paise <= 0 then raise exception 'coverage amount must be > 0'; end if;
  select * into v_commit from public.financial_commitments
  where id = p_commitment_id and workspace_id = p_workspace_id and status = 'upcoming' for update;
  if not found then raise exception 'upcoming commitment not found in this workspace'; end if;
  if p_source_obligation_id is not null then
    perform 1 from public.financial_obligations
      where id = p_source_obligation_id and workspace_id = p_workspace_id
        and status = 'active' and direction = 'payable' for update;
    if not found then raise exception 'coverage source obligation is settled, inactive, receivable, or in another workspace'; end if;
    v_capacity := public.fi_effective_protected_paise(p_source_obligation_id, v_commit.due_on);
  else
    -- Obligation-linked reserves sit inside the obligation deduction; using
    -- them as a separate coverage pool would double-count the same funds.
    if exists (select 1 from public.reserve_allocations
        where id = p_source_reserve_id and workspace_id = p_workspace_id
          and obligation_id is not null) then
      raise exception 'coverage from an obligation-linked reserve must be allocated against its obligation';
    end if;
    select amount_paise - released_paise into v_capacity from public.reserve_allocations
      where id = p_source_reserve_id and workspace_id = p_workspace_id and status = 'active' for update;
  end if;
  if v_capacity is null then raise exception 'coverage source not found or not active'; end if;
  select coalesce(sum(amount_paise),0) into v_used from public.coverage_allocations
  where status = 'active' and ((p_source_obligation_id is not null and source_obligation_id = p_source_obligation_id)
     or (p_source_reserve_id is not null and source_reserve_id = p_source_reserve_id));
  if v_used + p_amount_paise > v_capacity then
    raise exception 'coverage % exceeds source capacity % (already used %)', p_amount_paise, v_capacity, v_used;
  end if;
  select coalesce(sum(amount_paise),0) into v_used from public.coverage_allocations
  where commitment_id = p_commitment_id and status = 'active';
  if v_used + p_amount_paise > v_commit.amount_paise then
    raise exception 'coverage exceeds commitment amount';
  end if;
  insert into public.coverage_allocations(workspace_id, commitment_id, source_obligation_id, source_reserve_id, amount_paise, created_by)
  values (p_workspace_id, p_commitment_id, p_source_obligation_id, p_source_reserve_id, p_amount_paise, auth.uid())
  returning id into v_id;
  return v_id;
end $$;

-- Owner-only coverage release: the documented way to resolve a reversal
-- reactivation conflict (ORB-223) without direct table writes.
create or replace function public.fi_release_coverage(p_workspace_id uuid, p_coverage_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  update public.coverage_allocations set status = 'released'
  where id = p_coverage_id and workspace_id = p_workspace_id and status = 'active';
  if not found then raise exception 'active coverage allocation not found in this workspace'; end if;
  insert into public.audit_records(workspace_id, actor_id, action, entity_type, entity_id)
  values (p_workspace_id, auth.uid(), 'fi.coverage.release', 'coverage_allocation', p_coverage_id);
end $$;
revoke execute on function public.fi_release_coverage(uuid,uuid) from public, anon;
grant execute on function public.fi_release_coverage(uuid,uuid) to authenticated;

create or replace function public.fi_record_promise(p_workspace_id uuid, p_obligation_id uuid,
  p_amount_paise bigint, p_promised_on date, p_note text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_contact uuid;
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  select contact_id into v_contact from public.financial_obligations
  where id = p_obligation_id and workspace_id = p_workspace_id;
  if not found then raise exception 'obligation not found in this workspace'; end if;
  if p_amount_paise is null or p_amount_paise <= 0 then raise exception 'promise amount must be > 0'; end if;
  insert into public.payment_promises(workspace_id, obligation_id, contact_id, amount_paise, promised_on, note, created_by)
  values (p_workspace_id, p_obligation_id, v_contact, p_amount_paise, p_promised_on,
    nullif(btrim(coalesce(p_note,'')),''), auth.uid())
  returning id into v_id;
  return v_id;
end $$;

-- Reconciliation: cache vs authoritative ledger balance. Returns mismatches.
create or replace function public.fi_reconcile_obligations(p_workspace_id uuid)
returns table(obligation_id uuid, cached_paise bigint, ledger_paise bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.fi_require_personal_owner(p_workspace_id, true);
  return query
  select o.id, o.outstanding_principal_paise,
    case when o.direction = 'payable' then -coalesce(sum(e.amount_paise),0)
         else coalesce(sum(e.amount_paise),0) end::bigint
  from public.financial_obligations o
  left join public.entries e on e.account_id = o.balance_account_id
  where o.workspace_id = p_workspace_id
  group by o.id, o.outstanding_principal_paise, o.direction
  having o.outstanding_principal_paise <>
    case when o.direction = 'payable' then -coalesce(sum(e.amount_paise),0)
         else coalesce(sum(e.amount_paise),0) end;
end $$;

-- Read-only trusted snapshot for the deterministic engine. Structured inputs
-- only; never a client-supplied Safe-to-Spend value.
create or replace function public.fi_truebalance_snapshot(p_workspace_id uuid, p_as_of date, p_horizon_end date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v jsonb; v_mismatches jsonb;
begin
  perform public.fi_require_personal_owner(p_workspace_id, true);
  if p_horizon_end < p_as_of then raise exception 'horizon end precedes calculation date'; end if;
  -- Reconciliation across ALL obligations incl. existing-debt linked:
  -- cache vs authoritative ledger balance of the balance account.
  select coalesce(jsonb_agg(jsonb_build_object('obligationId', o.id,
      'cachedPaise', o.outstanding_principal_paise, 'ledgerPaise', led.bal)), '[]'::jsonb)
  into v_mismatches
  from public.financial_obligations o
  cross join lateral (select case when o.direction='payable'
      then -coalesce(sum(e.amount_paise),0) else coalesce(sum(e.amount_paise),0) end::bigint bal
    from public.entries e where e.account_id = o.balance_account_id) led
  where o.workspace_id = p_workspace_id and o.status = 'active'
    and o.outstanding_principal_paise <> led.bal;
  select jsonb_build_object(
    'snapshotMode', 'trusted_workspace', 'workspaceId', p_workspace_id, 'workspaceType', 'personal',
    'asOf', p_as_of, 'horizonEnd', p_horizon_end,
    'reconciliation', jsonb_build_object(
      'status', case when jsonb_array_length(v_mismatches) = 0 then 'ok' else 'discrepancy' end,
      'mismatches', v_mismatches),
    'accounts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', a.id, 'workspaceId', a.workspace_id,
        'kind', case when a.account_type = 'receivable' then 'receivable' else a.account_type end,
        'grossPaise', coalesce(b.balance_paise,0),
        'restrictedPaise', coalesce((select sum(r.restricted_overlap_paise)
          from public.reserve_allocations r
          where r.restricted_account_id = a.id and r.status = 'active'), 0),
        'eligible', a.account_type in ('cash','bank','wallet','savings')))
      from public.financial_accounts a
      left join public.account_balances b on b.account_id = a.id
      where a.workspace_id = p_workspace_id and a.archived_at is null), '[]'::jsonb),
    'obligations', coalesce((select jsonb_agg(jsonb_build_object(
        'id', o.id, 'workspaceId', o.workspace_id, 'classification', o.classification,
        'protectionMode', o.protection_mode, 'sourceDebtId', o.existing_debt_id,
        'outstandingPaise', o.outstanding_principal_paise,
        'interestPayablePaise', o.interest_payable_paise, 'feesPayablePaise', o.fees_payable_paise,
        'protectedPaise', o.protected_paise,
        'overduePaise', greatest(coalesce((select sum((i.principal_paise - i.paid_principal_paise)
            + (i.interest_paise - i.paid_interest_paise) + (i.fee_paise - i.paid_fee_paise))
          from public.obligation_instalments i
          where i.obligation_id = o.id and i.due_on < p_as_of), 0),
          case when o.protection_mode = 'statement' and o.statement_due_on is not null
                    and o.statement_due_on < p_as_of
               then coalesce(o.statement_due_paise,0) else 0 end),
        'instalments', coalesce((select jsonb_agg(jsonb_build_object(
            'id', i.id, 'dueOn', i.due_on,
            'amountPaise', i.principal_paise + i.interest_paise + i.fee_paise,
            'principalPaise', i.principal_paise, 'interestPaise', i.interest_paise,
            'feePaise', i.fee_paise,
            'paidPaise', i.paid_principal_paise + i.paid_interest_paise + i.paid_fee_paise)
            order by i.due_on, i.sequence_no)
          from public.obligation_instalments i where i.obligation_id = o.id), '[]'::jsonb),
        'statementDuePaise', o.statement_due_paise, 'statementDueOn', o.statement_due_on,
        'statementId', (select st.id from public.obligation_statements st
          where st.obligation_id = o.id and st.status = 'current'),
        'statementBilledPaise', (select st.billed_paise from public.obligation_statements st
          where st.obligation_id = o.id and st.status = 'current'),
        'statementPaidPaise', (select st.paid_paise from public.obligation_statements st
          where st.obligation_id = o.id and st.status = 'current'),
        'unbilledPaise', case when o.protection_mode = 'statement'
          then greatest(o.outstanding_principal_paise + o.interest_payable_paise
                        + o.fees_payable_paise - coalesce(o.statement_due_paise,0), 0) end,
        'scheduleStatus', case when o.schedule_completeness = 'verified_empty' then 'verified_empty'
                               when exists (select 1 from public.obligation_instalments i where i.obligation_id = o.id)
                                 then 'available' else 'unavailable' end,
        'scheduleCompleteness', o.schedule_completeness, 'scheduleCompleteThrough', o.schedule_complete_through))
      from public.financial_obligations o
      where o.workspace_id = p_workspace_id and o.direction = 'payable' and o.status = 'active'), '[]'::jsonb),
    'reserves', coalesce((select jsonb_agg(jsonb_build_object(
        'id', r.id, 'workspaceId', r.workspace_id, 'amountPaise', r.amount_paise - r.released_paise,
        'status', r.status, 'obligationId', r.obligation_id, 'purpose', r.purpose,
        'sourceId', r.id,
        'restrictedAccountId', case when r.status='active' then r.restricted_account_id end,
        'restrictedOverlapPaise', case when r.status='active' then r.restricted_overlap_paise else 0 end))
      from public.reserve_allocations r where r.workspace_id = p_workspace_id), '[]'::jsonb),
    'commitments', coalesce((select jsonb_agg(jsonb_build_object(
        'id', c.id, 'workspaceId', c.workspace_id, 'occurrenceId', c.occurrence_key,
        'amountPaise', c.amount_paise, 'dueOn', c.due_on,
        'coverageAllocations', coalesce((select jsonb_agg(jsonb_build_object(
            'sourceObligationId', ca.source_obligation_id, 'sourceReserveId', ca.source_reserve_id,
            'amountPaise', ca.amount_paise) order by ca.created_at, ca.id)
          from public.coverage_allocations ca
          where ca.commitment_id = c.id and ca.status = 'active'), '[]'::jsonb)))
      from public.financial_commitments c
      where c.workspace_id = p_workspace_id and c.status = 'upcoming'), '[]'::jsonb))
  into v;
  return v;
end $$;


-- Edit contact (Phase D): owner-only, archived contact/workspace blocked,
-- before/after audit. Duplicate names remain allowed; never auto-merged.
create or replace function public.fi_update_contact(p_workspace_id uuid, p_contact_id uuid,
  p_name text, p_phone text default null, p_email text default null, p_notes text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_before record;
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  select * into v_before from public.personal_contacts
  where id = p_contact_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'contact not found in this workspace'; end if;
  if v_before.archived_at is not null then raise exception 'archived contact cannot be edited'; end if;
  update public.personal_contacts set
    display_name = btrim(p_name),
    phone = nullif(btrim(coalesce(p_phone,'')),''),
    email = nullif(btrim(coalesce(p_email,'')),''),
    notes = nullif(btrim(coalesce(p_notes,'')),''),
    updated_at = now()
  where id = p_contact_id;
  insert into public.audit_records(workspace_id, actor_id, action, entity_type, entity_id, before, after)
  values (p_workspace_id, auth.uid(), 'fi.contact.update', 'personal_contact', p_contact_id,
    jsonb_build_object('display_name', v_before.display_name, 'phone', v_before.phone, 'email', v_before.email),
    jsonb_build_object('display_name', btrim(p_name),
      'phone', nullif(btrim(coalesce(p_phone,'')),''), 'email', nullif(btrim(coalesce(p_email,'')),'')));
end $$;

-- Contact transaction timeline (Phase D): read-only, owner-only, allowed on
-- archived workspace (read/export). Obligations, settlements (incl.
-- reversals) and promises for this contact, oldest first. Payable and
-- receivable events keep their direction; nothing is netted.
create or replace function public.fi_contact_timeline(p_workspace_id uuid, p_contact_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v jsonb;
begin
  perform public.fi_require_personal_owner(p_workspace_id, true);
  if not exists (select 1 from public.personal_contacts
                 where id = p_contact_id and workspace_id = p_workspace_id) then
    raise exception 'contact not found in this workspace';
  end if;
  select coalesce(jsonb_agg(e order by e->>'at', e->>'kind'), '[]'::jsonb) into v from (
    select jsonb_build_object('kind','obligation_created','event_id',o.id,'obligation_id',o.id,
      'direction',o.direction,'classification',o.classification,'status',o.status,
      'amount_paise',o.principal_paise,'outstanding_paise',o.outstanding_principal_paise,
      'at',o.created_at) e
    from public.financial_obligations o
    where o.workspace_id = p_workspace_id and o.contact_id = p_contact_id
    union all
    select jsonb_build_object('kind', case when se.reversal_of_id is null then 'settlement' else 'settlement_reversal' end,
      'event_id',se.id,'obligation_id',se.obligation_id,'direction',o.direction,'status',se.status,
      'principal_paise',se.principal_paise,'interest_paise',se.interest_paise,'fee_paise',se.fee_paise,
      'amount_paise',se.principal_paise+se.interest_paise+se.fee_paise,'at',se.created_at)
    from public.settlement_events se
    join public.financial_obligations o on o.id = se.obligation_id
    where se.workspace_id = p_workspace_id and o.contact_id = p_contact_id
    union all
    select jsonb_build_object('kind','payment_promise','event_id',pp.id,'obligation_id',pp.obligation_id,
      'status',pp.status,'amount_paise',pp.amount_paise,'promised_on',pp.promised_on,'at',pp.created_at)
    from public.payment_promises pp
    where pp.workspace_id = p_workspace_id and pp.contact_id = p_contact_id
  ) events;
  return v;
end $$;

-- Update payment promise (Phase D): owner-only; only a still-'promised'
-- promise can change (kept/broken/cancelled are immutable history).
-- Amount/date/note editable; status may move promised -> kept|broken|cancelled.
create or replace function public.fi_update_promise(p_workspace_id uuid, p_promise_id uuid,
  p_amount_paise bigint, p_promised_on date, p_status text default null, p_note text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_before record;
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  if p_amount_paise is null or p_amount_paise <= 0 then raise exception 'promise amount must be > 0'; end if;
  if p_status is not null and p_status not in ('promised','kept','broken','cancelled') then
    raise exception 'invalid promise status (%)', p_status;
  end if;
  select * into v_before from public.payment_promises
  where id = p_promise_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'promise not found in this workspace'; end if;
  if v_before.status <> 'promised' then
    raise exception 'promise is % and can no longer be edited', v_before.status;
  end if;
  update public.payment_promises set
    amount_paise = p_amount_paise, promised_on = p_promised_on,
    status = coalesce(p_status, status),
    note = nullif(btrim(coalesce(p_note,'')),''),
    updated_at = now()
  where id = p_promise_id;
  insert into public.audit_records(workspace_id, actor_id, action, entity_type, entity_id, before, after)
  values (p_workspace_id, auth.uid(), 'fi.promise.update', 'payment_promise', p_promise_id,
    jsonb_build_object('amount_paise', v_before.amount_paise, 'promised_on', v_before.promised_on, 'status', v_before.status),
    jsonb_build_object('amount_paise', p_amount_paise, 'promised_on', p_promised_on,
      'status', coalesce(p_status, v_before.status)));
end $$;

revoke execute on function
  public.fi_create_contact(uuid,text,text,text), public.fi_archive_contact(uuid,uuid),
  public.fi_update_contact(uuid,uuid,text,text,text,text), public.fi_contact_timeline(uuid,uuid),
  public.fi_update_promise(uuid,uuid,bigint,date,text,text),
  public.fi_contact_summary(uuid,uuid),
  public.fi_create_obligation(uuid,text,bigint,uuid,uuid,boolean,date,text,text,uuid,date),
  public.fi_record_settlement(uuid,uuid,uuid,bigint,bigint,bigint,date,text),
  public.fi_reverse_settlement(uuid,uuid,date,text),
  public.fi_create_reserve(uuid,bigint,text,uuid,uuid,bigint,text),
  public.fi_release_reserve(uuid,uuid),
  public.fi_record_commitment(uuid,text,text,bigint,date,uuid),
  public.fi_allocate_coverage(uuid,uuid,uuid,uuid,bigint),
  public.fi_record_promise(uuid,uuid,bigint,date,text),
  public.fi_reconcile_obligations(uuid),
  public.fi_truebalance_snapshot(uuid,date,date)
  from public, anon;
grant execute on function
  public.fi_create_contact(uuid,text,text,text), public.fi_archive_contact(uuid,uuid),
  public.fi_update_contact(uuid,uuid,text,text,text,text), public.fi_contact_timeline(uuid,uuid),
  public.fi_update_promise(uuid,uuid,bigint,date,text,text),
  public.fi_contact_summary(uuid,uuid),
  public.fi_create_obligation(uuid,text,bigint,uuid,uuid,boolean,date,text,text,uuid,date),
  public.fi_record_settlement(uuid,uuid,uuid,bigint,bigint,bigint,date,text),
  public.fi_reverse_settlement(uuid,uuid,date,text),
  public.fi_create_reserve(uuid,bigint,text,uuid,uuid,bigint,text),
  public.fi_release_reserve(uuid,uuid),
  public.fi_record_commitment(uuid,text,text,bigint,date,uuid),
  public.fi_allocate_coverage(uuid,uuid,uuid,uuid,bigint),
  public.fi_record_promise(uuid,uuid,bigint,date,text),
  public.fi_reconcile_obligations(uuid),
  public.fi_truebalance_snapshot(uuid,date,date)
  to authenticated;

-- ------------------------------------------------------------------ ORB-195 schedule lifecycle
create or replace function public.fi_create_instalment_schedule(
  p_workspace_id uuid, p_obligation_id uuid, p_instalments jsonb,
  p_complete_through date default null)
returns int language plpgsql security definer set search_path = '' as $$
declare v_ob record; v_item jsonb; v_count int := 0; v_max_due date; v_seq int;
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  select * into v_ob from public.financial_obligations
  where id = p_obligation_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'obligation not found in this workspace'; end if;
  if jsonb_typeof(p_instalments) <> 'array' or jsonb_array_length(p_instalments) = 0 then
    raise exception 'schedule must be a non-empty array (use verified-empty marking for a checked empty schedule)';
  end if;
  if exists (select 1 from public.obligation_instalments where obligation_id = p_obligation_id) then
    raise exception 'instalment schedule already exists for this obligation';
  end if;
  for v_item in select * from jsonb_array_elements(p_instalments) loop
    v_seq := (v_item->>'sequence_no')::int;
    if v_seq is null or v_seq <= 0 then raise exception 'instalment sequence_no must be > 0'; end if;
    if (v_item->>'due_on') is null then raise exception 'instalment due_on is required'; end if;
    insert into public.obligation_instalments(workspace_id, obligation_id, sequence_no, due_on,
      principal_paise, interest_paise, fee_paise)
    values (p_workspace_id, p_obligation_id, v_seq, (v_item->>'due_on')::date,
      coalesce((v_item->>'principal_paise')::bigint,0),
      coalesce((v_item->>'interest_paise')::bigint,0),
      coalesce((v_item->>'fee_paise')::bigint,0));
    v_count := v_count + 1;
    v_max_due := greatest(coalesce(v_max_due, (v_item->>'due_on')::date), (v_item->>'due_on')::date);
  end loop;
  update public.financial_obligations set
    schedule_completeness = 'complete',
    schedule_complete_through = coalesce(p_complete_through, v_max_due),
    updated_at = now() where id = p_obligation_id;
  insert into public.audit_records(workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'fi.schedule.create', 'financial_obligation', p_obligation_id,
    jsonb_build_object('instalments', v_count, 'complete_through', coalesce(p_complete_through, v_max_due)));
  return v_count;
end $$;

create or replace function public.fi_mark_schedule_verified_empty(
  p_workspace_id uuid, p_obligation_id uuid, p_complete_through date)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  if exists (select 1 from public.obligation_instalments where obligation_id = p_obligation_id) then
    raise exception 'schedule has instalments; it is not verified-empty';
  end if;
  update public.financial_obligations set schedule_completeness = 'verified_empty',
    schedule_complete_through = p_complete_through, updated_at = now()
  where id = p_obligation_id and workspace_id = p_workspace_id;
  if not found then raise exception 'obligation not found in this workspace'; end if;
end $$;

-- Explicit protection policy (ORB-189 snapshot contract completeness).
create or replace function public.fi_set_protection(
  p_workspace_id uuid, p_obligation_id uuid, p_protection_mode text,
  p_protected_paise bigint default null, p_statement_due_paise bigint default null,
  p_statement_due_on date default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_ob record; v_stmt record;
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  if p_protection_mode not in ('full','explicit_partial','schedule','statement','accelerated') then
    raise exception 'invalid protection mode (%)', p_protection_mode;
  end if;
  if p_protection_mode = 'explicit_partial' and p_protected_paise is null then
    raise exception 'explicit_partial protection requires protected_paise';
  end if;
  if p_protection_mode = 'statement' and p_statement_due_paise is null then
    raise exception 'statement protection requires statement_due_paise';
  end if;
  select * into v_ob from public.financial_obligations
  where id = p_obligation_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'obligation not found in this workspace'; end if;
  if p_protection_mode = 'statement' then
    if p_statement_due_paise < 0 or p_statement_due_paise >
       v_ob.outstanding_principal_paise + v_ob.interest_payable_paise + v_ob.fees_payable_paise then
      raise exception 'RECONCILIATION_REQUIRED: statement due % exceeds total payable', p_statement_due_paise;
    end if;
    select * into v_stmt from public.obligation_statements
    where obligation_id = p_obligation_id and status = 'current' for update;
    if not found then
      insert into public.obligation_statements(workspace_id, obligation_id, billed_paise,
        statement_on, due_on, idempotency_key, payload_hash, created_by)
      values (p_workspace_id, p_obligation_id, p_statement_due_paise, current_date,
        p_statement_due_on, 'fi-set-protection:' || p_obligation_id::text,
        md5('fi_statement_initial|' || p_obligation_id || '|' || p_statement_due_paise), auth.uid());
    elsif v_stmt.paid_paise = 0 then
      -- Pre-payment correction only; history with payments is immutable here.
      update public.obligation_statements set billed_paise = p_statement_due_paise,
        due_on = p_statement_due_on, updated_at = now() where id = v_stmt.id;
    elsif p_statement_due_paise <> v_stmt.billed_paise - v_stmt.paid_paise
          or p_statement_due_on is distinct from v_stmt.due_on then
      raise exception 'RECONCILIATION_REQUIRED: statement already has allocated payments; use fi_record_statement for rollover instead of overwriting history';
    end if;
  end if;
  update public.financial_obligations set protection_mode = p_protection_mode,
    protected_paise = p_protected_paise,
    statement_due_paise = case when p_protection_mode = 'statement' then p_statement_due_paise
                               else statement_due_paise end,
    statement_due_on = case when p_protection_mode = 'statement' then p_statement_due_on
                            else statement_due_on end,
    updated_at = now()
  where id = p_obligation_id;
end $$;

-- ORB-227 statement rollover: billed amount is the NEW current statement
-- remaining (authoritative, includes any carried unpaid amount the issuer
-- rebilled). Previous current statement is superseded, never overwritten.
create or replace function public.fi_record_statement(
  p_workspace_id uuid, p_obligation_id uuid, p_billed_paise bigint,
  p_statement_on date, p_due_on date, p_idempotency_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_ob record; v_id uuid; v_hash text; v_existing record;
begin
  perform public.fi_require_personal_owner(p_workspace_id);
  perform public.fi_require_idempotency_key(p_idempotency_key);
  if p_billed_paise is null or p_billed_paise < 0 then raise exception 'billed amount must be >= 0'; end if;
  if p_statement_on is null then raise exception 'statement date is required'; end if;
  if p_due_on is not null and p_due_on < p_statement_on then
    raise exception 'statement due date precedes statement date';
  end if;
  perform pg_advisory_xact_lock(hashtext(p_workspace_id::text), hashtext(p_idempotency_key));
  v_hash := md5('fi_statement|' || p_obligation_id || '|' || p_billed_paise || '|' ||
    p_statement_on || '|' || coalesce(p_due_on::text,''));
  select id, payload_hash into v_existing from public.obligation_statements
  where workspace_id = p_workspace_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash <> v_hash then raise exception 'idempotency key reused with a different payload'; end if;
    return v_existing.id;
  end if;
  select * into v_ob from public.financial_obligations
  where id = p_obligation_id and workspace_id = p_workspace_id for update;
  if not found then raise exception 'obligation not found in this workspace'; end if;
  if v_ob.direction <> 'payable' then raise exception 'statements apply to payable obligations only'; end if;
  if v_ob.classification not in ('credit_card_statement','other') then
    raise exception 'statement recording requires credit_card_statement classification';
  end if;
  if p_billed_paise > v_ob.outstanding_principal_paise + v_ob.interest_payable_paise + v_ob.fees_payable_paise then
    raise exception 'RECONCILIATION_REQUIRED: billed statement % exceeds total payable %',
      p_billed_paise, v_ob.outstanding_principal_paise + v_ob.interest_payable_paise + v_ob.fees_payable_paise;
  end if;
  update public.obligation_statements set status = 'superseded',
    superseded_remaining_paise = billed_paise - paid_paise, updated_at = now()
  where obligation_id = p_obligation_id and status = 'current';
  insert into public.obligation_statements(workspace_id, obligation_id, billed_paise,
    statement_on, due_on, idempotency_key, payload_hash, created_by)
  values (p_workspace_id, p_obligation_id, p_billed_paise, p_statement_on, p_due_on,
    p_idempotency_key, v_hash, auth.uid()) returning id into v_id;
  update public.financial_obligations set protection_mode = 'statement',
    statement_due_paise = p_billed_paise, statement_due_on = p_due_on, updated_at = now()
  where id = p_obligation_id;
  insert into public.audit_records(workspace_id, actor_id, action, entity_type, entity_id, after)
  values (p_workspace_id, auth.uid(), 'fi.statement.record', 'obligation_statement', v_id,
    jsonb_build_object('obligation_id', p_obligation_id, 'billed_paise', p_billed_paise,
      'statement_on', p_statement_on, 'due_on', p_due_on));
  return v_id;
end $$;
revoke execute on function public.fi_record_statement(uuid,uuid,bigint,date,date,text) from public, anon;
grant execute on function public.fi_record_statement(uuid,uuid,bigint,date,date,text) to authenticated;

-- ORB-192 existing-debt synchronization trigger: payments recorded through
-- the existing Money debt operation (record_debt_payment / its reversal)
-- update debts.outstanding_paise; keep the linked obligation cache in step
-- so there is one authoritative principal across both interfaces.
create or replace function public.fi_sync_obligation_from_debt()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.outstanding_paise is distinct from old.outstanding_paise then
    update public.financial_obligations set
      outstanding_principal_paise = new.outstanding_paise,
      status = case when new.outstanding_paise = 0
                     and interest_payable_paise = 0 and fees_payable_paise = 0
                    then 'settled' else 'active' end,
      updated_at = now()
    where existing_debt_id = new.id
      and outstanding_principal_paise is distinct from new.outstanding_paise;
  end if;
  return new;
end $$;
drop trigger if exists debts_fi_sync on public.debts;
create trigger debts_fi_sync after update of outstanding_paise on public.debts
  for each row execute function public.fi_sync_obligation_from_debt();

revoke execute on function
  public.fi_create_instalment_schedule(uuid,uuid,jsonb,date),
  public.fi_mark_schedule_verified_empty(uuid,uuid,date),
  public.fi_set_protection(uuid,uuid,text,bigint,bigint,date)
  from public, anon;
grant execute on function
  public.fi_create_instalment_schedule(uuid,uuid,jsonb,date),
  public.fi_mark_schedule_verified_empty(uuid,uuid,date),
  public.fi_set_protection(uuid,uuid,text,bigint,bigint,date)
  to authenticated;

-- ------------------------------------------------------------------ ORB-210/214
-- Legacy Money debt payments (record_debt_payment) insert a debt_payment
-- transaction with principal/interest split, then update debts. Sync the
-- linked obligation's instalment components + interest payable at
-- transaction insert, so a paid instalment is never still protected as
-- unpaid. FI settlements post with 'fi:' idempotency keys and allocate
-- themselves; they are excluded here to prevent double allocation.
create or replace function public.fi_sync_obligation_from_legacy_payment()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_ob record; v_principal bigint; v_interest bigint; v_alloc jsonb;
  v_int_deducted bigint; v_rel_reserves jsonb := '[]'::jsonb; v_rel_coverage jsonb := '[]'::jsonb;
  v_stmt record; v_left bigint; v_st_principal bigint := 0; v_st_interest bigint := 0;
  v_unbilled bigint := 0; v_stmt_completed boolean := false;
begin
  if new.type <> 'debt_payment' or new.debt_id is null
     or coalesce(new.idempotency_key,'') like 'fi:%' then
    return new;
  end if;
  select * into v_ob from public.financial_obligations
  where existing_debt_id = new.debt_id and workspace_id = new.workspace_id
  for update;
  if not found then return new; end if;
  v_principal := coalesce(new.principal_paise, 0);
  v_interest := coalesce(new.interest_paise, 0);
  -- ORB-222: capture exact provenance at payment time (allocation,
  -- interest actually deducted, reserves/coverage released) so a later
  -- legacy reversal restores this payment exactly. Legacy payments carry
  -- no fee component; fee allocations are untouched.
  v_alloc := public.fi_allocate_instalments(v_ob.id, v_principal, v_interest, 0);
  -- ORB-227 legacy statement allocation, same deterministic order as FI
  -- settlements (interest, then principal; excess principal unbilled).
  select * into v_stmt from public.obligation_statements
  where obligation_id = v_ob.id and status = 'current' for update;
  if found then
    if v_ob.statement_due_paise is distinct from v_stmt.billed_paise - v_stmt.paid_paise then
      raise exception 'RECONCILIATION_REQUIRED: statement cache disagrees with current statement remaining';
    end if;
    v_left := v_stmt.billed_paise - v_stmt.paid_paise;
    v_st_interest := least(v_interest, v_left); v_left := v_left - v_st_interest;
    v_st_principal := least(v_principal, v_left); v_left := v_left - v_st_principal;
    v_unbilled := v_principal - v_st_principal;
    v_stmt_completed := (v_stmt.billed_paise - v_stmt.paid_paise) > 0 and v_left = 0;
    update public.obligation_statements set paid_paise = paid_paise + v_st_interest + v_st_principal,
      updated_at = now() where id = v_stmt.id;
  elsif v_ob.protection_mode = 'statement' or v_ob.classification = 'credit_card_statement' then
    raise exception 'RECONCILIATION_REQUIRED: statement obligation has no recorded current statement; legacy allocation is never estimated';
  end if;
  v_int_deducted := least(v_interest, v_ob.interest_payable_paise);
  update public.financial_obligations set
    outstanding_principal_paise = greatest(outstanding_principal_paise - v_principal, 0),
    interest_payable_paise = greatest(interest_payable_paise - v_interest, 0),
    status = case when greatest(outstanding_principal_paise - v_principal,0) = 0
                   and greatest(interest_payable_paise - v_interest,0) = 0
                   and fees_payable_paise = 0
                  then 'settled' else 'active' end,
    statement_due_paise = case when v_stmt.id is not null
      then (v_stmt.billed_paise - v_stmt.paid_paise) - v_st_interest - v_st_principal
      else statement_due_paise end,
    updated_at = now()
  where id = v_ob.id;
  if (select status from public.financial_obligations where id = v_ob.id) = 'settled' then
    select coalesce(jsonb_agg(id), '[]'::jsonb) into v_rel_reserves
      from public.reserve_allocations where obligation_id = v_ob.id and status = 'active';
    update public.reserve_allocations set released_paise = amount_paise, status = 'released', updated_at = now()
    where obligation_id = v_ob.id and status = 'active';
  elsif v_stmt_completed then
    select coalesce(jsonb_agg(id), '[]'::jsonb) into v_rel_reserves
      from public.reserve_allocations where statement_id = v_stmt.id and status = 'active';
    update public.reserve_allocations set released_paise = amount_paise, status = 'released', updated_at = now()
    where statement_id = v_stmt.id and status = 'active';
  end if;
  v_rel_coverage := public.fi_rebalance_coverage(new.workspace_id, v_ob.id, null);
  insert into public.fi_legacy_payment_sync(workspace_id, transaction_id, obligation_id,
    principal_paise, interest_paise, interest_deducted_paise, instalment_allocation,
    statement_id, statement_principal_paise, statement_interest_paise, unbilled_principal_paise,
    released_reserve_ids, released_coverage_ids)
  values (new.workspace_id, new.id, v_ob.id, v_principal, v_interest, v_int_deducted,
    v_alloc, v_stmt.id, v_st_principal, v_st_interest, v_unbilled,
    v_rel_reserves, v_rel_coverage);
  insert into public.audit_records(workspace_id, actor_id, action, entity_type, entity_id, after)
  values (new.workspace_id, auth.uid(), 'fi.legacy_payment.sync', 'financial_obligation', v_ob.id,
    jsonb_build_object('transaction_id', new.id, 'principal_paise', v_principal,
      'interest_paise', v_interest, 'instalment_allocation', v_alloc));
  return new;
end $$;
drop trigger if exists transactions_fi_legacy_sync on public.transactions;
create trigger transactions_fi_legacy_sync after insert on public.transactions
  for each row execute function public.fi_sync_obligation_from_legacy_payment();

-- ORB-222 legacy reversal integration. public.reverse_transaction inserts a
-- 'reversal' transaction (negated entries), marks the original reversed and
-- restores debts.outstanding_paise. This trigger restores the FI side from
-- recorded provenance only. Raising here rolls back the whole reversal
-- atomically, including the ledger entries.
create or replace function public.fi_sync_obligation_from_legacy_reversal()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_orig record; v_ob record; v_prov record;
begin
  if new.type <> 'reversal' or new.reversal_of_id is null
     or coalesce(new.idempotency_key,'') like 'fi:%' then
    return new;
  end if;
  select * into v_orig from public.transactions where id = new.reversal_of_id;
  if not found then return new; end if;
  -- An FI-managed settlement must be reversed through fi_reverse_settlement;
  -- the legacy pathway cannot restore its settlement/reserve/coverage state.
  if exists (select 1 from public.settlement_events
             where transaction_id = v_orig.id and reversal_of_id is null) then
    raise exception 'FI-managed settlement must be reversed through fi_reverse_settlement, not reverse_transaction';
  end if;
  if v_orig.type <> 'debt_payment' or v_orig.debt_id is null then return new; end if;
  select * into v_ob from public.financial_obligations
  where existing_debt_id = v_orig.debt_id and workspace_id = new.workspace_id
  for update;
  if not found then return new; end if; -- pure legacy debt, no FI state
  select * into v_prov from public.fi_legacy_payment_sync
  where transaction_id = v_orig.id for update;
  if not found then
    raise exception 'exact allocation provenance unavailable for this legacy payment (recorded before FI synchronization); reversal blocked rather than reconstructed by assumption';
  end if;
  if v_prov.restored_at is not null then
    raise exception 'legacy payment already restored by reversal %; duplicate restoration rejected', v_prov.reversal_transaction_id;
  end if;
  -- Restore obligation + instalments exactly from provenance.
  update public.obligation_instalments i set
    paid_principal_paise = i.paid_principal_paise - (a->>'principal_paise')::bigint,
    paid_interest_paise = i.paid_interest_paise - (a->>'interest_paise')::bigint,
    paid_fee_paise = i.paid_fee_paise - (a->>'fee_paise')::bigint
  from jsonb_array_elements(v_prov.instalment_allocation) a
  where i.id = (a->>'instalment_id')::uuid;
  update public.financial_obligations set
    outstanding_principal_paise = outstanding_principal_paise + v_prov.principal_paise,
    interest_payable_paise = interest_payable_paise + v_prov.interest_deducted_paise,
    status = 'active', updated_at = now()
  where id = v_ob.id;
  if v_prov.statement_id is not null then
    update public.obligation_statements set
      paid_paise = paid_paise - v_prov.statement_principal_paise - v_prov.statement_interest_paise,
      updated_at = now() where id = v_prov.statement_id;
    update public.financial_obligations o set
      statement_due_paise = st.billed_paise - st.paid_paise, updated_at = now()
    from public.obligation_statements st
    where o.id = v_ob.id and st.id = v_prov.statement_id and st.status = 'current';
  end if;
  -- Reactivation conflicts (capacity reallocated since release) reject the
  -- whole reversal atomically; resolve via fi_release_coverage /
  -- fi_release_reserve and retry (ORB-213/223 parity with FI reversal).
  if exists (select 1 from public.reserve_allocations r
      where r.id in (select (jsonb_array_elements_text(v_prov.released_reserve_ids))::uuid)
        and r.status = 'released' and r.restricted_account_id is not null
        and (select coalesce(sum(r2.restricted_overlap_paise),0) from public.reserve_allocations r2
             where r2.restricted_account_id = r.restricted_account_id and r2.status = 'active')
            + r.restricted_overlap_paise
            > coalesce((select balance_paise from public.account_balances
                        where account_id = r.restricted_account_id), 0)) then
    raise exception 'reversal would overallocate restricted funds already reallocated; resolve allocations first';
  end if;
  if exists (select 1 from public.coverage_allocations ca
      where ca.id in (select (jsonb_array_elements_text(v_prov.released_coverage_ids))::uuid)
        and ca.status = 'released' and ca.source_obligation_id is not null
        and (select coalesce(sum(ca2.amount_paise),0) from public.coverage_allocations ca2
             where ca2.source_obligation_id = ca.source_obligation_id and ca2.status = 'active')
            + (select coalesce(sum(ca3.amount_paise),0) from public.coverage_allocations ca3
               where ca3.source_obligation_id = ca.source_obligation_id and ca3.status = 'released'
                 and ca3.id in (select (jsonb_array_elements_text(v_prov.released_coverage_ids))::uuid))
            > public.fi_effective_protected_paise(ca.source_obligation_id)) then
    raise exception 'reversal would overallocate coverage capacity already reallocated; resolve allocations first';
  end if;
  update public.reserve_allocations set released_paise = 0, status = 'active', updated_at = now()
  where id in (select (jsonb_array_elements_text(v_prov.released_reserve_ids))::uuid)
    and status = 'released';
  update public.coverage_allocations set status = 'active'
  where id in (select (jsonb_array_elements_text(v_prov.released_coverage_ids))::uuid)
    and status = 'released';
  update public.fi_legacy_payment_sync
    set restored_at = now(), reversal_transaction_id = new.id where id = v_prov.id;
  insert into public.audit_records(workspace_id, actor_id, action, entity_type, entity_id, after)
  values (new.workspace_id, auth.uid(), 'fi.legacy_reversal.sync', 'financial_obligation', v_ob.id,
    jsonb_build_object('transaction_id', v_orig.id, 'reversal_id', new.id,
      'principal_paise', v_prov.principal_paise, 'interest_paise', v_prov.interest_paise));
  return new;
end $$;
drop trigger if exists transactions_fi_legacy_reversal_sync on public.transactions;
create trigger transactions_fi_legacy_reversal_sync after insert on public.transactions
  for each row execute function public.fi_sync_obligation_from_legacy_reversal();
