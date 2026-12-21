"""DP-06A proposed HTTP behaviour, exercised on an isolated app. Portable: no database or network."""

import json
from contextlib import contextmanager
from datetime import UTC, date, datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.exceptions import RequestValidationError
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator, FormatChecker

from backend import api, catalog as domain, catalog_build, catalog_http as http, main

BASE = "/api/v1/catalog"
HEADERS = {"Origin": "http://localhost:5173"}


@pytest.fixture(scope="module")
def cat():
    # Served from a loaded snapshot, as the runtime would, not from repository sources.
    return domain.load_snapshot(domain.dump_snapshot(catalog_build.build_catalog(strict=True)))


def synthetic(cat, **override):
    values = dict(dataset_version=f"synthetic-{'a' * 64}-{cat.source_revision}", source="synthetic",
                  published_at=datetime(2020, 1, 10, tzinfo=UTC), coverage_start=date(2020, 1, 1), coverage_end=date(2020, 1, 10),
                  view_columns={o.id: tuple(c.name for c in o.columns) for o in cat.objects if o.observable})
    return domain.Observation(**{**values, **override})


@pytest.fixture(scope="module")
def client(cat):
    return TestClient(http.create_app(cat, lambda: synthetic(cat)))


def document():
    return main.contract  # the integrated, served contract


def validate(body, path, status="200"):
    doc = document()
    schema = doc["paths"][path]["get"]["responses"][status]["content"]["application/json"]["schema"]
    Draft202012Validator({**schema, "components": doc["components"]}, format_checker=FormatChecker()).validate(body)


def checked(client, url, status=200, route=None):
    response = client.get(url, headers=HEADERS)
    assert response.status_code == status, response.text
    assert response.headers["cache-control"] == "no-store" and response.headers["access-control-expose-headers"] == "X-Request-ID"
    body = response.json()
    if status != 200:
        assert body["error"]["request_id"] == response.headers["x-request-id"]
        validate(body, route or BASE, str(status)) if route else None
    elif route:
        validate(body, route)
    return body


def test_summary_reports_counts_tiers_and_publication(client, cat):
    body = checked(client, BASE, route=BASE)
    assert body["counts"]["objects"] == 50 and body["counts"]["edges"] == 79 and body["counts"]["unresolved"] == 0
    assert body["counts"]["by_layer"] == {"bronze": 3, "gold": 10, "metric": 12, "reporting": 3, "silver": 13, "source": 9}
    assert set(body["evidence_tiers"]) == {"documented", "declared", "source_inspected", "observed", "verified"}
    assert "Never used for execution" in body["evidence_tiers"]["verified"]
    publication = body["publication"]
    assert publication["definitions"] == "identical" and body["catalog_version"] == cat.catalog_version
    claims = {c["claim"]: c["status"] for c in publication["claims"]}
    assert claims["definitions_revision_correspondence"] == "verified" and claims["transformation_execution"] == "not_established"
    assert list(claims.values()).count("verified") == 1


def test_objects_are_paged_filtered_and_ordered(client):
    body = checked(client, BASE + "/objects?page_size=7&page=2", route=BASE + "/objects")
    assert body["total_items"] == 50 and len(body["items"]) == 7 and [i["id"] for i in body["items"]] == sorted(i["id"] for i in body["items"])
    assert [i["layer"] for i in checked(client, BASE + "/objects?layer=reporting")["items"]] == ["reporting"] * 3
    assert checked(client, BASE + "/objects?type=metric&layer=metric")["total_items"] == 12
    assert checked(client, BASE + "/objects?layer=metric&type=view")["items"] == []
    assert checked(client, BASE + "/objects?page=1000")["items"] == []


def test_object_detail_carries_publication_identity_for_stale_detection(client, cat):
    route = BASE + "/objects/{object_id}"
    body = checked(client, BASE + "/objects/reporting.v_daily_kpis", route=route)
    assert body["upstream"] == ["gold.daily_kpis"] and "metric.gmv_brl" in body["downstream"]
    assert body["publication"] == {"state": "observed", "columns_match": True, "published_at": "2020-01-10T00:00:00Z",
                                   "dataset_version": f"synthetic-{'a' * 64}-{cat.source_revision}"}
    assert checked(client, BASE + "/objects/silver.orders", route=route)["publication"] == {
        "state": "not_observable", "columns_match": None, "dataset_version": None, "published_at": None}
    metric = checked(client, BASE + "/objects/metric.aov_brl", route=route)["object"]["metric"]
    assert metric["multiplier"] == 1 and [i["column"] for i in metric["inputs"]] == ["gmv_brl", "merchandise_orders"]


def test_a_changed_publication_between_requests_is_visible_in_every_response(cat):
    state = {"version": f"synthetic-{'a' * 64}-{cat.source_revision}"}
    client = TestClient(http.create_app(cat, lambda: synthetic(cat, dataset_version=state["version"])))
    first = client.get(BASE + "/objects/reporting.v_dataset").json()["publication"]["dataset_version"]
    state["version"] = f"synthetic-{'c' * 64}-{cat.source_revision}"
    second = client.get(BASE + "/objects/reporting.v_dataset").json()["publication"]["dataset_version"]
    summary = client.get(BASE).json()["publication"]["dataset"]["dataset_version"]
    assert first != second == summary


def test_lineage_graph_is_renderable_without_client_side_reconstruction(client):
    route = BASE + "/lineage"
    body = checked(client, BASE + "/lineage?object_id=metric.gmv_brl&direction=upstream&depth=4", route=route)
    nodes = {n["id"]: n["hops"] for n in body["nodes"]}
    assert nodes["metric.gmv_brl"] == 0 and nodes["gold.daily_kpis"] == -2 and nodes["gold.fct_orders"] == -3
    assert nodes["silver.orders"] == -4 and "bronze.records" not in nodes and all(h <= 0 for h in nodes.values())
    assert checked(client, BASE + "/lineage?object_id=metric.gmv_brl&direction=upstream&depth=5")["nodes"][0]["id"] == "bronze.records"
    assert all(e["source"] in nodes and e["target"] in nodes for e in body["edges"]) and {e["dependency"] for e in body["edges"]} == {"static"}
    assert [n["id"] for n in body["nodes"]] == sorted(nodes)
    whole = checked(client, BASE + "/lineage", route=route)
    assert len(whole["nodes"]) == 50 and len(whole["edges"]) == 79 and whole["truncated"] is False and whole["focus"] is None


def test_observation_failure_degrades_without_losing_the_catalog(cat):
    def boom():
        raise RuntimeError("password=hunter2 host=db")

    client = TestClient(http.create_app(cat, boom))
    body = checked(client, BASE, route=BASE)
    assert body["publication"]["state"] == "not_observed" and body["publication"]["reason"] == "observation_failed"
    assert body["counts"]["objects"] == 50 and "hunter2" not in json.dumps(body)
    detail = checked(client, BASE + "/objects/reporting.v_dataset", route=BASE + "/objects/{object_id}")
    assert detail["publication"] == {"state": "not_observed", "columns_match": None, "dataset_version": None, "published_at": None}
    assert detail["object"]["id"] == "reporting.v_dataset" and checked(client, BASE + "/lineage")["nodes"]
    unconfigured = TestClient(http.create_app(cat)).get(BASE).json()["publication"]
    assert unconfigured["reason"] == "not_configured" and unconfigured["claims"][0]["status"] == "unavailable"


def test_drifted_published_views_are_reported(cat):
    drift = synthetic(cat, view_columns={"reporting.v_daily_kpis": ("purchase_date",)})
    body = checked(TestClient(http.create_app(cat, lambda: drift)), BASE + "/objects/reporting.v_daily_kpis")
    assert body["publication"]["state"] == "observed" and body["publication"]["columns_match"] is False


def test_inconsistent_identity_is_surfaced_not_associated(cat):
    mismatched = synthetic(cat, dataset_version=f"olist-{'a' * 64}-{cat.source_revision}")
    body = TestClient(http.create_app(cat, lambda: mismatched)).get(BASE).json()["publication"]
    assert body["identity"]["status"] == "source_mismatch" and body["definitions"] == "unknown"
    assert "verified" not in {c["status"] for c in body["claims"]}


@pytest.mark.parametrize("url", [
    "/objects?page=0", "/objects?page_size=101", "/objects?page=x", "/objects?layer=nope", "/objects?extra=1", "/objects?page=1&page=2",
    "/objects/Bad%20Id", "/objects/gold..x", "/objects/" + "a" * 101, "/objects/gold.fct_orders?x=1", "?x=1",
    "/lineage?depth=0", "/lineage?depth=11", "/lineage?direction=sideways", "/lineage?object_id=%27%3B%20DROP%20TABLE", "/lineage?select=1"])
def test_malformed_requests_use_the_validation_envelope(client, url):
    body = checked(client, BASE + url, 422)
    assert body["error"]["code"] == "VALIDATION_ERROR" and set(body["error"]) == {"code", "message", "request_id"}
    validate(body, BASE, "422")


def test_unknown_objects_routes_and_unsupported_methods(client):
    for url in ("/objects/gold.missing", "/lineage?object_id=gold.missing"):
        body = checked(client, BASE + url, 404)
        assert body["error"]["code"] == "NOT_FOUND"
        validate(body, BASE + "/objects/{object_id}", "404")
    assert client.get("/api/v1/catalog/nope").json()["error"]["code"] == "NOT_FOUND"
    for method in ("post", "put", "patch", "delete"):
        response = getattr(client, method)(BASE)
        assert response.status_code == 405 and response.json()["error"]["code"] == "METHOD_NOT_ALLOWED"
        assert response.headers["allow"] == "GET" and response.headers["x-request-id"] == response.json()["error"]["request_id"]
        assert response.headers["cache-control"] == "no-store"
    example = document()["paths"][BASE + "/objects/{object_id}"]["get"]["responses"]["404"]["content"]["application/json"]["example"]
    assert set(example["error"]) == {"code", "message", "request_id"} and example["error"]["code"] == "NOT_FOUND"


def test_catalog_404_and_405_are_scoped_to_the_catalog_prefix(cat):
    client = TestClient(http.create_app(cat))
    assert client.get("/api/v1/catalog/").json()["error"]["code"] == "NOT_FOUND"
    assert client.get("/api/v1/catalog/objects/gold.dataset/extra").json()["error"]["code"] == "NOT_FOUND"
    assert client.get("/elsewhere").json() == {"detail": "Not Found"}  # outside the prefix: framework behaviour


def test_unexpected_failures_use_the_internal_error_envelope(cat, monkeypatch):
    monkeypatch.setattr(domain, "lineage", lambda *a, **k: 1 / 0)
    response = TestClient(http.create_app(cat), raise_server_exceptions=False).get(BASE + "/lineage")
    body = response.json()
    assert response.status_code == 500 and body["error"]["code"] == "INTERNAL_ERROR" and "division" not in json.dumps(body)
    assert body["error"]["request_id"] == response.headers["x-request-id"]


def test_responses_are_bounded_and_deterministic(client):
    sizes = [len(client.get(BASE + path).content) for path in ("", "/objects?page_size=100", "/lineage")]
    assert max(sizes) < 150_000
    assert client.get(BASE + "/lineage").content == client.get(BASE + "/lineage").content
    assert client.get(BASE + "/objects/gold.dataset").json()["object"] == client.get(BASE + "/objects/gold.dataset").json()["object"]


def test_responses_exclude_sensitive_material(client):
    text = "".join(client.get(BASE + path).text for path in ("", "/objects?page_size=100", "/lineage", "/objects/reporting.v_dataset"))
    for needle in ("password", "postgres://", "datapilot_api", "C:\\", "/Users/", "candidate.", "published."):
        assert needle not in text, needle


def test_cors_is_get_only_and_loopback(client):
    ok = client.get(BASE, headers=HEADERS)
    assert ok.headers["access-control-allow-origin"] == "http://localhost:5173"
    assert client.options(BASE, headers={**HEADERS, "Access-Control-Request-Method": "POST"}).status_code == 400
    assert "access-control-allow-origin" not in client.get(BASE, headers={"Origin": "https://example.com"}).headers


def test_integrated_contract_matches_the_implementation(cat):
    doc = document()
    fragment = http.contract_fragment(cat, synthetic(cat))
    assert {p: v for p, v in doc["paths"].items() if p.startswith(http.PREFIX)} == fragment["paths"]
    assert {k: v for k, v in doc["components"]["schemas"].items() if k.startswith("Catalog")} == fragment["schemas"]
    assert set(fragment["paths"]) == {BASE, BASE + "/objects", BASE + "/objects/{object_id}", BASE + "/lineage"}
    assert all(list(item) == ["get"] for item in fragment["paths"].values())
    for path, item in fragment["paths"].items():
        validate(item["get"]["responses"]["200"]["content"]["application/json"]["example"], path)
        assert set(item["get"]["responses"]) == {"200", "404", "405", "422", "500", "503"}
        assert item["get"]["responses"]["405"]["headers"]["Allow"]["schema"]["const"] == "GET"
    codes = doc["components"]["schemas"]["CatalogErrorDetails"]["properties"]["code"]["enum"]
    assert codes == ["VALIDATION_ERROR", "NOT_FOUND", "METHOD_NOT_ALLOWED", "INTERNAL_ERROR", "DATA_UNAVAILABLE"]
    assert doc["components"]["schemas"]["ErrorDetails"]["properties"]["code"]["enum"] == [
        "VALIDATION_ERROR", "INTERNAL_ERROR", "DATA_UNAVAILABLE"]  # analytical enum stays closed
    assert "source_inspected" in doc["components"]["schemas"]["CatalogClaim"]["properties"]["status"]["enum"]
    claims = {c["claim"]: c["status"] for c in item_examples(fragment)}
    assert claims["transformation_execution"] == "not_established" and list(claims.values()).count("verified") == 1


def item_examples(fragment):
    return fragment["paths"][BASE]["get"]["responses"]["200"]["content"]["application/json"]["example"]["publication"]["claims"]


def test_every_contract_reference_resolves():
    doc = document()

    def refs(node):
        if isinstance(node, dict):
            for k, v in node.items():
                if k == "$ref":
                    yield v
                else:
                    yield from refs(v)
        elif isinstance(node, list):
            for v in node:
                yield from refs(v)

    for ref in set(refs(doc)):
        target = doc
        for part in ref.removeprefix("#/").split("/"):
            target = target[part]  # KeyError means a dangling reference


def test_snapshot_observation_reads_only_approved_views_with_quoted_identifiers(cat, monkeypatch):
    """Unit check of the adapter with a fake read-only snapshot; the API-role check is in test_catalog_postgres."""
    statements = []

    class FakeDb:
        def execute(self, query):
            text = query.as_string()
            statements.append(text)
            relation = text.split("FROM ")[1].split(" LIMIT")[0].replace('"', "")
            names = next(c.name for o in cat.objects if o.serving_relation == relation for c in o.columns)
            return SimpleNamespace(description=[SimpleNamespace(name=names)])

    @contextmanager
    def snapshot():
        yield FakeDb(), {"dataset_version": "synthetic-demo-1", "source": "synthetic", "published_at": datetime(2020, 1, 10, tzinfo=UTC),
                         "coverage_start": date(2020, 1, 1), "coverage_end": date(2020, 1, 10)}

    monkeypatch.setattr(main, "snapshot", snapshot)
    observation = http.observe_snapshot(cat)()
    assert sorted(statements) == [f'SELECT * FROM "gold"."{v}" LIMIT 0' for v in ("v_daily_category_sales", "v_daily_kpis", "v_dataset")]
    assert set(observation.view_columns) == set(domain.OBSERVABLE) and observation.dataset_version == "synthetic-demo-1"
