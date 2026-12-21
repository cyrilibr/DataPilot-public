{% macro typed(key, kind) %}
    {% set x = "(fields->>'" ~ key ~ "')" %}
    {% if kind == 'z' %}
        case when {{ x }} ~ '^[0-9]{1,5}$' then lpad({{ x }}, 5, '0') end
    {% elif kind == 'm' %}
        case when {{ x }} ~ '^[0-9]{1,16}([.][0-9]{1,2})?$' then {{ x }}::numeric(18,2) end
    {% elif kind == 't' %}
        case when {{ x }} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} ([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]$'
              and pg_input_is_valid({{ x }}, 'timestamp') then {{ x }}::timestamp end
    {% elif kind == 's' %}
        case when {{ x }} ~ '^[1-5]$' then {{ x }}::integer end
    {% elif kind in ['lat', 'lng'] %}
        case when {{ x }} ~ '^-?[0-9]{1,3}([.][0-9]{1,30})?$' then
            case when abs({{ x }}::numeric) <= {{ 90 if kind == 'lat' else 180 }}
                 then {{ x }}::numeric end end
    {% else %}
        case when {{ x }} ~ '^[0-9]+$' and pg_input_is_valid({{ x }}, 'integer')
             then {{ x }}::integer end
    {% endif %}
{% endmacro %}

{% macro records(file) %}
from {{ source('bronze', 'records') }}
where batch_id = {{ var('batch_id') | int }}
  and source_file = '{{ file }}'
{% endmacro %}

{% macro issue(key, column) %}
case when {{ column }} is null then '{{ column }}:' ||
    case when coalesce(fields->>'{{ key }}', '') = '' then 'missing' else 'invalid' end end
{% endmacro %}
