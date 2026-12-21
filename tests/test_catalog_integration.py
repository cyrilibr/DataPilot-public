"""DP-06A-I: the catalog routes through the real application entry point (backend.api). No database needed:
observation is unreachable here, which also exercises the degraded path."""

import json
import re

import pytest
from fastapi.openapi.utils import get_openapi
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator, FormatChecker

from backend import api, catalog as domain, catalog_build, catalog_http as http, main

BASE = "/api/v1/catalog"
ORIGIN = {"Origin": "http://localhost:5173"}
ANALYTICS = ("/api/v1/dataset", "/api/v1/summary", "/api/v1/timeseries", "/api/v1/categories")


@pytest.fixture(scope="module")
def snapshot(tmp_path_factory):
    path = tmp_path_factory.mktemp("catalog") / "catalog.snapshot.json"
    path.write_bytes(domain.dump_snapshot(catalog_build.build_catalog(strict=True)))
    return path


@pytest.fixture
def client(snapshot, monkeypatch):
    monkeypatch.setenv("API_PASSWORD", "invalid-test-value")  # observation fails fast and degrades
    http.load(api.app, snapshot)
    yield TestClient(api.app)
    http.load(api.app, snapshot)


def schema_for(path, status):
    spec = main.contract["paths"][path]["get"]["responses"][status]["content"]["application/json"]["schema"]
    return Draft202012Validator({**spec, "components": main.contract["components"]}, format_checker=FormatChecker())


def checked(client, url, status=200, route=None):
    response = client.get(url, headers=ORIGIN | {"X-Request-ID": "caller-value"})
    assert response.status_code == status, response.text
    rid = response.headers["x-request-id"]
    assert re.fullmatch(r"[0-9a-f]{32}", rid) and rid != "caller-value"
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["access-control-allow-origin"] == ORIGIN["Origin"]
    assert response.headers["access-control-expose-headers"] == "X-Request-ID"
    body = response.json()
    if status != 200:
        assert body["error"]["request_id"] == rid
    if route:
        schema_for(route, str(status)).validate(body)
    return body


def test_four_routes_are_served_by_the_real_application(client):
    summary = checked(client, BASE, route=BASE)
    assert summary["counts"]["objects"] == 50 and summary["publication"]["state"] == "not_observed"
    assert summary["publication"]["reason"] == "observation_failed"
    listing = checked(client, BASE + "/objects?layer=reporting", route=BASE + "/objects")
    assert [i["id"] for i in listing["items"]] == sorted(OBSERVABLE_IDS)
    detail = checked(client, BASE + "/objects/reporting.v_dataset", route=BASE + "/objects/{object_id}")
    assert detail["publication"] == {"state": "not_observed", "columns_match": None, "dataset_version": None, "published_at": None}
    graph = checked(client, BASE + "/lineage?object_id=metric.gmv_brl&direction=upstream&depth=3", route=BASE + "/lineage")
    assert graph["nodes"][0]["hops"] is not None and graph["truncated"] is False
    assert checked(client, BASE + "/objects/silver.orders")["publication"]["state"] == "not_observable"


OBSERVABLE_IDS = list(domain.OBSERVABLE)


@pytest.mark.parametrize("url, status, code", [
    ("/objects/gold.missing", 404, "NOT_FOUND"), ("/lineage?object_id=gold.missing", 404, "NOT_FOUND"),
    ("/nope", 404, "NOT_FOUND"), ("/", 404, "NOT_FOUND"),
    ("/objects?page=0", 422, "VALIDATION_ERROR"), ("/objects?page=1&page=2", 422, "VALIDATION_ERROR"),
    ("/objects?layer=nope", 422, "VALIDATION_ERROR"), ("/objects?extra=1", 422, "VALIDATION_ERROR"),
    ("/objects/Bad%20Id", 422, "VALIDATION_ERROR"), ("?x=1", 422, "VALIDATION_ERROR"),
    ("/lineage?depth=11", 422, "VALIDATION_ERROR"), ("/lineage?direction=x", 422, "VALIDATION_ERROR")])
def test_error_envelopes(client, url, status, code):
    body = checked(client, BASE + url, status)
    assert body["error"]["code"] == code and set(body["error"]) == {"code", "message", "request_id"}
    if status == 404 and url != "/nope" and url != "/":
        schema_for(BASE + "/objects/{object_id}", "404").validate(body)


@pytest.mark.parametrize("path", ["", "/objects", "/objects/gold.dataset", "/lineage"])
@pytest.mark.parametrize("method", ["post", "put", "patch", "delete", "head", "options"])
def test_unsupported_methods_return_405_with_allow(client, path, method):
    response = getattr(client, method)(BASE + path)
    assert response.status_code == 405 and response.headers["allow"] == "GET"
    assert response.headers["cache-control"] == "no-store" and response.headers["x-request-id"]
    if method != "head":
        assert response.json()["error"]["code"] == "METHOD_NOT_ALLOWED"


def test_cors_matches_the_existing_policy(client):
    assert "access-control-allow-origin" not in client.get(BASE, headers={"Origin": "https://example.org"}).headers
    preflight = client.options(BASE, headers=ORIGIN | {"Access-Control-Request-Method": "GET"})
    assert preflight.status_code == 200 and preflight.headers["access-control-allow-methods"] == "GET"
    assert client.options(BASE, headers=ORIGIN | {"Access-Control-Request-Method": "POST"}).status_code == 400


def test_runtime_openapi_advertises_the_catalog_and_matches_the_routes(client):
    served = client.get("/openapi.json").json()
    assert served == main.contract
    paths = get_openapi(title="t", version="1", routes=api.app.routes)["paths"]
    assert paths.keys() == main.contract["paths"].keys() and {p for p in paths if p.startswith(BASE)} == set(http.PATHS)
    for path in http.PATHS:
        expected, actual = main.contract["paths"][path]["get"], paths[path]["get"]
        assert actual["operationId"] == expected["operationId"] and list(paths[path]) == ["get"]
        params = [(p["name"], p["in"], p["required"]) for p in expected.get("parameters", [])]
        assert [(p["name"], p["in"], p["required"]) for p in actual.get("parameters", [])] == params


def test_existing_contract_is_only_extended(client):
    served = main.contract
    old = {"/api/v1/copilot/turns": "createCopilotTurn", "/api/v1/dataset": "getDataset", "/api/v1/summary": "getSummary",
           "/api/v1/timeseries": "getTimeseries", "/api/v1/categories": "getCategories",
           "/api/v1/forecasting-lab/comparison": "getForecastingLabComparison",
           "/api/v1/forecasting-lab/backtest": "getForecastingLabBacktest"}
    for path, operation_id in old.items():
        (operation,) = served["paths"][path].values()
        assert operation["operationId"] == operation_id
    # DP-06B-I adds four quality routes and DP-06E adds two operations routes; everything else is unchanged.
    operations = {"/api/v1/operations/health", "/api/v1/operations/pipeline"}
    assert set(served["paths"]) == set(old) | set(http.PATHS) | {p for p in served["paths"] if p.startswith("/api/v1/quality")} | operations
    assert len([p for p in served["paths"] if p.startswith("/api/v1/quality")]) == 4
    assert {p for p in served["paths"] if p.startswith("/api/v1/operations")} == operations
    assert served["components"]["schemas"]["ErrorDetails"]["properties"]["code"]["enum"] == [
        "VALIDATION_ERROR", "INTERNAL_ERROR", "DATA_UNAVAILABLE"]
    for name in ("Error", "ErrorDetails", "Dataset", "Kpis", "Summary", "Timeseries", "Category", "Categories", "CopilotTurn", "LabArtifact"):
        assert name in served["components"]["schemas"]
    assert {k for k in served["components"]["schemas"] if k.startswith("Catalog")} >= {"CatalogSummary", "CatalogErrorBody", "CatalogLineage"}


def test_other_routes_keep_their_framework_behaviour(client):
    assert client.get("/nope").json() == {"detail": "Not Found"}
    assert client.get("/api/v1/dataset", params={"x": "1"}).json()["error"]["message"] == "Check query parameters and dataset coverage."
    assert client.post("/api/v1/summary").status_code == 405 and "error" not in client.post("/api/v1/summary").json()
    assert client.get("/api/v1/summary").status_code == 422  # missing dates, unchanged


def test_database_failure_on_analytics_is_unchanged_and_catalog_still_serves(client):
    response = client.get("/api/v1/dataset", headers=ORIGIN)
    assert response.status_code == 503 and response.json()["error"]["code"] == "DATA_UNAVAILABLE"
    assert checked(client, BASE)["counts"]["edges"] == 79


# ----------------------------------------------------- artifact failure behaviour

def bad_artifacts(good):
    doc = json.loads(good)
    tampered = dict(doc, objects=[dict(doc["objects"][0], description="changed")] + doc["objects"][1:])
    return {
        "missing": None, "empty": b"", "garbage": b"not json", "truncated": good[:-100],
        "content changed, version kept": json.dumps(tampered, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode() + b"\n",
        "oversized": good + b" " * domain.MAX_SNAPSHOT_BYTES,
    }


def test_missing_or_invalid_artifact_degrades_only_the_catalog(snapshot, tmp_path, caplog):
    good = snapshot.read_bytes()
    for name, content in bad_artifacts(good).items():
        path = tmp_path / f"{name.split()[0]}.json"
        if content is not None:
            path.write_bytes(content)
        assert http.load(api.app, path) is None, name
        client = TestClient(api.app)
        for url in (BASE, BASE + "/objects", BASE + "/objects/gold.dataset", BASE + "/lineage"):
            response = client.get(url, headers=ORIGIN)
            body = response.json()
            assert response.status_code == 503 and body["error"]["code"] == "DATA_UNAVAILABLE", (name, url)
            assert response.headers["cache-control"] == "no-store" and body["error"]["request_id"] == response.headers["x-request-id"]
            schema_for(BASE, "503").validate(body)
            assert "Olist" not in response.text and str(tmp_path) not in response.text
        assert client.get(BASE + "/nope").status_code == 404 and client.post(BASE).status_code == 405
        assert client.get("/api/v1/summary").status_code == 422  # analytical routes keep answering
        assert client.get("/openapi.json").json() == main.contract
    assert str(tmp_path) not in caplog.text
    http.load(api.app, snapshot)


def test_recovery_after_a_valid_artifact_is_loaded(snapshot, tmp_path):
    http.load(api.app, tmp_path / "absent.json")
    assert TestClient(api.app).get(BASE).status_code == 503
    assert http.load(api.app, snapshot) is not None
    assert TestClient(api.app).get(BASE).status_code == 200
