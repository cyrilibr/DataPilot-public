"""DP-06B quality evidence domain: typed, strict, deterministic and runtime-pure (no repository, dbt or database access).

Vocabulary
- A *check definition* is declared metadata. A *check result* is a recorded outcome for one definition in ONE publication.
  Status: passed, failed, errored, skipped, not_executed (declared, but the artifact has no result) or unavailable (no
  trusted evidence). `unavailable` and `not_executed` are never passing.
- *Completeness* (`PublicationEvidence.completeness`) says whether every declared result was recorded as passed or failed.
  *Eligibility* (`blockers`) says whether the recorded results authorize a publication: every expected model succeeded,
  every mandatory dbt check passed, every publisher gate passed and all nine source reconciliations passed.
  Complete evidence may describe a failed execution; only eligible evidence is ever retained.
- A *retained record* holds the publication-specific inventory together with the evidence, so retained evidence is never
  reinterpreted with a later inventory. Its digests give integrity, NOT authenticity.
- `failure_rows` is the number of rows returned by a dbt test query. It is not a count of distinct customers or orders
  and is not meaningfully additive across checks.
"""

import hashlib
import json
import re
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from backend import catalog as domain

SCHEMA_VERSION = "dp06b-2"
MAX_RECORD_BYTES = 1024 * 1024
MAX_CHECKS = 500
MAX_MODELS = 200
MAX_COUNT = 2**53 - 1  # same exactness bound as the analytical API
MAX_STRING = 1000
PUBLISHER_REF = "publisher_transaction"
# The nine Olist source files of silver.reconciliation (tests assert equality with warehouse.olist.HEADERS and the model).
SOURCE_FILES = ("olist_customers_dataset.csv", "olist_geolocation_dataset.csv", "olist_order_items_dataset.csv",
                "olist_order_payments_dataset.csv", "olist_order_reviews_dataset.csv", "olist_orders_dataset.csv",
                "olist_products_dataset.csv", "olist_sellers_dataset.csv", "product_category_name_translation.csv")

Dimension = Literal["completeness", "uniqueness", "referential_integrity", "validity", "consistency",
                    "source_reconciliation", "aggregation_reconciliation", "schema_conformity", "temporal_coverage"]
Status = Literal["passed", "failed", "errored", "skipped", "not_executed", "unavailable"]
EXECUTED = ("passed", "failed", "errored")
Kind = Literal["dbt_generic", "dbt_singular", "publisher_gate", "runtime_observation"]
Source = Literal["dbt_run_results", "publisher_transaction", "runtime_observation"]
Completeness = Literal["complete", "partial"]
CHECK_ID = re.compile(r"dq\.[a-z0-9]+\.[a-z0-9_]{1,80}")
SHA256 = re.compile(r"[0-9a-f]{64}")
INVOCATION = re.compile(r"[0-9a-f-]{8,64}")
DBT_VERSION = re.compile(r"[0-9A-Za-z.+-]{1,32}")
DBT_ID = re.compile(r"(model|test)\.datapilot\.[A-Za-z0-9_.]{1,200}")
SCHEMA_PEEK = re.compile(r"dp06b-[0-9]{1,3}")


class QualityError(Exception):
    def __init__(self, code, message=None):
        super().__init__(message or code)
        self.code = code


def fail(code, message=None):
    raise QualityError(code, message)


class Strict(BaseModel):
    """No unknown fields, immutable and NO type coercion: "1", 1.0 and 1 are different JSON values."""
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)


class CheckDefinition(Strict):
    id: str
    name: str = Field(min_length=1, max_length=200)
    dimension: Dimension
    kind: Kind
    severity: Literal["error", "warn"]
    gates_publication: bool
    objects: tuple[str, ...]  # DP-06A catalog object ids whose association is established
    columns: tuple[str, ...] = ()
    definition: str = Field(min_length=1, max_length=MAX_STRING)  # prose only; never SQL text
    expected: str = Field(min_length=1, max_length=MAX_STRING)
    source: Source
    dbt_name: str | None = Field(default=None, max_length=300)
    dbt_unique_id: str | None = Field(default=None, max_length=300)  # manifest identity; the only accepted evidence reference


class ModelDefinition(Strict):
    object_id: str
    unique_id: str = Field(max_length=300)


class Inventory(Strict):
    schema_version: str
    checks: tuple[CheckDefinition, ...]
    models: tuple[ModelDefinition, ...]
    inventory_digest: str


class CheckResult(Strict):
    check_id: str
    status: Status
    observed: str | None = Field(default=None, max_length=MAX_STRING)
    failure_rows: int | None = Field(default=None, ge=0, le=MAX_COUNT)  # only when the artifact reported it
    completed_at: datetime | None = None  # only when recorded by the artifact
    evidence_ref: str | None = Field(default=None, max_length=300)
    reason: str | None = Field(default=None, max_length=MAX_STRING)


class ModelExecution(Strict):
    object_id: str
    status: Literal["success", "error", "skipped", "not_executed"]
    completed_at: datetime | None = None
    evidence_ref: str | None = Field(default=None, max_length=300)


class ReconciliationRow(Strict):
    """Per source file: ledger count vs raw Bronze count vs rows retained in Silver. `reconciled` is the value of the
    existing candidate.reconciliation predicate, never recomputed here."""
    source_file: str = Field(pattern=r"^[a-z0-9_]+\.csv$", max_length=100)
    ledger_rows: int = Field(ge=0, le=MAX_COUNT)
    bronze_rows: int = Field(ge=0, le=MAX_COUNT)
    retained_rows: int = Field(ge=0, le=MAX_COUNT)
    reconciled: bool


class PublicationEvidence(Strict):
    schema_version: str
    dataset_version: str
    source: Literal["olist", "synthetic"]
    archive_sha256: str
    definitions_revision: str
    batch_id: int = Field(ge=1, le=MAX_COUNT)
    invocation_id: str
    dbt_version: str
    generated_at: datetime
    invocation_started_at: datetime | None = None
    inventory_digest: str
    completeness: Completeness
    models: tuple[ModelExecution, ...]
    results: tuple[CheckResult, ...]
    reconciliation: tuple[ReconciliationRow, ...]
    evidence_digest: str


class RetainedRecord(Strict):
    schema_version: str
    inventory: Inventory
    evidence: PublicationEvidence


# ------------------------------------------------------------- serialization

def _body(model):
    return model.model_dump(mode="json")


def _dumps(body):
    return json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()


def canonical(model):
    return _dumps(_body(model))


def digest(model, field):
    body = _body(model)
    body[field] = ""
    return hashlib.sha256(_dumps(body)).hexdigest()


def seal_inventory(checks, models):
    draft = Inventory(schema_version=SCHEMA_VERSION, checks=tuple(sorted(checks, key=lambda c: c.id)),
                      models=tuple(sorted(models, key=lambda m: m.object_id)), inventory_digest="")
    return validate_inventory(draft.model_copy(update={"inventory_digest": digest(draft, "inventory_digest")}))


def seal_evidence(**fields):
    draft = PublicationEvidence(evidence_digest="", **fields)
    return draft.model_copy(update={"evidence_digest": digest(draft, "evidence_digest")})


def no_duplicates(pairs):
    keys = [k for k, _ in pairs]
    if len(set(keys)) != len(keys):
        fail("duplicate_key", "Duplicate JSON key")
    return dict(pairs)


def refuse(constant):
    fail("non_finite", "Non-finite JSON number")


def oversized(value):
    if isinstance(value, str):
        return len(value) > MAX_STRING
    if isinstance(value, dict):
        return any(oversized(k) or oversized(v) for k, v in value.items())
    return any(oversized(v) for v in value) if isinstance(value, list) else False


def load_json(data, limit, name):
    """Bounded, duplicate-key-free, finite JSON. Every malformed input maps to a controlled QualityError."""
    try:
        data = data.encode() if isinstance(data, str) else bytes(data)
    except (TypeError, ValueError, UnicodeError):
        fail("malformed", f"{name} is not bytes or text")
    if len(data) > limit:
        fail("oversized", f"{name} exceeds the size bound")
    try:
        raw = json.loads(data.decode("utf-8"), object_pairs_hook=no_duplicates, parse_constant=refuse)
    except QualityError:
        raise
    except (ValueError, RecursionError):
        fail("malformed", f"{name} is not valid JSON")
    return raw, data


def parse(model, data, name):
    try:
        return model.model_validate_json(data)
    except (ValidationError, ValueError, RecursionError):
        fail("schema", f"{name} does not match the schema")


def dump_record(inventory, evidence):
    """Canonical UTF-8 JSON text of an ELIGIBLE publication record (the only thing retained)."""
    validate_evidence(evidence, inventory)
    require_eligible(evidence, inventory)
    record = RetainedRecord(schema_version=SCHEMA_VERSION, inventory=inventory, evidence=evidence)
    data = canonical(record) + b"\n"
    if len(data) > MAX_RECORD_BYTES:
        fail("oversized", "Record exceeds the size bound")
    return data


def peek_schema(data):
    """Schema version of a stored record without interpreting it (distinguishes `incompatible` from `invalid`)."""
    raw, _ = load_json(data, MAX_RECORD_BYTES, "Record")
    version = raw.get("schema_version") if isinstance(raw, dict) else None
    if not isinstance(version, str) or not SCHEMA_PEEK.fullmatch(version):
        fail("malformed", "Record has no schema version")
    return version


def load_record(data, *, eligible_only=True):
    """Only the exact canonical bytes of a valid, self-consistent, eligible record are accepted."""
    raw, data = load_json(data, MAX_RECORD_BYTES, "Record")
    if oversized(raw):
        fail("oversized", "Record contains an oversized string")
    record = parse(RetainedRecord, data, "Record")
    if record.schema_version != SCHEMA_VERSION:
        fail("schema_version", "Unsupported record schema version")
    validate_inventory(record.inventory)
    validate_evidence(record.evidence, record.inventory)
    if eligible_only:
        require_eligible(record.evidence, record.inventory)
    if canonical(record) + b"\n" != data:
        fail("not_canonical", "Record is not in canonical form")
    return record.inventory, record.evidence


def dump_inventory(inventory):
    validate_inventory(inventory)
    return canonical(inventory) + b"\n"


def load_inventory(data):
    raw, data = load_json(data, MAX_RECORD_BYTES, "Inventory")
    if oversized(raw):
        fail("oversized", "Inventory contains an oversized string")
    inventory = validate_inventory(parse(Inventory, data, "Inventory"))
    if canonical(inventory) + b"\n" != data:
        fail("not_canonical", "Inventory is not in canonical form")
    return inventory


# ---------------------------------------------------------------- validation

def validate_inventory(inventory):
    if inventory.schema_version != SCHEMA_VERSION:
        fail("schema_version", "Unsupported inventory schema version")
    if not 0 < len(inventory.checks) <= MAX_CHECKS or not 0 < len(inventory.models) <= MAX_MODELS:
        fail("bounds", "Inventory size out of bounds")
    ids = [c.id for c in inventory.checks]
    if ids != sorted(ids) or len(set(ids)) != len(ids):
        fail("duplicate_check", "Check identifiers must be unique and ordered")
    for field in ("dbt_name", "dbt_unique_id"):
        values = [getattr(c, field) for c in inventory.checks if getattr(c, field)]
        if len(set(values)) != len(values):
            fail("duplicate_check", f"Duplicate {field}")
    for c in inventory.checks:
        if not CHECK_ID.fullmatch(c.id):
            fail("check_id", f"Malformed check identifier {c.id}")
        dbt = c.kind in ("dbt_generic", "dbt_singular")
        if dbt != (c.dbt_name is not None) or dbt != (c.dbt_unique_id is not None):
            fail("check_kind", f"dbt identity inconsistent with kind for {c.id}")
        if c.dbt_unique_id and not (c.dbt_unique_id.startswith("test.") and DBT_ID.fullmatch(c.dbt_unique_id)):
            fail("check_kind", f"Malformed dbt test identity for {c.id}")
        if c.source != {"dbt_generic": "dbt_run_results", "dbt_singular": "dbt_run_results",
                        "publisher_gate": "publisher_transaction", "runtime_observation": "runtime_observation"}[c.kind]:
            fail("check_kind", f"Evidence source inconsistent with kind for {c.id}")
        if c.gates_publication != (c.kind != "runtime_observation"):
            fail("check_kind", f"Publication gating inconsistent with kind for {c.id}")
        if not c.objects or any(not domain.OBJECT_ID.fullmatch(o) for o in c.objects) or len(set(c.objects)) != len(c.objects):
            fail("objects", f"Invalid catalog object association for {c.id}")
    objects = [m.object_id for m in inventory.models]
    uids = [m.unique_id for m in inventory.models]
    if objects != sorted(objects) or len(set(objects)) != len(objects) or len(set(uids)) != len(uids):
        fail("duplicate_model", "Model identities must be unique and ordered")
    for m in inventory.models:
        if not (domain.OBJECT_ID.fullmatch(m.object_id) and m.object_id.split(".")[0] in ("silver", "gold")
                and m.unique_id.startswith("model.") and DBT_ID.fullmatch(m.unique_id)):
            fail("duplicate_model", f"Malformed model identity {m.object_id}")
    if inventory.inventory_digest != digest(inventory, "inventory_digest"):
        fail("digest", "Inventory digest does not match its content")
    return inventory


def check_catalog(inventory, catalog):
    """Every association must name a real catalog object (DP-06A identifiers)."""
    known = {o.id for o in catalog.objects}
    for c in inventory.checks:
        for oid in c.objects:
            if oid not in known:
                fail("objects", f"{c.id} references unknown catalog object {oid}")
    for m in inventory.models:
        if m.object_id not in known:
            fail("objects", f"Model {m.object_id} is unknown to the catalog")
    return inventory


def validate_result(result, definition):
    s = result.status
    if s == "passed" and result.failure_rows not in (None, 0):
        fail("result", f"{result.check_id}: passed with failing rows")
    if s == "failed" and result.failure_rows == 0:
        fail("result", f"{result.check_id}: failed with zero failing rows")
    if s not in ("passed", "failed") and (result.failure_rows is not None or result.observed is not None):
        fail("result", f"{result.check_id}: no observation can exist for status {s}")
    if s not in EXECUTED and result.completed_at is not None:
        fail("result", f"{result.check_id}: no execution time can exist for status {s}")
    if definition.kind in ("dbt_generic", "dbt_singular"):
        expected = definition.dbt_unique_id if s in ("passed", "failed", "errored", "skipped") else None
    elif definition.kind == "publisher_gate":
        expected = PUBLISHER_REF if s in ("passed", "failed") else None
    else:
        fail("result", f"{result.check_id}: runtime observations are never retained")
    if result.evidence_ref != expected:
        fail("evidence_ref", f"{result.check_id}: evidence reference does not match the declared source")
    if definition.kind == "publisher_gate" and s not in ("passed", "failed", "unavailable"):
        fail("result", f"{result.check_id}: a publisher gate is passed, failed or unavailable")


def is_complete(results, models):
    return bool(models) and all(r.status in ("passed", "failed") for r in results) and all(m.status == "success" for m in models)


def validate_evidence(evidence, inventory=None):
    e = evidence
    if e.schema_version != SCHEMA_VERSION:
        fail("schema_version", "Unsupported evidence schema version")
    match = domain.VERSION.fullmatch(e.dataset_version)
    if not match or (match.group(1), match.group(2), match.group(3)) != (e.source, e.archive_sha256, e.definitions_revision):
        fail("identity", "Dataset version does not match source, archive and definitions revision")
    if not (SHA256.fullmatch(e.archive_sha256) and SHA256.fullmatch(e.definitions_revision)
            and SHA256.fullmatch(e.inventory_digest) and INVOCATION.fullmatch(e.invocation_id)
            and DBT_VERSION.fullmatch(e.dbt_version)):
        fail("identity", "Malformed identity field")
    if len(e.results) > MAX_CHECKS or len(e.models) > MAX_MODELS or len(e.reconciliation) > len(SOURCE_FILES):
        fail("bounds", "Evidence size out of bounds")
    ids = [r.check_id for r in e.results]
    if ids != sorted(ids) or len(set(ids)) != len(ids):
        fail("duplicate_check", "Result identifiers must be unique and ordered")
    objects = [m.object_id for m in e.models]
    if objects != sorted(objects) or len(set(objects)) != len(objects) or any(not domain.OBJECT_ID.fullmatch(o) for o in objects):
        fail("duplicate_model", "Model identifiers must be unique, ordered and well formed")
    sources = [r.source_file for r in e.reconciliation]
    if sources != sorted(sources) or len(set(sources)) != len(sources) or not set(sources) <= set(SOURCE_FILES):
        fail("reconciliation", "Reconciliation rows must be unique, ordered and name only known source files")
    for row in e.reconciliation:
        if row.reconciled and not row.ledger_rows == row.bronze_rows == row.retained_rows:
            fail("reconciliation", f"{row.source_file}: reconciled without equal counts")
    for m in e.models:
        if (m.status == "not_executed") != (m.evidence_ref is None) or (m.status == "not_executed" and m.completed_at):
            fail("result", f"{m.object_id}: model evidence inconsistent with status")
    if (e.completeness == "complete") != is_complete(e.results, e.models):
        fail("completeness", "Completeness does not follow from the recorded results")
    if inventory is not None:
        validate_inventory(inventory)
        if e.inventory_digest != inventory.inventory_digest:
            fail("inventory_mismatch", "Evidence was produced against a different inventory")
        defs = {m.object_id: m for m in inventory.models}
        if objects != list(defs):
            fail("model_inventory", "Model executions do not cover exactly the expected models")
        for m in e.models:
            if m.evidence_ref not in (None, defs[m.object_id].unique_id):
                fail("evidence_ref", f"{m.object_id}: evidence reference does not match the manifest model")
        # Runtime observations are request-time facts and are never retained with a publication.
        by_id = {c.id: c for c in inventory.checks if c.source != "runtime_observation"}
        if ids != list(by_id):
            fail("inventory_mismatch", "Results do not cover exactly the retained-evidence checks")
        for r in e.results:
            validate_result(r, by_id[r.check_id])
    if e.evidence_digest != digest(e, "evidence_digest"):
        fail("digest", "Evidence digest does not match its content")
    return e


# --------------------------------------------------------------- eligibility

def blockers(evidence, inventory):
    """Reasons the evidence does NOT authorize a publication. Empty means eligible. Fail-closed: anything not
    positively recorded as successful is a blocker."""
    out = []
    expected = {m.object_id for m in inventory.models}
    seen = {m.object_id: m for m in evidence.models}
    for oid in sorted(expected):
        m = seen.get(oid)
        if m is None or m.status != "success":
            out.append(f"model_not_successful:{oid}")
    by_id = {c.id: c for c in inventory.checks}
    recorded = {r.check_id: r for r in evidence.results}
    for cid, c in sorted(by_id.items()):
        if c.kind == "runtime_observation":
            continue
        r = recorded.get(cid)
        if r is None or r.status != "passed":
            out.append(f"{'gate' if c.kind == 'publisher_gate' else 'check'}_not_passed:{cid}")
    rows = {r.source_file: r for r in evidence.reconciliation}
    for name in SOURCE_FILES:
        row = rows.get(name)
        if row is None:
            out.append(f"reconciliation_missing:{name}")
        elif not row.reconciled:
            out.append(f"reconciliation_failed:{name}")
    if set(rows) - set(SOURCE_FILES):
        out.append("reconciliation_unexpected_file")
    return out


def require_eligible(evidence, inventory):
    found = blockers(evidence, inventory)
    if found:
        fail("not_eligible", f"{len(found)} blocker(s); first: {found[0]}")
    return evidence


# ------------------------------------------------------------- views & summary

def runtime_results(inventory, catalog, observation=None):
    """Results for the checks that can be observed now through the restricted API role: reporting view columns and
    coverage. Reuses the DP-06A comparison; nothing is inferred about execution."""
    if observation is None:
        return []
    seen = {}
    if catalog is not None and observation.view_columns:
        seen = {v["object_id"]: v["columns_match"] for v in domain.publication_evidence(catalog, observation)["views"]}
    out = []
    for c in inventory.checks:
        if c.source != "runtime_observation":
            continue
        if c.id == "dq.runtime.coverage_range":
            ok = observation.coverage_end > observation.coverage_start
            out.append(CheckResult(check_id=c.id, status="passed" if ok else "failed",
                                   observed=f"{observation.coverage_start}..{observation.coverage_end} (end exclusive)"))
        elif c.objects[0] in seen:
            out.append(CheckResult(check_id=c.id, status="passed" if seen[c.objects[0]] else "failed",
                                   observed="columns equal the catalog" if seen[c.objects[0]] else "columns differ from the catalog"))
    return out


def merged(inventory, evidence=None, observed=None, reason=None):
    """[(definition, result)] for the API. Without trusted evidence every dbt and gate check is `unavailable`;
    runtime observations are used when supplied, independently of retained evidence."""
    observed = {r.check_id: r for r in observed or ()}
    recorded = {r.check_id: r for r in evidence.results} if evidence else {}
    rows = []
    for c in inventory.checks:
        if c.source == "runtime_observation":
            r = observed.get(c.id) or CheckResult(check_id=c.id, status="unavailable", reason=reason or "no_observation")
        elif c.id in recorded:
            r = recorded[c.id]
        else:
            r = CheckResult(check_id=c.id, status="unavailable", reason=reason or "no_retained_evidence")
        rows.append((c, r))
    return rows


def summarize(rows):
    """Counts with explicit denominators. No composite score, and `unavailable` is never folded into `passed`."""
    statuses = ("passed", "failed", "errored", "skipped", "not_executed", "unavailable")
    by_status = {s: 0 for s in statuses}
    by_dimension = {}
    total, reported = 0, 0
    for c, r in rows:
        by_status[r.status] += 1
        d = by_dimension.setdefault(c.dimension, {"declared": 0, **{s: 0 for s in statuses}})
        d["declared"] += 1
        d[r.status] += 1
        if r.failure_rows is not None:
            total += r.failure_rows
            reported += 1
    executed = sum(by_status[s] for s in EXECUTED)
    return {"declared": len(rows), "by_status": by_status, "by_dimension": dict(sorted(by_dimension.items())),
            "coverage": {"executed": executed, "declared": len(rows)},
            "failure_rows": {"sum_of_reported_rows": total, "reported_for_checks": reported,
                             "note": "Rows returned by dbt test queries, summed over checks that reported a count. "
                                     "Not distinct customers or orders; one record can fail several checks."}}


def object_claims(evidence, inventory):
    """Per catalog object, what THIS publication's evidence records: the model execution status and the outcomes of
    the checks associated with the object. This is the interface through which the catalog could later support
    execution claims object by object; it never touches or elevates catalog edges."""
    objects = {m.object_id: {"model_execution": m.status, "checks": {"passed": 0, "failed": 0, "other": 0}}
               for m in evidence.models}
    by_id = {c.id: c for c in inventory.checks}
    for r in evidence.results:
        for oid in by_id[r.check_id].objects:
            entry = objects.setdefault(oid, {"model_execution": None, "checks": {"passed": 0, "failed": 0, "other": 0}})
            entry["checks"]["passed" if r.status == "passed" else "failed" if r.status == "failed" else "other"] += 1
    return {"dataset_version": evidence.dataset_version, "invocation_id": evidence.invocation_id,
            "objects": dict(sorted(objects.items()))}
