-- Owner pause of the pool automation (owner app → Controls). While in the future the
-- automation sends no commands; see api/_automation.js.
alter table public.owner_settings add column if not exists automation_hold_until timestamptz;
