select r.batch_id, r.record_number,
    case when r.review_score is null or r.review_answer_timestamp is null then 'invalid'
         when s.record_number is null then 'unselected' else 'selected' end as outcome
from {{ ref('order_reviews') }} r
left join {{ ref('selected_reviews') }} s using (batch_id, record_number)
