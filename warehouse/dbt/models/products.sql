with parsed as (
    select batch_id, record_number, fields,
        nullif(btrim(fields->>'product_id'), '') as product_id,
        nullif(btrim(fields->>'product_category_name'), '') as product_category_name,
        {{ typed('product_name_lenght', 'n') }} as product_name_length,
        {{ typed('product_description_lenght', 'n') }} as product_description_length,
        {{ typed('product_photos_qty', 'n') }} as product_photos_qty,
        {{ typed('product_weight_g', 'n') }} as product_weight_g,
        {{ typed('product_length_cm', 'n') }} as product_length_cm,
        {{ typed('product_height_cm', 'n') }} as product_height_cm,
        {{ typed('product_width_cm', 'n') }} as product_width_cm
    {{ records('olist_products_dataset.csv') }}
)
select batch_id, record_number, product_id,
    product_category_name,
    product_name_length,
    product_description_length,
    product_photos_qty,
    product_weight_g,
    product_length_cm,
    product_height_cm,
    product_width_cm,
    array_remove(array[
        {{ issue('product_name_lenght', 'product_name_length') }},
        {{ issue('product_description_lenght', 'product_description_length') }},
        {{ issue('product_photos_qty', 'product_photos_qty') }},
        {{ issue('product_weight_g', 'product_weight_g') }},
        {{ issue('product_length_cm', 'product_length_cm') }},
        {{ issue('product_height_cm', 'product_height_cm') }},
        {{ issue('product_width_cm', 'product_width_cm') }}
    ], null) as issues
from parsed
