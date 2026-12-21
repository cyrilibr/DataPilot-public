"""DP-06C lightweight observability: structured logs, request metrics and guarded operational endpoints.

Process-local telemetry (request counters, latency, failure counters) is kept in memory and resets on restart; it is
never presented as history. Durable facts (publication identity, retained quality evidence) are read from the
warehouse through the existing read-only API role and cached briefly so that probes and scrapers cannot amplify load.
Nothing here may break analytics: recording is wrapped, and every observation failure becomes an explicit state.
Stdlib only; see docs/DP06C.md for metric semantics and limits.
"""

import json
import logging
import os
import re
import sys
import threading
import time
from contextlib import contextmanager
from datetime import UTC, datetime

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response

from backend import pipeline_monitor

logger = logging.getLogger(__name__)
ACCESS = logging.getLogger("datapilot.access")
REQUEST_ID = re.compile(r"[0-9a-f]{32}")
FIELDS = ("request_id", "method", "route", "status", "duration_ms", "outcome")  # the only structured extras ever logged
METHODS = ("GET", "POST", "OPTIONS")
MAX_MESSAGE = 500
CONTROL = re.compile(r"[\x00-\x1f\x7f]")
BUCKETS = (0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0)
MAX_ROUTES = 64  # distinct route label values, INCLUDING the overflow value "other"
OPS_PATHS = ("/livez", "/readyz", "/metrics", "/ops/status")
LOCAL_HOSTS = ("localhost", "127.0.0.1", "[::1]")
EVIDENCE_STATES = ("retained", "not_retained", "not_installed", "unobserved", "unavailable", "invalid", "incompatible",
                   "inventory_unavailable", "publication_unobserved", "publication_changed")
LAB_STATES = ("available", "stale", "missing", "invalid", "unobservable")


# ------------------------------------------------------------------ structured logging

def clean(text, limit=MAX_MESSAGE):
    return CONTROL.sub(" ", str(text))[:limit]


class Sanitize(logging.Filter):
    """Rewrites each record IN PLACE before any handler formats it. Handlers on the `backend`/`datapilot` loggers run
    before those of their ancestors, so a handler further up (a root handler an operator installs, pytest's capture)
    receives the already-reduced record: message formatted once and bounded, control characters removed, and traceback,
    exception text and stack removed (only the exception class name survives, as `exception`). It cannot protect a
    handler attached to a child logger, which runs earlier."""

    def filter(self, record):
        try:
            message = record.getMessage()
        except Exception:
            message = "unformattable log message"
        if record.exc_info and record.exc_info[0]:
            record.exception = record.exc_info[0].__name__
        record.msg, record.args = clean(message), None
        record.exc_info = record.exc_text = record.stack_info = None
        return True


class JsonFormatter(logging.Formatter):
    """One JSON object per line. The message is bounded and stripped of control characters; it is otherwise whatever the
    call site formatted, so call sites must pass only fixed labels, identifiers and class names (enforced by a source
    test). Tracebacks and exception text are never emitted. Structured fields come from a fixed allowlist."""

    def format(self, record):
        out = {"ts": datetime.fromtimestamp(record.created, UTC).isoformat(timespec="milliseconds"),
               "level": record.levelname, "logger": record.name, "message": clean(record.getMessage())}
        for key in FIELDS:
            if hasattr(record, key):
                value = getattr(record, key)
                out[key] = clean(value, 200) if isinstance(value, str) else value
        name = getattr(record, "exception", None) or (record.exc_info[0].__name__ if record.exc_info and record.exc_info[0] else None)
        if name:
            out["exception"] = clean(name, 100)
        return json.dumps(out, separators=(",", ":"), default=str)


class _Stderr(logging.Handler):
    """Resolves sys.stderr at emit time, so a replaced or closed stream never turns into logging errors. A failure while
    formatting or writing produces one fixed line and a counter increment: the default handler would print the
    offending message, arguments and traceback."""

    def emit(self, record):
        try:
            sys.stderr.write(self.format(record) + "\n")
        except Exception:
            self.handleError(record)

    def handleError(self, record):
        try:
            metrics.recording_error()
            sys.stderr.write('{"level":"ERROR","logger":"datapilot.logging","message":"log emission failed"}\n')
        except Exception:
            pass


def configure_logging():
    """Idempotent. Handlers sit on the application namespaces only; uvicorn's own loggers and the root logger are left
    alone. Records still propagate (existing tests and operators may attach handlers) but only after `Sanitize` ran."""
    level = logging.getLevelName(os.environ.get("DATAPILOT_LOG_LEVEL", "INFO").upper())
    level = level if isinstance(level, int) else logging.INFO
    for name in ("backend", "datapilot"):
        log = logging.getLogger(name)
        if not any(isinstance(h, _Stderr) for h in log.handlers):
            handler = _Stderr()
            handler.addFilter(Sanitize())
            handler.setFormatter(JsonFormatter())
            log.addHandler(handler)
        log.setLevel(level)


# ------------------------------------------------------------------ process-local metrics

class Metrics:
    def __init__(self):
        self._lock = threading.Lock()
        self.started = time.time()
        self.requests = {}  # (route, method, status_class) -> count
        self.latency = {}  # route -> [per-bucket counts..., +Inf count, sum]
        self.database_errors = 0
        self.recording_errors = 0

    def request(self, route, method, status, seconds):
        status_class = "aborted" if status is None else f"{status // 100}xx" if 100 <= status < 600 else "other"
        with self._lock:
            if route not in self.latency and len(self.latency) >= MAX_ROUTES - 1:
                route = "other"  # the last slot is reserved for it, so len(latency) never exceeds MAX_ROUTES
            cell = self.latency.setdefault(route, [0] * (len(BUCKETS) + 1) + [0.0])
            cell[next((i for i, b in enumerate(BUCKETS) if seconds <= b), len(BUCKETS))] += 1
            cell[-1] += seconds
            key = (route, method, status_class)
            self.requests[key] = self.requests.get(key, 0) + 1

    def database_error(self):
        with self._lock:
            self.database_errors += 1

    def recording_error(self):
        with self._lock:
            self.recording_errors += 1

    def snapshot(self):
        with self._lock:
            return (dict(self.requests), {k: list(v) for k, v in self.latency.items()}, self.database_errors,
                    self.recording_errors)


metrics = Metrics()


def instrument(module):
    """Count psycopg errors (connection or query) raised while a read holds `module.snapshot()`, at that one choke point
    shared by the analytics, Lab, catalog, quality and probe reads. Wrapped at runtime from the production entry point so
    that backend/main.py stays byte-identical: its bytes are part of the frozen V2 evaluator revision (see
    docs/FORECASTING_LAB_API.md). Errors are re-raised unchanged; counting never raises."""
    import psycopg
    original = module.snapshot

    @contextmanager
    def snapshot(params=None):
        try:
            with original(params) as value:
                yield value
        except psycopg.Error:
            try:
                metrics.database_error()
            except Exception:  # pragma: no cover - monitoring must not affect the caller
                pass
            raise
    module.snapshot = snapshot


# ------------------------------------------------------------------ request observation (outermost ASGI layer)

def route_label(scope, known):
    """The matched route template, never the concrete path (path parameters can be identifiers)."""
    path = getattr(scope.get("route"), "path", None)
    if isinstance(path, str):
        return path
    return scope["path"] if scope.get("path") in known else "unmatched"


class Observe:
    """Passive: never alters a message, header or response. It must be the outermost middleware, because the Copilot
    dispatcher answers its route before the inner request context runs. Status and latency are taken at response
    start (time to first byte); bodies are not inspected."""

    def __init__(self, app, known=()):
        self.app, self.known = app, frozenset(known)

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        start, seen, failed = time.monotonic(), {}, False

        async def watch(message):
            if message["type"] == "http.response.start" and not seen:
                try:
                    seen["elapsed"] = time.monotonic() - start
                    seen["status"] = message["status"]
                    value = next((v for k, v in message.get("headers", ()) if k.lower() == b"x-request-id"), b"").decode("latin-1")
                    seen["request_id"] = value if REQUEST_ID.fullmatch(value) else None
                except Exception:
                    pass  # telemetry must never stop the response from being sent
            await send(message)

        try:
            await self.app(scope, receive, watch)
        except Exception:
            failed = True
            raise
        finally:
            self.record(scope, seen, failed, time.monotonic() - start)

    def record(self, scope, seen, failed, total):
        try:
            route = route_label(scope, self.known)
            method = scope["method"] if scope.get("method") in METHODS else "OTHER"
            status = seen.get("status") or (500 if failed else None)
            seconds = seen.get("elapsed", total)
            metrics.request(route, method, status, seconds)
            quiet = route in OPS_PATHS and status in (200, 503)  # routine probes; refusals and errors stay at INFO
            ACCESS.log(logging.DEBUG if quiet else logging.INFO, "request", extra={
                "request_id": seen.get("request_id"), "method": method, "route": route, "status": status,
                "duration_ms": round(seconds * 1000, 1), "outcome": "aborted" if status is None else "failed" if failed else "response"})
        except Exception as exc:
            try:
                metrics.recording_error()
                logger.warning("telemetry recording failure=%s", type(exc).__name__)
            except Exception:  # pragma: no cover
                pass


# ------------------------------------------------------------------ cached observations

class Cached:
    """Single-flight TTL cache. `fn` returns a plain value; an unexpected exception is logged by class name and cached
    as None, which every consumer treats as 'unavailable'. The TTL is measured from the END of an observation and
    `observed_at` is that completion time. `invalidate()` asks for an early refresh but never sooner than `floor`
    seconds after the last one, so a persistent disagreement cannot turn into a stream of database observations."""

    def __init__(self, fn, ttl, floor=2.0):
        self.fn, self.ttl, self.floor = fn, ttl, floor
        self._lock, self._at, self._stale, self.value, self.observed_at = threading.Lock(), None, False, None, None

    def get(self):
        with self._lock:
            age = None if self._at is None else time.monotonic() - self._at
            if age is None or age >= self.ttl or (self._stale and age >= self.floor):
                try:
                    self.value = self.fn()
                except Exception as exc:
                    logger.error("observation failure=%s", type(exc).__name__)
                    self.value = None
                self._at, self._stale, self.observed_at = time.monotonic(), False, datetime.now(UTC)
            return self.value, self.observed_at

    def invalidate(self):
        self._stale = True

    def clear(self):
        self._at = None


def probe_database():
    """One restricted snapshot as the API role: connectivity plus the published dataset identity."""
    from backend import main, queries  # lazy: backend.main imports the contract at import time

    try:
        with main.snapshot() as (_, meta):
            return {"database": "ok", "publication": "observed", "meta": dict(meta)}
    except queries.IncompleteSnapshot:
        return {"database": "ok", "publication": "missing", "meta": None}
    except Exception as exc:  # includes unreachable database and missing credentials configuration
        logger.error("readiness probe failure=%s", type(exc).__name__)
        return {"database": "failed", "publication": "unknown", "meta": None}


def pipeline_run(evidence):
    """Duration of the dbt invocation recorded in THIS publication's retained evidence. Not a live pipeline, and no
    other execution is known."""
    if evidence is None or evidence.invocation_started_at is None:
        return None
    seconds = (evidence.generated_at - evidence.invocation_started_at).total_seconds()
    if seconds < 0:
        return None
    models = {}
    for model in evidence.models:
        models[model.status] = models.get(model.status, 0) + 1
    return {"started_at": evidence.invocation_started_at, "recorded_at": evidence.generated_at,
            "duration_seconds": seconds, "models": dict(sorted(models.items())), "completeness": evidence.completeness}


def probe_lab():
    """Read and validate the Forecasting Lab artifact with the existing validator. Only its identity is kept; whether it
    belongs to the observed publication is decided at report time with lab_artifact.require_snapshot."""
    from backend import lab_artifact

    try:
        comparison = lab_artifact.read_current()["comparison"]
    except Exception as exc:  # the Lab routes report their own 503; only the state is surfaced here
        return {"state": "missing" if isinstance(exc.__cause__, FileNotFoundError) else "invalid", "comparison": None}
    identity, diagnostics = comparison["identity"], comparison["diagnostics"]
    return {"state": "valid", "comparison": {
        "identity": {k: identity[k] for k in ("dataset_version", "source")},
        "diagnostics": {k: diagnostics[k] for k in ("coverage_start", "coverage_end")}}}


def probe_evidence(app):
    """Quality and pipeline evidence (one extra restricted snapshot; reuses the DP-06B resolver, so every availability
    rule and rejection stays in one place). The identity of the publication the resolver actually observed is kept: this
    value is cached for longer than the light probe, so it must never be reported without being matched to it."""
    from backend import quality as q, quality_http

    out = {"identity": None, "availability": "inventory_unavailable", "summary": None, "pipeline": None, "lab": probe_lab()}
    inventory = getattr(app.state, "quality_inventory", None)
    if inventory is not None:
        try:
            _, _, evidence, publication, rows = quality_http.resolve(
                inventory, getattr(app.state, "catalog", None), quality_http.observe_quality)
            dataset = publication["dataset"]
            out.update(identity=dataset and (dataset["dataset_version"], dataset["published_at"]),
                       availability=publication["evidence"]["availability"], summary=q.summarize(rows),
                       pipeline=pipeline_run(evidence))
        except Exception as exc:
            logger.error("evidence probe failure=%s", type(exc).__name__)
            out["availability"] = "unavailable"
    return out


def evidence_view(app, probe):
    """What may be reported now. `probe` is the ONE identity observation the whole response is built from (a second
    light.get() could straddle a TTL expiry and pair a publication with evidence matched to another). Quality and pipeline evidence belong to ONE publication; they are shown only when the
    publication they were resolved for is the one the light probe observes. Otherwise an explicit state is returned and
    every count and duration is withheld (never stale, never foreign). A mismatch invalidates both cached observations,
    because either may be the stale one; each is refreshed at most once per its floor (2 s), so a persistent
    disagreement costs at most one light and one evidence observation per floor interval."""
    from backend import lab_artifact

    ops = app.state.ops
    heavy, heavy_at = ops.heavy.get()
    meta = probe and probe["meta"]
    view = {"availability": "unavailable", "summary": None, "pipeline": None, "dataset_version": None, "observed_at": heavy_at,
            "forecasting_lab": "unobservable"}
    if heavy is None:
        return view
    lab = heavy["lab"]
    if lab["state"] != "valid":
        view["forecasting_lab"] = lab["state"]
    elif meta is not None:
        try:
            lab_artifact.require_snapshot(lab["comparison"], meta)
            view["forecasting_lab"] = "available"
        except Exception:
            view["forecasting_lab"] = "stale"
    view["availability"] = heavy["availability"]
    if heavy["availability"] == "inventory_unavailable" or heavy["identity"] is None:
        return view
    if meta is None:
        view["availability"] = "publication_unobserved"
    elif heavy["identity"] != (meta["dataset_version"], meta["published_at"]):
        view["availability"] = "publication_changed"
        ops.light.invalidate()  # either side may be the stale one; each refreshes at most once per its floor
        ops.heavy.invalidate()
    else:
        view.update(summary=heavy["summary"], pipeline=heavy["pipeline"], dataset_version=meta["dataset_version"])
    return view


def orchestration_view(app, probe):
    """The DP-06D `orchestration` section (durable ledger history, a recent window), built from the SAME light observation as
    the rest of the response. It never touches readiness. A publication identity that disagrees with the ledger snapshot
    withholds the attribution and refreshes both caches, each at most once per its floor."""
    ops = app.state.ops
    observation, at = ops.orchestration.get()
    view, mismatch = pipeline_monitor.section(observation, at, probe)
    if mismatch:
        ops.light.invalidate()
        ops.orchestration.invalidate()
    return view


class Ops:
    """Per-application cached observations. TTLs bound database load regardless of probe or scrape rate."""

    def __init__(self, app, probe_ttl=5.0, evidence_ttl=30.0):
        self.app = app
        self.light = Cached(lambda: probe_database(), probe_ttl)  # resolved at call time (replaceable in tests)
        self.heavy = Cached(lambda: probe_evidence(app), evidence_ttl)
        self.orchestration = Cached(lambda: pipeline_monitor.observe(), probe_ttl)  # DP-06D ledger window, own single-flight cache


# ------------------------------------------------------------------ operational endpoints

def refuse(request):
    """Operational endpoints answer only loopback-style Host names (plus an explicit OPS_ALLOWED_HOSTS list), and
    never browser cross-origin or proxied requests. This limits unintended exposure; it is not authentication."""
    headers = request.headers
    host = (headers.get("host") or "").lower()
    name = host.split("]")[0] + "]" if host.startswith("[") else host.split(":")[0]
    extra = [h.strip().lower() for h in os.environ.get("OPS_ALLOWED_HOSTS", "").split(",") if h.strip()]
    proxied = any(h in ("origin", "forwarded") or h.startswith("x-forwarded-") for h in headers.keys())
    if name not in (*LOCAL_HOSTS, *extra) or proxied:
        return reply(request, 404, "NOT_FOUND", "No such route.")
    if request.query_params:
        return reply(request, 422, "VALIDATION_ERROR", "This route takes no query parameters.")


def reply(request, status, code, message):
    return JSONResponse({"error": {"code": code, "message": message, "request_id": request.state.request_id}}, status_code=status)


def readiness(app, probe):
    """Ready: the analytical service can answer. Degraded: it can, but an independently failing optional surface cannot
    (HTTP 200). Not ready: no database or no publication (HTTP 503). Business-date age is never a criterion."""
    probe = probe or {"database": "failed", "publication": "unknown"}
    optional = {"catalog": "loaded" if getattr(app.state, "catalog", None) is not None else "unavailable",
                "quality_inventory": "loaded" if getattr(app.state, "quality_inventory", None) is not None else "unavailable"}
    if probe["database"] != "ok" or probe["publication"] != "observed":
        status = "not_ready"
    else:
        status = "degraded" if "unavailable" in optional.values() else "ready"
    return status, {"status": status, "checks": {"database": probe["database"], "publication": probe["publication"]},
                    "optional": optional}


def escaped(value):
    return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def render(app):
    """Prometheus text exposition 0.0.4. Labels come only from fixed enumerations and route templates."""
    requests, latency, database_errors, recording = metrics.snapshot()
    probe, _ = app.state.ops.light.get()
    view = evidence_view(app, probe)
    status, _ = readiness(app, probe)
    lines = []

    def family(name, kind, help_, samples):
        lines.extend((f"# HELP {name} {help_}", f"# TYPE {name} {kind}"))
        for labels, value in samples:
            pairs = ",".join(f'{k}="{escaped(v)}"' for k, v in labels)
            lines.append(f"{name}{{{pairs}}} {value!r}" if pairs else f"{name} {value!r}")

    family("datapilot_process_start_time_seconds", "gauge", "Process-local. Unix start time; counters reset when it changes.",
           [((), metrics.started)])
    family("datapilot_http_requests_total", "counter",
           "Process-local. Requests by route template, method and status class (aborted = no response started).",
           [((("route", r), ("method", m), ("status_class", c)), n) for (r, m, c), n in sorted(requests.items())])
    lines.extend(("# HELP datapilot_http_request_duration_seconds Process-local. Time to response start by route template.",
                  "# TYPE datapilot_http_request_duration_seconds histogram"))
    for route, cell in sorted(latency.items()):
        running = 0
        for bound, count in zip((*BUCKETS, "+Inf"), cell[:-1]):
            running += count
            lines.append(f'datapilot_http_request_duration_seconds_bucket{{route="{escaped(route)}",le="{bound}"}} {running}')
        lines.append(f'datapilot_http_request_duration_seconds_sum{{route="{escaped(route)}"}} {cell[-1]!r}')
        lines.append(f'datapilot_http_request_duration_seconds_count{{route="{escaped(route)}"}} {running}')
    family("datapilot_database_errors_total", "counter",
           "Process-local. psycopg errors (connect or query) raised during any read of the published snapshot. Missing "
           "credentials and an absent publication are not counted; see datapilot_ready and datapilot_publication_observed.",
           [((), database_errors)])
    family("datapilot_observability_errors_total", "counter", "Process-local. Telemetry recordings that failed and were skipped.",
           [((), recording)])
    family("datapilot_ready", "gauge", "Observed (cached). 1 when /readyz answers 200 (ready or degraded), else 0.",
           [((), int(status != "not_ready"))])
    family("datapilot_database_up", "gauge", "Observed (cached). 1 when the restricted API role could read the dataset identity.",
           [((), int(bool(probe) and probe["database"] == "ok"))])
    meta = probe and probe["meta"]
    family("datapilot_publication_observed", "gauge", "Observed (cached). 1 when a published dataset identity was read.",
           [((), int(bool(meta)))])
    family("datapilot_publication_published_timestamp_seconds", "gauge",
           "Durable record. Unix time the observed publication was written; absent when not observed. Business coverage dates "
           "are deliberately not a metric.", [((), meta["published_at"].timestamp())] if meta else [])
    state = view["availability"]
    family("datapilot_quality_evidence_state", "gauge",
           "Observed (cached). One-hot availability of quality evidence for the observed publication; the evidence is "
           "reported only when it was resolved for that same publication.",
           [((("state", s),), int(s == state)) for s in EVIDENCE_STATES])
    summary = view["summary"]
    family("datapilot_quality_checks", "gauge",
           "Observed (cached). Declared quality checks by status; unavailable is never folded into passed.",
           [((("status", s),), n) for s, n in summary["by_status"].items()] if summary else [])
    run = view["pipeline"]
    family("datapilot_pipeline_last_run_duration_seconds", "gauge",
           "Historical. Duration of the dbt invocation in the observed publication's retained evidence; absent when none is retained.",
           [((), run["duration_seconds"])] if run else [])
    for spec in pipeline_monitor.families(orchestration_view(app, probe)):  # DP-06D; a distinct prefix from the dbt evidence above
        family(*spec)
    return "\n".join(lines) + "\n"


def status_body(app):
    probe, probed_at = app.state.ops.light.get()
    view = evidence_view(app, probe)
    evidence_at = view["observed_at"]
    requests = metrics.snapshot()[0]
    by_class = {}
    for (route, _, status_class), count in requests.items():
        if route in OPS_PATHS:  # probes and scrapes (a failing /readyz is a 503 by design) are not user traffic
            continue
        by_class[status_class] = by_class.get(status_class, 0) + count
    total, errors = sum(by_class.values()), by_class.get("5xx", 0)
    ready, body = readiness(app, probe)
    meta = probe and probe["meta"]
    now = datetime.now(UTC)
    availability, summary, run = view["availability"], view["summary"], view["pipeline"]
    return {
        "generated_at": now,
        "evidence_legend": {"observed": "Measured by this process through the restricted API role (cached for a few seconds).",
                            "historical": "Recorded when the current publication was built; says nothing about now.",
                            "unavailable": "Could not be established; never read as healthy or as failed.",
                            "process_local": "Counted by this process since its start; resets on restart; not a history."},
        "readiness": {**body, "evidence": "observed", "observed_at": probed_at},
        "process": {"evidence": "process_local", "started_at": datetime.fromtimestamp(metrics.started, UTC),
                    "uptime_seconds": round(time.time() - metrics.started, 1)},
        "http": {"evidence": "process_local", "requests_total": total, "by_status_class": dict(sorted(by_class.items())),
                 "server_error_rate": errors / total if total else None},
        "publication": ({"evidence": "observed", "observed_at": probed_at, "dataset_version": meta["dataset_version"],
                         "source": meta["source"], "published_at": meta["published_at"],
                         "published_age_seconds": max(0, int((now - meta["published_at"]).total_seconds())),
                         "coverage": {"start_date": meta["coverage_start"], "end_date": meta["coverage_end"]},
                         "note": "Age is informational. Business coverage dates describe the historical dataset and are never a staleness signal."}
                        if meta else {"evidence": "unavailable", "observed_at": probed_at,
                                      "reason": probe["publication"] if probe else "unobserved"}),
        "quality": {"evidence": "historical" if availability == "retained" else "unavailable", "observed_at": evidence_at,
                    "availability": availability, "dataset_version": view["dataset_version"], "declared": summary and summary["declared"],
                    "by_status": summary and summary["by_status"], "coverage": summary and summary["coverage"],
                    "note": "Counts merge the retained execution record with current structural observations; see /api/v1/quality."},
        "pipeline": {"evidence": "historical" if run else "unavailable", "observed_at": evidence_at,
                     "dataset_version": view["dataset_version"], "last_run": run,
                     "reason": None if run else availability,
                     "history": "unavailable: this section reads only the dbt evidence retained for the current publication; "
                                "durable orchestration history, when installed, is reported under `orchestration`."},
        "orchestration": orchestration_view(app, probe),
        "components": {**body["optional"], "forecasting_lab": view["forecasting_lab"],
                       "copilot": "configured" if getattr(app.state, "copilot_executor", None) is not None else "not_activated"},
    }


def build_router(app):
    router = APIRouter()

    @router.get("/livez", include_in_schema=False)
    async def live(request: Request):  # async and I/O-free: answering proves the process and its event loop are running
        return refuse(request) or {"status": "alive"}

    @router.get("/readyz", include_in_schema=False)
    def ready(request: Request):
        if (refused := refuse(request)) is not None:
            return refused
        probe, observed_at = app.state.ops.light.get()
        status, body = readiness(app, probe)
        return JSONResponse({**body, "observed_at": observed_at.isoformat()}, status_code=503 if status == "not_ready" else 200)

    @router.get("/metrics", include_in_schema=False)
    def scrape(request: Request):
        return refuse(request) or Response(render(app), media_type="text/plain; version=0.0.4; charset=utf-8")

    @router.get("/ops/status", include_in_schema=False)
    def operations(request: Request):
        return refuse(request) or status_body(app)

    return router


def attach(app, known=()):
    """Call last, after every other attach: the observer must be the outermost middleware. `known` lists exact paths
    handled outside the router (the Copilot turn route) so they get their own route label."""
    app.state.ops = Ops(app)
    app.include_router(build_router(app))
    app.add_middleware(Observe, known=known)
