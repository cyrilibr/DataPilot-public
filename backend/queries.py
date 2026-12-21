"""Only additive components cross bucket boundaries."""

from decimal import Decimal, ROUND_HALF_UP, localcontext


def decimal_string(value, denominator=1):
    if not denominator:
        return None
    with localcontext() as ctx:
        ctx.prec = 60
        return str((Decimal(value) / denominator).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def metrics(row):
    counts = {key: int(row[key]) for key in (
        "orders_placed", "delivered_orders", "merchandise_orders", "canceled_orders",
        "delivery_time_orders", "on_time_eligible_orders", "on_time_orders", "reviewed_orders",
    )}
    return {
        **counts,
        "gmv_brl": decimal_string(row["gmv_brl"]),
        "freight_brl": decimal_string(row["freight_brl"]),
        "aov_brl": decimal_string(row["gmv_brl"], counts["merchandise_orders"]),
        "cancellation_rate_pct": decimal_string(100 * counts["canceled_orders"], counts["orders_placed"]),
        "avg_delivery_hours": decimal_string(row["delivery_seconds"], 3600 * counts["delivery_time_orders"]),
        "on_time_rate_pct": decimal_string(100 * counts["on_time_orders"], counts["on_time_eligible_orders"]),
        "avg_review_score": decimal_string(row["review_score_sum"], counts["reviewed_orders"]),
    }


def buckets(db, start, end, grain=None):
    # Gold has one row per calendar day. A NULL truncation unit groups the whole request.
    rows = db.execute("""
        SELECT min(purchase_date) AS start_date, max(purchase_date) + 1 AS end_date,
            count(*) AS days, sum(orders_placed) AS orders_placed,
            sum(delivered_orders) AS delivered_orders, sum(merchandise_orders) AS merchandise_orders,
            sum(gmv_brl) AS gmv_brl, sum(freight_brl) AS freight_brl,
            sum(canceled_orders) AS canceled_orders, sum(delivery_time_orders) AS delivery_time_orders,
            sum(delivery_seconds) AS delivery_seconds, sum(on_time_eligible_orders) AS on_time_eligible_orders,
            sum(on_time_orders) AS on_time_orders, sum(reviewed_orders) AS reviewed_orders,
            sum(review_score_sum) AS review_score_sum
        FROM gold.v_daily_kpis
        WHERE purchase_date >= %s AND purchase_date < %s
        GROUP BY date_trunc(%s::text, purchase_date::timestamp)
        ORDER BY min(purchase_date)
    """, (start, end, grain)).fetchall()
    if sum(r["days"] for r in rows) != (end - start).days:
        raise IncompleteSnapshot
    return [{"start_date": r["start_date"], "end_date": r["end_date"], "metrics": metrics(r)} for r in rows]


class IncompleteSnapshot(Exception):
    pass


def categories(db, start, end, page, page_size):
    total = db.execute("""
        SELECT count(DISTINCT category_code) AS total FROM gold.v_daily_category_sales
        WHERE purchase_date >= %s AND purchase_date < %s
    """, (start, end)).fetchone()["total"]
    rows = db.execute("""
        SELECT category_code, category_label, sum(items_sold) AS items_sold, sum(gmv_brl) AS gmv_brl
        FROM gold.v_daily_category_sales
        WHERE purchase_date >= %s AND purchase_date < %s
        GROUP BY category_code, category_label
        ORDER BY sum(gmv_brl) DESC, category_code COLLATE "C"
        LIMIT %s OFFSET %s
    """, (start, end, page_size, (page - 1) * page_size)).fetchall()
    items = [{**r, "items_sold": int(r["items_sold"]), "gmv_brl": decimal_string(r["gmv_brl"])} for r in rows]
    return {"page": page, "page_size": page_size, "total_items": total, "items": items}
