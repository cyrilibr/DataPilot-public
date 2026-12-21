{% for target, source, cols in [
    ('dim_customer', 'customers', 'customer_id, customer_unique_id, customer_state'),
    ('dim_seller', 'sellers', 'seller_id, seller_state'),
    ('dim_product', 'products', 'product_id'),
    ('fct_orders', 'orders', 'order_id, customer_id, order_status, order_purchase_timestamp'),
    ('fct_order_items', 'order_items', 'order_id, order_item_id, product_id, seller_id, price, freight_value, shipping_limit_date'),
    ('fct_order_payments', 'order_payments', 'order_id, payment_sequential, payment_type, payment_value, payment_installments')
] %}
select '{{ target }}' as failed_model from (
    (select {{ cols }} from {{ ref(source) }} except all select {{ cols }} from {{ ref(target) }})
    union all
    (select {{ cols }} from {{ ref(target) }} except all select {{ cols }} from {{ ref(source) }})
) differences
union all
{% endfor %}
select 'reserved category' from {{ ref('products') }} where product_category_name = '__unknown__'
union all
select 'reserved translation' from {{ ref('translations') }} where product_category_name = '__unknown__'
union all
select 'calendar' from {{ ref('dim_date') }}
having count(*) = 0 or count(*) <> count(distinct date) or count(*) <> max(date) - min(date) + 1
union all
select 'missing date' from {{ ref('fct_orders') }} o
left join {{ ref('dim_date') }} d on o.purchase_date = d.date
where d.date is null or o.purchase_date <> o.order_purchase_timestamp::date
