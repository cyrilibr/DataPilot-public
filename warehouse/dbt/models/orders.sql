with parsed as (
    select batch_id, record_number, fields,
        nullif(btrim(fields->>'order_id'), '') as order_id,
        nullif(btrim(fields->>'customer_id'), '') as customer_id,
        nullif(btrim(fields->>'order_status'), '') as order_status,
        {{ typed('order_purchase_timestamp', 't') }} as order_purchase_timestamp,
        {{ typed('order_approved_at', 't') }} as order_approved_at,
        {{ typed('order_delivered_carrier_date', 't') }} as order_delivered_carrier_date,
        {{ typed('order_delivered_customer_date', 't') }} as order_delivered_customer_date,
        {{ typed('order_estimated_delivery_date', 't') }} as order_estimated_delivery_date
    {{ records('olist_orders_dataset.csv') }}
)
select batch_id, record_number, order_id,
    customer_id,
    order_status,
    order_purchase_timestamp,
    order_approved_at,
    order_delivered_carrier_date,
    order_delivered_customer_date,
    order_estimated_delivery_date,
    array_remove(array[
        {{ issue('order_purchase_timestamp', 'order_purchase_timestamp') }},
        {{ issue('order_approved_at', 'order_approved_at') }},
        {{ issue('order_delivered_carrier_date', 'order_delivered_carrier_date') }},
        {{ issue('order_delivered_customer_date', 'order_delivered_customer_date') }},
        {{ issue('order_estimated_delivery_date', 'order_estimated_delivery_date') }},
        case when order_delivered_customer_date < order_purchase_timestamp then 'delivery:before_purchase' end,
        case when order_estimated_delivery_date::date < order_purchase_timestamp::date then 'estimate:before_purchase' end
    ], null) as issues
from parsed
