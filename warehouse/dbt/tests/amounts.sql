-- Compare each amount at source grain before any joins or rounding.
{% for model, cols in [('order_items', ['price', 'freight_value']), ('order_payments', ['payment_value'])] %}
select '{{ model }}' as model, s.record_number
from {{ ref(model) }} s
join {{ source('bronze','records') }} b using (batch_id, record_number)
where b.source_file = 'olist_{{ model }}_dataset.csv'
and (s.order_id is distinct from b.fields->>'order_id'
{% for col in cols %}
    or s.{{ col }} is distinct from case
        when b.fields->>'{{ col }}' ~ '^[0-9]{1,16}([.][0-9]{1,2})?$'
        then (b.fields->>'{{ col }}')::numeric end
{% endfor %}
)
{% if not loop.last %} union all {% endif %}
{% endfor %}
