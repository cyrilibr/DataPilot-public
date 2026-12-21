import json
import os
import subprocess
from pathlib import Path

import psycopg
import pytest

from warehouse.ingest import ingest
from warehouse.olist import HEADERS
from warehouse.silver import build


def fixture(make_archive, bad=False, extra_rows=None):
    rows = {
        "orders": [
            "a,001,delivered,2018-01-01 11:00:00,2018-02-30 00:00:00,,2018-01-02 12:00:00,2018-01-02 00:00:00",
            "b,001,canceled,2018-01-01 12:00:00,,,,",
            "c,001,delivered,2018-01-02 12:00:00,,,2018-01-01 12:00:00,",
        ],
        "order_items": [
            "a,1,001,001,2018-01-01 12:00:00,30.00,4.90",
            "a,2,001,001,2018-01-01 12:00:00,70,5.10",
        ],
        "order_payments": ["a,1,card,2,10.01", "a,2,voucher,1,99.99"],
        "order_reviews": [
            "r,a,1,,,bad,2018-01-02 00:00:00",
            "r,a,5,,,2018-01-01 00:00:00,2018-01-02 00:00:00",
            "r,a,4,,,2018-01-01 00:00:00,2018-01-02 00:00:00",
            "q,a,6,,,,2018-01-03 00:00:00",
            "p,b,2,,,,bad",
        ],
    }
    if bad:
        rows["orders"].append("d,missing,unknown,2018-02-29 12:00:00,,,,")
        rows["order_items"].append("a,1,missing,001,,1.001,-1")
        rows["order_payments"].append("missing,999999999999999,x,0,NaN")
    for model, extra in (extra_rows or {}).items():
        rows.setdefault(model, []).extend(extra)
    overrides = {}
    for model, lines in rows.items():
        name = f"olist_{model}_dataset.csv"
        overrides[name] = HEADERS[name] + "\n" + "\n".join(lines) + "\n"
    return ingest(make_archive(overrides=overrides))["batch_id"]


def test_silver(make_archive):
    batch = fixture(make_archive)
    with pytest.raises(ValueError):
        build(-1)
    with pytest.raises(subprocess.CalledProcessError) as failure:
        build(fixture(make_archive, bad=True))
    assert failure.value.returncode == 1
    results = json.loads((Path(os.environ["DBT_TARGET_PATH"]) / "run_results.json").read_text())
    assert not any(row["status"] == "error" for row in results["results"])
    failed = [row["unique_id"] for row in results["results"] if row["status"] == "fail"]
    for check in ("line_keys", "accepted_values_orders", "relationships_orders_customer_id",
                  "not_null_orders_order_purchase_timestamp", "not_null_order_items_price",
                  "not_null_order_payments_payment_value"):
        assert any(check in name for name in failed), failed
    build(batch)
    with psycopg.connect(user="datapilot_dbt", password=os.environ["DBT_PASSWORD"]) as db:
        assert db.execute("select count(*) from silver.reconciliation where reconciled").fetchone() == (9,)
        assert db.execute("select record_number, review_score from silver.selected_reviews").fetchall() == [(2, 5)]
        assert dict(db.execute("select outcome, count(*) from silver.review_diagnostics group by 1").fetchall()) == {
            "invalid": 2, "unselected": 2, "selected": 1,
        }
        assert db.execute("select customer_zip_code_prefix from silver.customers").fetchone() == ("00001",)
        assert db.execute("""
            select batch_id, order_approved_at, 'order_approved_at:invalid' = any(issues),
                   order_delivered_customer_date - order_purchase_timestamp = interval '25 hours'
            from silver.orders where order_id = 'a'
        """).fetchone() == (batch, None, True, True)
        assert db.execute("""
            select order_id, payment_delta, missing_payment, delivered_without_items, on_time_eligible
            from silver.order_diagnostics order by order_id
        """).fetchall() == [
            ("a", 0, False, False, True), ("b", None, True, False, False), ("c", None, True, True, False),
        ]
    with psycopg.connect(autocommit=True) as db:
        for sql in [
            "update bronze.batches set status='running', finished_at=null where batch_id=%s",
            "update bronze.files set row_count=0 where batch_id=%s",
            "insert into bronze.files(batch_id,source_file) values (%s,'extra')",
            "insert into bronze.records values (%s,'olist_orders_dataset.csv',100,'{}')",
        ]:
            with pytest.raises(psycopg.errors.RaiseException):
                db.execute(sql, (batch,))
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            db.execute("select * from silver.orders")
    with psycopg.connect(user="datapilot_api", password=os.environ["API_PASSWORD"]) as db:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            db.execute("select * from silver.orders")
