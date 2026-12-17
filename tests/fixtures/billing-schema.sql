-- Extend the isolated jobs fixture to match the live user registration field.
alter table public.users add column if not exists created_at timestamptz not null default now();
