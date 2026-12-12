-- Aggregate only. Do not print chat IDs, paths, keys, inputs or generation identifiers.
select b.state, b.generations, coalesce(d.delivery,'legacy') as delivery,
       case when d.delivery<>'none' then d.receipt end as telegram,
       count(*) as jobs,
       count(*) filter(where b.state='reserved' and b.expires_at<=now()) as expired,
       count(*) filter(where b.state='reserved' and d.submitted_at < now()-interval '2 minutes' and d.accepted_at is null) as unconfirmed,
       count(*) filter(where d.receipt='sent' and d.message_id is null) as missing_receipts
from public.smile_generation_billing b left join public.smile_dispatch d using(job_id)
where b.expires_at >= now() - interval '24 hours' + interval '12 minutes'
group by 1,2,3,4 order by 1,2,3,4;
