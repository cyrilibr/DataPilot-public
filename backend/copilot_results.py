"""Validate native result descriptors and return bounded, typed evidence only."""

import json
import re
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal

from backend.copilot_catalog import METRICS
from backend.copilot_metrics import MAX_COUNT, measure, ranking_value
from backend.copilot_planner import buckets
from backend.copilot_readiness import Unavailable
from backend.copilot_sql import REGISTRY
from warehouse.gold_validation import safe_label


class Changed(Unavailable):
    pass


class OutsideCoverage(Unavailable):
    pass


class ResultLimit(Unavailable):
    pass


# Stable built-in PostgreSQL type OIDs. Never trust connection-local type names.
_TYPES = {"bigint": (20, int), "integer": (23, int), "text": (25, str),
          "date": (1082, date), "timestamptz": (1184, datetime), "numeric": (1700, Decimal)}


def require(condition):
    if not condition:
        raise Unavailable()


def fetch(cursor, key):
    fields = REGISTRY[key].outputs
    require(tuple((f.name, f.type_code) for f in cursor.description) ==
            tuple((name, _TYPES[pg][0]) for name, pg in fields))
    require(0 <= cursor.rowcount <= 100)
    rows = cursor.fetchall()
    require(len(rows) == cursor.rowcount)
    for row in rows:
        for i, (value, (_, pg)) in enumerate(zip(row, fields, strict=True)):
            if key == "codes" and i and row[0] == 0:
                require(value is None)
            else:
                require(type(value) is _TYPES[pg][1])
    return rows


def metadata(scope, rows):
    require(len(rows) == 1)
    version, source, published, currency, start, end = rows[0]
    require(re.fullmatch(r"[a-zA-Z0-9._-]{1,256}", version) and source in ("olist", "synthetic")
            and currency == "BRL" and published.utcoffset() is not None and start < end)
    timestamp = published.astimezone(UTC).isoformat().replace("+00:00", "Z")
    if version != scope.version:
        raise Changed()
    if not start <= scope.start < scope.end <= end:
        raise OutsideCoverage()
    return dict(dataset_version=version, source=source, published_at=timestamp, currency=currency,
                coverage=dict(start_date=start.isoformat(), end_date=end.isoformat()))


def check_codes(rows):
    require(len(rows) == 1)
    count, code_bytes, label_bytes = rows[0]
    require(0 <= count <= MAX_COUNT)
    if count:
        require(1 <= code_bytes <= 128 and 1 <= label_bytes <= 128)
    return count


def _rank(plan, rows, available):
    require(len(rows) == min(plan.n, available))
    result, seen = [], set()
    previous = None
    for code, low, high, raw in rows:
        require(safe_label(code) and safe_label(low) and low == high and code not in seen)
        seen.add(code)
        value = ranking_value(plan.metric, raw)
        if previous is not None:
            amount, last_code = previous
            require(amount > raw or (amount == raw and last_code < code.encode()))
        previous = raw, code.encode()
        result.append((code, low, value))
    return result


def _kpis(plan, key, rows):
    scope = plan.scope
    intervals = buckets(scope, plan.grain) if plan.grain else ((scope.start, scope.end),)
    require(len(rows) == len(intervals))
    fields = [name for name, _ in REGISTRY[key].outputs[3:]]
    spec = METRICS[plan.metric]
    result = []
    for (first, last, days, *values), (a, b) in zip(rows, intervals, strict=True):
        require((first, last, days) == (a, b - timedelta(days=1), (b - a).days))
        components = dict(zip(fields, values, strict=True))
        value = measure(plan.metric, [components])
        cells = (a.isoformat(), b.isoformat(), value)
        if spec.denominator:
            cells += (format(components[spec.numerator], "f"), int(components[spec.denominator]))
        result.append(cells)
    return result


def evidence(plan, dataset, key, rows, available):
    cells = _rank(plan, rows, available) if plan.n else _kpis(plan, key, rows)
    result = dict(dataset=dataset, template=key, metric=plan.metric, rows=cells,
                  returned_rows=len(cells), truncated=bool(plan.n and available > plan.n))
    if plan.n:
        result["available_rows"] = available
    # The future HTTP layer must repeat the check on its entire response.
    if len(json.dumps(result, ensure_ascii=False, allow_nan=False).encode()) > 65536:
        raise ResultLimit()
    return result
