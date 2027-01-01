-- Directive 028H.5C — Owner-Transfer Reversal Authorization Ordering (Migration 22)
-- Fixes FI-94 (confirmed in 028H.5B):
--   public.reverse_owner_transfer() (inherited from Migration 9 20261218000300_orb_008_013.sql
--   and carried into Migration 21 20261231000100_directive_028h5a_owner_transfer_idempotency.sql)
--   performed the owner_transfer_groups idempotency SELECT before loading v_orig and verifying
--   current owner authorization on both workspaces. After demotion or removal, a former owner
--   could replay their own reversal key to receive the earlier reversal group UUID (or receive
--   a payload-mismatch error indicating the key existed).
-- Fix:
--   Preserve exact deadlock-free lock order:
--     1. pg_advisory_xact_lock(hashtext('owner_transfer|' || coalesce(auth.uid()::text, '')), hashtext(p_idempotency_key))
--     2. SELECT * INTO v_orig FROM public.owner_transfer_groups WHERE id = p_group_id FOR UPDATE
--     3. Verify current owner role on BOTH source_workspace_id and destination_workspace_id
--     4. ONLY THEN run the v_existing idempotency lookup and payload-hash check
-- Preserves authoritative audit contract (owner_transfer.reversed on v_orig.id only; matches
-- packages/business/src/index.ts reverseOwnerTransfer).
-- Additive and forward-only. Migrations 1-21 remain byte-for-byte unchanged.
-- Zero RLS policy changes, zero ACL widening, zero constraint weakening, zero historical mutation.
begin;

create or replace function public.reverse_owner_transfer(
  p_group_id uuid, p_reason text, p_idempotency_key text,
  p_occurred_on date default current_date)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_orig record; v_new_id uuid; v_existing record; v_hash text; r record; v_tx uuid;
begin
  if p_reason is null or btrim(p_reason) = '' then raise exception 'reversal reason is required'; end if;
  if p_idempotency_key is null or char_length(btrim(p_idempotency_key)) = 0
     or char_length(p_idempotency_key) > 200 then
    raise exception 'idempotency key is required';
  end if;

  -- Deterministic deadlock-free lock order: (1) advisory(actor, key) -> (2) row(p_group_id).
  perform pg_advisory_xact_lock(
    hashtext('owner_transfer|' || coalesce(auth.uid()::text, '')),
    hashtext(p_idempotency_key)
  );

  -- FI-94: lock original group and verify CURRENT owner authorization of BOTH workspaces
  -- BEFORE returning any idempotent replay or disclosing a payload mismatch.
  select * into v_orig from public.owner_transfer_groups where id = p_group_id for update;
  if not found then raise exception 'owner transfer group not found'; end if;
  if not public.has_workspace_role(v_orig.source_workspace_id, array['owner'])
     or not public.has_workspace_role(v_orig.destination_workspace_id, array['owner']) then
    raise exception 'actor must be owner of both workspaces';
  end if;

  v_hash := md5('owner_transfer_reversal|' || p_group_id || '|' || p_occurred_on
                || '|' || btrim(p_reason));
  select id, payload_hash into v_existing from public.owner_transfer_groups
  where actor_id = auth.uid() and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.payload_hash is distinct from v_hash then
      raise exception 'idempotency key reused with a different payload';
    end if;
    return v_existing.id;
  end if;

  if v_orig.status = 'reversed' then raise exception 'owner transfer already reversed'; end if;
  if v_orig.reversal_of_group_id is not null then
    raise exception 'a reversal group cannot be reversed; post a new transfer';
  end if;
  if p_occurred_on < v_orig.occurred_on then
    raise exception 'reversal date cannot be before the original transfer date';
  end if;
  if (select count(*) from public.transactions where transfer_group_id = v_orig.id) <> 2 then
    raise exception 'owner transfer group does not have exactly two transaction headers';
  end if;
  insert into public.owner_transfer_groups (kind, classification, actor_id,
    source_workspace_id, destination_workspace_id, source_account_id,
    destination_account_id, amount_paise, occurred_on, reversal_of_group_id,
    reversal_reason, idempotency_key, payload_hash)
  values (v_orig.kind, v_orig.classification, auth.uid(),
    v_orig.source_workspace_id, v_orig.destination_workspace_id,
    v_orig.source_account_id, v_orig.destination_account_id,
    v_orig.amount_paise, p_occurred_on, v_orig.id, btrim(p_reason),
    p_idempotency_key, v_hash)
  returning id into v_new_id;
  for r in
    select t.id, t.workspace_id, t.description, e.account_id, e.amount_paise
    from public.transactions t
    join public.entries e on e.transaction_id = t.id
    where t.transfer_group_id = v_orig.id
  loop
    insert into public.transactions (workspace_id, type, occurred_on, description,
      notes, reversal_of_id, transfer_group_id, idempotency_key, created_by)
    values (r.workspace_id, 'reversal', p_occurred_on,
      'Reversal: ' || r.description, btrim(p_reason), r.id, v_new_id,
      p_idempotency_key || ':' || r.workspace_id::text, auth.uid())
    returning id into v_tx;
    insert into public.entries (workspace_id, transaction_id, account_id, amount_paise)
    values (r.workspace_id, v_tx, r.account_id, -r.amount_paise);
  end loop;
  update public.owner_transfer_groups set status = 'reversed' where id = v_orig.id;
  update public.transactions set status = 'reversed' where transfer_group_id = v_orig.id;
  insert into public.audit_records (workspace_id, actor_id, action, entity_type, entity_id, after)
  values (v_orig.source_workspace_id, auth.uid(), 'owner_transfer.reversed',
          'owner_transfer_group', v_orig.id,
          jsonb_build_object('reversal_group_id', v_new_id, 'reason', btrim(p_reason)));
  return v_new_id;
end $$;
revoke execute on function public.reverse_owner_transfer(uuid, text, text, date)
  from public, anon;
grant execute on function public.reverse_owner_transfer(uuid, text, text, date)
  to authenticated;

commit;
