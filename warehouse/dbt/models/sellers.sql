with parsed as (
    select batch_id, record_number, fields,
        nullif(btrim(fields->>'seller_id'), '') as seller_id,
        {{ typed('seller_zip_code_prefix', 'z') }} as seller_zip_code_prefix,
        nullif(btrim(fields->>'seller_city'), '') as seller_city,
        nullif(btrim(fields->>'seller_state'), '') as seller_state
    {{ records('olist_sellers_dataset.csv') }}
)
select batch_id, record_number, seller_id,
    seller_zip_code_prefix,
    seller_city,
    seller_state,
    array_remove(array[
        {{ issue('seller_zip_code_prefix', 'seller_zip_code_prefix') }}
    ], null) as issues
from parsed
