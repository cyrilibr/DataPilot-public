with parsed as (
    select batch_id, record_number, fields,
        nullif(btrim(fields->>'customer_id'), '') as customer_id,
        nullif(btrim(fields->>'customer_unique_id'), '') as customer_unique_id,
        {{ typed('customer_zip_code_prefix', 'z') }} as customer_zip_code_prefix,
        nullif(btrim(fields->>'customer_city'), '') as customer_city,
        nullif(btrim(fields->>'customer_state'), '') as customer_state
    {{ records('olist_customers_dataset.csv') }}
)
select batch_id, record_number, customer_id,
    customer_unique_id,
    customer_zip_code_prefix,
    customer_city,
    customer_state,
    array_remove(array[
        {{ issue('customer_zip_code_prefix', 'customer_zip_code_prefix') }}
    ], null) as issues
from parsed
