with bounds as (
    select min(order_purchase_timestamp)::date as first_day, max(order_purchase_timestamp)::date as last_day
    from {{ ref('orders') }}
)
select day::date as date, date_trunc('week', day)::date as week_start,
    date_trunc('month', day)::date as month_start
from bounds, generate_series(first_day::timestamp, last_day::timestamp, interval '1 day') as day
