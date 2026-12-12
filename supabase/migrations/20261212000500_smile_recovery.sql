-- No additional access grants. Only the service worker can read this RLS table.
-- Acknowledgement is retained only during processing, encrypted with the job key.
alter table public.smile_dispatch
  add column task_cipher text check (task_cipher is null or
    (submitted_at is not null and accepted_at is not null and
     length(task_cipher) between 40 and 212 and task_cipher ~ '^[A-Za-z0-9+/]+={0,2}$')),
  add column issue_stage text check (issue_stage in ('prepare','submit','ack','poll','download','compose','worker')),
  add column issue_code text check (issue_code in (
    'provider_response','provider_failed','provider_unavailable','provider_rejected',
    'storage_error','missing_upload','invalid_encryption','invalid_png','mask_empty',
    'mask_dimensions','mask_too_large','image_dimensions','image_too_large',
    'output_alignment','output_dimensions','timeout','processing_failed','result_missing',
    'job_not_found','private_storage_required','not_configured','expired')),
  add column issue_http smallint check (issue_http between 400 and 599),
  add column issue_at timestamptz,
  add column issue_terminal boolean not null default false;

create function public.forget_smile_task_cipher()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.smile_dispatch set task_cipher = null
  where job_id = new.job_id and task_cipher is not null;
  return new;
end $$;
revoke all on function public.forget_smile_task_cipher() from public,anon,authenticated,service_role;
create trigger smile_forget_task after update of state on public.smile_generation_billing
  for each row when (old.state = 'reserved' and new.state <> 'reserved')
  execute function public.forget_smile_task_cipher();

-- Take locks in settlement order. An acknowledgement arriving after expiry
-- cannot recreate a recovery handle, including during a concurrent refund.
create function public.remember_smile_task(p_job uuid, p_cipher text)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  perform 1 from public.smile_generation_billing
  where job_id = p_job and state = 'reserved' and expires_at > now() for update;
  if not found or p_cipher is null then return false; end if;
  update public.smile_dispatch set task_cipher = p_cipher, accepted_at = now()
  where job_id = p_job and submitted_at is not null and accepted_at is null;
  return found;
end $$;
revoke all on function public.remember_smile_task(uuid,text) from public,anon,authenticated;
grant execute on function public.remember_smile_task(uuid,text) to service_role;
