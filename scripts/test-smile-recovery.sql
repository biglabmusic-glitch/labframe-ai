-- All fixtures, including the private worker wake-up, stay inside this transaction.
begin;
set local lock_timeout = '2s';
set local statement_timeout = '10s';
do $test$
declare
  uid bigint := 8846238711368;
  j uuid := gen_random_uuid();
  k uuid := gen_random_uuid();
  item uuid;
begin
  if exists (select from public.users where id=uid) then raise exception 'fixture id occupied'; end if;
  if has_function_privilege('anon','public.remember_smile_task(uuid,text)','execute') or
     has_function_privilege('authenticated','public.remember_smile_task(uuid,text)','execute') or
     has_table_privilege('authenticated','public.smile_dispatch','select') or
     has_table_privilege('anon','public.smile_dispatch','select') or
     not has_function_privilege('service_role','public.remember_smile_task(uuid,text)','execute')
     then raise exception 'recovery access'; end if;
  insert into public.users(id,first_name,credits,banned,consent_at,consent_version,funnel_opt_out_at)
    values(uid,'LF-RECOVERY-QA',0,false,now(),3,now());
  foreach item in array array[j,k] loop
    insert into public.smile_generation_billing(job_id,user_id,generations,state)
      values(item,uid,3,'reserved');
    insert into public.smile_dispatch(job_id,delivery,submitted_at) values(item,'none',now());
    if not public.remember_smile_task(item,repeat('a',60)) then raise exception 'missing ack'; end if;
    if public.remember_smile_task(item,repeat('b',60)) then raise exception 'duplicate ack'; end if;
    update public.smile_dispatch set issue_stage='poll',issue_code='provider_unavailable',issue_http=429,
      issue_at=now() where job_id=item;
    begin
      update public.smile_dispatch set issue_code='unknown raw payload' where job_id=item;
      raise exception 'unbounded diagnostic';
    exception when check_violation then null;
    end;
    if item=j then
      if public.settle_smile_generations(uid,item,true)<>'refunded' or
         public.settle_smile_generations(uid,item,true)<>'refunded' then raise exception 'refund'; end if;
    else
      update public.smile_generation_billing set state='charged',settled_at=now() where job_id=item;
    end if;
    if not exists (select from public.smile_dispatch where job_id=item and task_cipher is null
        and issue_code='provider_unavailable' and issue_http=429) then raise exception 'cleanup'; end if;
    if public.remember_smile_task(item,repeat('c',60)) then raise exception 'late ack'; end if;
  end loop;
  if (select credits from public.users where id=uid)<>3 then raise exception 'duplicate refund'; end if;
end $test$;
select 'smile recovery checks passed' as result;
rollback;
