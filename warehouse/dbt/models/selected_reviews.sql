select distinct on (order_id) batch_id, record_number, order_id, review_score, review_answer_timestamp
from {{ ref('order_reviews') }}
where review_score is not null and review_answer_timestamp is not null
order by order_id, review_answer_timestamp desc, review_creation_date desc nulls last, record_number
