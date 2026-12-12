-- Keep the first confirmation per edition, including the old profile value on upgrade.
create table if not exists public.labframe_consent_receipts (
  user_id bigint not null references public.users(id) on delete cascade,
  version int not null,
  confirmed_at timestamptz not null,
  primary key (user_id, version)
);
alter table public.labframe_consent_receipts enable row level security;
revoke all on public.labframe_consent_receipts from public, anon, authenticated;
grant select, insert on public.labframe_consent_receipts to service_role;

create or replace function public.record_labframe_consent_v3(p_user_id bigint)
returns timestamptz language plpgsql security invoker set search_path = '' as $$
declare
  previous_version integer;
  previous_at timestamptz;
  accepted_at timestamptz;
begin
  select consent_version, consent_at into previous_version, previous_at
    from public.users where id = p_user_id and banned is false for update;
  if not found or previous_version > 3 then raise exception 'account_unavailable'; end if;
  if previous_at is not null and previous_version in (1, 2) then
    insert into public.labframe_consent_receipts values (p_user_id, previous_version, previous_at)
      on conflict do nothing;
  end if;
  if previous_version = 3 and previous_at is not null then
    select confirmed_at into accepted_at from public.labframe_consent_receipts
      where user_id = p_user_id and version = 3;
    if found then return accepted_at; end if;
  end if;
  accepted_at := clock_timestamp();
  insert into public.labframe_consent_receipts values (p_user_id, 3, accepted_at)
    on conflict do nothing;
  update public.users set consent_version = 3, consent_at = accepted_at where id = p_user_id;
  return accepted_at;
end;
$$;
revoke all on function public.record_labframe_consent_v3(bigint) from public, anon, authenticated;
grant execute on function public.record_labframe_consent_v3(bigint) to service_role;

-- Patch just the consent predicate, preserving the deployed studio billing logic and ACL.
do $upgrade$
declare
  definition text := pg_get_functiondef('public.create_job_atomic(bigint,uuid,jsonb,boolean,integer)'::regprocedure);
  before_clause constant text := 'u.consent_version is distinct from 2';
  after_clause constant text := '(u.consent_version is null or u.consent_version not in (2, 3))';
begin
  if strpos(definition, after_clause) > 0 then return; end if;
  if (length(definition) - length(replace(definition, before_clause, ''))) <> length(before_clause)
    then raise exception 'unexpected studio consent predicate'; end if;
  execute replace(definition, before_clause, after_clause);
end;
$upgrade$;
