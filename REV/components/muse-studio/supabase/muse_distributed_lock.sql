-- ============================================================
-- Muse Studio Multi-Machine Atomic Lease / Lock Migration
-- Run this ONCE in Supabase Dashboard -> SQL Editor
-- (Safe & idempotent — can be re-run without losing data.)
-- ============================================================

-- 1. Add distributed lease columns to public.muse_accounts
alter table public.muse_accounts
  add column if not exists locked_by text,
  add column if not exists locked_until timestamptz;

create index if not exists idx_muse_accounts_lock
  on public.muse_accounts (locked_until, locked_by);

-- 2. Extend cooldown reset RPC to also clear expired locks (crash recovery)
create or replace function public.reset_expired_muse_cooldowns()
returns integer
language plpgsql
security definer
as $$
declare
  affected integer := 0;
  unlocked integer := 0;
begin
  update public.muse_accounts
     set cooldown_until = null,
         cooldown_reason = '',
         quota_exhausted = false,
         limit_type = 'none',
         consecutive_errors = 0,
         updated_at = now()
   where cooldown_until is not null
     and cooldown_until <= now();
  get diagnostics affected = row_count;

  update public.muse_accounts
     set locked_by = null,
         locked_until = null,
         updated_at = now()
   where locked_until is not null
     and locked_until <= now();
  get diagnostics unlocked = row_count;

  return affected + unlocked;
end;
$$;

-- 3. Atomic Claim RPC (row-level lock — IMPOSSIBLE for 2 machines to win same account)
-- Also enforces global max_per_proxy across ALL machines holding active leases!
create or replace function public.claim_muse_account(
  p_email text,
  p_machine text,
  p_lease_seconds integer default 300,
  p_max_per_proxy integer default 2
)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_email text := lower(trim(coalesce(p_email, '')));
  v_machine text := coalesce(nullif(trim(p_machine), ''), 'unknown-pc');
  v_lease integer := greatest(30, least(1800, coalesce(p_lease_seconds, 300)));
  v_max_px integer := greatest(1, least(20, coalesce(p_max_per_proxy, 2)));
  v_acc public.muse_accounts%rowtype;
  v_px_active integer := 0;
begin
  if v_email = '' then
    return jsonb_build_object('claimed', false, 'reason', 'empty_email');
  end if;

  -- Lock the target account row exclusively for the duration of this transaction
  select * into v_acc
    from public.muse_accounts
   where email = v_email
     for update;

  if not found then
    return jsonb_build_object('claimed', false, 'reason', 'not_found');
  end if;

  if not v_acc.enabled then
    return jsonb_build_object('claimed', false, 'reason', 'disabled');
  end if;

  if v_acc.cookie_status = 'checkpoint' then
    return jsonb_build_object('claimed', false, 'reason', 'checkpoint');
  end if;

  -- Auto-clear expired cooldown on claim
  if v_acc.cooldown_until is not null and v_acc.cooldown_until <= now() then
    v_acc.cooldown_until := null;
    v_acc.cooldown_reason := '';
    v_acc.quota_exhausted := false;
    v_acc.limit_type := 'none';
    v_acc.consecutive_errors := 0;
  elsif v_acc.cooldown_until is not null and v_acc.cooldown_until > now() then
    return jsonb_build_object(
      'claimed', false,
      'reason', 'cooldown',
      'cooldown_until', v_acc.cooldown_until,
      'cooldown_reason', coalesce(v_acc.cooldown_reason, '')
    );
  end if;

  if v_acc.quota_exhausted then
    return jsonb_build_object('claimed', false, 'reason', 'quota_exhausted');
  end if;

  -- Reject if ANOTHER machine currently holds a valid lease
  if v_acc.locked_by is not null
     and v_acc.locked_by <> v_machine
     and v_acc.locked_until is not null
     and v_acc.locked_until > now() then
    return jsonb_build_object(
      'claimed', false,
      'reason', 'locked_by_other',
      'locked_by', v_acc.locked_by,
      'locked_until', v_acc.locked_until
    );
  end if;

  -- Enforce global max_per_proxy across ALL machines currently holding active leases on this proxy_key
  if v_acc.proxy_key is not null and v_acc.proxy_key <> '' then
    select count(*) into v_px_active
      from public.muse_accounts
     where proxy_key = v_acc.proxy_key
       and email <> v_email
       and locked_by is not null
       and locked_until is not null
       and locked_until > now();
    if v_px_active >= v_max_px then
      return jsonb_build_object(
        'claimed', false,
        'reason', 'proxy_full',
        'proxy_key', v_acc.proxy_key,
        'active_on_proxy', v_px_active
      );
    end if;
  end if;

  update public.muse_accounts
     set locked_by = v_machine,
         locked_until = now() + make_interval(secs => v_lease),
         cooldown_until = v_acc.cooldown_until,
         cooldown_reason = v_acc.cooldown_reason,
         quota_exhausted = v_acc.quota_exhausted,
         limit_type = v_acc.limit_type,
         consecutive_errors = v_acc.consecutive_errors,
         last_machine = v_machine,
         updated_at = now()
   where id = v_acc.id;

  return jsonb_build_object(
    'claimed', true,
    'email', v_email,
    'locked_by', v_machine,
    'locked_until', now() + make_interval(secs => v_lease)
  );
end;
$$;

-- 4. Atomic Release RPC (releases lock ONLY if owned by caller machine)
create or replace function public.release_muse_account(
  p_email text,
  p_machine text
)
returns boolean
language plpgsql
security definer
as $$
declare
  affected integer := 0;
begin
  update public.muse_accounts
     set locked_by = null,
         locked_until = null,
         updated_at = now()
   where email = lower(trim(coalesce(p_email, '')))
     and (locked_by = coalesce(nullif(trim(p_machine), ''), 'unknown-pc') or (locked_until is not null and locked_until <= now()));
  get diagnostics affected = row_count;
  return affected > 0;
end;
$$;

-- 5. Refresh live view to expose real-time lock status
drop view if exists public.muse_accounts_live;
create view public.muse_accounts_live as
select
  id,
  email,
  name,
  mailbox_url,
  enabled,
  proxy_key,
  cookie_status,
  cookie_count,
  quota_percent,
  quota_text,
  quota_reset,
  case when cooldown_until is not null and cooldown_until <= now() then false else quota_exhausted end as quota_exhausted,
  case when cooldown_until is not null and cooldown_until <= now() then 'none' else limit_type end as limit_type,
  case when cooldown_until is not null and cooldown_until <= now() then null else cooldown_until end as cooldown_until,
  case when cooldown_until is not null and cooldown_until <= now() then '' else cooldown_reason end as cooldown_reason,
  case when locked_until is not null and locked_until <= now() then null else locked_by end as locked_by,
  case when locked_until is not null and locked_until <= now() then null else locked_until end as locked_until,
  (locked_by is not null and locked_until is not null and locked_until > now()) as is_locked,
  (
    enabled
    and cookie_status <> 'checkpoint'
    and (cooldown_until is null or cooldown_until <= now())
    and not (case when cooldown_until is not null and cooldown_until <= now() then false else quota_exhausted end)
    and not (locked_by is not null and locked_until is not null and locked_until > now())
  ) as is_available,
  stats_done,
  stats_error,
  consecutive_errors,
  note,
  last_machine,
  updated_at
from public.muse_accounts;

grant select on public.muse_accounts_live to anon, authenticated;
grant execute on function public.claim_muse_account(text, text, integer, integer) to anon, authenticated;
grant execute on function public.release_muse_account(text, text) to anon, authenticated;
grant execute on function public.reset_expired_muse_cooldowns() to anon, authenticated;
