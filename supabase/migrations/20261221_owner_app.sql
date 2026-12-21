-- 20261221_owner_app.sql — owner app: stays + pool-heat automation, alerts, web push.
-- All tables: RLS on. Browsers reach them only as an is_admin() user; the cron and
-- API routes use the service role.

-- ── Stays (synced from the Airbnb / VRBO iCal feeds, plus manual entries) ─────
create table if not exists public.stays (
  id            bigint generated always as identity primary key,
  source        text    not null,                 -- 'airbnb' | 'vrbo' | 'manual'
  ical_uid      text    unique,                   -- null for manual stays
  label         text,                             -- VRBO guest first name / Airbnb reservation code / manual note
  check_in      date    not null,                 -- local (America/New_York) date
  check_out     date    not null,
  pool_heat     boolean not null default false,   -- guest paid for pool heating (set by owner)
  cancelled     boolean not null default false,   -- disappeared from its feed before check-in
  notes         text,
  last_seen_at  timestamptz,                      -- last time the feed contained it
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists stays_dates_idx on public.stays (check_in, check_out);

alter table public.stays enable row level security;
grant select, insert, update, delete on public.stays to authenticated;
grant usage, select on sequence public.stays_id_seq to authenticated;
grant all on public.stays to service_role;
grant all on sequence public.stays_id_seq to service_role;
drop policy if exists "admin all stays" on public.stays;
create policy "admin all stays" on public.stays
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- ── Owner settings (single row, id = 1) ───────────────────────────────────────
create table if not exists public.owner_settings (
  id                     smallint primary key default 1 check (id = 1),
  automation_enabled     boolean  not null default false, -- master switch for pool-heat automation
  dry_run                boolean  not null default true,  -- log intended commands, send none
  pool_target_temp       smallint not null default 90,    -- °F
  checkin_ready_time     time     not null default '16:00', -- pool at target by this time on arrival day
  morning_ready_time     time     not null default '08:00', -- pool at target by this time on stay mornings
  checkout_time          time     not null default '10:00', -- heating ends at this time on departure day
  controller_pump_on     time     not null default '08:30', -- controller's own filter schedule (baseline)
  controller_pump_off    time     not null default '20:00',
  heat_rate_f_per_hr     numeric(4,2) not null default 2.5, -- net heat-up rate, pump + heater on
  cool_rate_f_per_hr     numeric(4,2) not null default 0.8, -- drift-down rate, pump off overnight
  preheat_buffer_minutes integer  not null default 120,   -- safety margin on top of the computed lead
  max_preheat_hours      integer  not null default 36,    -- never start pre-heating earlier than this
  timezone               text     not null default 'America/New_York',
  last_ical_sync_at      timestamptz,
  last_maintenance_at    timestamptz,
  automation_state       jsonb,                           -- scheduler memory (desired state, retries)
  updated_at             timestamptz not null default now()
);
insert into public.owner_settings (id) values (1) on conflict (id) do nothing;

alter table public.owner_settings enable row level security;
grant select, update on public.owner_settings to authenticated;
grant all on public.owner_settings to service_role;
drop policy if exists "admin read settings" on public.owner_settings;
create policy "admin read settings" on public.owner_settings
  for select to authenticated using (public.is_admin());
drop policy if exists "admin update settings" on public.owner_settings;
create policy "admin update settings" on public.owner_settings
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

-- ── Automation log (every intended / sent command) ────────────────────────────
create table if not exists public.automation_log (
  id         bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  stay_id    bigint references public.stays (id) on delete set null,
  action     text    not null,   -- e.g. 'pool_heater_on', 'pool_pump_on', 'set_pool_temp', 'ical_sync'
  dry_run    boolean not null default false,
  success    boolean not null default true,
  detail     text
);
create index if not exists automation_log_created_idx on public.automation_log (created_at);

alter table public.automation_log enable row level security;
grant select on public.automation_log to authenticated;
grant all on public.automation_log to service_role;
grant all on sequence public.automation_log_id_seq to service_role;
drop policy if exists "admin read automation log" on public.automation_log;
create policy "admin read automation log" on public.automation_log
  for select to authenticated using (public.is_admin());

-- ── Alerts (deduplicated by key; resolved when the condition clears) ──────────
create table if not exists public.owner_alerts (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  kind        text not null,      -- 'not_ready' | 'offline' | 'freeze' | 'heater_not_heating' | 'automation_failed' | 'spa_safety' | ...
  key         text not null unique, -- dedup key, e.g. 'not_ready:2026-12-22T08:00'
  severity    text not null default 'warning', -- 'info' | 'warning' | 'critical'
  title       text not null,
  body        text,
  resolved_at timestamptz,
  pushed      boolean not null default false,
  emailed     boolean not null default false
);
create index if not exists owner_alerts_created_idx on public.owner_alerts (created_at);

alter table public.owner_alerts enable row level security;
grant select on public.owner_alerts to authenticated;
grant all on public.owner_alerts to service_role;
grant all on sequence public.owner_alerts_id_seq to service_role;
drop policy if exists "admin read alerts" on public.owner_alerts;
create policy "admin read alerts" on public.owner_alerts
  for select to authenticated using (public.is_admin());

-- ── Web push ──────────────────────────────────────────────────────────────────
create table if not exists public.push_subscriptions (
  id              bigint generated always as identity primary key,
  created_at      timestamptz not null default now(),
  user_email      text default (auth.jwt() ->> 'email'),
  endpoint        text not null unique,
  p256dh          text not null,
  auth            text not null,
  user_agent      text,
  last_success_at timestamptz,
  failure_count   integer not null default 0
);

alter table public.push_subscriptions enable row level security;
grant select, insert, update, delete on public.push_subscriptions to authenticated;
grant usage, select on sequence public.push_subscriptions_id_seq to authenticated;
grant all on public.push_subscriptions to service_role;
grant all on sequence public.push_subscriptions_id_seq to service_role;
drop policy if exists "admin all push subscriptions" on public.push_subscriptions;
create policy "admin all push subscriptions" on public.push_subscriptions
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- VAPID key pair, generated on first use by /api/push-key. Service role only:
-- RLS on, no policies, no browser grants (the private key must never leave the server).
create table if not exists public.push_vapid (
  id          smallint primary key default 1 check (id = 1),
  public_key  text not null,
  private_key text not null,
  created_at  timestamptz not null default now()
);
alter table public.push_vapid enable row level security;
grant all on public.push_vapid to service_role;
