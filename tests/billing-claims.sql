-- Isolated PostgreSQL. Load tests/fixtures/jobs-schema.sql and migrations
-- 0027, 0030 and 20261217194000 first. All test data rolls back.
begin;
set local plpgsql.check_asserts = on;

insert into public.users (id, credits, banned) values
  (701, 3, false), (702, 3, false), (703, 0, false), (704, 3, true), (705, 2147483647, false);
insert into public.gifts (code, order_id, package_id, credits, buyer_id)
values ('TEST-ONE', 'claims-one', 'p20', 20, 701),
       ('TEST-TWO', 'claims-two', 'p50', 50, 701);

do $$
declare
  gift record;
  routine text;
begin
  foreach routine in array array[
    'public.claim_gift(text,bigint)',
    'public.gift_claimed_by_me(text,bigint)',
    'public.grant_credits_once(bigint,bigint,int,text,uuid)'
  ] loop
    assert has_function_privilege('service_role', routine, 'execute'), routine;
    assert not has_function_privilege('anon', routine, 'execute'), routine;
    assert not has_function_privilege('authenticated', routine, 'execute'), routine;
  end loop;

  begin
    perform public.claim_gift('TEST-ONE', null);
    raise exception 'null recipient accepted';
  exception when raise_exception then assert sqlerrm = 'user_not_found', sqlerrm; end;
  begin
    perform public.claim_gift('TEST-ONE', 706);
    raise exception 'missing recipient accepted';
  exception when raise_exception then assert sqlerrm = 'user_not_found', sqlerrm; end;
  begin
    perform public.claim_gift('TEST-ONE', 704);
    raise exception 'banned recipient accepted';
  exception when raise_exception then assert sqlerrm = 'banned', sqlerrm; end;
  begin
    perform public.claim_gift('TEST-ONE', 705);
    raise exception 'overflow should roll back the claim';
  exception when numeric_value_out_of_range then null; end;
  assert (select claimed_at is null and claimed_by is null from public.gifts where code = 'TEST-ONE');
  assert not public.gift_claimed_by_me('TEST-ONE', null);
  assert not public.gift_claimed_by_me('TEST-ONE', 702);
  assert not exists (select from public.claim_gift('UNKNOWN', 702));

  select * into strict gift from public.claim_gift('TEST-ONE', 702);
  assert gift.credits = 20 and gift.buyer_id = 701 and gift.package_id = 'p20';
  assert public.gift_claimed_by_me('TEST-ONE', 702);
  assert not public.gift_claimed_by_me('TEST-ONE', 703);
  assert not exists (select from public.claim_gift('TEST-ONE', 702));
  assert not exists (select from public.claim_gift('TEST-ONE', 703));
  assert (select credits = 23 from public.users where id = 702);
  assert (select credits = 3 from public.users where id = 701);
  assert (select credits = 0 from public.users where id = 703);

  delete from public.users where id = 702;
  assert (select claimed_at is not null and claimed_by is null from public.gifts where code = 'TEST-ONE');
  assert not public.gift_claimed_by_me('TEST-ONE', 702);
  assert not exists (select from public.claim_gift('TEST-ONE', 703));
  -- Gifts have always been transferable to any user, including their buyer.
  select * into strict gift from public.claim_gift('TEST-TWO', 701);
  assert gift.credits = 50 and (select credits = 53 from public.users where id = 701);
end;
$$;

-- A failure while writing the ledger must cancel the balance change too.
alter table public.credit_grants add constraint test_grant_write_failure
  check (admin_id <> 890) not valid;
do $$
declare
  k uuid := gen_random_uuid();
  result jsonb;
begin
  begin
    perform public.grant_credits_once(890, 703, 12, null, k);
    raise exception 'expected rejected grant';
  exception when check_violation then null; end;
  assert (select credits = 0 from public.users where id = 703);
  assert not exists (select from public.credit_grants where request_key = k);
  begin
    perform public.grant_credits_once(891, 706, 12, null, k);
    raise exception 'missing recipient accepted';
  exception when raise_exception then assert sqlerrm = 'user_not_found', sqlerrm; end;
  begin
    perform public.grant_credits_once(891, 703, 12, null, null);
    raise exception 'request key missing';
  exception when raise_exception then assert sqlerrm = 'bad_input', sqlerrm; end;
  begin
    perform public.grant_credits_once(891, 703, -1, null, k);
    raise exception 'negative grant accepted';
  exception when raise_exception then assert sqlerrm = 'bad_input', sqlerrm; end;

  -- An administrator from ADMIN_IDS need not have a users record.
  result := public.grant_credits_once(891, 703, 12, '  compensation  ', k);
  assert result = '{"credits":12, "duplicate":false}'::jsonb;
  update public.users set credits = credits - 3 where id = 703;
  result := public.grant_credits_once(891, 703, 12, 'compensation', k);
  assert result = '{"credits":12, "duplicate":true}'::jsonb;
  assert (select credits = 9 from public.users where id = 703);
  assert (select count(*) = 1 from public.credit_grants where request_key = k);
  begin
    perform public.grant_credits_once(891, 701, 12, 'compensation', k);
    raise exception 'conflicting recipient accepted';
  exception when raise_exception then assert sqlerrm = 'idempotency_conflict', sqlerrm; end;
  begin
    perform public.grant_credits_once(891, 703, 13, 'compensation', k);
    raise exception 'conflicting amount accepted';
  exception when raise_exception then assert sqlerrm = 'idempotency_conflict', sqlerrm; end;
  begin
    perform public.grant_credits_once(891, 703, 12, null, k);
    raise exception 'conflicting reason accepted';
  exception when raise_exception then assert sqlerrm = 'idempotency_conflict', sqlerrm; end;

  result := public.grant_credits_once(892, 703, 1, null, k);
  assert result = '{"credits":10, "duplicate":false}'::jsonb;
  assert (select credits = 10 from public.users where id = 703);
  assert (select credits = 53 from public.users where id = 701);
end;
$$;
rollback;
