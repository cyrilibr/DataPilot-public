"""DP-06A catalog and lineage HTTP surface (integrated by DP-06A-I).

`build_router` holds the four GET routes. `attach(app, path)` adds them to the production application, which
supplies request IDs, no-store, CORS and validation handling; `create_app` wraps the same router in an isolated
application for tests. Observation reuses the existing read-only `main.snapshot()` path with the approved API role.
"""

import logging
from datetime import date, datetime
from pathlib import Path as FilePath
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import APIRouter, FastAPI, Path, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from backend import catalog as domain

logger = logging.getLogger(__name__)
TIERS = {"documented": "Stated in repository documentation only.",
         "declared": "Declared by a dbt reference, schema.yml, DDL or approved contract.",
         "source_inspected": "Established by inspecting SQL or code; not proof of execution.",
         "observed": "Seen in the published warehouse by an authorized read-only observation; says nothing about execution.",
         "verified": "Correspondence between hashed definition bytes and the revision recorded in a dataset version. "
                     "Never used for execution."}


class Out(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ErrorDetails(Out):
    code: Literal["VALIDATION_ERROR", "NOT_FOUND", "METHOD_NOT_ALLOWED", "INTERNAL_ERROR", "DATA_UNAVAILABLE"]
    message: str = Field(min_length=1)
    request_id: str = Field(min_length=1)


class ErrorBody(Out):
    error: ErrorDetails


class Counts(Out):
    objects: int
    edges: int
    unresolved: int
    by_layer: dict[str, int]
    by_type: dict[str, int]
    edges_by_kind: dict[str, int]
    edges_by_tier: dict[str, int]


class DatasetIdentity(Out):
    dataset_version: str
    source: str
    published_at: datetime
    coverage_start: date
    coverage_end: date


class ViewObservation(Out):
    object_id: str
    state: Literal["observed"]
    columns_match: bool


class Claim(Out):
    claim: str
    status: Literal["observed", "verified", "not_established", "source_inspected", "unavailable"]
    basis: str


class IdentityEvidence(Out):
    status: Literal["recognized", "malformed", "source_mismatch", "unavailable"]
    archive_sha256: str | None
    published_revision: str | None


class Publication(Out):
    state: Literal["observed", "not_observed"]
    reason: Literal["not_configured", "observation_failed"] | None
    dataset: DatasetIdentity | None
    identity: IdentityEvidence
    checkout_revision: str
    definitions: Literal["identical", "different", "unknown"]
    views: list[ViewObservation]
    claims: list[Claim]


class Summary(Out):
    schema_version: str
    catalog_version: str
    source_revision: str
    dataset: dict[str, str]
    counts: Counts
    evidence_tiers: dict[str, str]
    unavailable: list[domain.Unavailable]
    publication: Publication


class ObjectItem(Out):
    id: str
    name: str
    layer: domain.Layer
    type: domain.ObjectType
    description: str | None


class ObjectList(Out):
    catalog_version: str
    page: int
    page_size: int
    total_items: int
    items: list[ObjectItem]


class ObjectPublication(Out):
    """Observed at request time. Separate requests are not one transactional snapshot: compare dataset_version
    across responses before combining them."""
    state: Literal["observed", "not_observed", "not_observable"]
    columns_match: bool | None
    dataset_version: str | None
    published_at: datetime | None


class ObjectDetail(Out):
    catalog_version: str
    object: domain.CatalogObject
    upstream: list[str]
    downstream: list[str]
    publication: ObjectPublication


class LineageNode(Out):
    id: str
    name: str
    layer: domain.Layer
    type: domain.ObjectType
    hops: int | None


class Lineage(Out):
    catalog_version: str
    focus: str | None
    direction: Literal["upstream", "downstream", "both"]
    depth: int
    truncated: bool
    nodes: list[LineageNode]
    edges: list[domain.Edge]
    unresolved: list[domain.Unresolved]


class ObjectsQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    layer: domain.Layer | None = None
    type: domain.ObjectType | None = None
    page: int = Field(default=1, ge=1, le=1000)
    page_size: int = Field(default=50, ge=1, le=100)


class LineageQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    object_id: str | None = Field(default=None, pattern=domain.OBJECT_ID.pattern, max_length=domain.ID_MAX)
    direction: Literal["upstream", "downstream", "both"] = "both"
    depth: int = Field(default=3, ge=1, le=10)


def observe_snapshot(catalog):
    """Observation from the existing read-only API role: dataset identity and approved view column names.
    Relations come only from the trusted `domain.OBSERVABLE` mapping, never from snapshot content."""
    from backend import main

    def observe():
        with main.snapshot() as (db, meta):
            return observation_in(db, meta)
    return observe


def observation_in(db, meta):
    """The observation made inside an already open restricted snapshot (shared with the quality API so that dataset
    identity, view columns and retained evidence are read in ONE transaction)."""
    from psycopg import sql

    views = {}
    for object_id, relation in domain.OBSERVABLE.items():
        schema, name = relation.split(".")
        cursor = db.execute(sql.SQL("SELECT * FROM {}.{} LIMIT 0").format(sql.Identifier(schema), sql.Identifier(name)))
        views[object_id] = tuple(c.name for c in cursor.description)
    return domain.Observation(
        dataset_version=meta["dataset_version"], source=meta["source"], published_at=meta["published_at"],
        coverage_start=meta["coverage_start"], coverage_end=meta["coverage_end"], view_columns=views)


PREFIX = "/api/v1/catalog"
PATHS = (PREFIX, PREFIX + "/objects", PREFIX + "/objects/{object_id}", PREFIX + "/lineage")
UNSUPPORTED = ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]


def error(request, status, code, message):
    return JSONResponse({"error": {"code": code, "message": message, "request_id": request.state.request_id}},
                        status_code=status)


def build_router(state):
    """The four catalog routes. `state()` returns (catalog or None, observe or None) at request time, so the host
    application decides where the validated artifact comes from. Only /api/v1/catalog paths get catalog-specific
    404 and 405 envelopes; every other path keeps the host application's behaviour."""
    router = APIRouter()
    errors = {404: {"model": ErrorBody}, 405: {"model": ErrorBody}, 422: {"model": ErrorBody},
              500: {"model": ErrorBody}, 503: {"model": ErrorBody}}

    def loaded(request):
        catalog, observe = state()
        if catalog is None:
            return None, None, error(request, 503, "DATA_UNAVAILABLE", "Catalog metadata is temporarily unavailable.")
        return catalog, observe, None

    def evidence(catalog, observe):
        if observe is None:
            return domain.publication_evidence(catalog)
        try:
            return domain.publication_evidence(catalog, observe())
        except Exception as exc:  # the static catalog stays usable when the warehouse is unreachable
            logger.error("observation failure=%s", type(exc).__name__)
            return domain.publication_evidence(catalog, reason="observation_failed")

    def no_params(request):
        return error(request, 422, "VALIDATION_ERROR", "This route takes no query parameters.") if request.query_params else None

    @router.get(PATHS[0], operation_id="getCatalog", response_model=Summary, responses=errors)
    def summary(request: Request):
        catalog, observe, failure = loaded(request)
        if failure or (rejected := no_params(request)):
            return failure or rejected
        count = lambda values: dict(sorted((k, values.count(k)) for k in set(values)))  # noqa: E731
        return {
            "schema_version": catalog.schema_version, "catalog_version": catalog.catalog_version,
            "source_revision": catalog.source_revision, "dataset": catalog.dataset,
            "counts": {"objects": len(catalog.objects), "edges": len(catalog.edges), "unresolved": len(catalog.unresolved),
                       "by_layer": count([o.layer for o in catalog.objects]), "by_type": count([o.type for o in catalog.objects]),
                       "edges_by_kind": count([e.kind for e in catalog.edges]), "edges_by_tier": count([e.tier for e in catalog.edges])},
            "evidence_tiers": TIERS, "unavailable": catalog.unavailable, "publication": evidence(catalog, observe)}

    @router.get(PATHS[1], operation_id="listCatalogObjects", response_model=ObjectList, responses=errors)
    def objects(request: Request, params: Annotated[ObjectsQuery, Query()]):
        catalog, _, failure = loaded(request)
        if failure:
            return failure
        rows = [o for o in catalog.objects if params.layer in (None, o.layer) and params.type in (None, o.type)]
        start = (params.page - 1) * params.page_size
        return {"catalog_version": catalog.catalog_version, "page": params.page, "page_size": params.page_size,
                "total_items": len(rows), "items": rows[start:start + params.page_size]}

    @router.get(PATHS[2], operation_id="getCatalogObject", response_model=ObjectDetail, responses=errors)
    def detail(request: Request, object_id: Annotated[str, Path(pattern=domain.OBJECT_ID.pattern, max_length=domain.ID_MAX)]):
        catalog, observe, failure = loaded(request)
        if failure or (rejected := no_params(request)):
            return failure or rejected
        found = domain.get_object(catalog, object_id)
        if found is None:
            return error(request, 404, "NOT_FOUND", "No such catalog object.")
        upstream, downstream = domain.adjacent(catalog, object_id)
        state_ = {"state": "not_observable", "columns_match": None, "dataset_version": None, "published_at": None}
        if found.observable:
            seen = evidence(catalog, observe)
            view = next((v for v in seen["views"] if v["object_id"] == object_id), None)
            dataset = seen["dataset"] or {}
            state_ = {"state": "observed" if view else "not_observed", "columns_match": view and view["columns_match"],
                      "dataset_version": dataset.get("dataset_version"), "published_at": dataset.get("published_at")}
        return {"catalog_version": catalog.catalog_version, "object": found, "upstream": upstream,
                "downstream": downstream, "publication": state_}

    @router.get(PATHS[3], operation_id="getCatalogLineage", response_model=Lineage, responses=errors)
    def graph(request: Request, params: Annotated[LineageQuery, Query()]):
        catalog, _, failure = loaded(request)
        if failure:
            return failure
        if params.object_id and domain.get_object(catalog, params.object_id) is None:
            return error(request, 404, "NOT_FOUND", "No such catalog object.")
        nodes, edges, unresolved, truncated = domain.lineage(catalog, params.object_id, params.direction, params.depth)
        return {"catalog_version": catalog.catalog_version, "focus": params.object_id, "direction": params.direction,
                "depth": params.depth, "truncated": truncated, "unresolved": unresolved, "edges": edges,
                "nodes": [{"id": o.id, "name": o.name, "layer": o.layer, "type": o.type, "hops": h} for o, h in nodes]}

    async def not_allowed(request: Request):
        response = error(request, 405, "METHOD_NOT_ALLOWED", "Only GET is supported.")
        response.headers["Allow"] = "GET"
        return response

    async def not_found(request: Request):
        return error(request, 404, "NOT_FOUND", "No such route or object.")

    for path in PATHS:  # registered after the GET routes: Starlette picks the first full match per method
        router.add_api_route(path, not_allowed, methods=UNSUPPORTED, include_in_schema=False)
    router.add_api_route(PREFIX + "/{rest:path}", not_found, methods=["GET", *UNSUPPORTED], include_in_schema=False)
    return router


def load(app, path):
    """Load and fully validate the build-time snapshot into `app.state`. Never raises: an absent, unreadable or
    invalid artifact leaves the catalog routes answering 503 DATA_UNAVAILABLE and unvalidated metadata unserved,
    while analytical routes are unaffected. Failure reasons are logged by type only (no path, no content)."""
    try:
        catalog = domain.load_snapshot_file(path)
    except Exception as exc:
        logger.error("catalog snapshot unavailable failure=%s", type(exc).__name__)
        app.state.catalog = app.state.catalog_observe = None
        return None
    app.state.catalog, app.state.catalog_observe = catalog, observe_snapshot(catalog)
    return catalog


def attach(app, path):
    """Integrate the catalog into the production application, reusing its request context, CORS and validation."""
    app.state.catalog = app.state.catalog_observe = None
    load(app, path)
    app.include_router(build_router(lambda: (app.state.catalog, app.state.catalog_observe)))


def create_app(catalog, observe=None):
    """Isolated application (review and tests): the same router behind its own minimal request context."""
    app = FastAPI(docs_url=None, redoc_url=None, redirect_slashes=False, title="DataPilot catalog",
                  version="0.1.0-dp06a")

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
    app.include_router(build_router(lambda: (catalog, observe)))
    return app


DESCRIPTIONS = {"200": "Successful response.", "404": "Unknown catalog object or route.",
                "405": "Only GET is supported on catalog routes.", "422": "Invalid, duplicate or unrecognized parameter.",
                "500": "Unexpected server error.", "503": "The validated catalog artifact is unavailable."}
BEGIN = "# BEGIN catalog {} (generated: python -m backend.catalog_http --write-contract)"
END = "# END catalog {}"
BLOCKS = {"catalog": (BEGIN, END)}


def contract_fragment(catalog, observation):
    """Paths and schemas for contracts/openapi.yaml, derived from the implementation with examples captured from it.
    Schema names get a `Catalog` prefix so they cannot collide with, or alter, the analytical schemas."""
    from fastapi.testclient import TestClient

    app = create_app(catalog, lambda: observation)
    client = TestClient(app)
    document = app.openapi()

    def rename(node):
        if isinstance(node, dict):
            return {k: (f"#/components/schemas/Catalog{v.rsplit('/', 1)[1].removeprefix('Catalog')}"
                        if k == "$ref" and isinstance(v, str) else rename(v)) for k, v in node.items()}
        return [rename(v) for v in node] if isinstance(node, list) else node

    schemas = {f"Catalog{k.removeprefix('Catalog')}": rename(v) for k, v in document["components"]["schemas"].items()
               if k not in ("HTTPValidationError", "ValidationError")}
    paths = rename(document["paths"])
    examples = {PATHS[0]: PATHS[0], PATHS[1]: PATHS[1] + "?layer=reporting", PATHS[2]: PATHS[1] + "/reporting.v_daily_kpis",
                PATHS[3]: PATHS[3] + "?object_id=metric.gmv_brl&direction=upstream&depth=4"}
    missing = client.get(PATHS[1] + "/gold.missing").json()
    missing["error"]["request_id"] = "7f1c2d3e4b5a69788796a5b4c3d2e1f0"  # request IDs are random per call
    for path, url in examples.items():
        operation = paths[path]["get"]
        response = client.get(url)
        assert response.status_code == 200, response.text
        operation["responses"]["200"]["content"]["application/json"]["example"] = response.json()
        for status, spec in operation["responses"].items():
            spec["description"] = DESCRIPTIONS[status]
            spec["headers"] = {"X-Request-ID": {"$ref": "#/components/headers/RequestId"},
                               "Cache-Control": {"required": True, "schema": {"type": "string", "const": "no-store"}}}
            if status == "405":
                spec["headers"]["Allow"] = {"required": True, "schema": {"type": "string", "const": "GET"}}
        operation["summary"] = {"getCatalog": "Catalog summary, counts and publication evidence",
                                "listCatalogObjects": "List catalog objects", "getCatalogObject": "Get one catalog object",
                                "getCatalogLineage": "Get a bounded lineage graph"}[operation["operationId"]]
    paths[PATHS[2]]["get"]["responses"]["404"]["content"]["application/json"]["example"] = missing
    return {"paths": paths, "schemas": schemas}


def write_contract(path, fragment, label="catalog", markers=None):
    """Insert or replace the generated catalog blocks in contracts/openapi.yaml, keeping its line endings.
    `label`/`markers` let another generated feature (quality) own its own blocks in the same file."""
    begin_tpl, end_tpl = markers or BLOCKS[label]
    import yaml

    raw = FilePath(path).read_bytes().decode()
    newline = "\r\n" if "\r\n" in raw else "\n"
    text = raw.replace("\r\n", "\n")

    def block(name, mapping, indent):
        body = yaml.safe_dump(mapping, sort_keys=False, default_flow_style=False, width=140, allow_unicode=True)
        pad = " " * indent
        return "\n".join([pad + begin_tpl.format(name), *(pad + line if line else "" for line in body.splitlines()), pad + end_tpl.format(name)]) + "\n"

    for name, mapping, indent, anchor in (("paths", fragment["paths"], 2, "components:\n"),
                                          ("schemas", fragment["schemas"], 4, None)):
        new = block(name, mapping, indent)
        begin, end = " " * indent + begin_tpl.format(name), " " * indent + end_tpl.format(name) + "\n"
        if begin in text:
            head, rest = text.split(begin, 1)
            text = head + new + rest.split(end, 1)[1]
        elif anchor:
            text = text.replace("\n" + anchor, "\n" + new + anchor, 1)
        else:
            text = text.rstrip("\n") + "\n" + new
    FilePath(path).write_bytes(text.replace("\n", newline).encode())


if __name__ == "__main__":
    # `--write-contract` regenerates the catalog blocks of contracts/openapi.yaml from a synthetic publication
    # whose revision matches the checkout (tests fail when the checked-in blocks drift from the implementation).
    import sys

    from backend import catalog_build

    cat = catalog_build.build_catalog(strict=True)
    synthetic = domain.Observation(
        dataset_version=f"synthetic-{'a' * 64}-{cat.source_revision}", source="synthetic",
        published_at=datetime.fromisoformat("2020-01-10T00:00:00+00:00"), coverage_start=date(2020, 1, 1),
        coverage_end=date(2020, 1, 10),
        view_columns={i: tuple(c.name for c in domain.get_object(cat, i).columns) for i in domain.OBSERVABLE})
    if "--write-contract" in sys.argv:
        write_contract(FilePath(__file__).parents[1] / "contracts/openapi.yaml", contract_fragment(cat, synthetic))
