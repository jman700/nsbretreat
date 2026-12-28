-- Consecutive uncertain (502/503/504/429) spa command errors; see api/_pool.js.
alter table public.spa_timer add column if not exists cmd_errors int not null default 0;
