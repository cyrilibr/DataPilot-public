"""DP-06E Phase 1: secure read-only Operations API over accepted observability caches.

Two browser-readable GET routes:
  /api/v1/operations/health    readiness, publication identity, component state, check counts and orchestration summary
  /api/v1/operations/pipeline  publication identity, retained dbt build evidence and recent-window orchestration runs

Security and boundary rules (docs/DP06E_OPERATIONS_API.md):
- Off by default: enabled only when OPERATIONS_API=enabled was set at startup. Disabled routes (and the catch-all)
  answer 404 with zero cache or database work.
- Defensive Host, Origin and forwarding-header filter runs before any cache access. This limits exposure on a trusted
  local workstation; it is not authentication.
- Reuses app.state.ops (read per request, never at attach time) with exactly one light probe per response. Each
  section carries its own observed_at; separate caches and routes are never presented as one atomic view.
- Every response object is projected field by field into strict extra-forbid models. Process metrics, HTTP counters,
  secrets and restricted ledger columns are never included.
"""

import os
import re
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from backend import observability

PREFIX = "/api/v1/operations"
HEALTH_PATH = PREFIX + "/health"
PIPELINE_PATH = PREFIX + "/pipeline"
PATHS = (HEALTH_PATH, PIPELINE_PATH)
UNSUPPORTED = ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]

ENV_VAR = "OPERATIONS_API"
ENABLED_VALUE = "enabled"
ALLOWED_ORIGINS = frozenset(("http://localhost:5173", "http://127.0.0.1:5173"))
LOCAL_HOST_RE = re.compile(r"(localhost|127\.0\.0\.1|\[::1\])(?::([1-9][0-9]{0,4}))?", re.ASCII)
FORWARDING_HEADERS = frozenset(("forwarded", "x-forwarded", "x-real-ip", "x-host", "x-original-host", "via"))

EVIDENCE_LEGEND = {
    "observed": "Measured by the API service through the restricted read-only role and cached briefly; see each section's observed_at.",
    "historical": "Recorded when the current publication was built; describes that build only, not current service state.",
    "unavailable": "Could not be established; never read as healthy or as failed.",
}
PUBLICATION_NOTE = (
    "Age is informational. Business coverage dates describe the historical dataset and are never a staleness signal."
)
PUBLICATION_UNAVAILABLE_NOTE = "No published dataset identity was observed; never read as healthy or as failed."
CHECKS_NOTE = "Counts merge the retained execution record with current structural observations."
DBT_HISTORY_NOTE = (
    "unavailable: this section reads only the dbt evidence retained for the current publication; "
    "durable orchestration history, when installed, is reported under orchestration."
)
ORCHESTRATION_NOTE = (
    "Durable orchestration history from the pipeline ledger, limited to a recent window. "
    "It is not the dbt evidence reported under dbt_evidence, and it carries no lifetime totals."
)

EvidenceAvailability = Literal[
    "retained", "not_retained", "not_installed", "unobserved", "unavailable", "invalid", "incompatible",
    "inventory_unavailable", "publication_unobserved", "publication_changed",
]
LabState = Literal["available", "stale", "missing", "invalid", "unobservable"]
LedgerState = Literal["observed", "empty", "not_installed", "incompatible", "unavailable"]
LedgerReason = Literal["unreachable", "timeout", "denied", "read_failed"]
Attribution = Literal[
    "attributed", "unattributed", "outside_window", "no_publication", "publication_changed", "unobserved",
]
RunState = Literal["running", "succeeded", "failed", "cancelled", "interrupted"]
AttemptState = Literal["running", "succeeded", "failed", "timed_out", "cancelled", "interrupted"]
Stage = Literal["ingest", "publish"]
Source = Literal["olist", "synthetic"]
Outcome = Literal["published", "already_current"]
AttemptResult = Literal["loaded", "already_loaded", "published", "already_current"]
Supervision = Literal["held", "not_held", "unknown", "not_applicable"]
ActiveSupervision = Literal["held", "not_held", "unknown"]
Completeness = Literal["complete", "partial"]
ErrorClass = Literal[
    "lock_busy", "db_unavailable", "db_auth", "db_error", "fenced", "ingest_rejected", "publish_rejected",
    "dbt_exit_1", "dbt_exit_2", "dbt_exit_other", "retention_missing", "input_error", "input_changed",
    "identity_mismatch", "evidence_missing", "timeout", "killed", "containment_unconfirmed",
    "supervision_lost", "orchestrator_lost", "internal",
]


class Out(BaseModel):
    model_config = ConfigDict(extra="forbid")


class OperationsErrorDetails(Out):
    code: Literal["VALIDATION_ERROR", "NOT_FOUND", "METHOD_NOT_ALLOWED", "INTERNAL_ERROR"]
    message: str = Field(min_length=1)
    request_id: str = Field(min_length=1)


class OperationsErrorBody(Out):
    error: OperationsErrorDetails


class OperationsEvidenceLegend(Out):
    observed: str
    historical: str
    unavailable: str


class OperationsReadinessChecks(Out):
    database: Literal["ok", "failed"]
    publication: Literal["observed", "missing", "unknown"]


class OperationsOptionalComponents(Out):
    catalog: Literal["loaded", "unavailable"]
    quality_inventory: Literal["loaded", "unavailable"] = Field(title="Checks Inventory")


class OperationsReadiness(Out):
    evidence: Literal["observed"]
    observed_at: datetime
    status: Literal["ready", "degraded", "not_ready"]
    checks: OperationsReadinessChecks
    optional: OperationsOptionalComponents


class OperationsCoverageDates(Out):
    start_date: date
    end_date: date


class OperationsPublication(Out):
    evidence: Literal["observed", "unavailable"]
    observed_at: datetime
    dataset_version: str | None
    source: str | None
    published_at: datetime | None
    published_age_seconds: int | None = Field(ge=0)
    coverage: OperationsCoverageDates | None
    reason: Literal["missing", "unknown", "unobserved"] | None
    note: str


class OperationsComponents(Out):
    observed_at: datetime
    catalog: Literal["loaded", "unavailable"]
    quality_inventory: Literal["loaded", "unavailable"] = Field(title="Checks Inventory")
    forecasting_lab: LabState
    copilot: Literal["configured", "not_activated"]


class OperationsCheckStatusCounts(Out):
    passed: int = Field(ge=0)
    failed: int = Field(ge=0)
    errored: int = Field(ge=0)
    skipped: int = Field(ge=0)
    not_executed: int = Field(ge=0)
    unavailable: int = Field(ge=0)


class OperationsCheckCoverage(Out):
    executed: int = Field(ge=0)
    declared: int = Field(ge=0)


class OperationsChecksStatus(Out):
    evidence: Literal["historical", "unavailable"]
    observed_at: datetime
    availability: EvidenceAvailability
    dataset_version: str | None
    declared: int | None = Field(ge=0)
    by_status: OperationsCheckStatusCounts | None
    coverage: OperationsCheckCoverage | None
    note: str


class OperationsDbtModelCounts(Out):
    success: int = Field(ge=0)
    error: int = Field(ge=0)
    skipped: int = Field(ge=0)
    not_executed: int = Field(ge=0)


class OperationsDbtLastRun(Out):
    started_at: datetime
    recorded_at: datetime
    duration_seconds: float = Field(ge=0)
    models: OperationsDbtModelCounts
    completeness: Completeness


class OperationsDbtEvidence(Out):
    evidence: Literal["historical", "unavailable"]
    observed_at: datetime
    availability: EvidenceAvailability
    dataset_version: str | None
    last_run: OperationsDbtLastRun | None
    reason: EvidenceAvailability | None
    history: str


class OperationsWindow(Out):
    max_runs: int = Field(ge=1)
    runs: int = Field(ge=0)
    truncated: bool


class OperationsTotals(Out):
    scope: Literal["recent_window"]
    running: int = Field(ge=0)
    succeeded: int = Field(ge=0)
    failed: int = Field(ge=0)
    cancelled: int = Field(ge=0)
    interrupted: int = Field(ge=0)
    recovered: int = Field(ge=0)


class OperationsCurrentPublication(Out):
    attribution: Attribution
    run_id: int | None = Field(ge=1)
    dataset_version: str | None
    published_at: datetime | None


class OperationsActiveRun(Out):
    run_id: int = Field(ge=1)
    source: Source
    state: Literal["running"]
    started_at: datetime
    elapsed_seconds: float | None = Field(ge=0)
    cancel_requested_at: datetime | None
    supervision: ActiveSupervision
    awaiting_recovery: bool | None


class OperationsRunPublication(Out):
    dataset_version: str
    published_at: datetime
    publish_attempt: Literal[1, 2]
    is_current: bool | None


class OperationsAttempt(Out):
    stage: Stage
    attempt: int = Field(ge=1, le=3)
    state: AttemptState
    result: AttemptResult | None
    error_class: ErrorClass | None
    started_at: datetime
    finished_at: datetime | None
    duration_seconds: float | None = Field(ge=0)


class OperationsRun(Out):
    run_id: int = Field(ge=1)
    source: Source
    state: RunState
    outcome: Outcome | None
    error_class: ErrorClass | None
    recovered: bool
    cancel_requested_at: datetime | None
    started_at: datetime
    finished_at: datetime | None
    duration_seconds: float | None = Field(ge=0)
    elapsed_seconds: float | None = Field(ge=0)
    supervision: Supervision
    awaiting_recovery: bool | None
    publication: OperationsRunPublication | None
    attempts: list[OperationsAttempt]


class OperationsOrchestrationSummary(Out):
    evidence: Literal["observed", "unavailable"]
    state: LedgerState
    reason: LedgerReason | None
    observed_at: datetime
    window: OperationsWindow | None
    totals: OperationsTotals | None
    last_success_in_window_finished_at: datetime | None
    current_publication: OperationsCurrentPublication
    active_run: OperationsActiveRun | None


class OperationsOrchestrationDetail(OperationsOrchestrationSummary):
    runs: list[OperationsRun]
    note: str


class OperationsHealth(Out):
    generated_at: datetime
    evidence_legend: OperationsEvidenceLegend
    readiness: OperationsReadiness
    publication: OperationsPublication
    components: OperationsComponents
    quality: OperationsChecksStatus = Field(title="Checks Status")
    orchestration: OperationsOrchestrationSummary


class OperationsPipeline(Out):
    generated_at: datetime
    evidence_legend: OperationsEvidenceLegend
    publication: OperationsPublication
    dbt_evidence: OperationsDbtEvidence
    orchestration: OperationsOrchestrationDetail


# ------------------------------------------------------------------ defensive exposure guard

def is_enabled() -> bool:
    """Explicit startup opt-in. Only the exact string 'enabled' activates the routes."""
    return os.environ.get(ENV_VAR) == ENABLED_VALUE


def error(request: Request, status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(
        {"error": {"code": code, "message": message, "request_id": request.state.request_id}},
        status_code=status,
    )


def _valid_host(request: Request) -> bool:
    """Exactly one Host header matching loopback LOCAL_HOSTS with an optional valid port. Ignores OPS_ALLOWED_HOSTS."""
    hosts = request.headers.getlist("host")
    if len(hosts) != 1:
        return False
    match = LOCAL_HOST_RE.fullmatch(hosts[0].lower())
    if not match or match.group(1) not in observability.LOCAL_HOSTS:
        return False
    port = match.group(2)
    return port is None or int(port) <= 65535


def _valid_origin(request: Request) -> bool:
    """Exactly one Origin header matching the local browser CORS allowlist."""
    origins = request.headers.getlist("origin")
    return len(origins) == 1 and origins[0] in ALLOWED_ORIGINS


def _has_forwarding_header(request: Request) -> bool:
    for raw_name, _ in request.scope.get("headers", ()):
        name = raw_name.decode("latin-1").lower()
        if name in FORWARDING_HEADERS or name.startswith("x-forwarded-"):
            return True
    return False


def guard_headers(request: Request) -> JSONResponse | None:
    """Defensive local-browser filter checked before any cache access. Not authentication."""
    if not getattr(request.app.state, "operations_enabled", False):
        return error(request, 404, "NOT_FOUND", "No such route.")
    if not _valid_host(request) or not _valid_origin(request) or _has_forwarding_header(request):
        return error(request, 404, "NOT_FOUND", "No such route.")
    return None


def guard_get(request: Request) -> JSONResponse | None:
    refused = guard_headers(request)
    if refused is not None:
        return refused
    if request.query_params or request.scope.get("query_string"):
        return error(request, 422, "VALIDATION_ERROR", "This route takes no query parameters.")
    return None


# ------------------------------------------------------------------ field-by-field response projections

def _project_publication(probe, probed_at: datetime, now: datetime) -> OperationsPublication:
    meta = probe["meta"] if isinstance(probe, dict) else None
    if isinstance(meta, dict):
        return OperationsPublication(
            evidence="observed",
            observed_at=probed_at,
            dataset_version=meta["dataset_version"],
            source=meta["source"],
            published_at=meta["published_at"],
            published_age_seconds=max(0, int((now - meta["published_at"]).total_seconds())),
            coverage=OperationsCoverageDates(
                start_date=meta["coverage_start"],
                end_date=meta["coverage_end"],
            ),
            reason=None,
            note=PUBLICATION_NOTE,
        )
    reason = probe.get("publication") if isinstance(probe, dict) else None
    if reason not in ("missing", "unknown", "unobserved"):
        reason = "unobserved"
    return OperationsPublication(
        evidence="unavailable",
        observed_at=probed_at,
        dataset_version=None,
        source=None,
        published_at=None,
        published_age_seconds=None,
        coverage=None,
        reason=reason,
        note=PUBLICATION_UNAVAILABLE_NOTE,
    )


def _project_checks_status(view: dict) -> OperationsChecksStatus:
    availability = view["availability"]
    summary = view["summary"]
    by_status = None
    coverage = None
    declared = None
    if isinstance(summary, dict):
        declared = summary["declared"]
        raw_status = summary["by_status"]
        by_status = OperationsCheckStatusCounts(
            passed=raw_status["passed"],
            failed=raw_status["failed"],
            errored=raw_status["errored"],
            skipped=raw_status["skipped"],
            not_executed=raw_status["not_executed"],
            unavailable=raw_status["unavailable"],
        )
        raw_cov = summary["coverage"]
        coverage = OperationsCheckCoverage(
            executed=raw_cov["executed"],
            declared=raw_cov["declared"],
        )
    return OperationsChecksStatus(
        evidence="historical" if availability == "retained" else "unavailable",
        observed_at=view["observed_at"],
        availability=availability,
        dataset_version=view["dataset_version"],
        declared=declared,
        by_status=by_status,
        coverage=coverage,
        note=CHECKS_NOTE,
    )


def _project_dbt_evidence(view: dict) -> OperationsDbtEvidence:
    run = view["pipeline"]
    last_run = None
    if isinstance(run, dict):
        raw_models = run["models"] or {}
        last_run = OperationsDbtLastRun(
            started_at=run["started_at"],
            recorded_at=run["recorded_at"],
            duration_seconds=run["duration_seconds"],
            models=OperationsDbtModelCounts(
                success=raw_models.get("success", 0),
                error=raw_models.get("error", 0),
                skipped=raw_models.get("skipped", 0),
                not_executed=raw_models.get("not_executed", 0),
            ),
            completeness=run["completeness"],
        )
    return OperationsDbtEvidence(
        evidence="historical" if last_run is not None else "unavailable",
        observed_at=view["observed_at"],
        availability=view["availability"],
        dataset_version=view["dataset_version"],
        last_run=last_run,
        reason=None if last_run is not None else view["availability"],
        history=DBT_HISTORY_NOTE,
    )


def _project_active_run(runs: list) -> OperationsActiveRun | None:
    if not runs:
        return None
    first = runs[0]
    if first["state"] != "running":
        return None
    return OperationsActiveRun(
        run_id=first["run_id"],
        source=first["source"],
        state="running",
        started_at=first["started_at"],
        elapsed_seconds=first["elapsed_seconds"],
        cancel_requested_at=first["cancel_requested_at"],
        supervision=first["supervision"],
        awaiting_recovery=first["awaiting_recovery"],
    )


def _project_attempt(raw: dict) -> OperationsAttempt:
    return OperationsAttempt(
        stage=raw["stage"],
        attempt=raw["attempt"],
        state=raw["state"],
        result=raw["result"],
        error_class=raw["error_class"],
        started_at=raw["started_at"],
        finished_at=raw["finished_at"],
        duration_seconds=raw["duration_seconds"],
    )


def _project_run(raw: dict) -> OperationsRun:
    raw_pub = raw["publication"]
    publication = None
    if isinstance(raw_pub, dict):
        publication = OperationsRunPublication(
            dataset_version=raw_pub["dataset_version"],
            published_at=raw_pub["published_at"],
            publish_attempt=raw_pub["publish_attempt"],
            is_current=raw_pub["is_current"],
        )
    return OperationsRun(
        run_id=raw["run_id"],
        source=raw["source"],
        state=raw["state"],
        outcome=raw["outcome"],
        error_class=raw["error_class"],
        recovered=raw["recovered"],
        cancel_requested_at=raw["cancel_requested_at"],
        started_at=raw["started_at"],
        finished_at=raw["finished_at"],
        duration_seconds=raw["duration_seconds"],
        elapsed_seconds=raw["elapsed_seconds"],
        supervision=raw["supervision"],
        awaiting_recovery=raw["awaiting_recovery"],
        publication=publication,
        attempts=[_project_attempt(a) for a in raw["attempts"]],
    )


def _project_orchestration_summary(view: dict) -> OperationsOrchestrationSummary:
    raw_window = view["window"]
    window = (
        OperationsWindow(
            max_runs=raw_window["max_runs"],
            runs=raw_window["runs"],
            truncated=raw_window["truncated"],
        )
        if isinstance(raw_window, dict)
        else None
    )
    raw_totals = view["totals"]
    totals = (
        OperationsTotals(
            scope=raw_totals["scope"],
            running=raw_totals["running"],
            succeeded=raw_totals["succeeded"],
            failed=raw_totals["failed"],
            cancelled=raw_totals["cancelled"],
            interrupted=raw_totals["interrupted"],
            recovered=raw_totals["recovered"],
        )
        if isinstance(raw_totals, dict)
        else None
    )
    raw_current = view["current_publication"]
    current_publication = OperationsCurrentPublication(
        attribution=raw_current["attribution"],
        run_id=raw_current["run_id"],
        dataset_version=raw_current["dataset_version"],
        published_at=raw_current["published_at"],
    )
    raw_runs = view["runs"] or []
    return OperationsOrchestrationSummary(
        evidence=view["evidence"],
        state=view["state"],
        reason=view["reason"],
        observed_at=view["observed_at"],
        window=window,
        totals=totals,
        last_success_in_window_finished_at=view["last_success_in_window_finished_at"],
        current_publication=current_publication,
        active_run=_project_active_run(raw_runs),
    )


def _project_orchestration_detail(view: dict) -> OperationsOrchestrationDetail:
    summary = _project_orchestration_summary(view)
    raw_runs = view["runs"] or []
    return OperationsOrchestrationDetail(
        evidence=summary.evidence,
        state=summary.state,
        reason=summary.reason,
        observed_at=summary.observed_at,
        window=summary.window,
        totals=summary.totals,
        last_success_in_window_finished_at=summary.last_success_in_window_finished_at,
        current_publication=summary.current_publication,
        active_run=summary.active_run,
        runs=[_project_run(r) for r in raw_runs],
        note=ORCHESTRATION_NOTE,
    )


def _evidence_legend() -> OperationsEvidenceLegend:
    return OperationsEvidenceLegend(
        observed=EVIDENCE_LEGEND["observed"],
        historical=EVIDENCE_LEGEND["historical"],
        unavailable=EVIDENCE_LEGEND["unavailable"],
    )


def _read_views(app: FastAPI):
    """Read ONE light probe and reuse the shared observability caches for this response."""
    probe, probed_at = app.state.ops.light.get()
    ev = observability.evidence_view(app, probe)
    orch = observability.orchestration_view(app, probe)
    return probe, probed_at, ev, orch, datetime.now(UTC)


def health_body(app: FastAPI) -> OperationsHealth:
    """Build /health only, isolated from detailed run/attempt and dbt_evidence projection."""
    probe, probed_at, ev, orch, now = _read_views(app)
    _, ready_body = observability.readiness(app, probe)
    checks = ready_body["checks"]
    optional = ready_body["optional"]
    readiness = OperationsReadiness(
        evidence="observed",
        observed_at=probed_at,
        status=ready_body["status"],
        checks=OperationsReadinessChecks(
            database=checks["database"],
            publication=checks["publication"],
        ),
        optional=OperationsOptionalComponents(
            catalog=optional["catalog"],
            quality_inventory=optional["quality_inventory"],
        ),
    )
    components = OperationsComponents(
        observed_at=ev["observed_at"],
        catalog=optional["catalog"],
        quality_inventory=optional["quality_inventory"],
        forecasting_lab=ev["forecasting_lab"],
        copilot="configured" if getattr(app.state, "copilot_executor", None) is not None else "not_activated",
    )
    return OperationsHealth(
        generated_at=now,
        evidence_legend=_evidence_legend(),
        readiness=readiness,
        publication=_project_publication(probe, probed_at, now),
        components=components,
        quality=_project_checks_status(ev),
        orchestration=_project_orchestration_summary(orch),
    )


def pipeline_body(app: FastAPI) -> OperationsPipeline:
    """Build /pipeline only from ONE light probe and the shared observability caches."""
    probe, probed_at, ev, orch, now = _read_views(app)
    return OperationsPipeline(
        generated_at=now,
        evidence_legend=_evidence_legend(),
        publication=_project_publication(probe, probed_at, now),
        dbt_evidence=_project_dbt_evidence(ev),
        orchestration=_project_orchestration_detail(orch),
    )


# ------------------------------------------------------------------ router and attachment

def build_router() -> APIRouter:
    router = APIRouter()
    errors = {status: {"model": OperationsErrorBody} for status in (404, 405, 422, 500)}

    @router.get(HEALTH_PATH, operation_id="getOperationsHealth", response_model=OperationsHealth, responses=errors)
    def health(request: Request):
        if (refused := guard_get(request)) is not None:
            return refused
        return health_body(request.app)

    @router.get(PIPELINE_PATH, operation_id="getOperationsPipeline", response_model=OperationsPipeline, responses=errors)
    def pipeline(request: Request):
        if (refused := guard_get(request)) is not None:
            return refused
        return pipeline_body(request.app)

    async def not_allowed(request: Request):
        if (refused := guard_headers(request)) is not None:
            return refused
        response = error(request, 405, "METHOD_NOT_ALLOWED", "Only GET is supported.")
        response.headers["Allow"] = "GET"
        return response

    async def not_found(request: Request):
        return error(request, 404, "NOT_FOUND", "No such route.")

    for path in PATHS:
        router.add_api_route(path, not_allowed, methods=UNSUPPORTED, include_in_schema=False)
    router.add_api_route(PREFIX + "/{rest:path}", not_found, methods=["GET", *UNSUPPORTED], include_in_schema=False)
    return router


def attach(app: FastAPI) -> None:
    """Attach the routes to the production application. Reads OPERATIONS_API once at startup, adds no middleware,
    and reads app.state.ops only per request so observability.Observe stays outermost."""
    app.state.operations_enabled = is_enabled()
    app.include_router(build_router())


# ------------------------------------------------------------------ OpenAPI contract generation

DESCRIPTIONS = {
    "200": "Successful response.",
    "404": "Operations routes are disabled, request headers were refused, or the route does not exist.",
    "405": "Only GET is supported on operations routes.",
    "422": "Operations routes accept no query parameters.",
    "500": "Unexpected server error.",
}
SUMMARIES = {
    "getOperationsHealth": "Readiness, publication identity, component state, check counts and orchestration summary",
    "getOperationsPipeline": "Publication identity, retained dbt build evidence and recent-window orchestration runs",
}
BEGIN = "# BEGIN operations {} (generated: python -m backend.operations_http --write-contract)"
END = "# END operations {}"


def _contract_app() -> FastAPI:
    """Minimal application for OpenAPI generation and synthetic contract examples (no middleware added)."""
    app = FastAPI(docs_url=None, redoc_url=None, redirect_slashes=False, title="DataPilot operations", version="0.1.0-dp06e")

    @app.middleware("http")
    async def request_context(request: Request, call_next):
        request.state.request_id = uuid4().hex
        response = await call_next(request)
        response.headers["X-Request-ID"] = request.state.request_id
        response.headers["Cache-Control"] = "no-store"
        return response

    app.state.operations_enabled = True
    app.include_router(build_router())
    return app


def _synthetic_fixtures():
    """Deterministic synthetic payloads for OpenAPI examples (no database or real data)."""
    t0 = datetime(2026, 5, 1, 12, 0, tzinfo=UTC)
    published_at = datetime(2026, 5, 1, 11, 55, tzinfo=UTC)
    started_at = datetime(2026, 5, 1, 11, 49, tzinfo=UTC)
    version = f"synthetic-{'a' * 64}-{'b' * 64}"
    meta = {
        "dataset_version": version,
        "source": "synthetic",
        "published_at": published_at,
        "currency": "BRL",
        "coverage_start": date(2018, 1, 1),
        "coverage_end": date(2018, 1, 10),
        "default_start": date(2018, 1, 1),
        "default_end": date(2018, 1, 10),
    }
    probe = {"database": "ok", "publication": "observed", "meta": meta}
    ev_view = {
        "availability": "retained",
        "summary": {
            "declared": 59,
            "by_status": {"passed": 59, "failed": 0, "errored": 0, "skipped": 0, "not_executed": 0, "unavailable": 0},
            "coverage": {"executed": 59, "declared": 59},
        },
        "pipeline": {
            "started_at": started_at,
            "recorded_at": published_at,
            "duration_seconds": 360.0,
            "models": {"success": 22},
            "completeness": "complete",
        },
        "dataset_version": version,
        "observed_at": t0,
        "forecasting_lab": "available",
    }
    orch_view = {
        "evidence": "observed",
        "state": "observed",
        "reason": None,
        "observed_at": t0,
        "window": {"max_runs": 50, "runs": 1, "truncated": False},
        "totals": {
            "scope": "recent_window",
            "running": 0,
            "succeeded": 1,
            "failed": 0,
            "cancelled": 0,
            "interrupted": 0,
            "recovered": 0,
        },
        "last_success_in_window_finished_at": published_at,
        "current_publication": {
            "attribution": "attributed",
            "run_id": 1,
            "dataset_version": version,
            "published_at": published_at,
        },
        "runs": [
            {
                "run_id": 1,
                "source": "synthetic",
                "state": "succeeded",
                "outcome": "published",
                "error_class": None,
                "recovered": False,
                "cancel_requested_at": None,
                "started_at": started_at,
                "finished_at": published_at,
                "duration_seconds": 360.0,
                "elapsed_seconds": None,
                "supervision": "not_applicable",
                "awaiting_recovery": False,
                "publication": {
                    "dataset_version": version,
                    "published_at": published_at,
                    "publish_attempt": 1,
                    "is_current": True,
                },
                "attempts": [
                    {
                        "stage": "ingest",
                        "attempt": 1,
                        "state": "succeeded",
                        "result": "loaded",
                        "error_class": None,
                        "started_at": started_at,
                        "finished_at": datetime(2026, 5, 1, 11, 50, tzinfo=UTC),
                        "duration_seconds": 60.0,
                    },
                    {
                        "stage": "publish",
                        "attempt": 1,
                        "state": "succeeded",
                        "result": "published",
                        "error_class": None,
                        "started_at": datetime(2026, 5, 1, 11, 50, tzinfo=UTC),
                        "finished_at": published_at,
                        "duration_seconds": 300.0,
                    },
                ],
            }
        ],
        "note": ORCHESTRATION_NOTE,
    }
    return t0, probe, ev_view, orch_view


def contract_fragment() -> dict:
    """Paths and schemas for contracts/openapi.yaml derived from the implementation with deterministic examples."""
    from fastapi.testclient import TestClient

    app = _contract_app()
    document = app.openapi()

    def rename(node):
        if isinstance(node, dict):
            return {
                k: (
                    f"#/components/schemas/Operations{v.rsplit('/', 1)[1].removeprefix('Operations')}"
                    if k == "$ref" and isinstance(v, str)
                    else rename(v)
                )
                for k, v in node.items()
            }
        return [rename(v) for v in node] if isinstance(node, list) else node

    schemas = {
        f"Operations{k.removeprefix('Operations')}": rename(v)
        for k, v in document["components"]["schemas"].items()
        if k not in ("HTTPValidationError", "ValidationError")
    }
    paths = rename(document["paths"])

    t0, probe, ev_view, orch_view = _synthetic_fixtures()
    app.state.catalog = object()
    app.state.quality_inventory = object()

    class _FixedCache:
        def __init__(self, value, observed_at):
            self._pair = (value, observed_at)

        def get(self):
            return self._pair

    class _FixedOps:
        def __init__(self):
            self.light = _FixedCache(probe, t0)

    app.state.ops = _FixedOps()
    orig_evidence = observability.evidence_view
    orig_orchestration = observability.orchestration_view
    try:
        observability.evidence_view = lambda _app, _probe: ev_view
        observability.orchestration_view = lambda _app, _probe: orch_view
        client = TestClient(app, base_url="http://localhost:8000")
        headers = {"Origin": "http://localhost:5173"}
        examples = {}
        for path in PATHS:
            response = client.get(path, headers=headers)
            assert response.status_code == 200, response.text
            payload = response.json()
            # Pin generated_at and published_age_seconds deterministically for drift checks.
            payload["generated_at"] = "2026-05-01T12:00:00Z"
            payload["publication"]["published_age_seconds"] = 300
            examples[path] = payload
        missing = client.get(HEALTH_PATH).json()
        missing["error"]["request_id"] = "7f1c2d3e4b5a69788796a5b4c3d2e1f0"
    finally:
        observability.evidence_view = orig_evidence
        observability.orchestration_view = orig_orchestration

    for path in PATHS:
        operation = paths[path]["get"]
        operation["summary"] = SUMMARIES[operation["operationId"]]
        operation["responses"]["200"]["content"]["application/json"]["example"] = examples[path]
        for status, spec in operation["responses"].items():
            spec["description"] = DESCRIPTIONS[status]
            spec["headers"] = {
                "X-Request-ID": {"$ref": "#/components/headers/RequestId"},
                "Cache-Control": {"required": True, "schema": {"type": "string", "const": "no-store"}},
            }
            if status == "405":
                spec["headers"]["Allow"] = {"required": True, "schema": {"type": "string", "const": "GET"}}
        operation["responses"]["404"]["content"]["application/json"]["example"] = missing
    return {"paths": paths, "schemas": schemas}


def write_contract(path: Path | str, fragment: dict) -> None:
    from backend import catalog_http

    catalog_http.write_contract(path, fragment, label="operations", markers=(BEGIN, END))


if __name__ == "__main__":
    import sys

    if "--write-contract" in sys.argv:
        write_contract(Path(__file__).parents[1] / "contracts/openapi.yaml", contract_fragment())
