-- ORBIS Money extensions: budgets, goals, recurring items, debts.
-- These tables are workspace-scoped and RLS-gated exactly like the core ledger.
-- Goal contributions are earmarks only (they do not move ledger money); debts are
-- records of amounts owed/owing, not ledger postings. Documented in DATABASE_SCHEMA.md.

create table public.budgets (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  category_id uuid not null,
  month date not null check (month = date_trunc('month', month)::date),
  limit_paise bigint not null check (limit_paise > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, category_id, month),
  foreign key (category_id, workspace_id) references public.categories (id, workspace_id)
);

create table public.goals (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  target_paise bigint not null check (target_paise > 0),
  target_date date,
  account_id uuid, -- optional account the goal is earmarked against
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  foreign key (account_id, workspace_id) references public.financial_accounts (id, workspace_id)
);

create table public.goal_contributions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  goal_id uuid not null,
  amount_paise bigint not null check (amount_paise <> 0), -- negative = withdrawal from goal earmark
  occurred_on date not null default current_date,
  note text check (note is null or char_length(note) <= 300),
  created_by uuid not null references auth.users (id),
  created_at timestamptz not null default now(),
  foreign key (goal_id, workspace_id) references public.goals (id, workspace_id) on delete cascade
);
create index goal_contributions_goal_idx on public.goal_contributions (goal_id);

create table public.recurring_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  kind text not null check (kind in ('income', 'expense')),
  amount_paise bigint not null check (amount_paise > 0),
  account_id uuid,
  category_id uuid,
  frequency text not null check (frequency in ('weekly', 'monthly', 'quarterly', 'yearly')),
  next_due_on date not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (account_id, workspace_id) references public.financial_accounts (id, workspace_id),
  foreign key (category_id, workspace_id) references public.categories (id, workspace_id)
);
create index recurring_items_due_idx on public.recurring_items (workspace_id, next_due_on) where is_active;

create table public.debts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  counterparty text not null check (char_length(btrim(counterparty)) between 1 and 120),
  direction text not null check (direction in ('i_owe', 'owed_to_me')),
  principal_paise bigint not null check (principal_paise > 0),
  outstanding_paise bigint not null check (outstanding_paise >= 0),
  due_on date,
  notes text check (notes is null or char_length(notes) <= 1000),
  settled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.budgets enable row level security;
alter table public.goals enable row level security;
alter table public.goal_contributions enable row level security;
alter table public.recurring_items enable row level security;
alter table public.debts enable row level security;

-- Pattern for all five: members read; writers (owner/admin/manager/member) write.
-- Cashiers/viewers therefore cannot write personal-finance tables; a cashier is
-- not a member of the personal workspace at all, so cannot even read them.
create policy budgets_select_member on public.budgets for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy budgets_insert_writer on public.budgets for insert to authenticated
  with check (public.is_workspace_writer(workspace_id));
create policy budgets_update_writer on public.budgets for update to authenticated
  using (public.is_workspace_writer(workspace_id)) with check (public.is_workspace_writer(workspace_id));
create policy budgets_delete_writer on public.budgets for delete to authenticated
  using (public.is_workspace_writer(workspace_id));

create policy goals_select_member on public.goals for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy goals_insert_writer on public.goals for insert to authenticated
  with check (public.is_workspace_writer(workspace_id));
create policy goals_update_writer on public.goals for update to authenticated
  using (public.is_workspace_writer(workspace_id)) with check (public.is_workspace_writer(workspace_id));
-- No DELETE policy: archive goals instead.

create policy goal_contributions_select_member on public.goal_contributions for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy goal_contributions_insert_writer on public.goal_contributions for insert to authenticated
  with check (public.is_workspace_writer(workspace_id) and created_by = auth.uid());
-- No UPDATE/DELETE: correct with an offsetting contribution.

create policy recurring_select_member on public.recurring_items for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy recurring_insert_writer on public.recurring_items for insert to authenticated
  with check (public.is_workspace_writer(workspace_id));
create policy recurring_update_writer on public.recurring_items for update to authenticated
  using (public.is_workspace_writer(workspace_id)) with check (public.is_workspace_writer(workspace_id));
create policy recurring_delete_writer on public.recurring_items for delete to authenticated
  using (public.is_workspace_writer(workspace_id));

create policy debts_select_member on public.debts for select to authenticated
  using (public.is_workspace_member(workspace_id));
create policy debts_insert_writer on public.debts for insert to authenticated
  with check (public.is_workspace_writer(workspace_id));
create policy debts_update_writer on public.debts for update to authenticated
  using (public.is_workspace_writer(workspace_id)) with check (public.is_workspace_writer(workspace_id));
create policy debts_delete_writer on public.debts for delete to authenticated
  using (public.is_workspace_writer(workspace_id));
