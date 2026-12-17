-- Use the disposable database in tests/billing-run.sql.
begin;
set local plpgsql.check_asserts=on;
insert into public.users(id,credits,ref_code) values
 (101,3,'ZUB-TEST'),(102,3,null),(103,3,null),(104,3,null),(105,3,null),(106,3,null);
update public.users set banned=true where id=103;

create function pg_temp.pay(provider text,ref text,amount text,code text default 'DAR-ABCDEFGHJKLMNPQR',
  legacy jsonb default null,currency text default 'rub') returns jsonb language sql as $$
  select public.settle_payment(provider,ref,amount,
    jsonb_build_object('order_id',provider,'order_num',ref,'sum',amount,'payment_status','success','currency',currency),
    legacy,code,10,5)
$$;
do $$
declare
  req uuid:=gen_random_uuid();
  first_ref text;
  gift_ref text;
  second_ref text;
  fail_ref text;
  result jsonb;
  routine text;
  old_link text := 'lf-106-p20-abcdef1234';
  legacy jsonb := '{"user_id":106,"package_id":"p20","gift":false,"price_rub":700,"credits":20}';
begin
  foreach routine in array array['public.open_payment_order(bigint,uuid,text,int,int,boolean)',
      'public.settle_payment(text,text,text,jsonb,jsonb,text,int,int)','public.bind_referral_once(bigint,text,int)'] loop
    assert has_function_privilege('service_role',routine,'execute');
    assert not has_function_privilege('anon',routine,'execute');
    assert not has_function_privilege('authenticated',routine,'execute');
  end loop;
  assert not has_table_privilege('anon','public.payment_orders','select');
  assert not has_table_privilege('authenticated','public.payment_reviews','select');
  assert public.bind_referral_once(102,'ZUB-TEST',30)->>'ok'='true';
  assert public.bind_referral_once(102,'ZUB-TEST',30)->>'already'='true';
  first_ref := public.open_payment_order(102,req,'p20',20,700,false)->>'order_ref';
  assert first_ref ~ '^lf2-[a-f0-9]{24}$';
  result := public.open_payment_order(102,req,'p20',20,999,false);
  assert result->>'order_ref'=first_ref and result->>'price_rub'='700';
  begin
    perform public.open_payment_order(102,req,'p20',20,700,true);
    raise exception 'key reused';
  exception when raise_exception then assert sqlerrm='idempotency_conflict'; end;
  begin
    perform public.open_payment_order(103,req,'p20',20,700,false);
    raise exception 'banned user accepted';
  exception when raise_exception then assert sqlerrm='banned'; end;
  assert pg_temp.pay('',first_ref,'700')->>'reason'='invalid_payment_id';
  assert pg_temp.pay('no-such','bad','700')->>'reason'='unknown_order';
  assert pg_temp.pay('no-such','bad','700')->>'review_id' is null;
  assert pg_temp.pay('mismatch',first_ref,'699.999')->>'reason'='amount_mismatch';
  assert pg_temp.pay('wrong',first_ref,'700',currency=>'usd')->>'reason'='currency_mismatch';
  assert (select count(*) from public.payment_reviews)=4;
  assert not exists(select 1 from public.payments);
  assert (select review_at is not null and first_payment_id is null from public.payment_orders where order_ref=first_ref);
  result := pg_temp.pay('pay-1',first_ref,'700.00');
  assert result->>'status'='applied' and result->>'referrer_id'='101' and result->>'balance'='28';
  assert pg_temp.pay('pay-1',first_ref,'700.00')->>'status'='duplicate';
  assert pg_temp.pay('pay-2',first_ref,'700')->>'status'='applied';
  assert (select count(*) from public.payments)=2;
  assert (select credits from public.users where id=102)=48;
  assert (select credits from public.users where id=101)=13;
  assert (select status from public.referrals where referee_id=102)='paid';
  assert (select referral_rewarded from public.users where id=102);

  assert public.bind_referral_once(104,'ZUB-TEST',30)->>'ok'='true';
  gift_ref := public.open_payment_order(104,req,'p20',20,700,true)->>'order_ref';
  assert pg_temp.pay('pay-1',gift_ref,'700')->>'reason'='payment_id_conflict';
  assert pg_temp.pay('gift-1',gift_ref,'700')->>'status'='applied';
  assert pg_temp.pay('gift-1',gift_ref,'700','DAR-ABCDEFGHJKLMNPQS')->>'status'='duplicate';
  assert (select count(*) from public.gifts where buyer_id=104)=1;
  assert (select code from public.gifts where buyer_id=104)='DAR-ABCDEFGHJKLMNPQR';
  assert (select credits from public.users where id=104)=3;
  assert (select credits from public.users where id=101)=13;
  assert (select status from public.referrals where referee_id=104)='joined';
  assert (select credits from public.claim_gift('DAR-ABCDEFGHJKLMNPQR',105))=20;
  assert not exists(select 1 from public.claim_gift('DAR-ABCDEFGHJKLMNPQR',104));
  assert (select credits from public.users where id=105)=23;
  begin
    perform pg_temp.pay('gift-2',gift_ref,'700');
    raise exception 'duplicate code accepted';
  exception when unique_violation then null; end;
  assert not exists (select 1 from public.payments where order_id='gift-2');
  assert pg_temp.pay('gift-2',gift_ref,'700','DAR-ABCDEFGHJKLMNPQS')->>'status'='applied';
  assert (select count(*) from public.gifts where buyer_id=104)=2;

  -- Failure of either bonus must roll back the order, both balances and referral.
  fail_ref := public.open_payment_order(104,gen_random_uuid(),'p20',20,700,false)->>'order_ref';
  update public.users set credits=2147483647 where id=104;
  begin
    perform pg_temp.pay('retry',fail_ref,'700');
    raise exception 'overflow expected';
  exception when numeric_value_out_of_range then null; end;
  assert not exists(select 1 from public.payments where order_id='retry');
  assert (select credits from public.users where id=101)=13;
  assert (select status from public.referrals where referee_id=104)='joined';
  update public.users set credits=3 where id=104;
  assert pg_temp.pay('retry',fail_ref,'700')->>'status'='applied';
  assert (select credits from public.users where id=101)=23;

  assert pg_temp.pay('prior',old_link,'700',legacy=>legacy)->>'status'='applied';
  assert pg_temp.pay('prior',old_link,'700',legacy=>legacy)->>'status'='duplicate';
  assert public.bind_referral_once(106,'ZUB-TEST',30)->>'reason'='already_paid';
  assert (select credits from public.users where id=106)=23;
  second_ref := public.open_payment_order(105,req,'p20',20,700,false)->>'order_ref';
  update public.users set banned=true where id=105;
  assert pg_temp.pay('blocked',second_ref,'700')->>'reason'='blocked_buyer';
  update public.users set banned=false where id=105;
  assert pg_temp.pay('blocked',second_ref,'700')->>'reason'='already_held';
  update public.payment_reviews set resolved_at=now(),resolution='compensated' where provider_id='blocked';
  assert pg_temp.pay('blocked',second_ref,'700')->>'reason'='already_held';
  assert (select credits from public.users where id=105)=23;
end;
$$;
rollback;
