-- Queue for reading / editing the pool system's own equipment schedules
-- (iAqualink app → gear icon → Schedules). A row is inserted (by an admin or the
-- service role); the per-minute pool-health cron runs it and writes the result.
-- See api/_schedules.js.
create table if not exists public.pool_schedule_requests (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  op          text not null check (op in ('list', 'edit')),
  params      jsonb not null default '{}'::jsonb,
  status      text not null default 'pending' check (status in ('pending', 'running', 'done', 'error')),
  started_at  timestamptz,
  done_at     timestamptz,
  result      jsonb,
  error       text,
  note        text
);
create index if not exists pool_schedule_requests_status_idx on public.pool_schedule_requests (status, id);

alter table public.pool_schedule_requests enable row level security;
grant select, insert on public.pool_schedule_requests to authenticated;
grant all on public.pool_schedule_requests to service_role;
grant all on sequence public.pool_schedule_requests_id_seq to service_role;
drop policy if exists "admin read schedule requests" on public.pool_schedule_requests;
create policy "admin read schedule requests" on public.pool_schedule_requests
  for select to authenticated using (public.is_admin());
drop policy if exists "admin queue schedule requests" on public.pool_schedule_requests;
create policy "admin queue schedule requests" on public.pool_schedule_requests
  for insert to authenticated with check (public.is_admin() and status = 'pending');
