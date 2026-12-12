-- A welcome preview cannot be transferred to the studio or exchanged for credits.
-- Existing paid previews do not use the gift. The settlement function already
-- refunds exactly bill.generations, which is zero for this type of reservation.
alter table public.smile_generation_billing
  drop constraint smile_generation_billing_generations_check,
  add constraint smile_generation_billing_generations_check check (generations in (0, 3));

create unique index smile_welcome_once
  on public.smile_generation_billing(user_id)
  where generations = 0 and state in ('reserved','charged');

create or replace function public.reserve_smile_quote(
  p_user_id bigint, p_job_id uuid, p_expected integer
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  remaining integer;
  prior_state text;
  gift_state text;
  price integer;
begin
  if p_expected is null or p_expected not in (0, 3) or p_job_id is null then
    return jsonb_build_object('state','price_changed');
  end if;

  -- Serialize all new quotes for an account. Do not lock existing ledger rows:
  -- settlement takes the ledger lock before updating an account on refunds.
  select credits into remaining from public.users
    where id = p_user_id and banned is false and consent_at is not null and consent_version = 3
    for update;
  if not found then return jsonb_build_object('state','denied'); end if;

  select state into prior_state from public.smile_generation_billing
    where job_id = p_job_id and user_id = p_user_id;
  if found then return jsonb_build_object('state',prior_state,'balance',remaining); end if;

  select state into gift_state from public.smile_generation_billing
    where user_id = p_user_id and generations = 0 and state in ('reserved','charged');
  if gift_state = 'reserved' then
    return jsonb_build_object('state','gift_pending','balance',remaining);
  end if;
  price := case when gift_state = 'charged' then 3 else 0 end;
  if p_expected <> price then
    return jsonb_build_object('state','price_changed','balance',remaining);
  end if;
  if remaining < price then
    return jsonb_build_object('state','insufficient_generations','balance',remaining);
  end if;

  insert into public.smile_generation_billing(job_id,user_id,generations)
    values (p_job_id,p_user_id,price);
  if price > 0 then
    update public.users set credits = credits - price where id = p_user_id returning credits into remaining;
  end if;
  return jsonb_build_object('state','started','balance',remaining);
end;
$$;
revoke all on function public.reserve_smile_quote(bigint,uuid,integer) from public, anon, authenticated;
grant execute on function public.reserve_smile_quote(bigint,uuid,integer) to service_role;
