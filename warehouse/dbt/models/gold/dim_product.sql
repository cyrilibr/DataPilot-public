select product_id, coalesce(product_category_name, '__unknown__') as category_code,
    coalesce(product_category_name_english, product_category_name, 'Unknown') as category_label
from {{ ref('products') }}
left join {{ ref('translations') }} using (product_category_name)
