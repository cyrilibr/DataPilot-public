"""DP-06A catalog runtime: typed model, integrity validation, canonical snapshot loading, graph queries and
publication evidence. No repository source, dbt tree, documentation or database is read here; the catalog is built
by `backend.catalog_build` and loaded from a canonical snapshot.

Static evidence tiers (strongest last): documented < declared < source_inspected. `observed` and `verified` exist
only in `publication_evidence`, from an injected observation. Trust model: the snapshot checksum (`catalog_version`)
detects corruption and casual edits; it is not authenticity against a privileged writer, who can recompute it.
"""

import hashlib
import json
import re
from collections import deque
from datetime import date, datetime
from types import MappingProxyType
from typing import Literal

from pydantic import BaseModel, ConfigDict, ValidationError

SCHEMA_VERSION = "dp06a-2"
Tier = Literal["documented", "declared", "source_inspected", "observed", "verified"]
Layer = Literal["source", "bronze", "silver", "gold", "reporting", "metric"]
ObjectType = Literal["source_file", "table", "model", "view", "metric"]
EdgeKind = Literal["ingest", "transform", "release", "serve", "metric_input"]
KeyKind = Literal["primary_key_constraint", "tested_unique", "logical"]
RANK = {"source": 0, "bronze": 1, "silver": 2, "gold": 3, "reporting": 4, "metric": 5}
STATIC_TIERS = ("documented", "declared", "source_inspected")
LAYER_TYPES = {"source": {"source_file"}, "bronze": {"table"}, "silver": {"model"}, "gold": {"model", "table"},
               "reporting": {"view"}, "metric": {"metric"}}
# kind -> (allowed source layers, allowed target layers)
EDGE_RULES = {"ingest": ({"source"}, {"bronze"}), "transform": ({"bronze", "silver", "gold"}, {"silver", "gold"}),
              "release": ({"bronze", "gold"}, {"gold"}), "serve": ({"gold"}, {"reporting"}),
              "metric_input": ({"reporting"}, {"metric"})}
OBJECT_ID = re.compile(r"^(source|bronze|silver|gold|reporting|metric)\.[a-z0-9_]+(\.[a-z0-9]+)?$")
ID_MAX = 100
MAX_NODES = 200
MAX_LINEAGE_EDGES = 1000
MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024
MAX_OBJECTS = 1000
MAX_EDGES = 5000
MAX_STRING = 4000
# Only these approved Gold views are readable by the API role; nothing else can be observed.
# The only objects observed at runtime and the only relations the adapter may query. Immutable and trusted:
# snapshot content is validated against it and never used to choose a relation.
OBSERVABLE = MappingProxyType({"reporting.v_dataset": "gold.v_dataset", "reporting.v_daily_kpis": "gold.v_daily_kpis",
                               "reporting.v_daily_category_sales": "gold.v_daily_category_sales"})


class CatalogError(Exception):
    pass


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class Evidence(Strict):
    tier: Tier
    kind: str
    source: str  # repository-relative path


class Grain(Strict):
    text: str
    tier: Tier
    source: str


class Key(Strict):
    columns: tuple[str, ...]
    kind: KeyKind  # a declared constraint (DDL text), a dbt uniqueness test, or a documented logical key
    tier: Tier
    source: str


class Column(Strict):
    name: str
    data_type: str | None
    tests: tuple[str, ...] = ()
    in_approved_projection: bool | None = None


class Relationship(Strict):
    column: str
    references: str
    references_column: str
    tier: Tier
    source: str


class Definition(Strict):
    path: str
    sha256: str


class MetricInput(Strict):
    column: str
    view: str
    role: Literal["numerator", "denominator"]
    shape: Literal["kpi", "category"]  # which API shape this input serves


class MetricProvenance(Strict):
    metric: str
    label: str | None
    unit: str
    definition: str
    documented_formula: str | None
    multiplier: int
    divisor: int
    inputs: tuple[MetricInput, ...]
    grain: str
    null_handling: str
    rounding: str
    api_operations: tuple[str, ...]
    implemented_in: str
    notes: tuple[str, ...]


class CatalogObject(Strict):
    id: str
    name: str
    layer: Layer
    type: ObjectType
    description: str | None
    grain: Grain | None
    keys: tuple[Key, ...] | None
    columns: tuple[Column, ...] | None
    column_coverage: Literal["complete", "tested_columns_only", "unavailable"]
    relationships: tuple[Relationship, ...]
    definition: Definition | None
    serving_relation: str | None
    published: bool | None
    observable: bool
    metric: MetricProvenance | None
    evidence: tuple[Evidence, ...]
    unavailable: tuple[str, ...]


class Edge(Strict):
    id: str
    source: str
    target: str
    kind: EdgeKind
    tier: Tier
    dependency: Literal["static", "conditional"] = "static"  # conditional: inside a Jinja branch or loop (possible)
    evidence: tuple[Evidence, ...]
    detail: str | None = None


class Unresolved(Strict):
    object_id: str
    expression: str
    reason: str
    source: str


class Unavailable(Strict):
    facet: str
    reason: str


class Catalog(Strict):
    schema_version: str
    catalog_version: str
    source_revision: str
    dataset: dict[str, str]
    objects: tuple[CatalogObject, ...]
    edges: tuple[Edge, ...]
    unresolved: tuple[Unresolved, ...]
    unavailable: tuple[Unavailable, ...]


# ------------------------------------------------------------ canonical form

def canonical(model):
    return json.dumps(model.model_dump(mode="json"), sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def catalog_hash(catalog):
    """Content identity: SHA-256 over the canonical form with the version field blanked."""
    return hashlib.sha256(canonical(catalog.model_copy(update={"catalog_version": ""}))).hexdigest()


def tier_of(evidence):
    return max((e.tier for e in evidence), key=STATIC_TIERS.index)


# ------------------------------------------------------------------ integrity

def fail(message):
    raise CatalogError(message)


def static(items, where):
    if any(i.tier not in STATIC_TIERS for i in items):
        fail(f"Non-static evidence tier in {where}")


def validate(catalog):
    """Raise CatalogError unless identity, layering, references, direction, evidence tiers, ordering, acyclicity,
    version integrity and canonical serialization all hold."""
    if catalog.schema_version != SCHEMA_VERSION:
        fail("Unsupported catalog schema version")
    if len(catalog.objects) > MAX_OBJECTS or len(catalog.edges) > MAX_EDGES:
        fail("Catalog exceeds size bounds")
    by = {}
    for o in catalog.objects:
        if o.id in by:
            fail(f"Duplicate object identifier {o.id}")
        by[o.id] = o
    ids = [o.id for o in catalog.objects]
    if ids != sorted(ids):
        fail("Objects are not ordered")
    for o in catalog.objects:
        prefix, _, name = o.id.partition(".")
        if not OBJECT_ID.fullmatch(o.id) or len(o.id) > ID_MAX:
            fail(f"Malformed object identifier {o.id}")
        if prefix != o.layer or name != o.name or o.type not in LAYER_TYPES[o.layer]:
            fail(f"Inconsistent layer, type or name for {o.id}")
        if (o.definition is not None) != (o.type == "model") or (o.metric is not None) != (o.type == "metric"):
            fail(f"Inconsistent facets for {o.id}")
        if o.metric and o.metric.metric != o.name:
            fail(f"Metric name mismatch for {o.id}")
        if o.observable != (o.id in OBSERVABLE) or o.serving_relation != OBSERVABLE.get(o.id):
            fail(f"Observable allowlist violated by {o.id}")
        if not o.evidence:
            fail(f"Object without evidence {o.id}")
        static(o.evidence, o.id)
        static(o.keys or (), o.id)
        static(o.relationships, o.id)
        if o.grain:
            static([o.grain], o.id)
        names = {c.name for c in o.columns or ()}
        if (o.columns is None) != (o.column_coverage == "unavailable"):
            fail(f"Column coverage mismatch for {o.id}")
        if len(names) != len(o.columns or ()):
            fail(f"Duplicate columns in {o.id}")
        for k in o.keys or ():
            if o.column_coverage == "complete" and not set(k.columns) <= names:
                fail(f"Key column unknown in {o.id}")
    if {o.id for o in catalog.objects if o.observable} != set(OBSERVABLE) or not set(OBSERVABLE) <= set(by):
        fail("Observable set differs from the allowlist")
    for o in catalog.objects:
        for r in o.relationships:
            target = by.get(r.references)
            if target is None:
                fail(f"Relationship from {o.id} references unknown object {r.references}")
            if target.columns is not None and r.references_column not in {c.name for c in target.columns}:
                fail(f"Relationship from {o.id} references unknown column {r.references_column}")
            if o.columns is not None and r.column not in {c.name for c in o.columns}:
                fail(f"Relationship column {r.column} unknown in {o.id}")
    edge_ids = [e.id for e in catalog.edges]
    if len(set(edge_ids)) != len(edge_ids) or edge_ids != sorted(edge_ids):
        fail("Duplicate or unordered edge")
    indegree, children, parents = dict.fromkeys(ids, 0), {i: [] for i in ids}, {i: set() for i in ids}
    for e in catalog.edges:
        if e.source not in by or e.target not in by:
            fail(f"Dangling edge {e.id}")
        if e.source == e.target:
            fail(f"Self edge {e.id}")
        if e.id != f"{e.source}->{e.target}":
            fail(f"Edge identifier mismatch {e.id}")
        sources, targets = EDGE_RULES[e.kind]
        if by[e.source].layer not in sources or by[e.target].layer not in targets:
            fail(f"Edge {e.id} has a kind or direction not permitted for its layers")
        if RANK[by[e.source].layer] > RANK[by[e.target].layer]:
            fail(f"Edge {e.id} runs against the layer direction")
        if not e.evidence:
            fail(f"Edge {e.id} lacks evidence")
        static(e.evidence, e.id)
        if e.tier != tier_of(e.evidence):
            fail(f"Edge {e.id} tier differs from its evidence")
        if e.dependency == "conditional" and e.kind != "transform":
            fail(f"Edge {e.id} cannot be conditional")
        indegree[e.target] += 1
        children[e.source].append(e.target)
        parents[e.target].add((e.source, e.kind))
    for u in catalog.unresolved:
        if u.object_id not in by:
            fail(f"Unresolved reference owned by unknown object {u.object_id}")
    for o in catalog.objects:
        if o.metric:
            views = {i.view for i in o.metric.inputs}
            if any(v not in by or by[v].layer != "reporting" for v in views):
                fail(f"Metric {o.id} input view is unknown")
            for i in o.metric.inputs:
                if i.column not in {c.name for c in by[i.view].columns or ()}:
                    fail(f"Metric {o.id} input column {i.column} is not in {i.view}")
            if {p for p, _ in parents[o.id]} != views or {k for _, k in parents[o.id]} - {"metric_input"}:
                fail(f"Metric {o.id} lineage does not match its inputs")
    queue, seen = deque(i for i, n in indegree.items() if n == 0), 0
    while queue:
        node = queue.popleft()
        seen += 1
        for child in children[node]:
            indegree[child] -= 1
            if indegree[child] == 0:
                queue.append(child)
    if seen != len(ids):
        fail("Lineage cycle detected")
    if catalog.catalog_version != catalog_hash(catalog):
        fail("Catalog version does not match its content")
    again = Catalog.model_validate_json(canonical(catalog))
    if canonical(again) != canonical(catalog):
        fail("Catalog does not serialize deterministically")


# ------------------------------------------------------------------- snapshot

def dump_snapshot(catalog):
    validate(catalog)
    return canonical(catalog) + b"\n"


def no_duplicates(pairs):
    keys = [k for k, _ in pairs]
    if len(set(keys)) != len(keys):
        fail("Duplicate JSON key")
    return dict(pairs)


def refuse(constant):
    fail("Non-finite JSON number")


def long_strings(value):
    if isinstance(value, str):
        return len(value) > MAX_STRING
    if isinstance(value, dict):
        return any(long_strings(k) or long_strings(v) for k, v in value.items())
    if isinstance(value, list):
        return any(long_strings(v) for v in value)
    return False


def load_snapshot(data):
    """Parse, bound, schema-check and validate a canonical snapshot. Only the exact canonical bytes are accepted."""
    data = data.encode() if isinstance(data, str) else bytes(data)
    if len(data) > MAX_SNAPSHOT_BYTES:
        fail("Snapshot exceeds the size bound")
    try:
        raw = json.loads(data.decode("utf-8"), object_pairs_hook=no_duplicates, parse_constant=refuse)
        if long_strings(raw):
            fail("Snapshot contains an oversized string")
        catalog = Catalog.model_validate(raw)
    except (ValueError, ValidationError, RecursionError) as exc:
        if isinstance(exc, CatalogError):
            raise
        raise CatalogError(f"Malformed snapshot: {type(exc).__name__}") from None
    validate(catalog)
    if canonical(catalog) + b"\n" != data:
        fail("Snapshot is not in canonical form")
    return catalog


def load_snapshot_file(path):
    with open(path, "rb") as stream:
        data = stream.read(MAX_SNAPSHOT_BYTES + 1)
    return load_snapshot(data)


# ------------------------------------------------------------------- queries

def get_object(catalog, object_id):
    return next((o for o in catalog.objects if o.id == object_id), None)


def adjacent(catalog, object_id):
    return (sorted(e.source for e in catalog.edges if e.target == object_id),
            sorted(e.target for e in catalog.edges if e.source == object_id))


def lineage(catalog, object_id=None, direction="both", depth=3, limit=MAX_NODES):
    """Bounded breadth-first subgraph. hops < 0 upstream, > 0 downstream; whole graph when no focus."""
    if object_id is not None and get_object(catalog, object_id) is None:
        raise KeyError(object_id)
    limit = min(limit, MAX_NODES)
    hops = {o.id: None for o in catalog.objects} if object_id is None else {object_id: 0}
    if object_id is not None:
        for sign, forward in ((-1, direction in ("upstream", "both")), (1, direction in ("downstream", "both"))):
            if not forward:
                continue
            frontier = {object_id}
            for step in range(1, depth + 1):
                frontier = {(e.source if sign < 0 else e.target) for e in catalog.edges
                            if (e.target if sign < 0 else e.source) in frontier}
                for n in sorted(frontier):
                    hops.setdefault(n, sign * step)
    keep = sorted(hops, key=lambda i: (abs(hops[i] or 0), i))[:limit]
    truncated = len(hops) > len(keep)
    nodes = [(o, hops[o.id]) for o in catalog.objects if o.id in keep]
    eligible = tuple(e for e in catalog.edges if e.source in keep and e.target in keep)
    edges = eligible[:MAX_LINEAGE_EDGES]
    truncated = truncated or len(eligible) > len(edges)
    return nodes, edges, tuple(u for u in catalog.unresolved if u.object_id in keep), truncated


# --------------------------------------------------------- publication evidence

VERSION = re.compile(r"(olist|synthetic)-([0-9a-f]{64})-([0-9a-f]{64})")
SOURCES = ("olist", "synthetic")


class Observation(Strict):
    """Read-only facts supplied by an authorized caller (API role): identity plus view column names."""
    dataset_version: str
    source: str
    published_at: datetime
    coverage_start: date
    coverage_end: date
    view_columns: dict[str, tuple[str, ...]] = {}


def identity(observation):
    """(status, archive sha, published revision). Association is made only for a consistent recognized version."""
    if observation.source not in SOURCES:
        return "malformed", None, None
    match = VERSION.fullmatch(observation.dataset_version)  # fullmatch: "$" would accept a trailing newline
    if not match:
        return "malformed", None, None
    if match.group(1) != observation.source:
        return "source_mismatch", None, None
    return "recognized", match.group(2), match.group(3)


EXECUTION_BASIS = ("No retained, validated execution evidence (dbt run results) is associated with this "
                   "publication. A matching revision, a version string or source inspection does not establish it.")
GATE_BASIS = ("warehouse/gold.py replace_snapshot requires every model built and the required tests passed before "
              "the release row is written. This is source inspection of the checkout; it applies to a publication "
              "only if that code produced it, which is not established here.")


def publication_evidence(catalog, observation=None, reason=None):
    """Associate static catalog metadata with one observed publication, claim by claim.

    Observed is not verified: `verified` appears only for revision correspondence, never for execution."""
    claims = []

    def claim(name, status, basis):
        claims.append({"claim": name, "status": status, "basis": basis})

    base = {"checkout_revision": catalog.source_revision, "views": [], "dataset": None,
            "identity": {"status": "unavailable", "archive_sha256": None, "published_revision": None},
            "definitions": "unknown", "reason": reason or "not_configured"}
    if observation is None:
        for name in ("dataset_identity", "identity_consistency", "definitions_revision_correspondence",
                     "reporting_view_columns"):
            claim(name, "unavailable", "No observation was available." if reason else "No observation source is configured.")
        claim("transformation_execution", "not_established", EXECUTION_BASIS)
        claim("publisher_gate", "source_inspected", GATE_BASIS)
        return {**base, "state": "not_observed", "claims": claims}
    status, archive, published = identity(observation)
    claim("dataset_identity", "observed", "Read from the approved reporting view gold.v_dataset.")
    claim("identity_consistency", "observed" if status == "recognized" else "not_established",
          {"recognized": "The version prefix equals the observed source and has the <source>-<archive>-<revision> form.",
           "malformed": "The version or source is not of the form <source>-<archive sha256>-<revision sha256>.",
           "source_mismatch": "The version prefix names a different source than the observed source."}[status])
    relation = "unknown" if status != "recognized" else "identical" if published == catalog.source_revision else "different"
    claim("definitions_revision_correspondence",
          {"identical": "verified", "different": "not_established", "unknown": "unavailable"}[relation],
          {"identical": "The revision recorded in the dataset version equals the normalized revision of the catalog "
                        "source files. This corresponds hashed definition bytes to the recorded revision only.",
           "different": "The recorded revision differs from the catalog source revision; the catalog definitions "
                        "cannot be associated with this publication.",
           "unknown": "No consistent revision is available to compare."}[relation])
    views = []
    for view_id, observed in sorted(observation.view_columns.items()):
        obj = get_object(catalog, view_id)
        if obj is None or not obj.observable:
            fail(f"Not an observable object: {view_id}")
        views.append({"object_id": view_id, "state": "observed",
                      "columns_match": tuple(observed) == tuple(c.name for c in obj.columns)})
    if views:
        bad = [v["object_id"] for v in views if not v["columns_match"]]
        claim("reporting_view_columns", "observed",
              f"{len(views) - len(bad)} of {len(views)} observed views match the declared columns"
              + (f"; mismatch: {', '.join(bad)}." if bad else "."))
    else:
        claim("reporting_view_columns", "unavailable", "No view columns were observed.")
    claim("transformation_execution", "not_established", EXECUTION_BASIS)
    claim("publisher_gate", "source_inspected", GATE_BASIS)
    return {**base, "state": "observed", "reason": None,
            "dataset": {"dataset_version": observation.dataset_version, "source": observation.source,
                        "published_at": observation.published_at, "coverage_start": observation.coverage_start,
                        "coverage_end": observation.coverage_end},
            "identity": {"status": status, "archive_sha256": archive, "published_revision": published},
            "definitions": relation, "views": views, "claims": claims}
