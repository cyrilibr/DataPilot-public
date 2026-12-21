{% set sources = {
    'customers': 'olist_customers_dataset.csv',
    'geolocation': 'olist_geolocation_dataset.csv',
    'order_items': 'olist_order_items_dataset.csv',
    'order_payments': 'olist_order_payments_dataset.csv',
    'order_reviews': 'olist_order_reviews_dataset.csv',
    'orders': 'olist_orders_dataset.csv',
    'products': 'olist_products_dataset.csv',
    'sellers': 'olist_sellers_dataset.csv',
    'translations': 'product_category_name_translation.csv',
} %}
with retained as (
    {% for model, file in sources.items() %}
    select '{{ file }}' as source_file, count(*) as retained,
        count(distinct record_number) as distinct_rows, min(record_number) as first_row,
        max(record_number) as last_row,
        count(*) filter (where batch_id is distinct from {{ var('batch_id') | int }}) as foreign_rows
    from {{ ref(model) }}
    {% if not loop.last %} union all {% endif %}
    {% endfor %}
), raw as (
    select source_file, count(*) as actual, max(record_number) as last_raw
    from {{ source('bronze','records') }} where batch_id = {{ var('batch_id') | int }} group by source_file
), ledger as (
    select source_file, row_count from {{ source('bronze','files') }}
    where batch_id = {{ var('batch_id') | int }}
)
select source_file, row_count, coalesce(actual, 0) as bronze_count, retained,
    row_count = retained and retained = coalesce(actual, 0) and foreign_rows = 0
    and distinct_rows = retained and (retained = 0 or
        (first_row = 1 and last_row = retained and last_raw = retained)) as reconciled
from retained full join ledger using (source_file) full join raw using (source_file)
