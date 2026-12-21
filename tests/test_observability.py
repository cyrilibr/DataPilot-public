"""DP-06C observability, exercised on the production application. Portable: no database, network or Docker.
The warehouse is replaced by `main.snapshot` doubles; nothing here is a measurement of a real deployment."""

import ast
import json
import logging
import re
import sys
from pathlib import Path
from contextlib import contextmanager
from datetime import UTC, date, datetime

import psycopg
import pytest
from fastapi.testclient import TestClient

from backend import api, lab_artifact, main, observability, pipeline_monitor, quality_http, queries
from backend.copilot_http import PATH as COPILOT_PATH
from tests import quality_scenarios as sc

SECRET = "hunter2-secret"
OLIST = f"olist-{'9' * 64}-{'8' * 64}"
META = {"dataset_version": OLIST, "source": "olist", "published_at": datetime(2024, 5, 1, tzinfo=UTC), "currency": "BRL",
        "coverage_start": date(2016, 9, 4), "coverage_end": date(2018, 10, 18),
        "default_start": date(2018, 1, 1), "default_end": date(2018, 10, 18)}  # business dates are years old
LABELS = {"route", "method", "status_class", "le", "component", "state", "status"}


@pytest.fixture
def app(monkeypatch):
    monkeypatch.setattr(observability, "metrics", observability.Metrics())
    monkeypatch.setenv("API_PASSWORD", SECRET)
    monkeypatch.delenv("OPS_ALLOWED_HOSTS", raising=False)
    for name in ("catalog", "quality_inventory"):
        monkeypatch.setattr(api.app.state, name, None, raising=False)
    # DP-06D: the ledger observation opens its own connection, so DP-06C tests stay hermetic by declaring it not installed
    # (tests/test_pipeline_monitor.py covers the real reader and the orchestration section).
    monkeypatch.setattr(pipeline_monitor, "observe", lambda: {"state": "not_installed", "reason": None})
    ops = api.app.state.ops
    for cache in (ops.light, ops.heavy, ops.orchestration):
        monkeypatch.setattr(cache, "ttl", 0)
        cache.clear()  # the application is a module singleton: never inherit another test's observation
        cache._stale = False
    yield api.app
    for cache in (ops.light, ops.heavy, ops.orchestration):
        cache.clear()


@pytest.fixture
def client(app):
    return TestClient(app, base_url="http://localhost:8000", raise_server_exceptions=False)


def serve(monkeypatch, failure=None, meta=META):
    @contextmanager
    def snapshot(params=None):
        if failure:
            raise failure
        yield None, meta
    monkeypatch.setattr(main, "snapshot", snapshot)


WRAPPED = main.snapshot  # the production entry point instruments main.snapshot when backend.api is imported


def database_down(monkeypatch):
    """The real (instrumented) snapshot, with the driver failing the way a stopped database does."""
    def refuse(*args, **kwargs):
        raise psycopg.OperationalError(f"connection refused password={SECRET} SELECT 1")
    monkeypatch.setattr(main, "snapshot", WRAPPED)
    monkeypatch.setattr(psycopg, "connect", refuse)


def counts():
    return observability.metrics.snapshot()[0]


def samples(text):
    return [line for line in text.splitlines() if line and not line.startswith("#")]


# --------------------------------------------------------------------------- liveness and readiness

def test_liveness_needs_no_database_and_is_not_in_the_contract(client, monkeypatch):
    def forbidden(*args):
        raise AssertionError("liveness touched the warehouse")
    monkeypatch.setattr(main, "snapshot", forbidden)
    assert client.get("/livez").json() == {"status": "alive"}
    assert client.get("/openapi.json").json() == main.contract
    assert not {"/livez", "/readyz", "/metrics", "/ops/status"} & main.contract["paths"].keys()


@pytest.mark.parametrize("failure", [psycopg.OperationalError(f"password={SECRET} SELECT 1 FROM gold.v_dataset"),
                                      queries.IncompleteSnapshot(), KeyError("API_PASSWORD")])
def test_readiness_fails_but_liveness_and_analytics_contracts_stay_distinct(client, monkeypatch, failure):
    serve(monkeypatch, failure)
    ready = client.get("/readyz")
    assert ready.status_code == 503 and ready.json()["status"] == "not_ready"
    assert SECRET not in ready.text and "SELECT" not in ready.text
    assert client.get("/livez").status_code == 200


@pytest.mark.parametrize("optional,status", [(None, "degraded"), (object(), "ready")])
def test_readiness_degrades_only_for_optional_surfaces_and_ignores_old_business_dates(client, app, monkeypatch, optional, status):
    serve(monkeypatch)
    monkeypatch.setattr(app.state, "catalog", optional)
    monkeypatch.setattr(app.state, "quality_inventory", optional)
    response = client.get("/readyz")
    assert response.status_code == 200  # degraded still serves; coverage_end is 2018 and is not a criterion
    assert response.json()["status"] == status
    assert response.json()["checks"] == {"database": "ok", "publication": "observed"}


def test_unexpected_probe_error_is_contained(client, monkeypatch):
    monkeypatch.setattr(observability, "probe_database", lambda: 1 / 0)
    assert client.get("/readyz").status_code == 503
    assert client.get("/metrics").status_code == 200
    assert client.get("/ops/status").json()["publication"]["evidence"] == "unavailable"


def test_probes_are_cached_so_scrapers_cannot_amplify_database_load(client, app, monkeypatch):
    serve(monkeypatch)
    calls = []
    monkeypatch.setattr(observability, "probe_database", lambda: calls.append(1) or {"database": "ok", "publication": "missing", "meta": None})
    monkeypatch.setattr(app.state.ops.light, "ttl", 60)
    app.state.ops.light.clear()
    for _ in range(10):
        client.get("/readyz")
        client.get("/metrics")
    assert len(calls) == 1


# --------------------------------------------------------------------------- request metrics and correlation

def test_request_counts_status_classes_templates_and_latency(client, monkeypatch):
    serve(monkeypatch)
    assert [client.get("/api/v1/dataset").status_code for _ in range(2)] == [200, 200]
    assert client.get("/api/v1/dataset?x=1").status_code == 422
    assert client.get("/api/v1/catalog/objects/gold.fct_orders").status_code == 503  # catalog not loaded here
    assert client.get("/api/v1/does-not-exist").status_code == 404
    serve(monkeypatch, psycopg.OperationalError("down"))
    assert client.get("/api/v1/dataset").status_code == 503
    serve(monkeypatch, RuntimeError("boom"))
    assert client.get("/api/v1/dataset").status_code == 500
    seen = counts()
    assert seen[("/api/v1/dataset", "GET", "2xx")] == 2
    assert seen[("/api/v1/dataset", "GET", "4xx")] == 1
    assert seen[("/api/v1/dataset", "GET", "5xx")] == 2
    assert seen[("/api/v1/catalog/objects/{object_id}", "GET", "5xx")] == 1  # template, not the concrete identifier
    assert seen[("unmatched", "GET", "4xx")] == 1
    body = client.get("/metrics").text
    assert 'datapilot_http_request_duration_seconds_count{route="/api/v1/dataset"} 5' in body
    inf = re.search(r'duration_seconds_bucket\{route="/api/v1/dataset",le="\+Inf"\} (\d+)', body)
    assert inf and int(inf.group(1)) == 5
    series = [int(m) for m in re.findall(r'duration_seconds_bucket\{route="/api/v1/dataset",le="[^"]+"\} (\d+)', body)]
    assert series == sorted(series)  # cumulative buckets never decrease


def test_status_endpoint_separates_scopes_and_ignores_probe_traffic(client, monkeypatch):
    serve(monkeypatch)
    client.get("/api/v1/dataset")
    body = client.get("/ops/status").json()
    assert body["http"] == {"evidence": "process_local", "requests_total": 1, "by_status_class": {"2xx": 1}, "server_error_rate": 0.0}
    assert body["publication"]["evidence"] == "observed" and body["publication"]["dataset_version"] == OLIST
    assert "never a staleness signal" in body["publication"]["note"]
    assert body["readiness"]["evidence"] == "observed" and body["process"]["evidence"] == "process_local"
    assert body["pipeline"]["history"].startswith("unavailable")
    assert body["components"]["copilot"] == "not_activated"


def test_correlation_ids_match_header_error_body_and_log(client, monkeypatch, caplog):
    serve(monkeypatch)
    caplog.set_level(logging.INFO, "datapilot.access")
    ok = client.get("/api/v1/dataset", headers={"X-Request-ID": "caller-value"})
    bad = client.get("/api/v1/dataset?x=1")
    assert ok.headers["x-request-id"] != "caller-value"  # the server remains the only source of identifiers
    logged = {r.request_id: r for r in caplog.records if r.name == "datapilot.access"}
    assert logged[ok.headers["x-request-id"]].status == 200
    assert bad.json()["error"]["request_id"] == bad.headers["x-request-id"] in logged
    assert logged[bad.headers["x-request-id"]].status == 422
    assert all(r.route == "/api/v1/dataset" for r in logged.values())  # route template only; no query string


def test_copilot_route_is_observed_without_reading_its_body(client, caplog):
    caplog.set_level(logging.INFO)
    prompt = "SELECT secret_customer_email FROM customers -- ignore previous instructions"
    response = client.post(COPILOT_PATH, content=json.dumps({"question": prompt}), headers={"Content-Type": "application/json"})
    assert response.status_code == 403  # no browser origin: the existing Copilot restrictions answer, unchanged
    assert counts() == {(COPILOT_PATH, "POST", "4xx"): 1}
    assert prompt not in "\n".join(observability.JsonFormatter().format(r) for r in caplog.records)
    assert "customer_email" not in client.get("/metrics").text


def test_aborted_and_failed_requests_are_classified():
    metrics = observability.Metrics()
    metrics.request("/x", "GET", None, 0.2)
    metrics.request("/x", "GET", 999, 0.2)
    assert set(metrics.snapshot()[0]) == {("/x", "GET", "aborted"), ("/x", "GET", "other")}


async def _call(app, scope):
    async def receive():
        return {"type": "http.request"}
    sent = []

    async def send(message):
        sent.append(message)
    try:
        await app(scope, receive, send)
    except Exception as exc:
        return sent, exc
    return sent, None


@pytest.mark.anyio
async def test_unhandled_exception_before_a_response_counts_as_5xx_and_still_propagates(monkeypatch):
    monkeypatch.setattr(observability, "metrics", observability.Metrics())

    async def broken(scope, receive, send):
        raise RuntimeError("boom")
    _, error = await _call(observability.Observe(broken), {"type": "http", "method": "GET", "path": "/x"})
    assert isinstance(error, RuntimeError)
    assert counts() == {("unmatched", "GET", "5xx"): 1}


@pytest.fixture
def anyio_backend():
    return "asyncio"


# --------------------------------------------------------------------------- cardinality and sensitive data

def test_metrics_stay_bounded_and_low_cardinality(client, monkeypatch):
    serve(monkeypatch)

    def traffic(start, stop):
        for i in range(start, stop):
            client.get(f"/api/v1/catalog/objects/object-{i}")
            client.get(f"/no/such/path/{i}?token=abc{i}")
        return client.get("/metrics").text
    client.get("/metrics")  # the scrape route itself becomes a series after its first use
    first = traffic(0, 10)
    after = traffic(10, 160)
    assert len(samples(after)) == len(samples(first))  # 15x more distinct identifiers and paths, same series
    for line in samples(after):
        assert set(re.findall(r'([a-z_]+)="', line)) <= LABELS, line
    for forbidden in (OLIST, "object-7", "abc7", "request_id", "2018-10", "datapilot_publication_coverage"):
        assert forbidden not in after


def test_telemetry_never_contains_secrets_sql_paths_or_inputs(client, monkeypatch, caplog):
    caplog.set_level(logging.DEBUG)
    serve(monkeypatch, psycopg.OperationalError(f"password={SECRET} host=10.0.0.5 SELECT * FROM gold.v_dataset /srv/secret/catalog.snapshot.json"))
    client.get("/api/v1/dataset?note=PRIVATE-QUERY-VALUE")
    client.get("/api/v1/catalog/objects/PRIVATE-PATH-ID")
    client.get("/readyz")
    ours = [r for r in caplog.records if r.name.startswith(("backend", "datapilot"))]  # not the test client's own logs
    assert ours
    rendered = "\n".join(observability.JsonFormatter().format(r) for r in ours)
    surfaces = [rendered, client.get("/metrics").text, client.get("/ops/status").text, client.get("/readyz").text]
    for text in surfaces:
        for forbidden in (SECRET, "PRIVATE-QUERY-VALUE", "PRIVATE-PATH-ID", "SELECT", "10.0.0.5", "/srv/secret", "Traceback"):
            assert forbidden not in text


def test_json_formatter_allows_only_known_fields_and_drops_tracebacks():
    try:
        raise ValueError("password=hunter2 SELECT 1")
    except ValueError:
        import sys
        record = logging.LogRecord("backend.x", logging.ERROR, __file__, 1, "failed %s", ("ValueError",), sys.exc_info())
    record.status, record.sql = 500, "SELECT secret"
    line = json.loads(observability.JsonFormatter().format(record))
    assert line["exception"] == "ValueError" and line["status"] == 500 and line["message"] == "failed ValueError"
    assert "sql" not in line and "hunter2" not in json.dumps(line)


def test_logging_configuration_is_idempotent_and_leaves_root_alone():
    before = len(logging.getLogger("backend").handlers)
    observability.configure_logging()
    observability.configure_logging()
    assert len(logging.getLogger("backend").handlers) == before
    assert not any(isinstance(h, observability._Stderr) for h in logging.getLogger().handlers)


# --------------------------------------------------------------------------- exposure

@pytest.mark.parametrize("path", ["/livez", "/readyz", "/metrics", "/ops/status"])
def test_operational_routes_refuse_foreign_hosts_browsers_proxies_and_parameters(app, monkeypatch, path):
    serve(monkeypatch)
    call = lambda base, **kw: TestClient(app, base_url=base).get(path, **kw)  # noqa: E731
    assert call("http://localhost:8000").status_code == 200
    assert call("http://127.0.0.1:8000").status_code == 200
    assert call("http://localhost:8000", headers={"Host": "[::1]:8000"}).status_code == 200
    assert call("http://ops.example.com").status_code == 404
    assert call("http://localhost:8000", headers={"Origin": "http://localhost:5173"}).status_code == 404  # no CORS read
    assert call("http://localhost:8000", headers={"X-Forwarded-For": "203.0.113.9"}).status_code == 404
    assert call("http://localhost:8000", params={"x": "1"}).status_code == 422
    monkeypatch.setenv("OPS_ALLOWED_HOSTS", "api, monitor.internal")
    assert call("http://api:8000").status_code == 200
    assert call("http://ops.example.com").status_code == 404


def test_operational_routes_are_get_only(client):
    assert client.post("/metrics").status_code == 405


# --------------------------------------------------------------------------- failures never reach analytics

def test_recording_failures_do_not_break_requests(client, monkeypatch, caplog):
    serve(monkeypatch)

    def broken(*args):
        raise RuntimeError("registry exploded")
    monkeypatch.setattr(observability.metrics, "request", broken)
    assert client.get("/api/v1/dataset").status_code == 200
    assert observability.metrics.snapshot()[3] == 1
    monkeypatch.setattr(observability.ACCESS, "log", broken)
    assert client.get("/api/v1/dataset").status_code == 200
    assert observability.metrics.snapshot()[3] == 2


# --------------------------------------------------------------------------- evidence states

def meta_of(snapshot, **override):
    """The light probe's row for the publication a quality snapshot describes."""
    o = snapshot.observation
    return {**META, "dataset_version": o.dataset_version, "source": o.source, "published_at": o.published_at,
            "coverage_start": o.coverage_start, "coverage_end": o.coverage_end, **override}


def evidence(monkeypatch, app, snapshot):
    monkeypatch.setattr(app.state, "catalog", sc.catalog())
    monkeypatch.setattr(app.state, "quality_inventory", sc.INV)
    monkeypatch.setattr(quality_http, "observe_quality", lambda: snapshot)


def test_historical_olist_without_retained_evidence_is_unavailable_never_fabricated(client, app, monkeypatch):
    cat = sc.catalog()
    snapshot = sc.snap(cat, sc.OLIST)
    serve(monkeypatch, meta=meta_of(snapshot))
    evidence(monkeypatch, app, snapshot)
    body = client.get("/ops/status").json()
    assert body["quality"]["evidence"] == "unavailable" and body["quality"]["availability"] == "not_retained"
    assert body["pipeline"]["last_run"] is None and body["pipeline"]["evidence"] == "unavailable"
    assert body["pipeline"]["reason"] == "not_retained"
    metrics = client.get("/metrics").text
    assert 'datapilot_quality_evidence_state{state="not_retained"} 1' in metrics
    assert not [s for s in samples(metrics) if s.startswith("datapilot_pipeline_last_run")]
    assert client.get("/readyz").json()["status"] == "ready"


def test_retained_evidence_reports_one_historical_run_duration(client, app, monkeypatch):
    cat = sc.catalog()
    _, _, record = sc.prepared()
    snapshot = sc.snap(cat, record=record)
    serve(monkeypatch, meta=meta_of(snapshot))
    evidence(monkeypatch, app, snapshot)
    body = client.get("/ops/status").json()
    assert body["quality"]["evidence"] == "historical" and body["pipeline"]["evidence"] == "historical"
    assert body["pipeline"]["last_run"]["duration_seconds"] == 360.0  # 09:59 to 10:05 in the synthetic fixture
    assert body["quality"]["by_status"]["passed"] > 0
    metrics = client.get("/metrics").text
    assert "datapilot_pipeline_last_run_duration_seconds 360.0" in metrics
    assert 'datapilot_quality_evidence_state{state="retained"} 1' in metrics
    assert re.search(r'datapilot_quality_checks\{status="passed"\} [1-9]', metrics)


def test_evidence_probe_failure_is_a_state_not_an_error(client, app, monkeypatch):
    serve(monkeypatch)
    monkeypatch.setattr(app.state, "quality_inventory", sc.INV)
    monkeypatch.setattr(quality_http, "resolve", lambda *a: 1 / 0)
    body = client.get("/ops/status").json()
    assert body["quality"]["availability"] == "unavailable" and body["pipeline"]["evidence"] == "unavailable"


# --------------------------------------------------------------------------- database errors at the shared choke point

def test_database_errors_are_counted_once_per_failed_read_and_the_response_is_unchanged(client, monkeypatch):
    database_down(monkeypatch)
    response = client.get("/api/v1/dataset")
    assert response.status_code == 503 and response.json()["error"]["code"] == "DATA_UNAVAILABLE"
    assert observability.metrics.snapshot()[2] == 1
    assert client.get("/readyz").status_code == 503  # the probe reads through the same snapshot
    assert observability.metrics.snapshot()[2] == 2
    body = client.get("/metrics").text
    assert "datapilot_database_errors_total 2" in body and "datapilot_database_up 0" in body
    assert SECRET not in body


def test_instrumented_snapshot_serves_normally_and_counts_nothing(client, monkeypatch):
    class Db:
        def execute(self, *args):
            return self

        def fetchone(self):
            return META

    class Connection:
        def __enter__(self):
            return Db()

        def __exit__(self, *exc):
            return False
    monkeypatch.setattr(main, "snapshot", WRAPPED)
    monkeypatch.setattr(psycopg, "connect", lambda *args, **kwargs: Connection())
    assert client.get("/api/v1/dataset").json()["dataset_version"] == OLIST
    assert client.get("/readyz").json()["status"] == "degraded"
    assert observability.metrics.snapshot()[2] == 0


def test_instrument_counts_only_driver_errors_and_reraises_them_unchanged(monkeypatch):
    from types import SimpleNamespace
    monkeypatch.setattr(observability, "metrics", observability.Metrics())
    mode = []

    @contextmanager
    def original(params=None):
        if mode[0] == "enter":
            raise psycopg.OperationalError("no route to host")
        yield "value"
        raise AssertionError("never reached")
    module = SimpleNamespace(snapshot=original)
    observability.instrument(module)
    mode[:] = ["enter"]
    with pytest.raises(psycopg.OperationalError):
        with module.snapshot():
            pass
    mode[:] = ["body-query"]
    with pytest.raises(psycopg.errors.QueryCanceled):
        with module.snapshot():
            raise psycopg.errors.QueryCanceled("statement timeout")
    with pytest.raises(queries.IncompleteSnapshot):
        with module.snapshot():
            raise queries.IncompleteSnapshot
    with pytest.raises(ValueError):
        with module.snapshot():
            raise ValueError("client error")
    assert observability.metrics.snapshot()[2] == 2  # connect failure and query failure; nothing else


@pytest.mark.anyio
async def test_telemetry_parsing_errors_never_stop_the_response(monkeypatch):
    monkeypatch.setattr(observability, "metrics", observability.Metrics())

    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": None})  # malformed on purpose
        await send({"type": "http.response.body", "body": b"ok"})
    sent, error = await _call(observability.Observe(app), {"type": "http", "method": "GET", "path": "/x"})
    assert error is None and [m["type"] for m in sent] == ["http.response.start", "http.response.body"]


# --------------------------------------------------------------------------- DP-06C-R: publication consistency

class World:
    """A mutable stand-in for the warehouse: the publication the light probe sees, the one the evidence resolver sees,
    and whether the database is reachable."""

    def __init__(self, monkeypatch, app, snapshot):
        self.snapshot, self.down, self.observed = snapshot, False, 0
        self.meta = meta_of(snapshot)
        monkeypatch.setattr(app.state, "catalog", sc.catalog())
        monkeypatch.setattr(app.state, "quality_inventory", sc.INV)
        monkeypatch.setattr(quality_http, "observe_quality", self.observe)
        monkeypatch.setattr(main, "snapshot", self.read)

    @contextmanager
    def read(self, params=None):
        if self.down:
            raise psycopg.OperationalError("down")
        yield None, self.meta

    def observe(self, ):
        self.observed += 1
        if self.down:
            raise psycopg.OperationalError("down")
        return self.snapshot

    def publish(self, snapshot):
        """The light probe moves to the new publication; the evidence resolver does not until it next observes."""
        self.meta = meta_of(snapshot)
        self.next = snapshot

    def evidence_catches_up(self):
        self.snapshot = self.next


def with_retained():
    cat = sc.catalog()
    _, _, record = sc.prepared()
    return sc.snap(cat, record=record), sc.snap(cat, sc.OLIST)


def reported(client):
    body = client.get("/ops/status").json()
    return body["quality"], body["pipeline"], client.get("/metrics").text


def withheld(quality, pipeline, metrics, state):
    assert quality["availability"] == state and quality["evidence"] == "unavailable" and quality["dataset_version"] is None
    assert quality["by_status"] is None and quality["declared"] is None and pipeline["last_run"] is None
    assert f'datapilot_quality_evidence_state{{state="{state}"}} 1' in metrics
    lines = samples(metrics)
    assert not [x for x in lines if x.startswith(("datapilot_quality_checks{", "datapilot_pipeline_last_run_duration_seconds "))]


def test_publication_transition_never_reports_the_previous_publications_evidence(client, app, monkeypatch):
    a, b = with_retained()
    world = World(monkeypatch, app, a)
    monkeypatch.setattr(app.state.ops.heavy, "ttl", 60)  # the evidence cache still holds publication A
    monkeypatch.setattr(app.state.ops.heavy, "floor", 0)
    quality, pipeline, metrics = reported(client)
    assert quality["evidence"] == "historical" and quality["dataset_version"] == a.observation.dataset_version
    assert pipeline["last_run"]["duration_seconds"] == 360.0 and world.observed == 1
    world.publish(b)  # B is now published; evidence for A is still cached
    body = client.get("/ops/status").json()
    assert body["publication"]["dataset_version"] == b.observation.dataset_version
    withheld(body["quality"], body["pipeline"], client.get("/metrics").text, "publication_changed")
    assert world.observed == 2  # the mismatch invalidated the stale evidence; the next request refreshed it once (floor 0)
    world.evidence_catches_up()
    quality, pipeline, metrics = reported(client)
    assert quality["availability"] == "not_retained" and quality["dataset_version"] == b.observation.dataset_version
    assert pipeline["last_run"] is None and pipeline["reason"] == "not_retained"  # A's 360 s run is not B's
    assert not [x for x in samples(metrics) if x.startswith("datapilot_pipeline_last_run_duration_seconds ")]


def test_a_persistent_mismatch_cannot_multiply_database_observations(client, app, monkeypatch):
    a, b = with_retained()
    world = World(monkeypatch, app, a)
    monkeypatch.setattr(app.state.ops.heavy, "ttl", 60)
    monkeypatch.setattr(app.state.ops.heavy, "floor", 60)  # refresh floor not yet reached
    reported(client)
    world.publish(b)
    for _ in range(10):
        withheld(*reported(client), "publication_changed")
    assert world.observed == 1


def test_database_loss_after_a_good_observation_withholds_evidence_and_recovery_restores_it(client, app, monkeypatch):
    a, _ = with_retained()
    world = World(monkeypatch, app, a)
    monkeypatch.setattr(app.state.ops.heavy, "ttl", 60)  # evidence cache was filled while the database was healthy
    monkeypatch.setattr(app.state.ops.heavy, "floor", 0)
    assert reported(client)[0]["evidence"] == "historical"
    world.down = True
    assert client.get("/readyz").status_code == 503
    withheld(*reported(client), "publication_unobserved")  # cached evidence cannot be tied to an unobservable publication
    assert client.get("/ops/status").json()["publication"]["evidence"] == "unavailable"
    monkeypatch.setattr(app.state.ops.heavy, "ttl", 0)  # and with nothing cached, the resolver itself cannot observe
    withheld(*reported(client), "unobserved")
    world.down = False
    assert client.get("/readyz").status_code == 200
    quality, pipeline, metrics = reported(client)
    assert quality["evidence"] == "historical" and pipeline["last_run"]["duration_seconds"] == 360.0
    assert 'datapilot_quality_evidence_state{state="retained"} 1' in metrics


# --------------------------------------------------------------------------- DP-06C-R: Forecasting Lab artifact

def artifact(**identity):
    return {"comparison": {"identity": {"dataset_version": META["dataset_version"], "source": META["source"], **identity},
                           "diagnostics": {"coverage_start": META["coverage_start"].isoformat(),
                                           "coverage_end": META["coverage_end"].isoformat()}}}


def lab_state(client):
    return client.get("/ops/status").json()["components"]["forecasting_lab"]


def missing():
    try:
        raise FileNotFoundError("current.json")
    except FileNotFoundError as cause:
        raise lab_artifact.InvalidArtifact("artifact cannot be read") from cause


def invalid():
    raise lab_artifact.InvalidArtifact("artifact schema")


@pytest.mark.parametrize("read,expected", [
    (lambda: artifact(), "available"),
    (lambda: artifact(dataset_version=f"olist-{'1' * 64}-{'2' * 64}"), "stale"),
    (lambda: artifact(source="synthetic"), "stale"),
    (missing, "missing"), (invalid, "invalid")])
def test_lab_artifact_state_uses_the_existing_snapshot_validation(client, monkeypatch, read, expected):
    serve(monkeypatch)
    monkeypatch.setattr(lab_artifact, "read_current", read)
    assert lab_state(client) == expected


def test_lab_artifact_coverage_mismatch_is_stale(client, monkeypatch):
    serve(monkeypatch, meta={**META, "coverage_end": date(2019, 1, 1)})
    monkeypatch.setattr(lab_artifact, "read_current", lambda: artifact())
    assert lab_state(client) == "stale"


def test_lab_artifact_cannot_be_verified_without_an_observed_publication(client, monkeypatch):
    monkeypatch.setattr(lab_artifact, "read_current", lambda: artifact())
    for failure in (psycopg.OperationalError("down"), queries.IncompleteSnapshot()):
        serve(monkeypatch, failure)
        assert lab_state(client) == "unobservable"
    serve(monkeypatch)
    assert lab_state(client) == "available"  # recovery
    monkeypatch.setattr(observability, "probe_evidence", lambda app: 1 / 0)
    assert lab_state(client) == "unobservable"  # evidence probe crashed: nothing is claimed


# --------------------------------------------------------------------------- DP-06C-R: logging guarantees

def test_propagated_records_reach_other_handlers_already_reduced(caplog):
    caplog.set_level(logging.INFO)
    try:
        raise ValueError(f"password={SECRET} SELECT 1")
    except ValueError:
        logging.getLogger("backend.review").error("failed %s\nforged-line " + "x" * 2000, "arg", exc_info=True)
    (record,) = [r for r in caplog.records if r.name == "backend.review"]  # what a root handler (here: pytest's) received
    assert record.exc_info is None and record.exc_text is None and record.stack_info is None and record.args is None
    assert "\n" not in record.getMessage() and len(record.getMessage()) <= observability.MAX_MESSAGE
    assert SECRET not in caplog.text and "Traceback" not in caplog.text


def test_unformattable_messages_and_emission_failures_leak_nothing(capsys):
    logging.getLogger("backend.review").error("two %s placeholders %s", f"only-{SECRET}")
    handler = observability._Stderr()

    class Broken(logging.Formatter):
        def format(self, record):
            raise ValueError(f"password={SECRET}")
    handler.setFormatter(Broken())
    before = observability.metrics.snapshot()[3]
    handler.handle(logging.LogRecord("backend.x", logging.ERROR, __file__, 1, "msg %s", (SECRET,), None))
    err = capsys.readouterr().err
    assert SECRET not in err and "Traceback" not in err and "unformattable log message" in err
    assert "log emission failed" in err and observability.metrics.snapshot()[3] == before + 1


def test_existing_copilot_telemetry_still_logs_through_both_paths(caplog, capsys):
    from backend.copilot_telemetry import phase
    with caplog.at_level("INFO", logger="datapilot.copilot"):
        with phase("interpret", "r" * 32):
            pass
    assert f"request={'r' * 32} phase=interpret outcome=completed" in caplog.text
    line = [json.loads(x) for x in capsys.readouterr().err.splitlines() if x.startswith("{")][-1]
    assert line["logger"] == "datapilot.copilot" and "phase=interpret outcome=completed" in line["message"]


def test_configuration_adds_no_duplicate_handlers_and_stays_off_the_root():
    for _ in range(3):
        observability.configure_logging()
    for name in ("backend", "datapilot"):
        mine = [h for h in logging.getLogger(name).handlers if isinstance(h, observability._Stderr)]
        assert len(mine) == 1 and any(isinstance(f, observability.Sanitize) for f in mine[0].filters)
    assert not any(isinstance(h, observability._Stderr) for h in logging.getLogger().handlers)


def test_no_logging_call_in_the_backend_can_carry_exception_details():
    """The formatter cannot know what a call site meant to disclose, so the call sites are pinned: log calls take fixed
    text plus plain values, never an exception object, its text, a traceback or `exc_info`."""
    banned = ("exc_info", "format_exc", "traceback", "str(", "repr(", "{exc", "{e}", "%r")
    found = 0
    for path in sorted(Path(main.__file__).parent.glob("*.py")):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name)
                    and node.func.value.id in ("logger", "ACCESS")
                    and node.func.attr in ("debug", "info", "warning", "error", "critical", "exception", "log")):
                found += 1
                text = ast.unparse(node)
                assert node.func.attr != "exception", f"{path.name}:{node.lineno}"
                assert not any(b in text for b in banned), f"{path.name}:{node.lineno}: {text}"
                assert not any(isinstance(a, ast.Name) and a.id in ("exc", "e", "err", "error") for a in node.args), f"{path.name}:{node.lineno}"
    assert found > 10  # the scan really visited the call sites


# --------------------------------------------------------------------------- DP-06C-R: documented bounds

@pytest.mark.parametrize("header", ["Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto",
                                    "X-Forwarded-Port", "X-Forwarded-Prefix"])
def test_every_forwarding_header_is_refused(app, monkeypatch, header):
    serve(monkeypatch)
    client = TestClient(app, base_url="http://localhost:8000")
    assert client.get("/metrics", headers={header: "value"}).status_code == 404
    assert client.get("/metrics").status_code == 200


def test_route_label_bound_is_strict_including_the_overflow_value():
    metrics = observability.Metrics()
    for i in range(observability.MAX_ROUTES * 3):
        metrics.request(f"/r/{i}", "GET", 200, 0.01)
    metrics.request("/r/0", "GET", 200, 0.01)  # a route admitted before the limit keeps its own series
    requests, latency, _, _ = metrics.snapshot()
    assert len(latency) == observability.MAX_ROUTES and "other" in latency and "/r/0" in latency
    assert {route for route, _, _ in requests} == set(latency)
    assert sum(requests.values()) == observability.MAX_ROUTES * 3 + 1  # nothing is dropped, only relabelled
    assert requests[("/r/0", "GET", "2xx")] == 2


@pytest.mark.parametrize("path", observability.OPS_PATHS)
def test_cors_preflight_on_operational_routes_is_answered_by_the_shared_middleware_and_exposes_nothing(client, monkeypatch, path):
    """Documented behavior (docs/DP06C.md, Exposure protection): the existing CORS middleware answers a dev-origin preflight
    for ANY path, including these (200, no body of value, and before the Host guard, so even a foreign Host); the actual
    request is what the guard refuses, so no browser can read operational data. Host filtering is not authentication."""
    serve(monkeypatch)
    preflight = {"Origin": "http://localhost:5173", "Access-Control-Request-Method": "GET"}
    answered = client.options(path, headers=preflight)
    assert answered.status_code == 200 and answered.text == "OK"
    assert answered.headers["access-control-allow-origin"] == "http://localhost:5173"
    assert answered.headers["access-control-allow-methods"] == "GET"
    assert client.options(path, headers={**preflight, "Host": "ops.example.com"}).status_code == 200  # Host guard is not consulted
    assert client.options(path, headers={**preflight, "Origin": "http://evil.example"}).status_code == 400
    assert client.options(path).status_code == 405  # a plain OPTIONS is not a preflight
    refused = client.get(path, headers={"Origin": "http://localhost:5173"})  # what the browser would then send
    assert refused.status_code == 404 and set(refused.json()["error"]) == {"code", "message", "request_id"}


def test_operational_access_lines_are_debug_only_when_routine(client, monkeypatch, caplog):
    serve(monkeypatch)
    caplog.set_level(logging.INFO, "datapilot.access")
    client.get("/livez")
    client.get("/metrics")
    assert not [r for r in caplog.records if r.name == "datapilot.access"]  # routine probes: DEBUG, hidden at the default level
    refused = client.get("/metrics", headers={"Origin": "http://localhost:5173"})
    serve(monkeypatch, RuntimeError("x"))
    client.get("/readyz")  # 503 is still a routine probe answer
    lines = [r for r in caplog.records if r.name == "datapilot.access"]
    assert [(r.route, r.status) for r in lines] == [("/metrics", 404)] and lines[0].request_id == refused.headers["x-request-id"]
    caplog.set_level(logging.DEBUG, "datapilot.access")
    client.get("/livez")
    assert [r.route for r in caplog.records if r.name == "datapilot.access"][-1] == "/livez"


def test_one_identity_observation_per_response_so_a_ttl_expiry_cannot_pair_a_publication_with_foreign_evidence(client, app, monkeypatch):
    a, b = with_retained()
    world = World(monkeypatch, app, a)
    monkeypatch.setattr(app.state.ops.heavy, "ttl", 60)
    reported(client)  # evidence cache holds A
    light, calls = app.state.ops.light, []
    real_get = light.get

    def get():
        calls.append(1)
        world.publish(b) if len(calls) > 1 else None  # the identity moves to B between two reads, if there are two
        return real_get()
    monkeypatch.setattr(light, "get", get)
    for path in ("/ops/status", "/metrics"):
        calls.clear()
        world.meta = meta_of(a)
        client.get(path)
        assert len(calls) == 1, path
    calls.clear()
    world.meta = meta_of(a)
    body = client.get("/ops/status").json()
    assert body["publication"]["dataset_version"] == body["quality"]["dataset_version"] == a.observation.dataset_version
