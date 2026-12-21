"""DP-06B-I Data Quality HTTP surface, registered in the production application through a router (like the catalog).

Routes (all GET, bounded, same envelope/headers as the analytical and catalog APIs):
  /api/v1/quality                    summary with explicit denominators and evidence state
  /api/v1/quality/checks             check inventory with results (filters, pagination)
  /api/v1/quality/checks/{check_id}  one check
  /api/v1/quality/evidence           publication execution evidence and reconciliation, or why it is unavailable

Dataset identity, view columns and the retained record are read in ONE restricted REPEATABLE READ snapshot, so they
always describe the same publication instance. Separate HTTP requests are not one snapshot: every response carries
`dataset_version` (and the evidence digest) so clients can detect a publication change between requests.
An unavailable, absent or invalid quality artifact degrades only these routes.
"""

import logging
import os
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path as FilePath
from typing import Annotated, Literal
from uuid import uuid4

import psycopg
from fastapi import APIRouter, FastAPI, Path, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict, Field

from backend import catalog as domain
from backend import quality as q
from backend.catalog_http import error, observation_in

logger = logging.getLogger(__name__)
PREFIX = "/api/v1/quality"
PATHS = (PREFIX, PREFIX + "/checks", PREFIX + "/checks/{check_id}", PREFIX + "/evidence")
UNSUPPORTED = ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]
LEGEND = {
    "passed": "A recorded execution found no violation.",
    "failed": "A recorded execution found violations (or a warn-severity result).",
    "errored": "The check could not run to a verdict.",
    "skipped": "dbt skipped the check, usually because an upstream model failed.",
    "not_executed": "The retained evidence has no result for this declared check.",
    "unavailable": "No trusted evidence is available for this publication. Never read as passing."}
Availability = Literal["retained", "not_retained", "not_installed", "unobserved", "unavailable", "invalid", "incompatible"]
EXPLANATION = {
    "retained": "Validated, eligible execution evidence is retained for this exact dataset version.",
    "not_retained": "This dataset version was published before evidence retention. Historical execution results "
                    "cannot be reconstructed and are not shown.",
    "not_installed": "Quality evidence retention is not installed in this database (infra/quality.sql has not been applied).",
    "unobserved": "The published dataset could not be observed, so no evidence can be matched to it.",
    "unavailable": "The stored evidence could not be read; it is not shown.",
    "invalid": "Stored evidence exists but failed validation or belongs to another publication; it is not shown.",
    "incompatible": "Stored evidence uses a schema version this server does not understand; it is not interpreted."}


@dataclass(frozen=True)
class Snapshot:
    """What one restricted snapshot returned. `row` is the retained envelope or None."""
    observation: domain.Observation
    installed: bool
    row: dict | None = None
    read_failed: bool = False


def observe_quality():
    """Production reader: one REPEATABLE READ READ ONLY transaction as the API role."""
    from backend import main  # lazy: backend.main imports the contract at import time

    with main.snapshot() as (db, meta):
        observation = observation_in(db, meta)
        installed = db.execute("SELECT to_regclass('gold.v_quality_evidence') IS NOT NULL AS ok").fetchone()["ok"]
        if not installed:
            return Snapshot(observation, False)
        try:
            with db.transaction():  # savepoint: a failed read must not poison the observation already made
                rows = db.execute("SELECT dataset_version, schema_version, inventory_digest, evidence_digest, record "
                                  "FROM gold.v_quality_evidence LIMIT 2").fetchall()
        except psycopg.Error as exc:
            logger.error("quality evidence read failure=%s", type(exc).__name__)
            return Snapshot(observation, True, None, True)
        return Snapshot(observation, True, rows[0] if len(rows) == 1 else None, len(rows) > 1)


class Out(BaseModel):
    model_config = ConfigDict(extra="forbid")


class QualityErrorDetails(Out):
    code: Literal["VALIDATION_ERROR", "NOT_FOUND", "METHOD_NOT_ALLOWED", "INTERNAL_ERROR", "DATA_UNAVAILABLE"]
    message: str = Field(min_length=1)
    request_id: str = Field(min_length=1)


class QualityErrorBody(Out):
    error: QualityErrorDetails


class Dataset(Out):
    dataset_version: str
    source: str
    published_at: datetime
    coverage_start: date
    coverage_end: date


class EvidenceState(Out):
    availability: Availability
    explanation: str
    rejection_code: str | None
    completeness: q.Completeness | None
    evidence_digest: str | None
    invocation_id: str | None


class Publication(Out):
    """Request-time observation. Separate requests are not one snapshot: compare dataset.dataset_version."""
    state: Literal["observed", "not_observed"]
    dataset: Dataset | None
    evidence: EvidenceState


class Coverage(Out):
    executed: int
    declared: int


class FailureRows(Out):
    sum_of_reported_rows: int
    reported_for_checks: int
    note: str


class Summary(Out):
    schema_version: str
    inventory_digest: str
    inventory_origin: Literal["publication", "current_build"]
    publication: Publication
    declared: int
    by_status: dict[str, int]
    by_dimension: dict[str, dict[str, int]]
    coverage: Coverage
    failure_rows: FailureRows
    legend: dict[str, str]


class CheckItem(Out):
    id: str
    name: str
    dimension: q.Dimension
    kind: q.Kind
    severity: Literal["error", "warn"]
    gates_publication: bool
    objects: list[str]
    status: q.Status
    failure_rows: int | None
    completed_at: datetime | None


class CheckList(Out):
    inventory_digest: str
    inventory_origin: Literal["publication", "current_build"]
    dataset_version: str | None
    evidence_digest: str | None
    evidence_availability: Availability
    page: int
    page_size: int
    total_items: int
    items: list[CheckItem]


class CheckDetail(Out):
    inventory_digest: str
    inventory_origin: Literal["publication", "current_build"]
    dataset_version: str | None
    evidence_digest: str | None
    evidence_availability: Availability
    definition: q.CheckDefinition
    result: q.CheckResult


class Identity(Out):
    dataset_version: str
    source: str
    archive_sha256: str
    definitions_revision: str
    batch_id: int
    invocation_id: str
    dbt_version: str
    generated_at: datetime
    invocation_started_at: datetime | None
    schema_version: str
    inventory_digest: str


class ReconciliationTotals(Out):
    files: int
    reconciled_files: int
    ledger_rows: int
    bronze_rows: int
    retained_rows: int


class Evidence(Out):
    publication: Publication
    identity: Identity | None
    models: list[q.ModelExecution]
    reconciliation: list[q.ReconciliationRow]
    reconciliation_totals: ReconciliationTotals | None


class ChecksQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    dimension: q.Dimension | None = None
    status: q.Status | None = None
    kind: q.Kind | None = None
    object_id: str | None = Field(default=None, pattern=domain.OBJECT_ID.pattern, max_length=domain.ID_MAX)
    page: int = Field(default=1, ge=1, le=100)
    page_size: int = Field(default=50, ge=1, le=100)


def resolve(inventory, catalog, observe):
    """(active inventory, origin, evidence|None, publication dict, rows). Each failure degrades to an explicit
    availability; unavailable evidence is never converted into a result. A record is shown only if its envelope, schema,
    digests, eligibility and publication identity all agree with the dataset observed in the SAME snapshot."""
    snapshot = None
    if observe is not None:
        try:
            snapshot = observe()
        except Exception as exc:
            logger.error("quality observation failure=%s", type(exc).__name__)
    observation = snapshot.observation if snapshot else None
    active, origin, evidence, code = inventory, "current_build", None, None
    if observation is None:
        availability = "unobserved"
    elif domain.identity(observation)[0] != "recognized":
        availability, code = "invalid", f"identity_{domain.identity(observation)[0]}"
    elif not snapshot.installed:
        availability = "not_installed"
    elif snapshot.read_failed:
        availability, code = "unavailable", "read_failed"
    elif snapshot.row is None:
        availability = "not_retained"
    else:
        availability = "invalid"
        row = snapshot.row
        try:
            record = row["record"]
            if q.peek_schema(record) != q.SCHEMA_VERSION:
                availability, code = "incompatible", "schema_version"
            else:
                stored_inventory, stored = q.load_record(record)
                if not (isinstance(row["dataset_version"], str) and row["dataset_version"] == stored.dataset_version
                        and row["schema_version"] == q.SCHEMA_VERSION and row["inventory_digest"] == stored_inventory.inventory_digest
                        and row["evidence_digest"] == stored.evidence_digest):
                    code = "envelope_mismatch"
                elif stored.dataset_version != observation.dataset_version:
                    code = "stale_or_foreign"  # a record for another publication is never shown
                else:
                    availability, active, origin, evidence = "retained", stored_inventory, "publication", stored
        except q.QualityError as exc:
            code = exc.code
        except (KeyError, TypeError):
            code = "envelope_malformed"
    runtime = q.runtime_results(active, catalog, observation) if observation else []
    rows = q.merged(active, evidence, runtime, reason=availability)
    state = {"availability": availability, "explanation": EXPLANATION[availability], "rejection_code": code,
             "completeness": evidence.completeness if evidence else None,
             "evidence_digest": evidence.evidence_digest if evidence else None,
             "invocation_id": evidence.invocation_id if evidence else None}
    publication = {"state": "observed" if observation else "not_observed",
                   "dataset": None if observation is None else {
                       "dataset_version": observation.dataset_version, "source": observation.source,
                       "published_at": observation.published_at, "coverage_start": observation.coverage_start,
                       "coverage_end": observation.coverage_end},
                   "evidence": state}
    return active, origin, evidence, publication, rows


def build_router(state):
    """`state()` -> (inventory|None, catalog|None, observe|None) at request time."""
    router = APIRouter()
    errors = {k: {"model": QualityErrorBody} for k in (404, 405, 422, 500, 503)}

    def loaded(request):
        inventory, catalog, observe = state()
        if inventory is None:
            return None, error(request, 503, "DATA_UNAVAILABLE", "Quality definitions are temporarily unavailable.")
        return (inventory, catalog, observe), None

    def no_params(request):
        return error(request, 422, "VALIDATION_ERROR", "This route takes no query parameters.") if request.query_params else None

    def header(active, origin, evidence, publication):
        dataset = publication["dataset"]
        return {"inventory_digest": active.inventory_digest, "inventory_origin": origin,
                "dataset_version": dataset and dataset["dataset_version"],
                "evidence_digest": evidence.evidence_digest if evidence else None,
                "evidence_availability": publication["evidence"]["availability"]}

    @router.get(PATHS[0], operation_id="getQuality", response_model=Summary, responses=errors)
    def summary(request: Request):
        context, failure = loaded(request)
        if failure or (rejected := no_params(request)):
            return failure or rejected
        active, origin, _, publication, rows = resolve(*context)
        return {"schema_version": q.SCHEMA_VERSION, "inventory_digest": active.inventory_digest, "inventory_origin": origin,
                "publication": publication, **q.summarize(rows), "legend": LEGEND}

    @router.get(PATHS[1], operation_id="listQualityChecks", response_model=CheckList, responses=errors)
    def checks(request: Request, params: Annotated[ChecksQuery, Query()]):
        context, failure = loaded(request)
        if failure:
            return failure
        active, origin, evidence, publication, rows = resolve(*context)
        rows = [(c, r) for c, r in rows if params.dimension in (None, c.dimension) and params.status in (None, r.status)
                and params.kind in (None, c.kind) and (params.object_id is None or params.object_id in c.objects)]
        start = (params.page - 1) * params.page_size
        return {**header(active, origin, evidence, publication), "page": params.page, "page_size": params.page_size,
                "total_items": len(rows),
                "items": [{"id": c.id, "name": c.name, "dimension": c.dimension, "kind": c.kind, "severity": c.severity,
                           "gates_publication": c.gates_publication, "objects": list(c.objects), "status": r.status,
                           "failure_rows": r.failure_rows, "completed_at": r.completed_at}
                          for c, r in rows[start:start + params.page_size]]}

    @router.get(PATHS[2], operation_id="getQualityCheck", response_model=CheckDetail, responses=errors)
    def detail(request: Request, check_id: Annotated[str, Path(pattern=q.CHECK_ID.pattern, max_length=domain.ID_MAX)]):
        context, failure = loaded(request)
        if failure or (rejected := no_params(request)):
            return failure or rejected
        active, origin, evidence, publication, rows = resolve(*context)
        found = next(((c, r) for c, r in rows if c.id == check_id), None)
        if found is None:
            return error(request, 404, "NOT_FOUND", "No such quality check.")
        return {**header(active, origin, evidence, publication), "definition": found[0], "result": found[1]}

    @router.get(PATHS[3], operation_id="getQualityEvidence", response_model=Evidence, responses=errors)
    def evidence_route(request: Request):
        context, failure = loaded(request)
        if failure or (rejected := no_params(request)):
            return failure or rejected
        _, _, evidence, publication, _ = resolve(*context)
        if evidence is None:
            return {"publication": publication, "identity": None, "models": [], "reconciliation": [],
                    "reconciliation_totals": None}
        rec = evidence.reconciliation
        return {"publication": publication,
                "identity": {"dataset_version": evidence.dataset_version, "source": evidence.source,
                             "archive_sha256": evidence.archive_sha256, "definitions_revision": evidence.definitions_revision,
                             "batch_id": evidence.batch_id, "invocation_id": evidence.invocation_id,
                             "dbt_version": evidence.dbt_version, "generated_at": evidence.generated_at,
                             "invocation_started_at": evidence.invocation_started_at,
                             "schema_version": evidence.schema_version, "inventory_digest": evidence.inventory_digest},
                "models": list(evidence.models), "reconciliation": list(rec),
                "reconciliation_totals": {
                    "files": len(rec), "reconciled_files": sum(r.reconciled for r in rec),
                    "ledger_rows": sum(r.ledger_rows for r in rec), "bronze_rows": sum(r.bronze_rows for r in rec),
                    "retained_rows": sum(r.retained_rows for r in rec)}}

    async def not_allowed(request: Request):
        response = error(request, 405, "METHOD_NOT_ALLOWED", "Only GET is supported.")
        response.headers["Allow"] = "GET"
        return response

    async def not_found(request: Request):
        return error(request, 404, "NOT_FOUND", "No such route or object.")

    for path in PATHS:
        router.add_api_route(path, not_allowed, methods=UNSUPPORTED, include_in_schema=False)
    router.add_api_route(PREFIX + "/{rest:path}", not_found, methods=["GET", *UNSUPPORTED], include_in_schema=False)
    return router


def load(app, path):
    """Load the build-time inventory snapshot, re-validate it and (when the catalog is loaded) every association.
    Any failure leaves the quality routes answering 503; nothing else is affected."""
    app.state.quality_inventory = None
    try:
        with open(path, "rb") as stream:
            data = stream.read(q.MAX_RECORD_BYTES + 1)
        inventory = q.load_inventory(data)
        if getattr(app.state, "catalog", None) is not None:
            q.check_catalog(inventory, app.state.catalog)
        app.state.quality_inventory = inventory
    except (OSError, q.QualityError) as exc:
        logger.error("quality inventory unavailable failure=%s", type(exc).__name__)


def attach(app, path):
    """Integrate into the production application: its request context, CORS, validation and error handling are reused."""
    app.state.quality_inventory = None
    load(app, path)
    app.include_router(build_router(lambda: (app.state.quality_inventory, getattr(app.state, "catalog", None), observe_quality)))


def create_app(inventory, catalog=None, observe=None):
    """Isolated application (tests, contract generation): the same router behind its own minimal request context."""
    app = FastAPI(docs_url=None, redoc_url=None, redirect_slashes=False, title="DataPilot quality", version="0.2.0-dp06b")

    @app.exception_handler(RequestValidationError)
    async def invalid(request, exc):
        return error(request, 422, "VALIDATION_ERROR", "Check path and query parameters.")

    @app.middleware("http")
    async def request_context(request: Request, call_next):
        request.state.request_id = uuid4().hex
        try:
            if len(request.query_params.multi_items()) != len(request.query_params):
                response = await invalid(request, None)
            else:
                response = await call_next(request)
        except Exception as exc:
            logger.error("request_id=%s failure=%s", request.state.request_id, type(exc).__name__)
            response = error(request, 500, "INTERNAL_ERROR", "An unexpected error occurred.")
        response.headers["X-Request-ID"] = request.state.request_id
        response.headers["Cache-Control"] = "no-store"
        return response

    app.add_middleware(CORSMiddleware, allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
                       allow_methods=["GET"], allow_credentials=False, expose_headers=["X-Request-ID"])
    app.include_router(build_router(lambda: (inventory, catalog, observe)))
    return app


DESCRIPTIONS = {"200": "Successful response.", "404": "Unknown quality check or route.",
                "405": "Only GET is supported on quality routes.", "422": "Invalid, duplicate or unrecognized parameter.",
                "500": "Unexpected server error.", "503": "The validated quality inventory is unavailable."}
SUMMARIES = {"getQuality": "Quality summary with explicit denominators and evidence state",
             "listQualityChecks": "List quality checks with their results for the observed publication",
             "getQualityCheck": "Get one quality check", "getQualityEvidence": "Publication execution evidence and reconciliation"}
BEGIN = "# BEGIN quality {} (generated: python tests/dbt_fixture.py --write-contract)"
END = "# END quality {}"


def contract_fragment(inventory, catalog, scenarios):
    """Paths and schemas for contracts/openapi.yaml derived from the implementation, with examples captured from it.
    `scenarios` = {key: (label, observe)}. Schema names get a `Quality` prefix so they cannot collide with the others."""
    from fastapi.testclient import TestClient

    def client(observe):
        return TestClient(create_app(inventory, catalog, observe), raise_server_exceptions=False)

    document = create_app(inventory, catalog).openapi()

    def rename(node):
        if isinstance(node, dict):
            return {k: (f"#/components/schemas/Quality{v.rsplit('/', 1)[1].removeprefix('Quality')}"
                        if k == "$ref" and isinstance(v, str) else rename(v)) for k, v in node.items()}
        return [rename(v) for v in node] if isinstance(node, list) else node

    schemas = {f"Quality{k.removeprefix('Quality')}": rename(v) for k, v in document["components"]["schemas"].items()
               if k not in ("HTTPValidationError", "ValidationError")}
    paths = rename(document["paths"])
    first = next(iter(scenarios.values()))[1]
    single = {PATHS[1]: PATHS[1] + "?dimension=uniqueness&page_size=3", PATHS[2]: PATHS[1] + "/dq.dbt.unique_customers_customer_id"}
    missing = client(first).get(PATHS[1] + "/dq.dbt.nope").json()
    missing["error"]["request_id"] = "7f1c2d3e4b5a69788796a5b4c3d2e1f0"  # request IDs are random per call
    for path in PATHS:
        operation = paths[path]["get"]
        operation["summary"] = SUMMARIES[operation["operationId"]]
        content = operation["responses"]["200"]["content"]["application/json"]
        if path in (PATHS[0], PATHS[3]):
            examples = {}
            for key, (label, observe) in scenarios.items():
                response = client(observe).get(path)
                assert response.status_code == 200, response.text
                examples[key] = {"summary": label, "value": response.json()}
            content["examples"] = examples
        else:
            response = client(first).get(single[path])
            assert response.status_code == 200, response.text
            content["example"] = response.json()
        for status, spec in operation["responses"].items():
            spec["description"] = DESCRIPTIONS[status]
            spec["headers"] = {"X-Request-ID": {"$ref": "#/components/headers/RequestId"},
                               "Cache-Control": {"required": True, "schema": {"type": "string", "const": "no-store"}}}
            if status == "405":
                spec["headers"]["Allow"] = {"required": True, "schema": {"type": "string", "const": "GET"}}
    paths[PATHS[2]]["get"]["responses"]["404"]["content"]["application/json"]["example"] = missing
    return {"paths": paths, "schemas": schemas}


def write_contract(path, fragment):
    from backend import catalog_http

    catalog_http.write_contract(path, fragment, label="quality", markers=(BEGIN, END))


def inventory_path():
    return os.environ.get("QUALITY_INVENTORY") or FilePath(__file__).parents[1] / "quality.inventory.json"
