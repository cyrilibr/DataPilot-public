import os
import subprocess
from decimal import Decimal

import psycopg
import pytest

from test_silver import fixture
from warehouse import gold
from warehouse.silver import build, locked_batch


def api():
    return psycopg.connect(user="datapilot_api", password=os.environ["API_PASSWORD"], autocommit=True)


def snapshot(db):
    return [db.execute(f"select * from gold.v_{view} order by 1, 2").fetchall()
            for view in ("dataset", "daily_kpis", "daily_category_sales")]


def test_publication(make_archive, monkeypatch):
    batch = fixture(make_archive, extra_rows={
        "orders": [
            "d,001,unavailable,2018-01-04 01:00:00,,,,",
            "e,001,delivered,2018-01-04 01:00:00,,,2018-01-04 03:00:00,2018-01-03 00:00:00",
            "f,001,delivered,2018-01-04 01:00:00,,,,",
        ],
        "products": ["001,,,,,,,,", "002,local,,,,,,,", "003,001,,,,,,,"],
        "order_items": [
            "b,1,001,001,,400,2", "d,1,001,001,,800,3",
            "e,1,002,001,,0,0", "f,1,003,001,,20,2",
        ],
    })
    with locked_batch(batch):
        for run in (lambda: gold.publish(batch, "synthetic"), lambda: build(batch)):
            with pytest.raises(RuntimeError, match="already running"):
                run()

    assert gold.publish(batch, "synthetic") in ("published", "already_published")
    with api() as db:
        before = snapshot(db)
        assert gold.publish(batch, "synthetic") == "already_published"
        assert snapshot(db) == before
        assert before[0][0][1] == "synthetic"
        assert len(before[1]) == 4
        assert db.execute("""
            select sum(orders_placed), sum(delivered_orders), sum(canceled_orders),
                sum(merchandise_orders), sum(gmv_brl), sum(freight_brl),
                sum(delivery_time_orders), sum(delivery_seconds), sum(on_time_eligible_orders),
                sum(on_time_orders), sum(reviewed_orders), sum(review_score_sum),
                sum(gmv_brl)/nullif(sum(merchandise_orders),0)
            from gold.v_daily_kpis
        """).fetchone() == (6, 4, 1, 3, 120, 12, 2, 97200, 1, 1, 1, 5, Decimal("40"))
        assert db.execute("""
            select orders_placed, gmv_brl, gmv_brl/nullif(merchandise_orders,0),
                   review_score_sum/nullif(reviewed_orders,0)
            from gold.v_daily_kpis where purchase_date='2018-01-03'
        """).fetchone() == (0, 0, None, None)
        assert [r[1:] for r in before[2]] == [
            ("__unknown__", "Unknown", 2, 100), ("001", "001", 1, 20), ("local", "local", 1, 0),
        ]
        for table in ("published.fct_orders", "published.dataset", "published.daily_kpis",
                      "candidate.fct_order_items", "silver.orders", "bronze.records"):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                db.execute(f"select * from {table}")
        assert not db.execute("select has_table_privilege('gold.v_dataset','UPDATE')").fetchone()[0]

        collision = fixture(make_archive, extra_rows={"products": ["001,__unknown__,,,,,,,"]})
        with pytest.raises(subprocess.CalledProcessError):
            gold.publish(collision, "synthetic")
        assert snapshot(db) == before

        replace = gold.replace_snapshot

        def abort(*args):
            replace(*args)
            assert snapshot(db) == before
            raise RuntimeError("abort before commit")

        monkeypatch.setattr(gold, "replace_snapshot", abort)
        with pytest.raises(RuntimeError, match="abort before commit"):
            gold.publish(fixture(make_archive), "synthetic")
        assert snapshot(db) == before


def test_publication_gate_rolls_back_and_keeps_reader_snapshot(make_archive, monkeypatch):
    prior_batch = fixture(make_archive)
    next_batch = fixture(make_archive, extra_rows={
        "orders": ["g,001,canceled,2018-01-03 12:00:00,,,,"],
    })
    gold.publish(prior_batch, "synthetic")
    validate = gold.verify_publication
    corruptions = [
        ("DELETE FROM published.daily_kpis WHERE purchase_date='2018-01-02'", ValueError, "chronology"),
        (("daily_kpis", "delivered_orders", 2**53), ValueError, "Invalid count"),
        (("daily_kpis", "delivery_time_orders", 0), ValueError, "eligibility"),
        (("daily_category_sales", "gmv_brl", Decimal("1.001")), ValueError, "monetary scale"),
        (("daily_category_sales", "category_label", chr(8238)), ValueError, "category date or text"),
        (("daily_category_sales", "category_label", chr(233) * 65), ValueError, "category date or text"),
        (("daily_category_sales", "gmv_brl", Decimal("101")), ValueError, "reconcile"),
        (("daily_category_sales", "items_sold", 0), ValueError, "Empty category"),
        ("INSERT INTO published.daily_category_sales SELECT * FROM published.daily_category_sales LIMIT 1",
         psycopg.errors.UniqueViolation, "duplicate key"),
        ("INSERT INTO published.daily_kpis SELECT * FROM published.daily_kpis LIMIT 1",
         psycopg.errors.UniqueViolation, "duplicate key"),
        ("""INSERT INTO published.daily_category_sales
            SELECT purchase_date + 1, category_code, 'different', items_sold, 0
            FROM published.daily_category_sales LIMIT 1""", ValueError, "inconsistent label"),
    ]
    with api() as reader, api() as fresh, psycopg.connect(
        user="datapilot_dbt", password=os.environ["DBT_PASSWORD"], autocommit=True,
    ) as warehouse_reader:
        reader.execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
        before = snapshot(reader)

        def all_published():
            return [warehouse_reader.execute(f"SELECT to_jsonb(t) FROM published.{model} t ORDER BY 1").fetchall()
                    for model in (*gold.MODELS, "dataset")]

        private_before = all_published()

        def inject(publisher, command):
            if isinstance(command, str):
                publisher.execute(command)
                return
            table, field, value = command
            deleted = publisher.execute(f"DELETE FROM published.{table} RETURNING *")
            columns = [item.name for item in deleted.description]
            index = columns.index(field)
            placeholders = ", ".join(["%s"] * len(columns))
            for row in deleted.fetchall():
                changed = (*row[:index], value, *row[index + 1:])
                publisher.execute(f"INSERT INTO published.{table} VALUES ({placeholders})", changed)

        def reject_replacement(publisher):
            assert publisher.info.user == "datapilot_dbt"
            assert publisher.execute("SELECT dataset_version FROM published.dataset").fetchone()[0] != before[0][0][0]
            for command, error, message in corruptions:
                with pytest.raises(error, match=message), publisher.transaction():
                    inject(publisher, command)
                    validate(publisher)
            assert snapshot(fresh) == before
            inject(publisher, ("daily_category_sales", "category_label", chr(8238)))
            validate(publisher)

        monkeypatch.setattr(gold, "verify_publication", reject_replacement)
        with pytest.raises(ValueError, match="category date or text"):
            gold.publish(next_batch, "synthetic")
        assert snapshot(reader) == snapshot(fresh) == before
        assert all_published() == private_before

        monkeypatch.setattr(gold, "verify_publication", validate)
        assert gold.publish(next_batch, "synthetic") == "published"
        after = snapshot(fresh)
        assert snapshot(reader) == before
        assert after[0][0][0] != before[0][0][0]
        assert after[0][0][0].endswith(gold.revision())
        assert len(after[1]) == 3
        assert gold.publish(next_batch, "synthetic") == "already_published"
        assert snapshot(fresh) == after
        reader.execute("ROLLBACK")
