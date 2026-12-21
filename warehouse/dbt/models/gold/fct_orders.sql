with items as (
    select order_id, count(*) as item_count, sum(price) as merchandise, sum(freight_value) as freight
    from {{ ref('fct_order_items') }} group by order_id
), payments as (
    select order_id, count(*) as payment_count, sum(payment_value) as paid
    from {{ ref('fct_order_payments') }} group by order_id
)
select o.order_id, o.customer_id, o.order_status, o.order_purchase_timestamp::date as purchase_date,
    o.order_purchase_timestamp, o.order_approved_at, o.order_delivered_carrier_date,
    o.order_delivered_customer_date, o.order_estimated_delivery_date,
    coalesce(item_count, 0) as item_count, merchandise, freight,
    coalesce(payment_count, 0) as payment_count, paid, r.review_score,
    d.delivery_eligible, d.on_time_eligible
from {{ ref('orders') }} o
join {{ ref('order_diagnostics') }} d using (order_id)
left join items using (order_id)
left join payments using (order_id)
left join {{ ref('selected_reviews') }} r using (order_id)
