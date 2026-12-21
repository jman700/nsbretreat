-- 20261221_pool_readings.sql — per-minute pool/spa telemetry (observation-only).
-- Written by /api/pool-health (service role) once per cron run. Read by admins only.
-- Equipment columns keep iAqualink's raw codes: heater 0 = off, 1 = heating,
-- 3 = enabled but not firing; pumps 0 = off, 1 = on.
-- Temps are whole °F. pool_temp / spa_temp only track the water while that pump runs.

create table if not exists public.pool_readings (
  id                bigint generated always as identity primary key,
  read_at           timestamptz not null default now(),
  online            boolean     not null default true,
  air_temp          smallint,
  pool_temp         smallint,
  spa_temp          smallint,
  pool_set_point    smallint,
  spa_set_point     smallint,
  pool_pump         smallint,
  spa_pump          smallint,
  pool_heater       smallint,
  spa_heater        smallint,
  solar_heater      smallint,
  freeze_protection smallint,
  spa_jets          boolean,
  pool_light        boolean,
  pool_light_color  text,
  swc_present       boolean,     -- salt chlorinator fitted
  swc_output_pct    smallint,    -- chlorinator output setting, %
  swc_status        text,
  ph                numeric(4,2),
  orp               smallint,
  pool_salinity     integer,
  spa_salinity      integer,
  timer_state       text,        -- spa_timer.state before the run
  extra             jsonb        -- any other non-empty fields the controller reports
);

create index if not exists pool_readings_read_at_idx on public.pool_readings (read_at);

alter table public.pool_readings enable row level security;
grant select on public.pool_readings to authenticated;
grant all on public.pool_readings to service_role;
grant all on sequence public.pool_readings_id_seq to service_role;

drop policy if exists "admin read pool readings" on public.pool_readings;
create policy "admin read pool readings" on public.pool_readings
  for select to authenticated using (public.is_admin());
