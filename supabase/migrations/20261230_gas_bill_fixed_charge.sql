-- Gas bills: the part of the bill that is owed even with no gas used (customer charge,
-- environmental fee and the taxes on them). Left out of cost per therm / heating cost.
-- Owner app: Spa & Heating -> Gas bills -> "Fixed charge".
alter table public.heating_bills add column if not exists fixed_charge numeric(10, 2) not null default 0
  check (fixed_charge >= 0);
