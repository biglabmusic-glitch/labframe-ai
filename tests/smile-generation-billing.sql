begin;
insert into public.users(id, credits) values (2001, 6), (2002, 2), (2003, 3);
set local role service_role;

do $$
declare
  result_job constant uuid := '00000000-0000-0000-0000-000000000101';
  failed_job constant uuid := '00000000-0000-0000-0000-000000000102';
  orphan_job constant uuid := '00000000-0000-0000-0000-000000000103';
  insufficient_job constant uuid := '00000000-0000-0000-0000-000000000104';
begin
  if has_function_privilege('anon','public.reserve_smile_generations(bigint,uuid)','EXECUTE') or
     has_function_privilege('authenticated','public.settle_smile_generations(bigint,uuid,boolean)','EXECUTE') or
     has_function_privilege('authenticated','public.settle_expired_smile_generations()','EXECUTE') or
     has_table_privilege('anon','public.smile_generation_billing','SELECT') then
    raise exception 'public access to smile billing';
  end if;
  if (select not relrowsecurity from pg_class where oid='public.smile_generation_billing'::regclass) then
    raise exception 'missing ledger RLS';
  end if;
  if public.reserve_smile_generations(2002, insufficient_job) <> '{"state":"insufficient_generations","balance":2}'::jsonb then
    raise exception 'insufficient balance response';
  end if;
  if exists (select from public.smile_generation_billing where job_id=insufficient_job) then
    raise exception 'unsuccessful reserve created a charge';
  end if;
  if public.reserve_smile_generations(2001, result_job) <> '{"state":"started","balance":3}'::jsonb then
    raise exception 'initial reserve';
  end if;
  if public.reserve_smile_generations(2001, result_job)->>'state' <> 'reserved' or
    public.reserve_smile_generations(2002, result_job)->>'state' <> 'unavailable' or
    public.settle_smile_generations(2002, result_job, true) <> 'none' then
    raise exception 'owner mismatch or duplicate reserve';
  end if;
  if public.settle_smile_generations(2001, result_job, false) <> 'reserved' then
    raise exception 'premature settlement';
  end if;
  if public.reserve_smile_generations(2001, failed_job) <> '{"state":"started","balance":0}'::jsonb or
    public.settle_smile_generations(2001, failed_job, true) <> 'refunded' or
    public.settle_smile_generations(2001, failed_job, true) <> 'refunded' then
    raise exception 'refund must be idempotent';
  end if;
  if (select credits from public.users where id=2001) <> 3 then raise exception 'duplicate debit/refund'; end if;
  if public.reserve_smile_generations(2003, orphan_job) <> '{"state":"started","balance":0}'::jsonb then
    raise exception 'orphan fixture could not reserve';
  end if;
  update public.smile_generation_billing set expires_at=now()-interval '1 second'
    where job_id in (result_job,orphan_job);
end $$;

reset role;
insert into storage.objects(bucket_id,name) values
 ('photos','2001/smile-pilot/00000000-0000-0000-0000-000000000101/result.enc');
set local role service_role;

do $$
begin
  if public.settle_expired_smile_generations() <> 2 or public.settle_expired_smile_generations() <> 0 then
    raise exception 'expiration sweep duplicate or missing charge';
  end if;
  if public.settle_smile_generations(2001,'00000000-0000-0000-0000-000000000101',true) <> 'charged' or
     public.settle_smile_generations(2003,'00000000-0000-0000-0000-000000000103',false) <> 'refunded' or
     (select credits from public.users where id=2001) <> 3 or
     (select credits from public.users where id=2003) <> 3 then
    raise exception 'lost or double-applied terminal settlement';
  end if;
end $$;
rollback;
