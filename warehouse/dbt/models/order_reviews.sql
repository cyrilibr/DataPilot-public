with parsed as (
    select batch_id, record_number, fields,
        nullif(btrim(fields->>'review_id'), '') as review_id,
        nullif(btrim(fields->>'order_id'), '') as order_id,
        {{ typed('review_score', 's') }} as review_score,
        nullif(btrim(fields->>'review_comment_title'), '') as review_comment_title,
        nullif(btrim(fields->>'review_comment_message'), '') as review_comment_message,
        {{ typed('review_creation_date', 't') }} as review_creation_date,
        {{ typed('review_answer_timestamp', 't') }} as review_answer_timestamp
    {{ records('olist_order_reviews_dataset.csv') }}
)
select batch_id, record_number, review_id,
    order_id,
    review_score,
    review_comment_title,
    review_comment_message,
    review_creation_date,
    review_answer_timestamp,
    array_remove(array[
        {{ issue('review_id', 'review_id') }},
        {{ issue('review_score', 'review_score') }},
        {{ issue('review_creation_date', 'review_creation_date') }},
        {{ issue('review_answer_timestamp', 'review_answer_timestamp') }}
    ], null) as issues
from parsed
