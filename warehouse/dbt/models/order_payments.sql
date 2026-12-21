with parsed as (
    select batch_id, record_number, fields,
        nullif(btrim(fields->>'order_id'), '') as order_id,
        {{ typed('payment_sequential', 'i') }} as payment_sequential,
        nullif(btrim(fields->>'payment_type'), '') as payment_type,
        {{ typed('payment_installments', 'n') }} as payment_installments,
        {{ typed('payment_value', 'm') }} as payment_value
    {{ records('olist_order_payments_dataset.csv') }}
)
select batch_id, record_number, order_id,
    payment_sequential,
    payment_type,
    payment_installments,
    payment_value,
    array_remove(array[
        {{ issue('payment_sequential', 'payment_sequential') }},
        {{ issue('payment_installments', 'payment_installments') }},
        {{ issue('payment_value', 'payment_value') }}
    ], null) as issues
from parsed
