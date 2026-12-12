-- Use in an isolated transaction only. All fixtures and balance changes are rolled back.
begin;
set local statement_timeout = '8s';
set local lock_timeout = '2s';
do $test$
declare
  uid bigint := 8846238711366;
  gift uuid := gen_random_uuid();
  next_job uuid := gen_random_uuid();
  paid uuid := gen_random_uuid();
  first_result jsonb;
begin
  if exists (select from public.users where id=uid) then raise exception 'fixture id occupied'; end if;
  if has_function_privilege('anon','public.reserve_smile_quote(bigint,uuid,integer)','EXECUTE')
    or has_function_privilege('authenticated','public.reserve_smile_quote(bigint,uuid,integer)','EXECUTE')
    then raise exception 'incorrect grant'; end if;
  insert into public.users(id, first_name, credits, banned, consent_at, consent_version, funnel_opt_out_at)
    values (uid,'LF-SMILE-QA',0,false,now(),2,now());
  if public.reserve_smile_quote(uid,gift,0)->>'state' <> 'denied' then raise exception 'v2'; end if;
  update public.users set consent_version=3 where id=uid;
  insert into public.smile_generation_billing(job_id,user_id,generations,state,settled_at)
    values (gen_random_uuid(),uid,3,'charged',now());
  if public.reserve_smile_quote(uid,gift,3)->>'state' <> 'price_changed' then raise exception 'gift priority'; end if;
  first_result:=public.reserve_smile_quote(uid,gift,0);
  if first_result->>'state' <> 'started' or first_result->>'balance' <> '0' then raise exception 'no gift'; end if;
  if public.reserve_smile_quote(uid,gift,0)->>'state' <> 'reserved' then raise exception 'retry'; end if;
  if public.reserve_smile_quote(uid,next_job,0)->>'state' <> 'gift_pending' then raise exception 'second'; end if;
  begin
    insert into public.smile_generation_billing(job_id,user_id,generations) values(next_job,uid,0);
    raise exception 'unique guard missing';
  exception when unique_violation then null;
  end;
  if public.settle_smile_generations(uid,gift,true) <> 'refunded' then raise exception 'refund'; end if;
  if (select credits from public.users where id=uid) <> 0 then raise exception 'gift converted to credits'; end if;
  if public.reserve_smile_quote(uid,next_job,0)->>'state' <> 'started' then raise exception 'retry after refund'; end if;
  update public.smile_generation_billing set state='charged',settled_at=now() where job_id=next_job;
  if public.reserve_smile_quote(uid,paid,0)->>'state' <> 'price_changed' then raise exception 'stale gift'; end if;
  if public.reserve_smile_quote(uid,paid,3)->>'state' <> 'insufficient_generations' then raise exception 'insufficient'; end if;
  update public.users set credits=5 where id=uid;
  if public.reserve_smile_quote(uid,paid,3)->>'balance' <> '2' then raise exception 'price'; end if;
  perform public.reserve_smile_quote(uid,paid,3);
  if (select credits from public.users where id=uid) <> 2 then raise exception 'duplicate charge'; end if;
  perform public.settle_smile_generations(uid,paid,true);
  perform public.settle_smile_generations(uid,paid,true);
  if (select credits from public.users where id=uid) <> 5 then raise exception 'refund amount'; end if;
end;
$test$;
rollback;
select not exists(select from public.users where id=8846238711366) as no_fixture;
