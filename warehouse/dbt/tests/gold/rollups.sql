with evidence as (
    select order_id, price, freight_value, null::numeric as payment_value from {{ ref('order_items') }}
    union all
    select order_id, null, null, payment_value from {{ ref('order_payments') }}
), expected as (
    select order_id, count(price) as items, count(payment_value) as payments,
        sum(price) as merchandise, sum(freight_value) as freight, sum(payment_value) as paid
    from evidence group by order_id
)
select 1 from {{ ref('fct_orders') }} o
left join expected e using (order_id)
left join {{ ref('selected_reviews') }} r using (order_id)
where (o.item_count, o.payment_count, o.merchandise, o.freight, o.paid, o.review_score)
    is distinct from (coalesce(e.items,0), coalesce(e.payments,0), e.merchandise, e.freight, e.paid, r.review_score)
