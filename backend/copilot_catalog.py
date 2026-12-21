"""Approved Gold projections and purchase-cohort semantics. No database access."""

from dataclasses import dataclass
from types import MappingProxyType

VERSION = "gold-1"
DATASET = "gold.v_dataset"
DAILY = "gold.v_daily_kpis"
CATEGORY = "gold.v_daily_category_sales"

# Ordered, grant-scoped projections. Defaults and unavailable_orders are private.
COLUMNS = MappingProxyType({
    DATASET: (("dataset_version", "text"), ("source", "text"), ("published_at", "timestamptz"),
              ("currency", "text"), ("coverage_start", "date"), ("coverage_end", "date")),
    DAILY: (("purchase_date", "date"), ("orders_placed", "bigint"), ("delivered_orders", "bigint"),
            ("merchandise_orders", "bigint"), ("gmv_brl", "numeric"), ("freight_brl", "numeric"),
            ("canceled_orders", "bigint"), ("delivery_time_orders", "bigint"),
            ("delivery_seconds", "numeric"), ("on_time_eligible_orders", "bigint"),
            ("on_time_orders", "bigint"), ("reviewed_orders", "bigint"), ("review_score_sum", "bigint")),
    CATEGORY: (("purchase_date", "date"), ("category_code", "text"), ("category_label", "text"),
               ("items_sold", "bigint"), ("gmv_brl", "numeric")),
})


@dataclass(frozen=True, slots=True)
class Metric:
    unit: str
    aliases: tuple[str, ...]
    definition: str
    numerator: str
    denominator: str | None = None
    multiplier: int = 1
    divisor: int = 1
    shapes: tuple[str, ...] = ("total", "series")


METRICS = MappingProxyType({
    "orders_placed": Metric("orders", ("orders placed", "orders were placed"),
                            "All placed orders including canceled and unavailable.", "orders_placed"),
    "delivered_orders": Metric("orders", ("delivered orders",),
                               "Snapshot delivered, including missing items or timestamps.", "delivered_orders"),
    "merchandise_orders": Metric("orders", ("delivered orders with items", "merchandise orders"),
                                 "Delivered with at least one valid item.", "merchandise_orders"),
    "canceled_orders": Metric("orders", ("canceled orders",), "Canceled status only.", "canceled_orders"),
    "gmv_brl": Metric("BRL", ("gmv", "delivered merchandise gmv"),
                      "Delivered item prices excluding freight and payments.", "gmv_brl",
                      shapes=("total", "series", "categories")),
    "freight_brl": Metric("BRL", ("freight", "delivered freight"),
                          "Freight on delivered items.", "freight_brl"),
    "aov_brl": Metric("BRL", ("aov", "average delivered merchandise value"),
                      "Delivered GMV per delivered order with items.", "gmv_brl", "merchandise_orders"),
    "cancellation_rate_pct": Metric("percent", ("cancellation rate",),
                                    "Canceled share of all orders placed.", "canceled_orders", "orders_placed", 100),
    "avg_delivery_hours": Metric("hours", ("average delivery hours", "average delivery time"),
                                 "Elapsed wall time for delivered orders with actual timestamp >= purchase.",
                                 "delivery_seconds", "delivery_time_orders", divisor=3600),
    "on_time_rate_pct": Metric("percent", ("on-time rate", "on-time delivery"),
                               "Actual date <= estimate among timed deliveries with estimate >= purchase date.",
                               "on_time_orders", "on_time_eligible_orders", 100),
    "avg_review_score": Metric("score", ("average review score",),
                               "One valid selected answered score per reviewed delivered order.",
                               "review_score_sum", "reviewed_orders"),
    "items_sold": Metric("items", ("items sold",), "Delivered item rows including unknown categories.",
                         "items_sold", shapes=("categories",)),
})
