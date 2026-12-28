-- Muse Studio: Cookie JSON sync migration (run in Supabase SQL Editor)
-- Allows machines sharing the same Supabase DB to pull active cookies and run immediately without re-login.
-- Idempotent & safe to re-run.

alter table public.muse_accounts
  add column if not exists cookies_json jsonb,
  add column if not exists cookies_updated_at timestamptz;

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
  cookies_json,
  cookies_updated_at,
  (cookies_json is not null and jsonb_typeof(cookies_json) = 'array' and jsonb_array_length(cookies_json) > 0) as has_cookies,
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
