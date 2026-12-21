with expected as (
    select o.order_purchase_timestamp::date as purchase_date,
        sum(i.price) as gmv, sum(i.freight_value) as freight, count(*) as items,
        count(distinct o.order_id) as merchandise_orders
    from {{ ref('orders') }} o join {{ ref('order_items') }} i using (order_id)
    where o.order_status = 'delivered' group by 1
), categories as (
    select purchase_date, sum(gmv_brl) as gmv, sum(items_sold) as items
    from {{ ref('daily_category_sales') }} group by 1
)
select purchase_date from {{ ref('daily_kpis') }} k
full join expected e using (purchase_date)
full join categories c using (purchase_date)
where k.gmv_brl is distinct from coalesce(e.gmv,0)
   or k.freight_brl is distinct from coalesce(e.freight,0)
   or k.merchandise_orders is distinct from coalesce(e.merchandise_orders,0)
   or c.gmv is distinct from e.gmv or c.items is distinct from e.items
union all
select null::date where (select sum(orders_placed) from {{ ref('daily_kpis') }})
    is distinct from (select count(*) from {{ ref('orders') }})
