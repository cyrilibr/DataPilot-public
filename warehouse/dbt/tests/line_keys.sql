{% for model, key in [('order_items','order_item_id'), ('order_payments','payment_sequential')] %}
select '{{ model }}' as model, min(record_number) as record_number
from {{ ref(model) }}
group by order_id, {{ key }}
having count(*) > 1 or {{ key }} <= 0
{% if not loop.last %} union all {% endif %}
{% endfor %}
