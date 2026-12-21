with parsed as (
    select batch_id, record_number, fields,
        {{ typed('geolocation_zip_code_prefix', 'z') }} as geolocation_zip_code_prefix,
        {{ typed('geolocation_lat', 'lat') }} as geolocation_lat,
        {{ typed('geolocation_lng', 'lng') }} as geolocation_lng,
        nullif(btrim(fields->>'geolocation_city'), '') as geolocation_city,
        nullif(btrim(fields->>'geolocation_state'), '') as geolocation_state
    {{ records('olist_geolocation_dataset.csv') }}
)
select batch_id, record_number, geolocation_zip_code_prefix,
    geolocation_lat,
    geolocation_lng,
    geolocation_city,
    geolocation_state,
    array_remove(array[
        {{ issue('geolocation_zip_code_prefix', 'geolocation_zip_code_prefix') }},
        {{ issue('geolocation_lat', 'geolocation_lat') }},
        {{ issue('geolocation_lng', 'geolocation_lng') }}
    ], null) as issues
from parsed
