-- Private accounting for smile jobs. This ledger contains no image data or prompts.
create table public.smile_generation_billing (
  job_id uuid primary key,
  user_id bigint not null references public.users(id) on delete cascade,
  generations integer not null default 3 check (generations = 3),
  state text not null default 'reserved' check (state in ('reserved', 'charged', 'refunded')),
  expires_at timestamptz not null default (now() + interval '12 minutes'),
  settled_at timestamptz
);

create index smile_billing_owner_idx on public.smile_generation_billing (user_id);
create index smile_billing_expiration_idx on public.smile_generation_billing (expires_at, job_id)
  where state = 'reserved';
alter table public.smile_generation_billing enable row level security;
revoke all on public.smile_generation_billing from public, anon, authenticated;
grant select, insert, update, delete on public.smile_generation_billing to service_role;

create or replace function public.reserve_smile_generations(p_user_id bigint, p_job_id uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  remaining integer;
  inserted uuid;
  prior_state text;
begin
  -- The unique insert is the submission claim. A concurrent request for the
  -- same job waits for this transaction and receives the existing state.
  insert into public.smile_generation_billing (job_id, user_id)
  values (p_job_id, p_user_id)
  on conflict (job_id) do nothing
  returning job_id into inserted;
  if inserted is null then
    select state into prior_state from public.smile_generation_billing
      where job_id = p_job_id and user_id = p_user_id;
    return jsonb_build_object('state', coalesce(prior_state, 'unavailable'));
  end if;

  update public.users set credits = credits - 3
    where id = p_user_id and not banned and credits >= 3
    returning credits into remaining;
  if not found then
    delete from public.smile_generation_billing where job_id = inserted;
    select credits into remaining from public.users where id = p_user_id;
    return jsonb_build_object('state', 'insufficient_generations', 'balance', remaining);
  end if;
  return jsonb_build_object('state', 'started', 'balance', remaining);
end $$;

create or replace function public.settle_smile_generations(p_user_id bigint, p_job_id uuid, p_failed boolean)
returns text language plpgsql security invoker set search_path = '' as $$
declare
  bill public.smile_generation_billing%rowtype;
  next_state text;
begin
  select * into bill from public.smile_generation_billing
    where job_id = p_job_id and user_id = p_user_id for update;
  if not found then return 'none'; end if;
  if bill.state <> 'reserved' then return bill.state; end if;

  -- Storage owns file creation and deletion. Only read its metadata here.
  -- The client can upload source/mask, while only the service can write result.enc.
  if exists (select 1 from storage.objects
      where bucket_id = 'photos' and name = p_user_id::text || '/smile-pilot/' || p_job_id::text || '/result.enc') then
    next_state := 'charged';
  elsif p_failed or bill.expires_at <= now() then
    update public.users set credits = credits + bill.generations where id = p_user_id;
    next_state := 'refunded';
  else
    return 'reserved';
  end if;
  update public.smile_generation_billing set state = next_state, settled_at = now() where job_id = bill.job_id;
  return next_state;
end $$;

create or replace function public.settle_expired_smile_generations()
returns integer language plpgsql security invoker set search_path = '' as $$
declare
  bill record;
  settled integer := 0;
begin
  -- One sweep per transaction. Regular status calls can settle unlocked rows.
  if not pg_try_advisory_xact_lock(24201205, 3) then return 0; end if;
  for bill in select job_id, user_id from public.smile_generation_billing
    where state = 'reserved' and expires_at <= now()
    order by expires_at, job_id limit 500 for update skip locked
  loop
    perform public.settle_smile_generations(bill.user_id, bill.job_id, true);
    settled := settled + 1;
  end loop;
  return settled;
end $$;

revoke all on function public.reserve_smile_generations(bigint,uuid) from public, anon, authenticated;
revoke all on function public.settle_smile_generations(bigint,uuid,boolean) from public, anon, authenticated;
revoke all on function public.settle_expired_smile_generations() from public, anon, authenticated;
grant execute on function public.reserve_smile_generations(bigint,uuid) to service_role;
grant execute on function public.settle_smile_generations(bigint,uuid,boolean) to service_role;
grant execute on function public.settle_expired_smile_generations() to service_role;
