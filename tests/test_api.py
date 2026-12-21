from decimal import Decimal
from unittest.mock import MagicMock

import psycopg
import pytest
from fastapi.openapi.utils import get_openapi
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator, FormatChecker

from backend import api as application, main, queries
from test_silver import fixture
from warehouse.gold import publish

client = TestClient(application.app)
base = "/api/v1/"
dates = {"start_date": "2018-01-01", "end_date": "2018-01-05"}


@pytest.fixture
def published(make_archive):
    batch = fixture(make_archive, extra_rows={
        "orders": [
            "d,001,delivered,2018-01-04 01:00:00,,,2018-01-04 03:00:00,2018-01-05 00:00:00",
            "e,001,delivered,2018-01-04 01:00:00,,,,",
            "f,001,unavailable,2019-01-03 01:00:00,,,,",
        ],
        "products": ["001,,,,,,,,", "002,a,,,,,,,", "003,Z,,,,,,,"],
        "order_items": ["d,1,002,001,,10.00,1", "e,1,003,001,,10.00,0"],
    })
    publish(batch, "synthetic")


def get(route, params=None, status=200):
    response = client.get(base + route, params=params, headers={
        "Origin": "http://localhost:5173", "X-Request-ID": "caller-value",
    })
    assert response.status_code == status, response.text
    request_id = response.headers["x-request-id"]
    assert request_id and request_id != "caller-value"
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["access-control-expose-headers"] == "X-Request-ID"
    body = response.json()
    schema = main.contract["paths"][base + route]["get"]["responses"]["200"]["content"]["application/json"]["schema"]
    if status != 200:
        schema = {"$ref": "#/components/schemas/Error"}
        assert body["error"]["request_id"] == request_id
        assert body["error"]["code"] == {422: "VALIDATION_ERROR", 503: "DATA_UNAVAILABLE", 500: "INTERNAL_ERROR"}[status]
    Draft202012Validator({**schema, "components": main.contract["components"]},
                         format_checker=FormatChecker()).validate(body)
    return body


def test_routes_and_document():
    assert client.get("/openapi.json").json() == main.contract
    paths = get_openapi(title="test", version="1", routes=application.app.routes)["paths"]
    assert paths.keys() == main.contract["paths"].keys()
    get_paths = {path: operations for path, operations in paths.items() if "get" in operations}
    assert len(get_paths) == 16  # 6 analytical/Lab + 4 catalog + 4 quality + 2 operations
    for path, operations in get_paths.items():
        assert list(operations) == ["get"]
        actual = operations["get"]
        expected = main.contract["paths"][path]["get"]
        assert actual["operationId"] == expected["operationId"]
        parameters = [main.contract["components"]["parameters"][p["$ref"].split("/")[-1]] if "$ref" in p else p
                      for p in expected.get("parameters", [])]
        assert [(p["name"], p["in"], p["required"]) for p in actual.get("parameters", [])] == [
            (p["name"], p["in"], p["required"]) for p in parameters]
        for param, spec in zip(actual.get("parameters", []), parameters, strict=True):
            schema = dict(spec["schema"])
            ref = schema.pop("$ref", None)
            if ref:
                schema = {**main.contract["components"]["schemas"][ref.split("/")[-1]], **schema}
            assert schema.items() <= param["schema"].items()
    assert "access-control-allow-origin" not in client.get(base+"dataset", params={"x": 1},
                                                         headers={"Origin": "https://example.org"}).headers


@pytest.mark.parametrize("route,params", [
    ("dataset", {"x": "1"}), ("summary", {}), ("summary", {**dates, "other": 1}),
    ("summary", [*dates.items(), ("end_date", dates["end_date"])]),
    ("summary", {**dates, "start_date": "20180101"}),
    ("summary", {**dates, "start_date": "2018-02-29"}),
    ("summary", {**dates, "end_date": "2018-01-01"}),
    ("summary", {**dates, "end_date": "2019-01-03"}),
    ("summary", {**dates, "end_date": "2018-01-03' OR true --"}),
    ("timeseries", {**dates, "grain": "week'); SELECT 1;--"}),
    ("timeseries", [*dates.items(), ("grain", "day"), ("grain", "month")]),
    ("categories", [*dates.items(), ("page", "1"), ("page", "1")]),
    ("categories", {**dates, "page": "1.0"}), ("categories", {**dates, "page": "10001"}),
    ("categories", {**dates, "page_size": "101"}), ("categories", {**dates, "page": "0"}),
])
def test_bad_parameters(route, params):
    get(route, params, 422)


def test_unpublished(monkeypatch):
    connect = MagicMock()
    connect.return_value.__enter__.return_value.execute.return_value.fetchone.return_value = None
    monkeypatch.setattr(psycopg, "connect", connect)
    get("dataset", status=503)


def test_cohorts_and_categories(published):
    meta = get("dataset")
    assert meta["source"] == "synthetic"
    assert meta["coverage"] == {"start_date": "2018-01-01", "end_date": "2019-01-04"}
    get("summary", {**dates, "start_date": "2017-12-31"}, 422)
    get("summary", {"start_date": "2019-01-01", "end_date": "2019-01-05"}, 422)
    result = get("summary", dates)
    assert result["dataset_version"] == meta["dataset_version"]
    assert result["metrics"] == {
        "orders_placed": 5, "delivered_orders": 4, "merchandise_orders": 3,
        "gmv_brl": "120.00", "freight_brl": "11.00", "aov_brl": "40.00",
        "canceled_orders": 1, "cancellation_rate_pct": "20.00", "delivery_time_orders": 2,
        "avg_delivery_hours": "13.50", "on_time_eligible_orders": 2, "on_time_orders": 2,
        "on_time_rate_pct": "100.00", "reviewed_orders": 1, "avg_review_score": "5.00",
    }
    assert queries.decimal_string(Decimal("1.005")) == "1.01"
    days = get("timeseries", dates)["buckets"]
    assert len(days) == 4 and days[0]["metrics"]["gmv_brl"] == "100.00"
    assert days[1]["metrics"]["aov_brl"] is None
    empty = days[2]["metrics"]
    assert empty["gmv_brl"] == "0.00" and empty["orders_placed"] == 0
    assert all(empty[k] is None for k in ("avg_delivery_hours", "avg_review_score", "cancellation_rate_pct",
                                         "aov_brl", "on_time_rate_pct"))
    assert get("timeseries", {**dates, "grain": "week"})["buckets"][0]["metrics"] == result["metrics"]
    assert len(get("timeseries", {**dates, "end_date": "2019-01-02"})["buckets"]) == 366
    for grain, boundary in [("week", "2018-02-05"), ("month", "2018-02-01")]:
        params = {"start_date": "2018-01-31", "end_date": "2018-02-07", "grain": grain}
        rows = get("timeseries", params)["buckets"]
        assert [(r["start_date"], r["end_date"]) for r in rows] == [
            ("2018-01-31", boundary), (boundary, "2018-02-07")]
    assert [r["category_code"] for r in get("categories", dates)["items"]] == ["__unknown__", "Z", "a"]
    assert get("categories", {**dates, "page": 2, "page_size": 1})["items"][0]["category_code"] == "Z"
    beyond = get("categories", {**dates, "page": 10000, "page_size": 100})
    assert beyond["total_items"] == 3 and beyond["items"] == []
    empty_page = get("categories", {"start_date": "2018-01-03", "end_date": "2018-01-04"})
    assert empty_page["total_items"] == 0 and empty_page["items"] == []


def test_consistent_snapshot(published, make_archive, monkeypatch):
    prior = get("dataset")["dataset_version"]
    original = queries.buckets

    def switch(db, *args):
        assert db.execute("select current_user as role").fetchone()["role"] == "datapilot_api"
        for name, value in [("transaction_isolation", "repeatable read"), ("transaction_read_only", "on"),
                            ("statement_timeout", "2s")]:
            assert db.execute("select current_setting(%s) as setting", (name,)).fetchone()["setting"] == value
        assert publish(fixture(make_archive), "synthetic") == "published"
        return original(db, *args)

    monkeypatch.setattr(queries, "buckets", switch)
    result = get("summary", dates)
    assert result["metrics"]["gmv_brl"] == "120.00"
    assert result["dataset_version"] == prior
    assert get("dataset")["dataset_version"] != prior
    monkeypatch.setattr(queries, "buckets", original)
    get("summary", dates, 422)


def test_failures(published, monkeypatch):
    def timeout(db, *args):
        db.execute("select pg_sleep(3)")

    monkeypatch.setattr(queries, "buckets", timeout)
    get("summary", dates, 503)

    def unexpected(*args):
        raise RuntimeError("sensitive detail")

    monkeypatch.setattr(queries, "buckets", unexpected)
    assert "sensitive" not in str(get("summary", dates, 500))
    with main.snapshot() as (db, _):
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            db.execute("select * from published.fct_orders")
    monkeypatch.setenv("API_PASSWORD", "invalid-test-value")
    assert "invalid-test-value" not in str(get("dataset", status=503))
