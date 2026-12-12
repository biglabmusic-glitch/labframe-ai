-- Only explicit requests may add or promote a job to full-frame delivery.
alter table public.smile_dispatch drop constraint smile_dispatch_delivery_check,
  add constraint smile_dispatch_delivery_check check (delivery in ('none','link-v1','photo-v1','portrait-v2')),
  add column portrait_requested_at timestamptz,
  add column prior_delivery jsonb,
  add constraint smile_portrait_requested check ((delivery='portrait-v2')=(portrait_requested_at is not null));

-- A single upgrade is permitted on an existing paid or free result. No new bill or model call.
create or replace function public.request_smile_portrait(p_job uuid,p_owner bigint)
returns text language plpgsql security invoker set search_path='' as $$
declare old public.smile_dispatch%rowtype;
begin
  if not exists(select 1 from public.smile_generation_billing b join public.users u on u.id=b.user_id
      where b.job_id=p_job and b.user_id=p_owner and b.state='charged' and b.expires_at>now()-interval '24 hours'
      and not u.banned and u.consent_at is not null and u.consent_version=3 and u.bot_blocked_at is null)
    then return 'denied'; end if;
  select * into old from public.smile_dispatch where job_id=p_job for update;
  if not found then
    insert into public.smile_dispatch(job_id,delivery,portrait_requested_at)
      values (p_job,'portrait-v2',now()) on conflict do nothing;
    if not found then return 'busy'; end if;
    return 'pending'; -- insert trigger schedules the worker
  end if;
  if old.delivery='portrait-v2' then return old.receipt; end if;
  if old.receipt in ('sending','cancelled') then return 'busy'; end if;
  update public.smile_dispatch set
    prior_delivery=jsonb_build_object('delivery',old.delivery,'queued_at',old.queued_at,
      'receipt',old.receipt,'message_id',old.message_id,'receipt_at',old.receipt_at),
    queued_at=now(),delivery='portrait-v2',portrait_requested_at=now(),receipt='pending',
    receipt_at=null,message_id=null,payload=null
  where job_id=p_job;
  perform public.wake_smile_worker(p_job);
  return 'pending';
end $$;
revoke all on function public.request_smile_portrait(uuid,bigint) from public,anon,authenticated;
-- Keep the wake routine internal. Run only this bounded promotion with the function owner's privileges.
alter function public.request_smile_portrait(uuid,bigint) security definer;
grant execute on function public.request_smile_portrait(uuid,bigint) to service_role;

-- A post-send removal is attempted immediately. This is also the orphan sweep
-- for interrupted uploads, deletions, and interrupted Telegram responses.
create or replace function public.smile_expired_objects(p_limit integer default 500)
returns table(name text) language sql security definer set search_path='' stable as $function$
  select o.name from storage.objects o
  where o.bucket_id='photos' and (
    (o.created_at < now()-interval '1 hour' and o.name ~ '^[0-9]+/smile-pilot/[0-9a-f-]{36}/frame\.enc$')
    or (o.created_at < now()-interval '24 hours' and o.name ~ '^[0-9]+/smile-pilot/[0-9a-f-]{36}/(source\.enc|mask\.enc|result\.enc|manifest\.json|running\.json)$')
  )
  order by o.created_at,o.name
  limit greatest(1,least(coalesce(p_limit,500),500));
$function$;
revoke all on function public.smile_expired_objects(integer) from public,anon,authenticated;
grant execute on function public.smile_expired_objects(integer) to service_role;
