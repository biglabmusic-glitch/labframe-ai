-- Aggregate only. Includes transient errors on recovered jobs. A refunded
-- reservation is terminal even if the Storage manifest has already been removed.
with recent as (
  select b.state, b.generations, d.delivery, d.receipt, d.message_id,
    b.expires_at, d.submitted_at, d.accepted_at, d.issue_stage, d.issue_http,
    case when d.issue_code is not null then d.issue_code
      when b.state='refunded' and d.job_id is null then 'legacy_or_no_dispatch'
      when b.state='refunded' and b.settled_at >= b.expires_at then
        case when d.submitted_at is null then 'not_submitted'
             when d.accepted_at is null then 'unconfirmed_timeout'
             else 'result_timeout' end
      when b.state='refunded' then 'unclassified' end as issue,
    d.issue_terminal, d.task_cipher is not null as has_handle
  from public.smile_generation_billing b left join public.smile_dispatch d using(job_id)
  where b.expires_at >= now() - interval '24 hours' + interval '12 minutes'
)
select state,generations,coalesce(delivery,'legacy') as delivery,
       case when delivery<>'none' then receipt end as telegram,
       issue_stage,issue,issue_http,issue_terminal,
       count(*) as jobs,
       count(*) filter(where state='reserved' and expires_at<=now()) as expired,
       count(*) filter(where state='reserved' and submitted_at<now()-interval '2 minutes'
         and accepted_at is null) as unconfirmed,
       count(*) filter(where receipt='sent' and message_id is null) as missing_receipts,
       count(*) filter(where state<>'reserved' and has_handle) as stale_handles
from recent
group by 1,2,3,4,5,6,7,8 order by 1,2,3,4,5,6,7,8;
