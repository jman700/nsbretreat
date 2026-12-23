-- The pool system's own Filter Pump schedule, managed for paid pool-heat stays
-- (api/_equip_schedule.js). Times are the equipment clock's, as the iAqualink app shows them.
alter table public.owner_settings
  add column if not exists pump_schedule_enabled   boolean not null default true,
  add column if not exists heated_pump_start       time    not null default '04:00',
  add column if not exists normal_pump_start       time    not null default '08:00',
  add column if not exists normal_pump_stop        time    not null default '20:00',
  add column if not exists pump_schedule_device_id int     not null default 1;
