-- Check that every eligible order has exactly one winner and every candidate is accounted for.
with candidates as (
    select order_id, record_number, review_score,
        row_number() over (partition by order_id order by review_answer_timestamp desc,
            review_creation_date desc nulls last, record_number) as position
    from {{ ref('order_reviews') }}
    where review_score between 1 and 5 and review_answer_timestamp is not null
), expected as (
    select order_id, record_number, review_score from candidates where position = 1
)
select coalesce(e.record_number, s.record_number) as record_number
from expected e full join {{ ref('selected_reviews') }} s using (order_id, record_number, review_score)
where e.record_number is null or s.record_number is null
union all
select r.record_number
from {{ ref('order_reviews') }} r
left join candidates c using (record_number)
left join {{ ref('review_diagnostics') }} d using (record_number)
where d.outcome is distinct from
    case when c.position = 1 then 'selected' when c.position is null then 'invalid' else 'unselected' end
