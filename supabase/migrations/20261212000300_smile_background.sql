-- Durable hand-off. The private ledger remains the only authority for the owner and price.
create table public.smile_dispatch (
  job_id uuid primary key references public.smile_generation_billing(job_id) on delete cascade,
  queued_at timestamptz not null default now(),
  payload text check (length(payload) between 40 and 8192),
  submitted_at timestamptz,
  accepted_at timestamptz,
  delivery text not null check (delivery in ('none','link-v1','photo-v1')),
  receipt text not null default 'pending' check (receipt in ('pending','sending','sent','unknown','blocked','rejected','cancelled')),
  receipt_at timestamptz,
  message_id bigint,
  check (receipt <> 'sent' or (message_id > 0 and message_id is not null and receipt_at is not null)),
  check (payload is null or submitted_at is null)
);
alter table public.smile_dispatch enable row level security;
revoke all on public.smile_dispatch from public,anon,authenticated;
grant select,insert,update,delete on public.smile_dispatch to service_role;
create index smile_dispatch_pending_idx on public.smile_dispatch(queued_at) where receipt='pending' and delivery<>'none';

-- Send only a job UUID to a fixed, authenticated worker. No photos, keys or prompts in cron.
create or replace function public.wake_smile_worker(p_job uuid)
returns void language plpgsql security invoker set search_path='' as $$
declare secret text;
begin
  select decrypted_secret into secret from vault.decrypted_secrets where name='internal_secret';
  if secret is null or length(secret)=0 then raise exception 'worker not configured'; end if;
  perform net.http_post(
    url:='https://mmegdmfmozgaycuyeacl.supabase.co/functions/v1/smile-preview',
    headers:=jsonb_build_object('Content-Type','application/json','x-internal-secret',secret),
    body:=jsonb_build_object('action','worker','jobId',p_job),
    timeout_milliseconds:=145000);
end $$;
revoke all on function public.wake_smile_worker(uuid) from public,anon,authenticated,service_role;

create or replace function public.start_smile_worker()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  perform public.wake_smile_worker(new.job_id);
  return new;
end $$;
revoke all on function public.start_smile_worker() from public,anon,authenticated,service_role;
create trigger smile_dispatch_start after insert on public.smile_dispatch
  for each row execute function public.start_smile_worker();

-- Also finish jobs acknowledged just before this deployment, without enabling delivery on those jobs.
create or replace function public.poll_smile_workers()
returns void language plpgsql security invoker set search_path='' as $$
declare item record;
begin
  perform public.settle_expired_smile_generations();
  update public.smile_dispatch d set payload=null
    from public.smile_generation_billing b where d.job_id=b.job_id and d.payload is not null and b.state<>'reserved';
  update public.smile_dispatch set receipt='unknown' where receipt='sending' and receipt_at<now()-interval '3 minutes';
  update public.smile_dispatch set receipt='cancelled' where receipt='pending' and delivery<>'none' and queued_at < now()-interval '1 hour';
  for item in
    select b.job_id from public.smile_generation_billing b left join public.smile_dispatch d using(job_id)
    where (b.state='reserved' and b.expires_at>now() and b.expires_at<now()+interval '11 minutes 40 seconds')
      or (b.state in ('charged','refunded') and d.receipt='pending' and d.delivery<>'none' and d.queued_at>now()-interval '1 hour')
    order by b.expires_at limit 60
  loop
    perform public.wake_smile_worker(item.job_id);
  end loop;
end $$;
revoke all on function public.poll_smile_workers() from public,anon,authenticated,service_role;
select cron.schedule('lf-smile-background-v1','30 seconds','select public.poll_smile_workers()');
