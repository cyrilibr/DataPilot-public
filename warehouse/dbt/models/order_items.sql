with parsed as (
    select batch_id, record_number, fields,
        nullif(btrim(fields->>'order_id'), '') as order_id,
        {{ typed('order_item_id', 'i') }} as order_item_id,
        nullif(btrim(fields->>'product_id'), '') as product_id,
        nullif(btrim(fields->>'seller_id'), '') as seller_id,
        {{ typed('shipping_limit_date', 't') }} as shipping_limit_date,
        {{ typed('price', 'm') }} as price,
        {{ typed('freight_value', 'm') }} as freight_value
    {{ records('olist_order_items_dataset.csv') }}
)
select batch_id, record_number, order_id,
    order_item_id,
    product_id,
    seller_id,
    shipping_limit_date,
    price,
    freight_value,
    array_remove(array[
        {{ issue('order_item_id', 'order_item_id') }},
        {{ issue('shipping_limit_date', 'shipping_limit_date') }},
        {{ issue('price', 'price') }},
        {{ issue('freight_value', 'freight_value') }}
    ], null) as issues
from parsed
