"""DP-06E Phase 1: security, CORS, cache-reuse, schema and contract regression tests.

Portable: no database, network or Docker. Exercises the real production application (`backend.api`)
including `main.py`'s CORSMiddleware, request_context and `observability.Observe`.
"""

import json
import re
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import get_args

import pydantic
import pytest
import yaml
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator, FormatChecker

from backend import api, main, observability, operations_http as ops_http, pipeline_monitor as pm, quality_http
from tests import quality_scenarios as sc
from tests import test_pipeline_monitor as pm_test

ROOT = Path(__file__).resolve().parent.parent
HEALTH = ops_http.HEALTH_PATH
PIPELINE = ops_http.PIPELINE_PATH
ORIGIN = {"Origin": "http://localhost:5173"}
SECRET = "hunter2-ops-secret"
T0 = pm_test.T0
PUBLISHED = pm_test.PUBLISHED
VERSION = pm_test.VERSION
META = dict(pm_test.META)
FORBIDDEN_WORDS = (
    "process", "http", "uptime", "archive_sha256", "batch_id", "definitions_revision",
    "supervisor_pid", "supervisor_nonce", "fence_digest", "xact_id", "evidence_digest",
    "exit_code", "target_dataset_version", SECRET,
)


def schema_for(path: str, status: str) -> Draft202012Validator:
    spec = main.contract["paths"][path]["get"]["responses"][status]["content"]["application/json"]["schema"]
    return Draft202012Validator({**spec, "components": main.contract["components"]}, format_checker=FormatChecker())


def serve_meta(monkeypatch, meta=META, failure=None):
    @contextmanager
    def snapshot(params=None):
        if failure is not None:
            raise failure
        yield None, meta

    monkeypatch.setattr(main, "snapshot", snapshot)


@pytest.fixture
def app(monkeypatch):
    monkeypatch.setattr(observability, "metrics", observability.Metrics())
    monkeypatch.setenv("API_PASSWORD", SECRET)
    monkeypatch.delenv("OPS_ALLOWED_HOSTS", raising=False)
    monkeypatch.delenv("OPERATIONS_API", raising=False)
    monkeypatch.setattr(api.app.state, "operations_enabled", False, raising=False)
    for name in ("catalog", "quality_inventory"):
        monkeypatch.setattr(api.app.state, name, None, raising=False)
    serve_meta(monkeypatch)
    monkeypatch.setattr(pm, "observe", lambda: pm_test.attributed())
    ops = api.app.state.ops
    for cache in (ops.light, ops.heavy, ops.orchestration):
        monkeypatch.setattr(cache, "ttl", 0)
        cache.clear()
        cache._stale = False
    yield api.app
    for cache in (ops.light, ops.heavy, ops.orchestration):
        cache.clear()


@pytest.fixture
def enabled_app(app, monkeypatch):
    monkeypatch.setattr(app.state, "operations_enabled", True)
    return app


@pytest.fixture
def client(app):
    return TestClient(app, base_url="http://localhost:8000", raise_server_exceptions=False)


@pytest.fixture
def enabled_client(enabled_app):
    return TestClient(enabled_app, base_url="http://localhost:8000", raise_server_exceptions=False)


def track_observations(monkeypatch):
    calls = {"probe_database": 0, "probe_evidence": 0, "observe": 0}
    real_probe = observability.probe_database
    real_evidence = observability.probe_evidence
    real_observe = pm.observe

    def probe():
        calls["probe_database"] += 1
        return real_probe()

    def evidence(application):
        calls["probe_evidence"] += 1
        return real_evidence(application)

    def observe():
        calls["observe"] += 1
        return real_observe()

    monkeypatch.setattr(observability, "probe_database", probe)
    monkeypatch.setattr(observability, "probe_evidence", evidence)
    monkeypatch.setattr(pm, "observe", observe)
    return calls


# ------------------------------------------------------------------ 1. Default disabled & startup opt-in (C1, C8)

@pytest.mark.parametrize("raw,expected", [
    (None, False), ("", False), ("false", False), ("0", False), ("1", False),
    ("true", False), ("yes", False), ("ENABLED", False), (" enabled", False), ("enabled ", False),
    ("enabled", True),
])
def test_startup_flag_requires_exact_enabled_string(monkeypatch, raw, expected):
    if raw is None:
        monkeypatch.delenv("OPERATIONS_API", raising=False)
    else:
        monkeypatch.setenv("OPERATIONS_API", raw)
    assert ops_http.is_enabled() is expected
    isolated = FastAPI()
    ops_http.attach(isolated)
    assert isolated.state.operations_enabled is expected


def test_startup_opt_in_is_read_once_at_attach_time(monkeypatch):
    monkeypatch.delenv("OPERATIONS_API", raising=False)
    isolated = FastAPI()
    ops_http.attach(isolated)
    assert isolated.state.operations_enabled is False
    monkeypatch.setenv("OPERATIONS_API", "enabled")
    assert isolated.state.operations_enabled is False  # env change after startup does not flip routes


@pytest.mark.parametrize("path", [HEALTH, PIPELINE, "/api/v1/operations/unknown", "/api/v1/operations/"])
@pytest.mark.parametrize("method", ["get", "post", "put", "patch", "delete", "head", "options"])
def test_default_disabled_returns_404_with_zero_observations_for_every_method(client, monkeypatch, path, method):
    calls = track_observations(monkeypatch)
    for headers in ({}, ORIGIN):
        response = getattr(client, method)(path, headers=headers)
        assert response.status_code == 404, (path, method, headers, response.text)
        assert response.headers["cache-control"] == "no-store"
        assert response.headers["x-request-id"]
        if method != "head":
            body = response.json()
            assert body["error"]["code"] == "NOT_FOUND"
            assert body["error"]["request_id"] == response.headers["x-request-id"]
            if path in ops_http.PATHS:
                schema_for(path, "404").validate(body)
    assert calls == {"probe_database": 0, "probe_evidence": 0, "observe": 0}


# ------------------------------------------------------------------ 2. Defensive Host, Origin, forwarding & query checks (C2)

@pytest.mark.parametrize("path", ops_http.PATHS)
@pytest.mark.parametrize("bad_host", [
    "ops.example.com", "api:8000", "localhost.evil:8000", "evil.localhost:8000",
    "127.0.0.2:8000", "localhost:", "localhost:0", "localhost:08000", "localhost:65536",
    "localhost:abc", "localhost:8000:8000", "[::1]evil", "[::1]:99999",
    "localhost@evil.test", "localhost:8000,evil.test", " localhost:8000 ", "",
])
def test_foreign_or_malformed_host_returns_404_ignoring_ops_allowed_hosts(enabled_app, monkeypatch, path, bad_host):
    monkeypatch.setenv("OPS_ALLOWED_HOSTS", "api, ops.example.com, localhost.evil")
    calls = track_observations(monkeypatch)
    client = TestClient(enabled_app, base_url="http://localhost:8000", raise_server_exceptions=False)
    response = client.get(path, headers={**ORIGIN, "Host": bad_host})
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "NOT_FOUND"
    assert calls == {"probe_database": 0, "probe_evidence": 0, "observe": 0}


@pytest.mark.parametrize("path", ops_http.PATHS)
@pytest.mark.parametrize("origin", [
    None, "", "null", "http://evil.test", "https://localhost:5173",
    "http://localhost:5173/", "http://localhost:5173.evil", "http://LOCALHOST:5173",
    "http://localhost:5173, http://127.0.0.1:5173", " http://localhost:5173",
])
def test_missing_or_untrusted_origin_returns_404_with_zero_observations(enabled_client, monkeypatch, path, origin):
    calls = track_observations(monkeypatch)
    headers = {} if origin is None else {"Origin": origin}
    response = enabled_client.get(path, headers=headers)
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "NOT_FOUND"
    assert "access-control-allow-origin" not in response.headers
    assert calls == {"probe_database": 0, "probe_evidence": 0, "observe": 0}


@pytest.mark.parametrize("path", ops_http.PATHS)
@pytest.mark.parametrize("dup_name,dup_value", [
    ("Host", "localhost:8000"),
    ("Origin", "http://localhost:5173"),
])
def test_duplicate_host_or_origin_headers_return_404_with_zero_observations(enabled_client, monkeypatch, path, dup_name, dup_value):
    calls = track_observations(monkeypatch)
    headers = [("Host", "localhost:8000"), ("Origin", "http://localhost:5173"), (dup_name, dup_value)]
    response = enabled_client.get(path, headers=headers)
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "NOT_FOUND"
    assert calls == {"probe_database": 0, "probe_evidence": 0, "observe": 0}


@pytest.mark.parametrize("path", ops_http.PATHS)
@pytest.mark.parametrize("header,value", [
    ("Forwarded", "for=127.0.0.1"), ("Forwarded", ""),
    ("X-Forwarded-For", "127.0.0.1"), ("X-Forwarded-Host", "localhost:8000"),
    ("X-Forwarded-Proto", "https"), ("X-Forwarded-Port", "443"),
    ("X-Forwarded-Prefix", "/proxy"), ("X-Forwarded-Custom", "1"),
    ("X-Forwarded", "1"), ("X-Real-IP", "127.0.0.1"),
    ("X-Host", "localhost:8000"), ("X-Original-Host", "localhost:8000"),
    ("Via", "1.1 proxy"),
])
def test_forwarding_headers_return_404_with_zero_observations(enabled_client, monkeypatch, path, header, value):
    calls = track_observations(monkeypatch)
    response = enabled_client.get(path, headers={**ORIGIN, header: value})
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "NOT_FOUND"
    assert calls == {"probe_database": 0, "probe_evidence": 0, "observe": 0}


@pytest.mark.parametrize("path", ops_http.PATHS)
@pytest.mark.parametrize("query", ["?x=1", "?x=", "?a=1&b=2", "?x=1&x=2"])
def test_query_parameters_return_422_with_zero_observations(enabled_client, monkeypatch, path, query):
    calls = track_observations(monkeypatch)
    response = enabled_client.get(path + query, headers=ORIGIN)
    assert response.status_code == 422
    body = response.json()
    assert body["error"]["code"] == "VALIDATION_ERROR"
    assert body["error"]["request_id"] == response.headers["x-request-id"]
    schema_for(path, "422").validate(body)
    assert calls == {"probe_database": 0, "probe_evidence": 0, "observe": 0}


@pytest.mark.parametrize("host", ["localhost", "localhost:8000", "LOCALHOST:8000", "127.0.0.1:8000", "[::1]", "[::1]:8000"])
@pytest.mark.parametrize("origin", ["http://localhost:5173", "http://127.0.0.1:5173"])
def test_valid_loopback_hosts_and_allowed_origins_succeed(enabled_client, host, origin):
    for path in ops_http.PATHS:
        response = enabled_client.get(path, headers={"Host": host, "Origin": origin, "X-Request-ID": "caller-id"})
        assert response.status_code == 200, (path, host, origin, response.text)
        assert response.headers["access-control-allow-origin"] == origin
        assert response.headers["access-control-expose-headers"] == "X-Request-ID"
        assert response.headers["cache-control"] == "no-store"
        assert response.headers["x-request-id"] != "caller-id"
        schema_for(path, "200").validate(response.json())


# ------------------------------------------------------------------ 3 & 4. Real CORS middleware vs route methods (C8)

@pytest.mark.parametrize("enabled", [False, True])
@pytest.mark.parametrize("path", ops_http.PATHS)
def test_cors_preflight_behavior_exposes_no_data_and_triggers_zero_observations(app, monkeypatch, enabled, path):
    monkeypatch.setattr(app.state, "operations_enabled", enabled)
    calls = track_observations(monkeypatch)
    client = TestClient(app, base_url="http://localhost:8000", raise_server_exceptions=False)

    # Allowed preflight GET: answered by CORSMiddleware before the route; no operational data, no observations.
    allowed = client.options(path, headers={**ORIGIN, "Access-Control-Request-Method": "GET"})
    assert allowed.status_code == 200 and allowed.text == "OK"
    assert allowed.headers["access-control-allow-origin"] == ORIGIN["Origin"]
    assert allowed.headers["access-control-allow-methods"] == "GET"

    # Disallowed preflight method POST -> 400 from CORSMiddleware.
    bad_method = client.options(path, headers={**ORIGIN, "Access-Control-Request-Method": "POST"})
    assert bad_method.status_code == 400

    # Disallowed preflight origin -> 400 from CORSMiddleware.
    bad_origin = client.options(path, headers={"Origin": "http://evil.test", "Access-Control-Request-Method": "GET"})
    assert bad_origin.status_code == 400

    assert calls == {"probe_database": 0, "probe_evidence": 0, "observe": 0}


@pytest.mark.parametrize("path", ops_http.PATHS)
@pytest.mark.parametrize("method", ["post", "put", "patch", "delete", "head", "options"])
def test_unsupported_methods_when_enabled_return_405_for_allowed_browser_and_404_for_untrusted(enabled_client, monkeypatch, path, method):
    calls = track_observations(monkeypatch)
    allowed = getattr(enabled_client, method)(path, headers=ORIGIN)
    assert allowed.status_code == 405
    assert allowed.headers["allow"] == "GET"
    assert allowed.headers["cache-control"] == "no-store"
    assert allowed.headers["x-request-id"]
    if method != "head":
        body = allowed.json()
        assert body["error"]["code"] == "METHOD_NOT_ALLOWED"
        assert body["error"]["request_id"] == allowed.headers["x-request-id"]
        schema_for(path, "405").validate(body)

    untrusted = getattr(enabled_client, method)(path, headers={"Host": "evil.test", **ORIGIN})
    assert untrusted.status_code == 404
    missing_origin = getattr(enabled_client, method)(path)
    assert missing_origin.status_code == 404
    assert calls == {"probe_database": 0, "probe_evidence": 0, "observe": 0}


@pytest.mark.parametrize("path", ["/api/v1/operations/unknown", "/api/v1/operations/"])
@pytest.mark.parametrize("method", ["get", "post", "put", "patch", "delete", "head", "options"])
def test_catch_all_returns_404_not_405_even_when_enabled(enabled_client, monkeypatch, path, method):
    calls = track_observations(monkeypatch)
    response = getattr(enabled_client, method)(path, headers=ORIGIN)
    assert response.status_code == 404
    if method != "head":
        assert response.json()["error"]["code"] == "NOT_FOUND"
    assert calls == {"probe_database": 0, "probe_evidence": 0, "observe": 0}


# ------------------------------------------------------------------ 5. Four internal routes unchanged & route labels (C8, C9, C10)

@pytest.mark.parametrize("path", observability.OPS_PATHS)
def test_internal_operational_routes_still_refuse_browser_origin_when_operations_enabled(enabled_client, path):
    assert enabled_client.get(path, headers=ORIGIN).status_code == 404
    assert enabled_client.get(path).status_code == 200


def test_observe_stays_outermost_and_records_three_operations_route_templates(enabled_client):
    assert api.app.user_middleware[0].cls is observability.Observe
    assert enabled_client.get(HEALTH, headers=ORIGIN).status_code == 200
    assert enabled_client.get(PIPELINE, headers=ORIGIN).status_code == 200
    assert enabled_client.get("/api/v1/operations/secret-id-123", headers=ORIGIN).status_code == 404
    counts = observability.metrics.snapshot()[0]
    assert counts[(HEALTH, "GET", "2xx")] == 1
    assert counts[(PIPELINE, "GET", "2xx")] == 1
    assert counts[("/api/v1/operations/{rest:path}", "GET", "4xx")] == 1
    assert not any("secret-id-123" in route for route, _, _ in counts)
    # Documented C10 semantics: /ops/status http.requests_total includes operations traffic (excludes only OPS_PATHS).
    status = enabled_client.get("/ops/status").json()
    assert status["http"]["requests_total"] == 3


# ------------------------------------------------------------------ 6. Field allowlist, sentinel stripping & no leaks (C5, C7)

def test_sentinel_keys_and_withheld_fields_never_appear_in_responses(enabled_app, enabled_client, monkeypatch):
    cat = sc.catalog()
    _, _, record = sc.prepared()
    snap = sc.snap(cat, record=record)
    meta = {
        **META,
        "dataset_version": snap.observation.dataset_version,
        "source": snap.observation.source,
        "published_at": snap.observation.published_at,
        "coverage_start": snap.observation.coverage_start,
        "coverage_end": snap.observation.coverage_end,
    }
    @contextmanager
    def snapshot(params=None):
        if params is not None:
            yield None, {"dataset_version": meta["dataset_version"], **params.model_dump()}
        else:
            yield None, meta

    monkeypatch.setattr(main, "snapshot", snapshot)
    monkeypatch.setattr(enabled_app.state, "catalog", cat)
    monkeypatch.setattr(enabled_app.state, "quality_inventory", sc.INV)
    monkeypatch.setattr(quality_http, "observe_quality", lambda: snap)

    real_section = pm.section
    real_evidence_view = observability.evidence_view

    def tainted_section(observation, observed_at, probe):
        view, mismatch = real_section(observation, observed_at, probe)
        view["supervisor_pid"] = 424242
        view["fence_digest"] = "leaked-fence"
        if view["window"]:
            view["window"]["supervisor_nonce"] = "leaked-nonce"
        if view["totals"]:
            view["totals"]["xact_id"] = 999
        if view["runs"]:
            view["runs"][0]["supervisor_pid"] = 424242
            view["runs"][0]["target_dataset_version"] = "leaked-target"
            if view["runs"][0]["publication"]:
                view["runs"][0]["publication"]["batch_id"] = 77
            if view["runs"][0]["attempts"]:
                view["runs"][0]["attempts"][0]["exit_code"] = 137
        return view, mismatch

    def tainted_evidence_view(app_arg, probe):
        view = real_evidence_view(app_arg, probe)
        view["archive_sha256"] = "a" * 64
        view["definitions_revision"] = "b" * 64
        if view["summary"]:
            view["summary"]["supervisor_pid"] = 12345
        if view["pipeline"]:
            view["pipeline"]["batch_id"] = 99
            view["pipeline"]["models"]["injected_status"] = 7
        return view

    monkeypatch.setattr(pm, "section", tainted_section)
    monkeypatch.setattr(observability, "evidence_view", tainted_evidence_view)

    health_resp = enabled_client.get(HEALTH, headers=ORIGIN)
    pipe_resp = enabled_client.get(PIPELINE, headers=ORIGIN)
    assert health_resp.status_code == 200 and pipe_resp.status_code == 200
    health_body, pipe_body = health_resp.json(), pipe_resp.json()
    schema_for(HEALTH, "200").validate(health_body)
    schema_for(PIPELINE, "200").validate(pipe_body)

    # C5: /health must not carry runs or note under orchestration; last_run.models has fixed keys.
    assert "runs" not in health_body["orchestration"] and "note" not in health_body["orchestration"]
    assert set(pipe_body["dbt_evidence"]["last_run"]["models"]) == {"success", "error", "skipped", "not_executed"}
    # C7: recorded_at is emitted on /pipeline; note references dbt_evidence.
    assert pipe_body["dbt_evidence"]["last_run"]["recorded_at"] is not None
    assert "dbt_evidence" in pipe_body["orchestration"]["note"]

    for text in (health_resp.text, pipe_resp.text):
        lower = text.lower()
        for forbidden in (*FORBIDDEN_WORDS, "leaked-fence", "leaked-nonce", "leaked-target", "injected_status", "424242"):
            assert forbidden.lower() not in lower, forbidden


def test_response_models_forbid_extra_fields():
    with pytest.raises(pydantic.ValidationError):
        ops_http.OperationsDbtModelCounts(success=1, error=0, skipped=0, not_executed=0, unexpected=1)
    with pytest.raises(pydantic.ValidationError):
        ops_http.OperationsErrorDetails(code="NOT_FOUND", message="No.", request_id="abc", extra_field="x")


# ------------------------------------------------------------------ 7 & 8. Cache reuse, one probe per response, independent observed_at & publication change (C6, C10)

def test_one_light_probe_per_response_for_both_routes(enabled_app, enabled_client, monkeypatch):
    cat = sc.catalog()
    _, _, record = sc.prepared()
    a, b = sc.snap(cat, record=record), sc.snap(cat, sc.OLIST)

    def meta_of(snapshot):
        o = snapshot.observation
        return {**META, "dataset_version": o.dataset_version, "source": o.source, "published_at": o.published_at,
                "coverage_start": o.coverage_start, "coverage_end": o.coverage_end}

    current_meta = [meta_of(a)]
    serve_meta(monkeypatch, meta=current_meta[0])
    monkeypatch.setattr(enabled_app.state, "catalog", cat)
    monkeypatch.setattr(enabled_app.state, "quality_inventory", sc.INV)
    monkeypatch.setattr(quality_http, "observe_quality", lambda: a)
    monkeypatch.setattr(enabled_app.state.ops.heavy, "ttl", 60)
    assert enabled_client.get(HEALTH, headers=ORIGIN).status_code == 200  # fill heavy cache with A

    light = enabled_app.state.ops.light
    real_get = light.get
    calls = []

    def counting_get():
        calls.append(1)
        if len(calls) > 1:
            serve_meta(monkeypatch, meta=meta_of(b))
        return real_get()

    monkeypatch.setattr(light, "get", counting_get)
    for path in ops_http.PATHS:
        calls.clear()
        serve_meta(monkeypatch, meta=meta_of(a))
        resp = enabled_client.get(path, headers=ORIGIN)
        assert resp.status_code == 200 and len(calls) == 1, path


def test_calling_health_then_pipeline_within_ttl_makes_one_probe_and_one_observe(enabled_app, enabled_client, monkeypatch):
    ops = enabled_app.state.ops
    for cache in (ops.light, ops.heavy, ops.orchestration):
        monkeypatch.setattr(cache, "ttl", 60)
        cache.clear()
    calls = track_observations(monkeypatch)
    assert enabled_client.get(HEALTH, headers=ORIGIN).status_code == 200
    assert enabled_client.get(PIPELINE, headers=ORIGIN).status_code == 200
    assert calls == {"probe_database": 1, "probe_evidence": 1, "observe": 1}


def test_independent_observed_at_timestamps_are_preserved(enabled_app, enabled_client, monkeypatch):
    t_light = datetime(2026, 5, 1, 12, 0, 10, tzinfo=UTC)
    t_heavy = datetime(2026, 5, 1, 11, 59, 45, tzinfo=UTC)
    t_orch = datetime(2026, 5, 1, 12, 0, 8, tzinfo=UTC)
    ops = enabled_app.state.ops
    for cache, value, stamp in (
        (ops.light, {"database": "ok", "publication": "observed", "meta": META}, t_light),
        (ops.heavy, {"identity": (VERSION, PUBLISHED), "availability": "not_retained", "summary": None,
                     "pipeline": None, "lab": {"state": "missing", "comparison": None}}, t_heavy),
        (ops.orchestration, pm_test.attributed(), t_orch),
    ):
        monkeypatch.setattr(cache, "ttl", 60)
        cache.value, cache.observed_at, cache._at, cache._stale = value, stamp, 1e18, False

    health = enabled_client.get(HEALTH, headers=ORIGIN).json()
    pipe = enabled_client.get(PIPELINE, headers=ORIGIN).json()
    assert health["readiness"]["observed_at"] == health["publication"]["observed_at"] == "2026-05-01T12:00:10Z"
    assert health["quality"]["observed_at"] == health["components"]["observed_at"] == "2026-05-01T11:59:45Z"
    assert health["orchestration"]["observed_at"] == "2026-05-01T12:00:08Z"
    assert pipe["publication"]["observed_at"] == "2026-05-01T12:00:10Z"
    assert pipe["dbt_evidence"]["observed_at"] == "2026-05-01T11:59:45Z"
    assert pipe["orchestration"]["observed_at"] == "2026-05-01T12:00:08Z"


def test_publication_change_withholds_stale_evidence_and_attribution_and_respects_floor(enabled_app, enabled_client, monkeypatch):
    cat = sc.catalog()
    _, _, record = sc.prepared()
    a, b = sc.snap(cat, record=record), sc.snap(cat, sc.OLIST)

    def meta_of(snapshot):
        o = snapshot.observation
        return {**META, "dataset_version": o.dataset_version, "source": o.source, "published_at": o.published_at,
                "coverage_start": o.coverage_start, "coverage_end": o.coverage_end}

    meta_a, meta_b = meta_of(a), meta_of(b)
    serve_meta(monkeypatch, meta=meta_a)
    monkeypatch.setattr(enabled_app.state, "catalog", cat)
    monkeypatch.setattr(enabled_app.state, "quality_inventory", sc.INV)
    monkeypatch.setattr(quality_http, "observe_quality", lambda: a)
    owner = pm_test.run(3, published_dataset_version=meta_a["dataset_version"], published_at=meta_a["published_at"],
                        publish_attempt=1, is_current_publication=True)
    monkeypatch.setattr(pm, "observe", lambda: pm_test.seen(owner, current=(meta_a["dataset_version"], meta_a["published_at"], 3)))

    ops = enabled_app.state.ops
    for cache in (ops.heavy, ops.orchestration):
        monkeypatch.setattr(cache, "ttl", 60)
        monkeypatch.setattr(cache, "floor", 60)
        cache.clear()
    calls = track_observations(monkeypatch)

    first_health = enabled_client.get(HEALTH, headers=ORIGIN).json()
    first_pipe = enabled_client.get(PIPELINE, headers=ORIGIN).json()
    assert first_health["quality"]["availability"] == "retained"
    assert first_pipe["dbt_evidence"]["last_run"]["duration_seconds"] == 360.0
    assert first_pipe["orchestration"]["current_publication"]["attribution"] == "attributed"
    assert calls["probe_evidence"] == 1 and calls["observe"] == 1

    # Light probe moves to B; heavy and orchestration caches still hold A.
    serve_meta(monkeypatch, meta=meta_b)
    ops.light.clear()
    for _ in range(5):
        h = enabled_client.get(HEALTH, headers=ORIGIN).json()
        p = enabled_client.get(PIPELINE, headers=ORIGIN).json()
        assert h["quality"]["availability"] == "publication_changed" and h["quality"]["by_status"] is None
        assert p["dbt_evidence"]["availability"] == "publication_changed" and p["dbt_evidence"]["last_run"] is None
        assert h["orchestration"]["current_publication"]["attribution"] == "publication_changed"
        assert p["orchestration"]["current_publication"]["attribution"] == "publication_changed"
        assert p["orchestration"]["current_publication"]["dataset_version"] is None
        assert p["orchestration"]["runs"][0]["publication"]["is_current"] is None
    assert ops.heavy._stale and ops.orchestration._stale and ops.light._stale
    assert calls["probe_evidence"] == 1 and calls["observe"] == 1  # floor prevents amplification


# ------------------------------------------------------------------ 9. Source-level, parity & Compose override checks

def test_operations_http_source_stays_pure_and_aligned():
    source = (ROOT / "backend/operations_http.py").read_text(encoding="utf-8")
    for forbidden in ("psycopg", "snapshot(", "probe_database(", "observe(", "pipeline_monitor.observe", "add_middleware"):
        assert forbidden not in source, forbidden
    assert set(get_args(ops_http.ErrorClass)) == pm.ERROR_CLASSES
    cors = next(m for m in main.app.user_middleware if m.cls is CORSMiddleware)
    assert ops_http.ALLOWED_ORIGINS == frozenset(cors.kwargs["allow_origins"])


def test_compose_override_is_explicit_and_preserves_loopback_binding():
    compose_raw = (ROOT / "compose.yaml").read_text(encoding="utf-8")
    assert "OPERATIONS_API" not in compose_raw
    base = yaml.safe_load(compose_raw)
    assert base["services"]["api"]["ports"] == ["127.0.0.1:8000:8000"]

    override = yaml.safe_load((ROOT / "infra/compose.operations.yaml").read_text(encoding="utf-8"))
    assert override == {"services": {"api": {"environment": {"OPERATIONS_API": "enabled"}}}}


# ------------------------------------------------------------------ 10. OpenAPI contract parity & drift checks (C3, C4)

def test_openapi_operations_blocks_match_implementation_and_examples_validate():
    fragment = json.loads(json.dumps(ops_http.contract_fragment(), default=str))
    text = (ROOT / "contracts/openapi.yaml").read_bytes().decode().replace("\r\n", "\n")
    for name, indent in (("paths", 2), ("schemas", 4)):
        begin = " " * indent + ops_http.BEGIN.format(name)
        end = " " * indent + ops_http.END.format(name) + "\n"
        body = text.split(begin, 1)[1].split(end, 1)[0]
        assert yaml.safe_load(body) == fragment[name], f"operations {name} drifted"
        text = text.replace(begin + body + end, "")
    assert "/api/v1/operations" not in text and not re.search(r"\bOperations[A-Z]", text)

    for path in ops_http.PATHS:
        op = main.contract["paths"][path]["get"]
        assert set(op["responses"]) == {"200", "404", "405", "422", "500"}
        assert op["responses"]["405"]["headers"]["Allow"]["schema"]["const"] == "GET"
        ex_200 = op["responses"]["200"]["content"]["application/json"]["example"]
        schema_for(path, "200").validate(ex_200)
        ex_404 = op["responses"]["404"]["content"]["application/json"]["example"]
        schema_for(path, "404").validate(ex_404)

    assert main.contract["components"]["schemas"]["ErrorDetails"]["properties"]["code"]["enum"] == [
        "VALIDATION_ERROR", "INTERNAL_ERROR", "DATA_UNAVAILABLE",
    ]
    assert main.contract["components"]["schemas"]["OperationsErrorDetails"]["properties"]["code"]["enum"] == [
        "VALIDATION_ERROR", "NOT_FOUND", "METHOD_NOT_ALLOWED", "INTERNAL_ERROR",
    ]


# ------------------------------------------------------------------ 11. Every ledger state, attribution, reason & active_run

@pytest.mark.parametrize("observation", [
    {"state": "not_installed", "reason": None},
    {"state": "incompatible", "reason": None},
    {"state": "unavailable", "reason": "unreachable"},
    {"state": "unavailable", "reason": "timeout"},
    {"state": "unavailable", "reason": "denied"},
    {"state": "unavailable", "reason": "read_failed"},
    pm_test.seen(current=(VERSION, PUBLISHED, None)),  # empty
])
def test_every_non_active_ledger_state_and_reason_produces_valid_responses(enabled_client, monkeypatch, observation):
    monkeypatch.setattr(pm, "observe", lambda: observation)
    for path in ops_http.PATHS:
        resp = enabled_client.get(path, headers=ORIGIN)
        assert resp.status_code == 200
        body = resp.json()
        schema_for(path, "200").validate(body)
        assert body["orchestration"]["state"] == observation["state"]
        assert body["orchestration"]["reason"] == observation["reason"]
        assert body["orchestration"]["active_run"] is None


@pytest.mark.parametrize("case,probe_meta,obs_factory,expected_attribution", [
    ("attributed", META, lambda: pm_test.attributed(), "attributed"),
    ("unattributed", META, lambda: pm_test.seen(pm_test.run(2), current=(VERSION, PUBLISHED, None)), "unattributed"),
    ("outside_window", META, lambda: pm_test.seen(*(pm_test.run(i) for i in range(12, 2, -1)), truncated=True, current=(VERSION, PUBLISHED, None)), "outside_window"),
    ("no_publication", None, lambda: pm_test.seen(pm_test.run(1), current=(None, None, None)), "no_publication"),
    ("publication_changed", META, lambda: pm_test.seen(pm_test.run(1), current=(None, None, None)), "publication_changed"),
    ("unobserved", "down", lambda: pm_test.attributed(), "unobserved"),
])
def test_every_attribution_produces_valid_responses(enabled_client, monkeypatch, case, probe_meta, obs_factory, expected_attribution):
    if probe_meta == "down":
        serve_meta(monkeypatch, failure=RuntimeError("db down"))
    elif probe_meta is None:
        from backend import queries
        serve_meta(monkeypatch, failure=queries.IncompleteSnapshot())
    else:
        serve_meta(monkeypatch, meta=probe_meta)
    monkeypatch.setattr(pm, "observe", obs_factory)
    for path in ops_http.PATHS:
        resp = enabled_client.get(path, headers=ORIGIN)
        assert resp.status_code == 200, case
        body = resp.json()
        schema_for(path, "200").validate(body)
        assert body["orchestration"]["current_publication"]["attribution"] == expected_attribution


def test_active_run_present_only_when_newest_run_is_running_and_never_relabelled_interrupted(enabled_client, monkeypatch):
    # Running run with lost supervision past grace: awaiting_recovery=True, MUST stay state="running".
    lost = pm_test.run(5, "running", supervision="not_held", started_at=pm_test.NOW - timedelta(days=1))
    done = pm_test.run(4, "succeeded")
    monkeypatch.setattr(pm, "observe", lambda: pm_test.seen(lost, done, current=(VERSION, PUBLISHED, None)))
    health = enabled_client.get(HEALTH, headers=ORIGIN).json()
    pipe = enabled_client.get(PIPELINE, headers=ORIGIN).json()
    schema_for(HEALTH, "200").validate(health)
    schema_for(PIPELINE, "200").validate(pipe)
    for payload in (health, pipe):
        active = payload["orchestration"]["active_run"]
        assert active is not None
        assert active["run_id"] == 5 and active["state"] == "running"
        assert active["supervision"] == "not_held" and active["awaiting_recovery"] is True
        assert payload["orchestration"]["totals"]["interrupted"] == 0
    assert pipe["orchestration"]["runs"][0]["state"] == "running"

    # Finished newest run -> active_run must be None even if an older run were running.
    monkeypatch.setattr(pm, "observe", lambda: pm_test.seen(pm_test.run(6, "succeeded"), pm_test.run(5, "running"), current=(VERSION, PUBLISHED, None)))
    assert enabled_client.get(HEALTH, headers=ORIGIN).json()["orchestration"]["active_run"] is None
    assert enabled_client.get(PIPELINE, headers=ORIGIN).json()["orchestration"]["active_run"] is None


@pytest.mark.parametrize("error_class", sorted(pm.ERROR_CLASSES))
def test_every_accepted_error_class_validates_on_pipeline(enabled_client, monkeypatch, error_class):
    obs = pm_test.seen(
        pm_test.run(1, "failed", error_class=error_class),
        attempts=[pm_test.attempt(1, state="failed", error_class=error_class)],
        current=(VERSION, PUBLISHED, None),
    )
    monkeypatch.setattr(pm, "observe", lambda: obs)
    resp = enabled_client.get(PIPELINE, headers=ORIGIN)
    assert resp.status_code == 200
    body = resp.json()
    schema_for(PIPELINE, "200").validate(body)
    assert body["orchestration"]["runs"][0]["error_class"] == error_class
    assert body["orchestration"]["runs"][0]["attempts"][0]["error_class"] == error_class


# ------------------------------------------------------------------ 12. DP-06C contract probe end-to-end compatibility

@pytest.mark.parametrize("app_enabled,probe_enabled,expect_ok", [
    (False, False, True),
    (True, True, True),
    (True, False, False),
    (False, True, False),
])
def test_dp06c_contract_probe_against_real_app_and_openapi(app, monkeypatch, app_enabled, probe_enabled, expect_ok):
    import importlib.util
    from backend import lab_artifact, queries

    spec = importlib.util.spec_from_file_location("dp06c_contract_probe_real", ROOT / "infra/dp06c_contract_probe.py")
    probe = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(probe)

    cat = sc.catalog()
    _, _, record = sc.prepared()
    snap = sc.snap(cat, record=record)
    o = snap.observation
    meta = {
        **META,
        "dataset_version": o.dataset_version,
        "source": o.source,
        "published_at": o.published_at,
        "coverage_start": o.coverage_start,
        "coverage_end": o.coverage_end,
        "default_start": o.coverage_start,
        "default_end": o.coverage_end,
    }
    @contextmanager
    def snapshot(params=None):
        if params is not None:
            yield None, {"dataset_version": meta["dataset_version"], **params.model_dump()}
        else:
            yield None, meta

    monkeypatch.setattr(main, "snapshot", snapshot)
    monkeypatch.setattr(app.state, "catalog", cat)
    monkeypatch.setattr(app.state, "catalog_observe", lambda: snap.observation)
    monkeypatch.setattr(app.state, "quality_inventory", sc.INV)
    monkeypatch.setattr(quality_http, "observe_quality", lambda: snap)
    monkeypatch.setattr(app.state, "operations_enabled", app_enabled)
    monkeypatch.setattr(lab_artifact, "read_current", lambda: (_ for _ in ()).throw(queries.IncompleteSnapshot()))
    metrics = {
        "orders_placed": 1, "delivered_orders": 1, "merchandise_orders": 1,
        "gmv_brl": "10.00", "freight_brl": "1.00", "aov_brl": "10.00",
        "canceled_orders": 0, "cancellation_rate_pct": "0.00", "delivery_time_orders": 1,
        "avg_delivery_hours": "12.00", "on_time_eligible_orders": 1, "on_time_orders": 1,
        "on_time_rate_pct": "100.00", "reviewed_orders": 1, "avg_review_score": "5.00",
    }
    monkeypatch.setattr(queries, "buckets", lambda db, s, e, grain="day": [{"start_date": s, "end_date": e, "metrics": metrics}])
    monkeypatch.setattr(queries, "categories", lambda db, s, e, p, ps: {"page": p, "page_size": ps, "total_items": 0, "items": []})

    client = TestClient(app, base_url="http://127.0.0.1:8000", raise_server_exceptions=False)

    def fetcher(path, params=None, headers=None):
        resp = client.get(path, params=params, headers=headers)
        return resp.status_code, {k.lower(): v for k, v in resp.headers.items()}, resp.text

    report = probe.run(contract_path=ROOT / "contracts/openapi.yaml", operations_enabled=probe_enabled, fetcher=fetcher)
    assert report["covered"] == report["documented"] and len(report["covered"]) == 16
    assert report["operations_mode"] == ("enabled" if probe_enabled else "disabled")
    if expect_ok:
        assert report["failures"] == []
    else:
        expected_msg = "status 200, expected 404" if app_enabled else "status 404, expected 200"
        assert all(f"{p}: {expected_msg}" in report["failures"] for p in probe.OPERATIONS_PATHS), report["failures"]


# ------------------------------------------------------------------ 13. L2 isolation, L4 vocabulary parity & subprocess startup opt-in

def test_health_stays_available_when_detailed_run_or_dbt_projection_fails(enabled_client, monkeypatch):
    # Inject malformed historical run (runs[1]) and corrupt attempts on active run (runs[0]).
    real_section = pm.section

    def broken_detail_section(observation, observed_at, probe):
        view, mismatch = real_section(observation, observed_at, probe)
        active = pm_test.run(5, "running", supervision="held")
        active_norm = pm.normalize_run(active, [], pm_test.NOW)
        active_norm["attempts"] = [{"stage": "corrupt_stage"}]
        corrupt_old = {"run_id": 4, "state": "corrupt_state"}
        view["runs"] = [active_norm, corrupt_old]
        return view, mismatch

    real_evidence = observability.evidence_view

    def broken_dbt_evidence(application, probe):
        view = real_evidence(application, probe)
        view["pipeline"] = {"started_at": "not-a-timestamp"}
        return view

    monkeypatch.setattr(pm, "section", broken_detail_section)
    monkeypatch.setattr(observability, "evidence_view", broken_dbt_evidence)

    health_resp = enabled_client.get(HEALTH, headers=ORIGIN)
    assert health_resp.status_code == 200, health_resp.text
    health_body = health_resp.json()
    schema_for(HEALTH, "200").validate(health_body)
    assert health_body["orchestration"]["active_run"]["run_id"] == 5
    assert health_body["orchestration"]["active_run"]["state"] == "running"

    pipe_resp = enabled_client.get(PIPELINE, headers=ORIGIN)
    assert pipe_resp.status_code == 500
    assert pipe_resp.json()["error"]["code"] == "INTERNAL_ERROR"


def test_vocabulary_literals_stay_in_parity_with_upstream_constants():
    from backend import quality as q

    assert get_args(ops_http.EvidenceAvailability) == observability.EVIDENCE_STATES
    assert get_args(ops_http.LabState) == observability.LAB_STATES
    assert get_args(ops_http.LedgerState) == pm.LEDGER_STATES
    assert get_args(ops_http.LedgerReason) == pm.REASONS
    assert get_args(ops_http.Attribution) == pm.ATTRIBUTIONS
    assert get_args(ops_http.RunState) == pm.STATES
    assert get_args(ops_http.AttemptState) == pm.ATTEMPT_STATES
    assert get_args(ops_http.Stage) == pm.STAGES
    assert get_args(ops_http.Source) == pm.SOURCES
    assert get_args(ops_http.Outcome) == pm.OUTCOMES
    assert get_args(ops_http.AttemptResult) == pm.RESULTS
    assert get_args(ops_http.Supervision) == pm.SUPERVISION
    assert get_args(ops_http.ActiveSupervision) == tuple(s for s in pm.SUPERVISION if s != "not_applicable")
    assert set(get_args(ops_http.ErrorClass)) == pm.ERROR_CLASSES
    assert get_args(ops_http.Completeness) == get_args(q.Completeness)
    assert tuple(ops_http.OperationsDbtModelCounts.model_fields) == get_args(q.ModelExecution.model_fields["status"].annotation)
    assert tuple(ops_http.OperationsCheckStatusCounts.model_fields) == get_args(q.Status)
    for host in observability.LOCAL_HOSTS:
        assert ops_http.LOCAL_HOST_RE.fullmatch(host) is not None, host


@pytest.mark.parametrize("env_value,expected_enabled", [
    (None, False),
    ("true", False),
    ("enabled", True),
])
def test_real_process_startup_opt_in_with_and_without_env(env_value, expected_enabled):
    import os
    import subprocess
    import sys

    script = (
        "import json, os\n"
        "from contextlib import contextmanager\n"
        "from datetime import UTC, date, datetime\n"
        "from fastapi.testclient import TestClient\n"
        "from backend import api, main, pipeline_monitor as pm\n"
        "t0 = datetime(2026, 5, 1, 12, 0, tzinfo=UTC)\n"
        "meta = {'dataset_version': 'synthetic-' + 'a' * 64 + '-' + 'b' * 64, 'source': 'synthetic',\n"
        "        'published_at': t0, 'currency': 'BRL', 'coverage_start': date(2018, 1, 1),\n"
        "        'coverage_end': date(2018, 1, 10), 'default_start': date(2018, 1, 1), 'default_end': date(2018, 1, 10)}\n"
        "@contextmanager\n"
        "def snap(params=None):\n"
        "    yield None, meta\n"
        "main.snapshot = snap\n"
        "pm.observe = lambda: {'state': 'not_installed', 'reason': None}\n"
        "client = TestClient(api.app, base_url='http://localhost:8000', raise_server_exceptions=False)\n"
        "hdr = {'Origin': 'http://localhost:5173'}\n"
        "h1 = client.get('/api/v1/operations/health', headers=hdr)\n"
        "p1 = client.get('/api/v1/operations/pipeline', headers=hdr)\n"
        "no_orig = client.get('/api/v1/operations/health')\n"
        "os.environ['OPERATIONS_API'] = 'enabled'\n"
        "h_after = client.get('/api/v1/operations/health', headers=hdr)\n"
        "print(json.dumps({'enabled': api.app.state.operations_enabled, 'health': h1.status_code,\n"
        "                  'pipeline': p1.status_code, 'no_origin': no_orig.status_code,\n"
        "                  'after_env_mutation': h_after.status_code}))\n"
    )
    env = dict(os.environ)
    env.pop("OPERATIONS_API", None)
    if env_value is not None:
        env["OPERATIONS_API"] = env_value
    done = subprocess.run([sys.executable, "-c", script], cwd=str(ROOT), env=env,
                          capture_output=True, text=True, timeout=30, check=True)
    result = json.loads(done.stdout.strip().splitlines()[-1])
    assert result["enabled"] is expected_enabled
    expected_status = 200 if expected_enabled else 404
    assert result["health"] == expected_status
    assert result["pipeline"] == expected_status
    assert result["no_origin"] == 404
    assert result["after_env_mutation"] == expected_status
