-- A deleted recipient clears claimed_by via the FK, but must not reopen a gift.
-- Keep the original RPC shape for bot versions still in flight.
create or replace function public.claim_gift(p_code text, p_user_id bigint)
returns table (credits int, buyer_id bigint, package_id text)
language plpgsql security definer set search_path = ''
as $$
declare
  recipient_banned boolean;
  gift record;
begin
  select u.banned into recipient_banned
    from public.users as u where u.id = p_user_id
    for no key update;
  if not found then raise exception 'user_not_found'; end if;
  if recipient_banned then raise exception 'banned'; end if;

  update public.gifts as g
     set claimed_by = p_user_id, claimed_at = now()
   where g.code = p_code and g.claimed_by is null and g.claimed_at is null
  returning g.credits, g.buyer_id, g.package_id into gift;
  if not found then return; end if;

  -- credits is also an OUT parameter. Qualify the column on the right.
  update public.users as u set credits = u.credits + gift.credits where u.id = p_user_id;
  if not found then raise exception 'user_not_found'; end if;
  return query select gift.credits, gift.buyer_id, gift.package_id;
end;
$$;

-- A retried start command may follow a successful claim whose reply was lost.
-- Do not expose the identity of a different recipient.
create or replace function public.gift_claimed_by_me(p_code text, p_user_id bigint)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.gifts as g
     where g.code = p_code and g.claimed_by = p_user_id and g.claimed_at is not null
  );
$$;

-- Keep historical grants intact. New grants store the balance as it was at
-- commit so a duplicate returns the original receipt even after later spending.
alter table public.credit_grants
  add column if not exists request_key uuid,
  add column if not exists balance_after int;
create unique index if not exists credit_grants_admin_request_idx
  on public.credit_grants (admin_id, request_key) where request_key is not null;

-- Admin authorization (including ADMIN_IDS) is checked by the admin function.
create or replace function public.grant_credits_once(
  p_admin_id bigint, p_user_id bigint, p_delta int, p_reason text, p_request_key uuid
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  previous public.credit_grants%rowtype;
  normalized_reason text := nullif(left(btrim(p_reason), 200), '');
  balance int;
begin
  if p_admin_id is null or p_admin_id <= 0 or p_request_key is null or
     p_delta is null or p_delta < 1 then
    raise exception 'bad_input';
  end if;
  if p_user_id is null then raise exception 'user_not_found'; end if;

  -- Serialize only identical requests, including a conflicting retry that
  -- names another recipient. The unique index also guards the ledger itself.
  perform pg_advisory_xact_lock(hashtextextended(
    'grant_credits_once:' || p_admin_id::text || ':' || p_request_key::text, 0
  ));
  select * into previous from public.credit_grants as c
   where c.admin_id = p_admin_id and c.request_key = p_request_key;
  if found then
    if previous.user_id <> p_user_id or previous.delta <> p_delta or
       previous.reason is distinct from normalized_reason then
      raise exception 'idempotency_conflict';
    end if;
    return jsonb_build_object('credits', previous.balance_after, 'duplicate', true);
  end if;

  update public.users as u
     set credits = greatest(u.credits + p_delta, 0)
   where u.id = p_user_id returning u.credits into balance;
  if not found then raise exception 'user_not_found'; end if;

  insert into public.credit_grants (admin_id, user_id, delta, reason, request_key, balance_after)
  values (p_admin_id, p_user_id, p_delta, normalized_reason, p_request_key, balance);
  return jsonb_build_object('credits', balance, 'duplicate', false);
end;
$$;

revoke execute on function public.claim_gift(text,bigint),
  public.gift_claimed_by_me(text,bigint),
  public.grant_credits_once(bigint,bigint,int,text,uuid) from public, anon, authenticated;
grant execute on function public.claim_gift(text,bigint),
  public.gift_claimed_by_me(text,bigint),
  public.grant_credits_once(bigint,bigint,int,text,uuid) to service_role;
