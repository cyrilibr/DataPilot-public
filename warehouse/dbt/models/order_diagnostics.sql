with items as (
    select order_id, count(*) as item_count, sum(price) as merchandise, sum(freight_value) as freight
    from {{ ref('order_items') }} group by order_id
), payments as (
    select order_id, count(*) as payment_count, sum(payment_value) as paid
    from {{ ref('order_payments') }} group by order_id
)
select o.batch_id, o.record_number, o.order_id,
    o.order_status = 'delivered' and i.item_count is null as delivered_without_items,
    p.payment_count is null as missing_payment,
    p.paid - i.merchandise - i.freight as payment_delta,
    o.order_status = 'delivered' and coalesce(o.order_delivered_customer_date >= o.order_purchase_timestamp, false)
        as delivery_eligible,
    o.order_status = 'delivered' and coalesce(o.order_delivered_customer_date >= o.order_purchase_timestamp
        and o.order_estimated_delivery_date::date >= o.order_purchase_timestamp::date, false) as on_time_eligible
from {{ ref('orders') }} o
left join items i using (order_id)
left join payments p using (order_id)
