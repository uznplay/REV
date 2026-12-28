-- ============================================================
-- Muse Studio Multi-Machine Shared Database Schema (Supabase)
-- Run this script ONCE in Supabase Dashboard -> SQL Editor.
-- ============================================================

-- 1. Shared Proxies table (with health score & error tracking)
create table if not exists public.muse_proxies (
  id bigserial primary key,
  proxy_key text not null unique,           -- e.g. "38.154.191.154:8731"
  name text not null default '',
  scheme text not null default 'http',
  host text not null,
  port integer not null,
  username text default '',
  password text default '',
  status text not null default 'unknown',   -- ok | dead | slow | unknown
  latency_ms integer default 0,
  score integer not null default 100,       -- 0..100 health score
  error_count integer not null default 0,
  consecutive_errors integer not null default 0,
  last_error text default '',
  country text default '',
  is_hosting boolean default null,
  last_checked_at timestamptz,
  updated_at timestamptz not null default now()
);

create index if not exists idx_muse_proxies_status on public.muse_proxies (status, score desc);

-- 2. Shared Accounts table (with limit, region restriction & cooldown timestamps)
create table if not exists public.muse_accounts (
  id bigserial primary key,
  email text not null unique,               -- canonical unique account key across machines
  name text not null default '',
  mailbox_url text default '',
  enabled boolean not null default true,
  proxy_key text references public.muse_proxies (proxy_key) on update cascade on delete set null,
  cookie_status text not null default 'unknown', -- ok | expired | checkpoint | unknown
  cookie_count integer not null default 0,
  quota_percent integer not null default 0,
  quota_text text default '',
  quota_reset text default '',
  quota_exhausted boolean not null default false,
  limit_type text not null default 'none',  -- none | hourly | daily | weekly | restriction | checkpoint
  cooldown_until timestamptz,
  cooldown_reason text default '',
  stats_done integer not null default 0,
  stats_error integer not null default 0,
  consecutive_errors integer not null default 0,
  note text default '',
  last_machine text default '',
  updated_at timestamptz not null default now()
);

create index if not exists idx_muse_accounts_avail on public.muse_accounts (enabled, limit_type, cooldown_until);
create index if not exists idx_muse_accounts_proxy on public.muse_accounts (proxy_key);

-- 3. Automatic updated_at + proxy health score calculation trigger
create or replace function public.muse_touch_and_score_proxy()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  -- Recompute health score (0..100) from status, consecutive errors & latency
  if new.status = 'dead' then
    new.score := 0;
  else
    new.score := greatest(
      5,
      least(
        100,
        100
        - (coalesce(new.consecutive_errors, 0) * 20)
        - (case when coalesce(new.latency_ms, 0) > 4000 then 20
                when coalesce(new.latency_ms, 0) > 2000 then 10
                else 0 end)
        - (case when coalesce(new.is_hosting, false) then 10 else 0 end)
      )
    );
  end if;
  return new;
end;
$$;

drop trigger if exists trg_muse_proxies_touch_score on public.muse_proxies;
create trigger trg_muse_proxies_touch_score
before insert or update on public.muse_proxies
for each row execute function public.muse_touch_and_score_proxy();

-- 4. Automatic updated_at + limit_type inference trigger on accounts
create or replace function public.muse_touch_account()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  -- Auto-clear expired cooldowns immediately on write
  if new.cooldown_until is not null and new.cooldown_until <= now() then
    new.cooldown_until := null;
    new.cooldown_reason := '';
    new.quota_exhausted := false;
    new.limit_type := 'none';
    new.consecutive_errors := 0;
  elsif new.cooldown_until is not null and new.limit_type = 'none' then
    if coalesce(new.cooldown_reason, '') ilike '%weekly%' or coalesce(new.cooldown_reason, '') ilike '%tuần%' or coalesce(new.cooldown_reason, '') ilike '%7 ngày%' then
      new.limit_type := 'weekly';
    elsif coalesce(new.cooldown_reason, '') ilike '%daily%' or coalesce(new.cooldown_reason, '') ilike '%24h%' then
      new.limit_type := 'daily';
    elsif coalesce(new.cooldown_reason, '') ilike '%hourly%' or coalesce(new.cooldown_reason, '') ilike '%65p%' then
      new.limit_type := 'hourly';
    elsif coalesce(new.cooldown_reason, '') ilike '%hạn chế%' or coalesce(new.cooldown_reason, '') ilike '%vùng%' or coalesce(new.cooldown_reason, '') ilike '%region%' or coalesce(new.cooldown_reason, '') ilike '%không hỗ trợ%' then
      new.limit_type := 'restriction';
    elsif new.cookie_status = 'checkpoint' then
      new.limit_type := 'checkpoint';
    end if;
  end if;
  -- Preserve existing active unlock timestamp at DB level when same/longer limit tier is re-reported
  -- (prevents older clients or concurrent machines from pushing a 7-day weekly/restriction lock back to now()+7d)
  if tg_op = 'UPDATE'
     and old.cooldown_until is not null
     and old.cooldown_until > now()
     and new.cooldown_until is not null
     and new.cooldown_until > old.cooldown_until then
    if (old.limit_type = 'weekly' and new.limit_type in ('weekly', 'daily', 'hourly', 'none'))
       or (old.limit_type = 'restriction' and new.limit_type in ('restriction', 'none'))
       or (old.limit_type = 'daily' and new.limit_type in ('daily', 'hourly', 'none')) then
      new.cooldown_until := old.cooldown_until;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_muse_accounts_touch on public.muse_accounts;
create trigger trg_muse_accounts_touch
before insert or update on public.muse_accounts
for each row execute function public.muse_touch_account();

-- 5. Callable RPC to reset all expired weekly/daily/hourly/restriction cooldowns
create or replace function public.reset_expired_muse_cooldowns()
returns integer
language plpgsql
security definer
as $$
declare
  affected integer := 0;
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
  return affected;
end;
$$;

-- 6. Real-time View: ALWAYS shows live availability even without pg_cron!
create or replace view public.muse_accounts_live as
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
  (enabled and cookie_status <> 'checkpoint' and (cooldown_until is null or cooldown_until <= now()) and not (case when cooldown_until is not null and cooldown_until <= now() then false else quota_exhausted end)) as is_available,
  stats_done,
  stats_error,
  consecutive_errors,
  note,
  last_machine,
  updated_at
from public.muse_accounts;

-- 7. Optional pg_cron schedule (runs automatically every 5 minutes if pg_cron is enabled)
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule(
      'reset-expired-muse-cooldowns',
      '*/5 * * * *',
      'select public.reset_expired_muse_cooldowns();'
    );
  end if;
exception when others then
  -- Ignore if pg_cron is not available on this project plan
  null;
end $$;

-- 8. Row Level Security (enable with open policy for shared tool key)
alter table public.muse_proxies enable row level security;
alter table public.muse_accounts enable row level security;

drop policy if exists "muse_proxies_all" on public.muse_proxies;
create policy "muse_proxies_all" on public.muse_proxies for all using (true) with check (true);

drop policy if exists "muse_accounts_all" on public.muse_accounts;
create policy "muse_accounts_all" on public.muse_accounts for all using (true) with check (true);

grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.muse_proxies to anon, authenticated;
grant select, insert, update, delete on public.muse_accounts to anon, authenticated;
grant select on public.muse_accounts_live to anon, authenticated;
grant usage, select on sequence public.muse_proxies_id_seq to anon, authenticated;
grant usage, select on sequence public.muse_accounts_id_seq to anon, authenticated;
grant execute on function public.reset_expired_muse_cooldowns() to anon, authenticated;
