-- Read-only pilot snapshot. No account identifiers, patient data or signed URLs.
-- The reservation TTL is set in 20261205203111_smile_generation_billing.sql.
-- Timings include processing after reservation, polling and settlement.
-- They exclude the user's photo selection and local PNG download.
with overlapping as (
  select state, generations, expires_at, settled_at,
         expires_at - interval '12 minutes' as reserved_at,
         extract(epoch from settled_at - (expires_at - interval '12 minutes')) as seconds
  from public.smile_generation_billing
  where (settled_at is null or settled_at >= now() - interval '24 hours')
), recent as (
  select * from overlapping where reserved_at >= now() - interval '24 hours'
), events as (
  select greatest(reserved_at, now() - interval '24 hours') as at_time, 1 as delta from overlapping
  union all
  select settled_at, -1 from overlapping where settled_at is not null
), concurrency as (
  select sum(delta) over (order by at_time) as in_flight from events
)
select
  (select count(*) from public.users where is_admin and not banned) as admins,
  (select count(*) from public.users where smile_tester and not is_admin and not banned) as testers,
  (select count(*) from public.smile_invites
     where used_at is null and revoked_at is null and expires_at > now()) as open_invites,
  count(*) as starts_24h,
  count(*) filter (where state = 'charged') as completed_24h,
  count(*) filter (where state = 'charged' and generations = 0) as welcome_24h,
  count(*) filter (where state = 'charged' and generations = 3) as paid_24h,
  count(*) filter (where state = 'refunded') as refunded_24h,
  coalesce(sum(generations) filter (where state = 'charged'), 0) as generations_charged_24h,
  count(*) filter (where generations not in (0,3)) as wrong_prices_24h,
  coalesce((select max(in_flight) from concurrency), 0) as peak_active_24h,
  round((percentile_cont(0.5) within group (order by seconds)
    filter (where state = 'charged'))::numeric, 1) as median_charged_seconds_24h,
  case when count(*) filter (where state = 'charged') >= 20 then
    round((percentile_cont(0.95) within group (order by seconds)
      filter (where state = 'charged'))::numeric, 1)
  end as p95_charged_seconds_24h,
  (select count(*) from public.smile_generation_billing
    where state = 'reserved') as active_now,
  (select count(*) from public.smile_generation_billing
    where state = 'reserved' and expires_at <= now()) as expired_reservations_now
from recent;
