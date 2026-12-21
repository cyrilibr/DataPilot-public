with cohorts as (
    select order_purchase_timestamp::date as purchase_date, order_status, review_score,
        case when order_status = 'delivered' and order_delivered_customer_date >= order_purchase_timestamp
            then extract(epoch from order_delivered_customer_date - order_purchase_timestamp) end as seconds,
        case when order_estimated_delivery_date::date >= order_purchase_timestamp::date
            then order_delivered_customer_date::date <= order_estimated_delivery_date::date end as timely
    from {{ ref('orders') }} left join {{ ref('selected_reviews') }} using (order_id)
), expected as (
    select purchase_date, count(*) as placed,
        count(*) filter (where order_status = 'delivered') as delivered,
        count(*) filter (where order_status = 'canceled') as canceled,
        count(*) filter (where order_status = 'unavailable') as unavailable,
        count(seconds) as timed, coalesce(sum(seconds),0) as duration,
        count(seconds) filter (where timely is not null) as eligible,
        count(seconds) filter (where timely) as on_time,
        count(review_score) filter (where order_status = 'delivered') as reviewed,
        coalesce(sum(review_score) filter (where order_status = 'delivered'),0) as scores
    from cohorts group by purchase_date
)
select purchase_date from expected
left join {{ ref('daily_kpis') }} using (purchase_date)
where (placed, delivered, canceled, unavailable, timed, duration, eligible, on_time, reviewed, scores)
    is distinct from (orders_placed, delivered_orders, canceled_orders, unavailable_orders, delivery_time_orders,
        delivery_seconds, on_time_eligible_orders, on_time_orders, reviewed_orders, review_score_sum)
