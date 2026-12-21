"""Pure arithmetic on additive Gold components. Never combine precomputed ratios."""

from collections.abc import Iterable, Mapping
from decimal import Context, Decimal, ROUND_HALF_UP, localcontext

from backend.copilot_catalog import CATEGORY, COLUMNS, DAILY, METRICS
from warehouse.gold_validation import MAX_COUNT, check_eligibility, component

_LIMIT = 10**30
_KPI = tuple(name for name, _ in COLUMNS[DAILY][1:])
_SALES = tuple(name for name, _ in COLUMNS[CATEGORY][-2:])


def _rounded(numerator: Decimal, denominator: int) -> str | None:
    if not denominator:
        return None
    result = (numerator / denominator).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    units, scale = numerator.as_integer_ratio()
    cents, remainder = divmod(units * 100, scale * denominator)
    if result >= _LIMIT or result * 100 != cents + (2 * remainder >= scale * denominator):
        raise ValueError("Rounded value outside contract")
    return format(result, "f")


def ranking_value(metric: str, aggregate: Decimal) -> int | str:
    """Validate the one selected sum. Full-row eligibility belongs to the publication gate."""
    if metric not in ("gmv_brl", "items_sold") or type(aggregate) is not Decimal:
        raise ValueError("Invalid category aggregate")
    value = component(metric, aggregate)
    if metric == "items_sold":
        if not value:
            raise ValueError("Empty category")
        return value
    with localcontext(Context(prec=60, rounding=ROUND_HALF_UP)):
        return _rounded(value, 1)


def measure(metric: str, rows: Iterable[Mapping[str, int | Decimal]], *,
            categories: bool = False) -> int | str | None:
    """Rows are complete component sets for one bucket or one category, without dimension fields."""
    if type(metric) is not str or metric not in METRICS or type(categories) is not bool:
        raise ValueError("Invalid measure")
    spec = METRICS[metric]
    if ("categories" if categories else "total") not in spec.shapes:
        raise ValueError("Invalid grain")
    keys = _SALES if categories else _KPI
    totals = dict.fromkeys(keys, 0)
    with localcontext(Context(prec=60, rounding=ROUND_HALF_UP)):
        for row in rows:
            if row.keys() != totals.keys():
                raise ValueError("Invalid component set")
            checked = {k: component(k, row[k]) for k in keys}
            check_eligibility(checked, categories)
            for k, value in checked.items():
                totals[k] = component(k, totals[k] + value)
        if spec.unit in ("orders", "items"):
            return totals[spec.numerator]
        eligible = totals[spec.denominator] if spec.denominator else 1
        return _rounded(Decimal(totals[spec.numerator]) * spec.multiplier, eligible * spec.divisor)
