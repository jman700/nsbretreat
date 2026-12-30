-- Fees paid by guests (per stay) + richer gas bills (service period, statement file, notes).
-- Owner app: stay detail → "Fees paid"; Spa & Heating → "Gas bills".

-- GUEST FEES ---------------------------------------------------------------
create table if not exists public.guest_fees (
  id          bigint generated always as identity primary key,
  stay_id     bigint not null references public.stays (id) on delete cascade,
  kind        text   not null default 'pool_heat'
              check (kind in ('pool_heat', 'hot_tub', 'pet', 'cleaning', 'other')),
  amount      numeric(10, 2) not null check (amount >= 0),
  paid_on     date,
  note        text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists guest_fees_stay_idx on public.guest_fees (stay_id);
alter table public.guest_fees enable row level security;
grant select, insert, update, delete on public.guest_fees to authenticated;   -- admin-only via policy
grant all on public.guest_fees to service_role;
grant usage, select on sequence public.guest_fees_id_seq to authenticated;
grant all on sequence public.guest_fees_id_seq to service_role;
drop policy if exists "admin all guest fees" on public.guest_fees;
create policy "admin all guest fees" on public.guest_fees
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- GAS BILLS ------------------------------------------------------------------
-- period_month stays the bill's key (the month it is filed under). The service period
-- (meter-read dates) is optional; when set, heater hours are counted over that period.
alter table public.heating_bills add column if not exists service_start  date;
alter table public.heating_bills add column if not exists service_end    date;
alter table public.heating_bills add column if not exists statement_path text;   -- object in storage bucket gas-bills
alter table public.heating_bills add column if not exists notes          text;

-- Private bucket for the statements (PDF or photo); admins only.
insert into storage.buckets (id, name, public)
values ('gas-bills', 'gas-bills', false)
on conflict (id) do nothing;

drop policy if exists "admin read gas bills" on storage.objects;
create policy "admin read gas bills" on storage.objects
  for select to authenticated using (bucket_id = 'gas-bills' and public.is_admin());
drop policy if exists "admin add gas bills" on storage.objects;
create policy "admin add gas bills" on storage.objects
  for insert to authenticated with check (bucket_id = 'gas-bills' and public.is_admin());
drop policy if exists "admin change gas bills" on storage.objects;
create policy "admin change gas bills" on storage.objects
  for update to authenticated using (bucket_id = 'gas-bills' and public.is_admin())
  with check (bucket_id = 'gas-bills' and public.is_admin());
drop policy if exists "admin remove gas bills" on storage.objects;
create policy "admin remove gas bills" on storage.objects
  for delete to authenticated using (bucket_id = 'gas-bills' and public.is_admin());
