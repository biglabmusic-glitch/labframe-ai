-- Public identifiers in the checkout URL are opaque. The server stores the
-- intended recipient, price, product and gift flag before returning any link.
create table public.payment_orders (
  order_ref text primary key default ('lf2-' || left(replace(gen_random_uuid()::text, '-', ''), 24)),
  user_id bigint not null references public.users(id) on delete cascade,
  request_key uuid not null,
  package_id text not null,
  credits int not null check (credits > 0),
  price_rub int not null check (price_rub > 0),
  gift boolean not null,
  first_payment_id text,
  review_at timestamptz,
  created_at timestamptz not null default now(),
  unique(user_id, request_key)
);

-- No signatures, contact details, codes or raw payloads in the review queue.
create table public.payment_reviews (
  id uuid primary key default gen_random_uuid(),
  event_key text not null unique,
  provider_id text,
  order_ref text,
  reason text not null,
  amount_rub numeric(10,2),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolution text check (resolution in ('compensated','retry_verified','dismissed')),
  check ((resolved_at is null) = (resolution is null))
);
create index payment_reviews_open_idx on public.payment_reviews (created_at) where resolved_at is null;
create index payment_reviews_provider_idx on public.payment_reviews (provider_id);
alter table public.payment_orders enable row level security;
alter table public.payment_reviews enable row level security;
revoke all on public.payment_orders, public.payment_reviews from public, anon, authenticated;
grant select on public.payment_orders, public.payment_reviews to service_role;

create or replace function public.open_payment_order(
  p_user_id bigint, p_request_key uuid, p_package_id text, p_credits int, p_price int, p_gift boolean
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  quote public.payment_orders%rowtype;
  blocked boolean;
begin
  select u.banned into blocked from public.users u where u.id=p_user_id for share;
  if not found then raise exception 'user_not_found'; end if;
  if blocked then raise exception 'banned'; end if;
  insert into public.payment_orders (user_id,request_key,package_id,credits,price_rub,gift)
    values (p_user_id,p_request_key,p_package_id,p_credits,p_price,p_gift)
    on conflict (user_id,request_key) do nothing;
  select * into strict quote from public.payment_orders o
    where o.user_id=p_user_id and o.request_key=p_request_key;
  if quote.package_id is distinct from p_package_id or quote.gift is distinct from p_gift then
    raise exception 'idempotency_conflict';
  end if;
  return to_jsonb(quote);
end;
$$;

-- Both linking and settlement serialize on this buyer. A referral arriving
-- after the first payment cannot be rewarded retroactively.
create or replace function public.bind_referral_once(
  p_referee_id bigint, p_code text, p_window_days int
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  me public.users%rowtype;
  inviter bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended('buyer:' || p_referee_id::text, 0));
  select * into me from public.users u where u.id=p_referee_id for no key update;
  if not found then return '{"ok":false,"reason":"no_user"}'::jsonb; end if;
  if me.referred_by is not null then return '{"ok":true,"already":true}'::jsonb; end if;
  if exists (select 1 from public.payments p where p.user_id=me.id) then
    return '{"ok":false,"reason":"already_paid"}'::jsonb;
  end if;
  if me.created_at < now() - make_interval(days => p_window_days) then
    return '{"ok":false,"reason":"too_old"}'::jsonb;
  end if;
  select u.id into inviter from public.users u where u.ref_code=p_code;
  if not found then return '{"ok":false,"reason":"bad_code"}'::jsonb; end if;
  if inviter=me.id then return '{"ok":false,"reason":"self"}'::jsonb; end if;
  insert into public.referrals(referrer_id,referee_id,status) values(inviter,me.id,'joined')
    on conflict (referee_id) do nothing;
  if not found then return '{"ok":true,"already":true}'::jsonb; end if;
  update public.users set referred_by=inviter where id=me.id;
  return '{"ok":true}'::jsonb;
end;
$$;

-- Only the signature-verifying function calls this RPC. One transaction for
-- payment, issuance, and both rewards. Never dedupe on the checkout URL:
-- distinct successful Prodamus transactions can share the same order_num.
create or replace function public.settle_payment(
  p_provider_id text, p_order_ref text, p_amount text, p_raw jsonb, p_legacy jsonb,
  p_gift_code text, p_referrer_bonus int, p_referee_bonus int
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  quote public.payment_orders%rowtype;
  prior public.payments%rowtype;
  issue text;
  paid_sum numeric(10,2);
  inviter bigint;
  blocked boolean;
  balance int;
  recorded uuid;
begin
  if p_raw->>'payment_status' is distinct from 'success' then raise exception 'invalid_status'; end if;
  if p_provider_id ~ '^[A-Za-z0-9_-]{1,128}$' then
    perform pg_advisory_xact_lock(hashtextextended('payment:' || p_provider_id, 0));
  end if;
  if p_amount ~ '^[0-9]{1,8}([.][0-9]{1,2})?$' then paid_sum := p_amount::numeric; end if;
  if p_order_ref ~ '^lf2-[a-f0-9]{24}$' then
    select * into quote from public.payment_orders o where o.order_ref=p_order_ref for update;
  elsif p_order_ref ~ '^lfg?-[0-9]+-p[0-9]+-[a-f0-9]{10}$' and p_legacy is not null then
    -- Links sent before this release have no stored quote.
    quote.user_id := (p_legacy->>'user_id')::bigint;
    quote.credits := (p_legacy->>'credits')::int;
    quote.price_rub := (p_legacy->>'price_rub')::int;
    quote.package_id := p_legacy->>'package_id';
    quote.gift := (p_legacy->>'gift')::boolean;
  end if;

  if p_provider_id is null or p_provider_id !~ '^[A-Za-z0-9_-]{1,128}$' then
    issue := 'invalid_payment_id';
  elsif quote.user_id is null or quote.credits is null or quote.credits <= 0 or
        quote.package_id is null or quote.gift is null or quote.price_rub is null then
    issue := 'unknown_order';
  elsif lower(coalesce(p_raw->>'currency','rub')) <> 'rub' then
    issue := 'currency_mismatch';
  elsif paid_sum is null or paid_sum <> quote.price_rub then
    issue := 'amount_mismatch';
  else
    select * into prior from public.payments p where p.order_id=p_provider_id;
    if found then
      if prior.user_id=quote.user_id and prior.package_id=quote.package_id
         and prior.credits=quote.credits and prior.amount_rub=paid_sum
         and coalesce(nullif(prior.raw->>'order_num',''),prior.raw->>'order_id')=p_order_ref
         and quote.gift = exists(select 1 from public.gifts g where g.order_id=p_provider_id) then
        return '{"status":"duplicate"}'::jsonb;
      end if;
      issue := 'payment_id_conflict';
    end if;
  end if;
  -- Never automatically credit a disputed transaction on a later delivery,
  -- even after a manual compensation or a change to the buyer's ban status.
  if exists (select 1 from public.payment_reviews r where r.provider_id=p_provider_id
             and r.resolution is distinct from 'retry_verified') then
    return '{"status":"review","reason":"already_held"}'::jsonb;
  end if;
  if issue is null then
    perform pg_advisory_xact_lock(hashtextextended('buyer:' || quote.user_id::text, 0));
    if not quote.gift and not exists(select 1 from public.payments p where p.user_id=quote.user_id
        and not exists (select 1 from public.gifts g where g.order_id=p.order_id)) then
      select r.referrer_id into inviter from public.referrals r
        where r.referee_id=quote.user_id and r.status='joined' for update;
    end if;
    -- Use the same lock order even when two referrals point to each other.
    perform 1 from public.users u where u.id in (quote.user_id,inviter) order by u.id for no key update;
    select u.banned into blocked from public.users u where u.id=quote.user_id;
    if not found then issue := 'missing_buyer';
    elsif blocked then issue := 'blocked_buyer'; end if;
  end if;

  if issue is not null then
    insert into public.payment_reviews(event_key,provider_id,order_ref,reason,amount_rub)
      values (encode(sha256(convert_to(p_raw::text,'UTF8')),'hex'), case when p_provider_id ~ '^[A-Za-z0-9_-]{1,128}$' then p_provider_id end,
        case when p_order_ref ~ '^[A-Za-z0-9_-]{1,128}$' then p_order_ref end, issue,paid_sum)
      on conflict (event_key) do nothing returning id into recorded;
    update public.payment_orders set review_at=coalesce(review_at,now())
      where order_ref=quote.order_ref and first_payment_id is null;
    return jsonb_build_object('status','review','reason',issue,'review_id',recorded);
  end if;

  insert into public.payments(order_id,user_id,package_id,credits,amount_rub,raw)
    values (p_provider_id,quote.user_id,quote.package_id,quote.credits,paid_sum,p_raw)
    on conflict(order_id) do nothing;
  if not found then return '{"status":"duplicate"}'::jsonb; end if;
  if quote.gift then
    if p_gift_code is null or p_gift_code !~ '^DAR-[A-Z2-9]{16}$' then raise exception 'invalid_code'; end if;
    insert into public.gifts(code,order_id,package_id,credits,buyer_id)
      values (p_gift_code,p_provider_id,quote.package_id,quote.credits,quote.user_id);
  else
    if inviter is not null then
      if coalesce(p_referrer_bonus,0)<1 or coalesce(p_referee_bonus,0)<1 then raise exception 'invalid_bonus'; end if;
      update public.referrals set status='paid',rewarded_at=now()
        where referee_id=quote.user_id and referrer_id=inviter and status='joined';
      if not found then raise exception 'referral_changed'; end if;
      update public.users u set credits=u.credits+p_referrer_bonus where u.id=inviter;
      if not found then raise exception 'referrer_missing'; end if;
    end if;
    update public.users u set
      credits=u.credits+quote.credits+case when inviter is not null then p_referee_bonus else 0 end,
      referral_rewarded=u.referral_rewarded or inviter is not null
      where u.id=quote.user_id returning u.credits into balance;
    if not found then raise exception 'buyer_missing'; end if;
  end if;
  update public.payment_orders set first_payment_id=coalesce(first_payment_id,p_provider_id),review_at=null
    where order_ref=quote.order_ref;
  return jsonb_build_object('status','applied','user_id',quote.user_id,'gift',quote.gift,
    'credits',quote.credits,'price_rub',quote.price_rub,'balance',balance,'referrer_id',inviter);
end;
$$;

revoke execute on function public.open_payment_order(bigint,uuid,text,int,int,boolean),
  public.bind_referral_once(bigint,text,int),
  public.settle_payment(text,text,text,jsonb,jsonb,text,int,int) from public, anon, authenticated;
grant execute on function public.open_payment_order(bigint,uuid,text,int,int,boolean),
  public.bind_referral_once(bigint,text,int),
  public.settle_payment(text,text,text,jsonb,jsonb,text,int,int) to service_role;
