-- 20261221_pool_readings_series.sql — read-only RPCs for the admin "Pool Temperatures" section
-- (js/admin-charts.js). PostgREST returns at most 1000 rows per request and pool_readings has
-- one row a minute, so the browser asks for per-bucket aggregates instead of raw rows.
--
-- Both functions are SECURITY INVOKER: the caller's RLS still applies (pool_readings and stays
-- are readable only by is_admin() users), so a non-admin gets empty results.
-- Raw codes (see 20261221_pool_readings.sql): heater 0 = off, 1 = heating, 3 = enabled but not
-- firing; pumps 0 = off, 1 = on. One row ≈ one minute, so row counts are reported as minutes.

-- ── Per-bucket time series ────────────────────────────────────────────────────
-- Buckets are aligned to whole multiples of p_bucket_minutes since 2000-01-03 00:00 UTC (so 5,
-- 15, 30 and 120-minute buckets line up with the clock). p_bucket_minutes is clamped to 1..1440,
-- and raised if needed so one call never spans more than 5000 buckets.
-- pool_temp / spa_temp only average rows where the matching pump ran: the sensor sits in the
-- plumbing and reads stale water while its pump is off. A bucket with no such rows gives null.
create or replace function public.pool_readings_series(
  p_from timestamptz,
  p_to timestamptz,
  p_bucket_minutes integer
)
returns table (
  bucket_start                timestamptz,
  readings                    integer,   -- rows in the bucket (≈ minutes logged)
  online_readings             integer,   -- rows where the controller answered
  pool_temp                   numeric,   -- avg °F, pool pump on only
  pool_temp_readings          integer,   -- rows behind pool_temp
  air_temp                    numeric,   -- avg °F
  pool_set_point              smallint,  -- latest non-null value in the bucket
  pool_pump_minutes           integer,
  pool_pump_fraction          numeric,   -- pool_pump_minutes / online_readings (0..1)
  pool_heater_firing_minutes  integer,   -- pool_heater = 1
  pool_heater_enabled_minutes integer,   -- pool_heater in (1, 3)
  spa_pump_minutes            integer,
  spa_heater_minutes          integer,   -- spa_heater = 1 (firing)
  spa_temp                    numeric    -- avg °F, spa pump on only
)
language sql
stable
security invoker
set search_path = ''
as $$
  with p as (
    select greatest(
             1,
             least(coalesce(p_bucket_minutes, 5), 1440),
             ceil(extract(epoch from (p_to - p_from)) / 60.0 / 5000)::integer
           ) as mins
  )
  select
    date_bin(make_interval(mins => p.mins), r.read_at, timestamptz '2000-01-03 00:00:00+00') as bucket_start,
    count(*)::integer                                                       as readings,
    count(*) filter (where r.online)::integer                               as online_readings,
    round(avg(r.pool_temp) filter (where r.pool_pump = 1), 2)               as pool_temp,
    count(r.pool_temp) filter (where r.pool_pump = 1)::integer              as pool_temp_readings,
    round(avg(r.air_temp), 2)                                               as air_temp,
    (array_agg(r.pool_set_point order by r.read_at desc)
       filter (where r.pool_set_point is not null))[1]                      as pool_set_point,
    count(*) filter (where r.pool_pump = 1)::integer                        as pool_pump_minutes,
    round(count(*) filter (where r.pool_pump = 1)::numeric
          / nullif(count(*) filter (where r.online), 0), 3)                 as pool_pump_fraction,
    count(*) filter (where r.pool_heater = 1)::integer                      as pool_heater_firing_minutes,
    count(*) filter (where r.pool_heater in (1, 3))::integer                as pool_heater_enabled_minutes,
    count(*) filter (where r.spa_pump = 1)::integer                         as spa_pump_minutes,
    count(*) filter (where r.spa_heater = 1)::integer                       as spa_heater_minutes,
    round(avg(r.spa_temp) filter (where r.spa_pump = 1), 2)                 as spa_temp
  from public.pool_readings r
  cross join p
  where r.read_at >= p_from
    and r.read_at < p_to
  group by 1
  order by 1
$$;

revoke execute on function public.pool_readings_series(timestamptz, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.pool_readings_series(timestamptz, timestamptz, integer) to authenticated, service_role;

-- ── Pool heating per stay ─────────────────────────────────────────────────────
-- Stays with pool_heat = true (not cancelled) checking in on/after p_since, newest first.
-- Heating window: (check_in − 2 days) 00:00 → check_out 10:00, America/New_York, which covers
-- the pre-heat before arrival. Back-to-back stays can share part of a window, so the same
-- minutes may count toward both. readings = rows logged in the window (≈ minutes of data).
create or replace function public.pool_heating_by_stay(p_since date)
returns table (
  stay_id         bigint,
  label           text,
  source          text,
  check_in        date,
  check_out       date,
  nights          integer,
  window_start    timestamptz,
  window_end      timestamptz,
  heater_minutes  integer,   -- pool_heater = 1 (firing)
  pump_minutes    integer,   -- pool_pump = 1
  readings        integer
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    s.id,
    s.label,
    s.source,
    s.check_in,
    s.check_out,
    (s.check_out - s.check_in)::integer,
    w.ws,
    w.we,
    agg.heater_minutes,
    agg.pump_minutes,
    agg.readings
  from public.stays s
  cross join lateral (
    select ((s.check_in - 2)::timestamp at time zone 'America/New_York')             as ws,
           ((s.check_out + time '10:00')::timestamp at time zone 'America/New_York') as we
  ) w
  cross join lateral (
    select count(*) filter (where r.pool_heater = 1)::integer as heater_minutes,
           count(*) filter (where r.pool_pump = 1)::integer   as pump_minutes,
           count(*)::integer                                  as readings
    from public.pool_readings r
    where r.read_at >= w.ws
      and r.read_at < w.we
  ) agg
  where s.pool_heat
    and not s.cancelled
    and s.check_in >= p_since
  order by s.check_in desc, s.id desc
$$;

revoke execute on function public.pool_heating_by_stay(date) from public, anon, authenticated;
grant execute on function public.pool_heating_by_stay(date) to authenticated, service_role;
