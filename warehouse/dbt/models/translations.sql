with parsed as (
    select batch_id, record_number, fields,
        nullif(btrim(fields->>'product_category_name'), '') as product_category_name,
        nullif(btrim(fields->>'product_category_name_english'), '') as product_category_name_english
    {{ records('product_category_name_translation.csv') }}
)
select batch_id, record_number, product_category_name,
    product_category_name_english
from parsed
