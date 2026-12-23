-- Retry counter: a request that meets a controller dropout goes back to 'pending'.
alter table public.pool_schedule_requests add column if not exists tries int not null default 0;
