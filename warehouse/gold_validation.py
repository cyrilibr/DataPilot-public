"""Shared Gold value and publication checks. No privileged catalog access."""

import unicodedata
from datetime import timedelta
from decimal import Decimal

MAX_COUNT = 2**53 - 1
_LIMIT = 10**30


def component(key: str, value: int | Decimal) -> int | Decimal:
    if type(value) not in (int, Decimal) or (type(value) is Decimal and not value.is_finite()):
        raise ValueError("Invalid component")
    if not 0 <= value < _LIMIT:
        raise ValueError("Invalid component")
    if type(value) is Decimal:
        if not -6 <= value.as_tuple().exponent <= 30:
            raise ValueError("Invalid numeric scale")
        if value.is_zero():
            value = Decimal(0)
    if key in ("gmv_brl", "freight_brl", "delivery_seconds"):
        if key != "delivery_seconds" and Decimal(value).as_tuple().exponent < -2:
            raise ValueError("Invalid monetary scale")
        return Decimal(value)
    if value > MAX_COUNT or value != int(value):
        raise ValueError("Invalid count")
    return int(value)


def check_eligibility(row, categories):
    if categories:
        if row["items_sold"] == 0 and row["gmv_brl"]:
            raise ValueError("Missing items")
        return
    delivered = row["delivered_orders"]
    reviewed = row["reviewed_orders"]
    if not (row["on_time_orders"] <= row["on_time_eligible_orders"] <= row["delivery_time_orders"] <= delivered
            and row["merchandise_orders"] <= delivered
            and reviewed <= delivered
            and delivered + row["canceled_orders"] <= row["orders_placed"]
            and reviewed <= row["review_score_sum"] <= reviewed * 5
            and (row["delivery_time_orders"] or not row["delivery_seconds"])
            and (row["merchandise_orders"] or not (row["gmv_brl"] or row["freight_brl"]))):
        raise ValueError("Inconsistent eligibility")


def safe_label(value):
    return (0 < len(value.encode()) <= 128 and value.strip()
            and all(unicodedata.category(c) not in ("Cc", "Cf", "Cs") for c in value))


_DAILY = ("orders_placed", "delivered_orders", "merchandise_orders", "gmv_brl", "freight_brl",
          "canceled_orders", "unavailable_orders", "delivery_time_orders", "delivery_seconds",
          "on_time_eligible_orders", "on_time_orders", "reviewed_orders", "review_score_sum")


def verify_publication(db):
    """Validate the staged replacement using only existing published-table SELECT grants."""
    meta = db.execute("SELECT coverage_start, coverage_end FROM published.dataset LIMIT 2").fetchall()
    if len(meta) != 1 or meta[0][0] >= meta[0][1]:
        raise ValueError("Invalid publication metadata")
    start, end = meta[0]
    expected = start
    fields = ", ".join(_DAILY)
    for day, *values in db.execute(f"SELECT purchase_date, {fields} FROM published.daily_kpis ORDER BY purchase_date"):
        if day != expected or day >= end:
            raise ValueError("Invalid KPI chronology")
        row = {key: component(key, value) for key, value in zip(_DAILY, values, strict=True)}
        check_eligibility(row, False)
        if row["delivered_orders"] + row["canceled_orders"] + row["unavailable_orders"] > row["orders_placed"]:
            raise ValueError("Inconsistent order status counts")
        expected += timedelta(days=1)
    if expected != end:
        raise ValueError("Incomplete KPI chronology")

    previous_code, previous_day, previous_label = None, None, None
    for day, code, label, count, value in db.execute("""
        SELECT purchase_date,category_code,category_label,items_sold,gmv_brl
        FROM published.daily_category_sales ORDER BY category_code COLLATE pg_catalog."C",purchase_date
    """):
        if not (start <= day < end and safe_label(code) and safe_label(label)):
            raise ValueError("Invalid category date or text")
        if code == previous_code and (day <= previous_day or label != previous_label):
            raise ValueError("Duplicate category key or inconsistent label")
        if not component("items_sold", count):
            raise ValueError("Empty category")
        component("gmv_brl", value)
        previous_code, previous_day, previous_label = code, day, label
    if db.execute("""
        SELECT 1 FROM published.daily_kpis k LEFT JOIN (
            SELECT purchase_date,sum(gmv_brl) AS gmv FROM published.daily_category_sales GROUP BY purchase_date
        ) c USING (purchase_date) WHERE k.gmv_brl <> coalesce(c.gmv,0) LIMIT 1
    """).fetchone():
        raise ValueError("Category GMV does not reconcile")
