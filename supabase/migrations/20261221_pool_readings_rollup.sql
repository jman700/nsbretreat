-- 20261221_pool_readings_rollup.sql — hourly rollup + retention for pool_readings.
-- pool_readings gets one row a minute (~525k a year). Once a day the cron
-- (api/_maintenance.js, service role) calls rollup_pool_readings(90): every
-- complete UTC hour older than 90 days is summarised into pool_readings_hourly,
-- then those raw rows are deleted. Charts read the raw table for recent data and
-- the hourly table for history.
--
-- Raw codes (see 20261221_pool_readings.sql): heater 0 = off, 1 = heating (firing),
-- 3 = enabled but not firing; pumps 0 = off, 1 = on. pool_temp / spa_temp only track
-- the water while that pump runs, so their aggregates use only those rows.
-- "*_minutes" columns count samples (one per minute), so they are minutes of run time.

create table if not exists public.pool_readings_hourly (
  hour                        timestamptz primary key,  -- start of the UTC hour
  samples                     integer not null,         -- raw rows in the hour
  online_samples              integer not null,         -- rows with online = true
  pool_temp_avg               numeric(5,2),             -- pool_pump = 1 rows only
  pool_temp_min               smallint,
  pool_temp_max               smallint,
  air_temp_avg                numeric(5,2),
  air_temp_min                smallint,
  air_temp_max                smallint,
  spa_temp_avg                numeric(5,2),             -- spa_pump = 1 rows only
  pool_set_point              smallint,                 -- most common value in the hour
  pool_pump_minutes           integer not null default 0,
  spa_pump_minutes            integer not null default 0,
  pool_heater_firing_minutes  integer not null default 0, -- pool_heater = 1
  pool_heater_enabled_minutes integer not null default 0, -- pool_heater in (1, 3)
  spa_heater_minutes          integer not null default 0, -- spa_heater = 1 (firing)
  freeze_minutes              integer not null default 0, -- freeze_protection > 0
  swc_output_pct_avg          numeric(5,2),
  rolled_up_at                timestamptz not null default now()
);

alter table public.pool_readings_hourly enable row level security;
grant select on public.pool_readings_hourly to authenticated;
grant all on public.pool_readings_hourly to service_role;

drop policy if exists "admin read pool readings hourly" on public.pool_readings_hourly;
create policy "admin read pool readings hourly" on public.pool_readings_hourly
  for select to authenticated using (public.is_admin());

-- Returns the number of raw rows deleted.
-- Idempotent: hours already in pool_readings_hourly are never re-aggregated
-- (on conflict do nothing), and the insert + delete run in one transaction, so a
-- re-run (or a concurrent one, serialised by the advisory lock) cannot double count.
-- A raw row arriving late for an hour that was already rolled up is dropped, not
-- merged; the cron writes read_at = now(), so that does not happen in practice.
create or replace function public.rollup_pool_readings(keep_days integer)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  cutoff  timestamptz;
  deleted integer;
begin
  if keep_days is null or keep_days < 1 then
    raise exception 'rollup_pool_readings: keep_days must be >= 1 (got %)', keep_days;
  end if;

  perform pg_advisory_xact_lock(hashtext('public.rollup_pool_readings'));

  -- Start of the UTC hour containing now() - keep_days: every hour before it is complete.
  cutoff := date_trunc('hour', (now() - make_interval(days => keep_days)) at time zone 'UTC') at time zone 'UTC';

  insert into public.pool_readings_hourly (
    hour, samples, online_samples,
    pool_temp_avg, pool_temp_min, pool_temp_max,
    air_temp_avg, air_temp_min, air_temp_max,
    spa_temp_avg, pool_set_point,
    pool_pump_minutes, spa_pump_minutes,
    pool_heater_firing_minutes, pool_heater_enabled_minutes, spa_heater_minutes,
    freeze_minutes, swc_output_pct_avg
  )
  select
    date_trunc('hour', r.read_at at time zone 'UTC') at time zone 'UTC',
    count(*)::integer,
    (count(*) filter (where r.online))::integer,
    round(avg(r.pool_temp) filter (where r.pool_pump = 1), 2),
    min(r.pool_temp) filter (where r.pool_pump = 1),
    max(r.pool_temp) filter (where r.pool_pump = 1),
    round(avg(r.air_temp), 2),
    min(r.air_temp),
    max(r.air_temp),
    round(avg(r.spa_temp) filter (where r.spa_pump = 1), 2),
    mode() within group (order by r.pool_set_point) filter (where r.pool_set_point is not null),
    (count(*) filter (where r.pool_pump = 1))::integer,
    (count(*) filter (where r.spa_pump = 1))::integer,
    (count(*) filter (where r.pool_heater = 1))::integer,
    (count(*) filter (where r.pool_heater in (1, 3)))::integer,
    (count(*) filter (where r.spa_heater = 1))::integer,
    (count(*) filter (where r.freeze_protection > 0))::integer,
    round(avg(r.swc_output_pct), 2)
  from public.pool_readings r
  where r.read_at < cutoff
  group by 1
  on conflict (hour) do nothing;

  delete from public.pool_readings r where r.read_at < cutoff;
  get diagnostics deleted = row_count;
  return deleted;
end
$$;

revoke execute on function public.rollup_pool_readings(integer) from public, anon, authenticated;
grant execute on function public.rollup_pool_readings(integer) to service_role;
