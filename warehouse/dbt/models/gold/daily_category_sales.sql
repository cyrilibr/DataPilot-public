select purchase_date, category_code, category_label, count(*) as items_sold, sum(price) as gmv_brl
from {{ ref('fct_order_items') }}
join {{ ref('fct_orders') }} using (order_id)
join {{ ref('dim_product') }} using (product_id)
where order_status = 'delivered'
group by purchase_date, category_code, category_label
