with orders as (
    select *, order_status = 'delivered' as delivered from {{ ref('fct_orders') }}
)
select d.date as purchase_date, count(order_id) as orders_placed,
    count(*) filter (where delivered) as delivered_orders,
    count(*) filter (where delivered and item_count > 0) as merchandise_orders,
    coalesce(sum(merchandise) filter (where delivered), 0) as gmv_brl,
    coalesce(sum(freight) filter (where delivered), 0) as freight_brl,
    count(*) filter (where order_status = 'canceled') as canceled_orders,
    count(*) filter (where order_status = 'unavailable') as unavailable_orders,
    count(*) filter (where delivery_eligible) as delivery_time_orders,
    coalesce(sum(extract(epoch from order_delivered_customer_date - order_purchase_timestamp))
        filter (where delivery_eligible), 0) as delivery_seconds,
    count(*) filter (where on_time_eligible) as on_time_eligible_orders,
    count(*) filter (where on_time_eligible
        and order_delivered_customer_date::date <= order_estimated_delivery_date::date) as on_time_orders,
    count(review_score) filter (where delivered) as reviewed_orders,
    coalesce(sum(review_score) filter (where delivered), 0) as review_score_sum
from {{ ref('dim_date') }} d left join orders on purchase_date = d.date
group by d.date
