"""Closed PostgreSQL registry. Only constants participate in SQL construction."""

from dataclasses import dataclass
from datetime import date
from types import MappingProxyType

from backend.copilot_catalog import CATEGORY, COLUMNS, DAILY, DATASET
from backend.copilot_planner import Plan


@dataclass(frozen=True, slots=True)
class Statement:
    view: str
    sql: bytes
    outputs: tuple[tuple[str, str], ...]
    parameters: tuple[str, ...] = ("date", "date")


@dataclass(frozen=True, slots=True)
class Bound:
    template: str
    sql: bytes
    params: tuple[date | int, ...]


_FILTER = " WHERE purchase_date >= $1 AND purchase_date < $2"
_COUNT = "pg_catalog.count(purchase_date) AS days"
_SUMS = tuple((name, "numeric") for name, _ in COLUMNS[DAILY][1:])
_DAYS = (("days", "bigint"),)
_KPI_RESULT = (("first_day", "date"), ("last_day", "date")) + _DAYS + _SUMS
_KPI = ("SELECT pg_catalog.min(purchase_date) AS first_day, pg_catalog.max(purchase_date) AS last_day, "
        + _COUNT + ", " + ", ".join(f"pg_catalog.sum({name}) AS {name}" for name, _ in _SUMS)
        + " FROM gold.v_daily_kpis" + _FILTER)


def _series(unit):
    sql = (_KPI + f" GROUP BY pg_catalog.date_trunc('{unit}'::pg_catalog.text, purchase_date::pg_catalog.timestamp)"
           " ORDER BY pg_catalog.min(purchase_date) ASC LIMIT 100")
    return Statement(DAILY, sql.encode(), _KPI_RESULT)


def _ranking(column):
    sql = ('SELECT category_code, pg_catalog.min(category_label COLLATE pg_catalog."C") AS label_min, '
           'pg_catalog.max(category_label COLLATE pg_catalog."C") AS label_max, '
           f"pg_catalog.sum({column}) AS value FROM gold.v_daily_category_sales"
           + _FILTER + f" GROUP BY category_code ORDER BY pg_catalog.sum({column}) DESC, "
           'category_code COLLATE pg_catalog."C" ASC LIMIT $3')
    return Statement(CATEGORY, sql.encode(), (("category_code", "text"), ("label_min", "text"),
                                             ("label_max", "text"), ("value", "numeric")),
                     ("date", "date", "bigint"))


REGISTRY = MappingProxyType({
    "meta": Statement(DATASET, b"SELECT dataset_version, source, published_at, currency, coverage_start, "
                      b"coverage_end FROM gold.v_dataset LIMIT 2", COLUMNS[DATASET], ()),
    "total": Statement(DAILY, (_KPI + " LIMIT 1").encode(), _KPI_RESULT),
    "day": _series("day"),
    "week": _series("week"),
    "month": _series("month"),
    "days": Statement(DAILY, ("SELECT " + _COUNT + " FROM gold.v_daily_kpis" + _FILTER + " LIMIT 1").encode(),
                      _DAYS),
    "codes": Statement(CATEGORY, ("SELECT pg_catalog.count(DISTINCT category_code) AS codes, "
                                  "pg_catalog.max(pg_catalog.octet_length(category_code)) AS code_bytes, "
                                  "pg_catalog.max(pg_catalog.octet_length(category_label)) AS label_bytes "
                                  "FROM gold.v_daily_category_sales" + _FILTER + " LIMIT 1").encode(),
                       (("codes", "bigint"), ("code_bytes", "integer"), ("label_bytes", "integer"))),
    "rank_gmv": _ranking("gmv_brl"),
    "rank_items": _ranking("items_sold"),
})


def compile_plan(plan: Plan) -> tuple[Bound, ...]:
    """Untrusted until guard-1 validates the complete ordered bundle."""
    if type(plan) is not Plan:
        raise ValueError("Expected a validated plan")
    plan.__post_init__()
    plan.scope.__post_init__()
    dates = (plan.scope.start, plan.scope.end)
    reads = [Bound("meta", REGISTRY["meta"].sql, ())]
    if plan.kind == "categories":
        reads.extend(Bound(key, REGISTRY[key].sql, dates) for key in ("days", "codes"))
        key = "rank_gmv" if plan.metric == "gmv_brl" else "rank_items"
        reads.append(Bound(key, REGISTRY[key].sql, (*dates, plan.n)))
    else:
        key = plan.grain or "total"
        reads.append(Bound(key, REGISTRY[key].sql, dates))
    return tuple(reads)
