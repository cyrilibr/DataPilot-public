"""DP-06B build and publication time: check inventory from the dbt manifest, and the validated collector that turns
one invocation's dbt artifacts into `PublicationEvidence`.

Trust model: nothing is associated because files sit in the same directory. Association requires equal invocation
ids in manifest and run_results AND the publisher-supplied invocation id (the id the publisher already proves by
reading it back from the candidate tables), the dataset version's revision equal to the revision the publisher
computed, and an inventory that equals the one rebuilt from this very manifest. Unknown fields in dbt artifacts are
ignored (only whitelisted fields are read); nothing read is copied verbatim: no SQL, messages, paths, adapter
responses or relation names are retained. A content digest establishes integrity, not authenticity.
"""

import hashlib
from datetime import datetime, timezone

import argparse
import re

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from backend import catalog as domain
from backend import quality as q
from backend.quality import (CheckDefinition, CheckResult, ModelDefinition, ModelExecution, QualityError,
                             ReconciliationRow, fail)

MAX_RUN_RESULTS = 4 * 1024 * 1024
MAX_MANIFEST = 16 * 1024 * 1024
MANIFEST_SCHEMA = "https://schemas.getdbt.com/dbt/manifest/v12.json"
RUN_RESULTS_SCHEMA = "https://schemas.getdbt.com/dbt/run-results/v6.json"
TEST_STATUS = {"pass": "passed", "fail": "failed", "warn": "failed", "error": "errored", "skipped": "skipped"}
MODEL_STATUS = {"success": "success", "error": "error", "skipped": "skipped"}
GENERIC = {"not_null": "completeness", "unique": "uniqueness", "relationships": "referential_integrity",
           "accepted_values": "validity"}
# Singular dbt tests carry hand-curated classification; an unclassified test fails inventory generation
# (the same discipline as the catalog's curated descriptions).
SINGULAR = {
    "amounts": ("consistency", "Silver amounts equal the raw Bronze text values at source grain, before joins or rounding."),
    "line_keys": ("uniqueness", "Order item and payment line keys are unique and positive."),
    "reconciled": ("source_reconciliation", "Every source file's ledger count equals its raw and retained row counts."),
    "reviews": ("consistency", "Every eligible order has exactly one selected review and every candidate is accounted for."),
    "cohorts": ("aggregation_reconciliation", "Daily KPI cohort counts equal an independent recomputation from orders."),
    "daily": ("aggregation_reconciliation", "Daily KPIs and category sales equal an independent recomputation from items."),
    "grains": ("consistency", "Gold dimension and fact tables hold exactly the Silver rows at their documented grain."),
    "rollups": ("aggregation_reconciliation", "Order-level item, payment, freight and review rollups equal recomputed sums."),
}
# The publisher's own checks (warehouse/gold.py replace_snapshot, warehouse/gold_validation.py verify_publication).
# They run inside the publication transaction, so a retained `passed` can only be written after they passed.
GATES = {
    "candidate_build_complete": ("completeness", ("gold.dataset",), "Every model built, every required test passed, "
                                 "candidate tables belong to this invocation and batch."),
    "metadata_valid": ("validity", ("gold.dataset",), "Exactly one release row with coverage_start before coverage_end."),
    "kpi_chronology": ("temporal_coverage", ("gold.daily_kpis",), "Daily KPI rows are contiguous from coverage_start to coverage_end."),
    "status_counts": ("consistency", ("gold.daily_kpis",), "Delivered, canceled and unavailable orders never exceed orders placed."),
    "eligibility": ("consistency", ("gold.daily_kpis",), "Eligibility, review and delivery components are mutually consistent."),
    "category_valid": ("validity", ("gold.daily_category_sales",), "Category rows have valid dates, labels, unique keys and non-empty sales."),
    "category_gmv_reconciliation": ("aggregation_reconciliation", ("gold.daily_category_sales", "gold.daily_kpis"),
                                    "Category GMV sums equal daily KPI GMV for every day."),
}
RUNTIME = {f"columns_{oid.split('.')[1]}": ("schema_conformity", (oid,), f"Columns of {oid} equal the catalog declaration.")
           for oid in domain.OBSERVABLE}
RUNTIME["coverage_range"] = ("temporal_coverage", ("reporting.v_dataset",), "The published coverage range is non-empty.")


class Identity(BaseModel):
    """What the publisher knows independently of the artifacts."""
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    dataset_version: str
    batch_id: int = Field(ge=1)
    invocation_id: str
    definitions_revision: str


# ------------------------------------------------------------------ inventory

def read_manifest(raw):
    try:
        meta, nodes, sources = raw["metadata"], raw["nodes"], raw["sources"]
        if meta["dbt_schema_version"] != MANIFEST_SCHEMA:
            fail("schema_version", "Unsupported manifest schema version")
        index, tests = {}, {}
        for uid, n in nodes.items():
            kind = n["resource_type"]
            if kind == "model":
                layer = "gold" if n["original_file_path"].startswith("models/gold/") else "silver"
                index[uid] = f"{layer}.{n['name']}"
            elif kind == "test":
                tests[uid] = n
            else:
                fail("manifest", f"Unsupported manifest node type {kind}")
        for uid, s in sources.items():
            if s["source_name"] != "bronze":
                fail("manifest", "Unsupported source")
            index[uid] = f"bronze.{s['name']}"
        if len(set(index.values())) != len(index):
            fail("duplicate_model", "Duplicate object in manifest")
        return meta, index, tests
    except (KeyError, TypeError, AttributeError):
        fail("manifest", "Manifest is missing required fields")


def stable(name):
    """dbt names of long generic tests exceed the identifier bound: keep a readable prefix plus a hash of the full name."""
    if len(name) <= 80:
        return name
    return f"{name[:67]}_{hashlib.sha256(name.encode()).hexdigest()[:12]}"


def build_inventory(manifest):
    """Deterministic inventory from a parsed dbt manifest plus the static publisher and runtime checks."""
    meta, index, tests = read_manifest(manifest)
    checks = []
    try:
        for uid, t in tests.items():
            name, objects = t["name"], sorted({index[d] for d in t["depends_on"]["nodes"]})
            severity = t["config"]["severity"].lower()
            meta_t = t.get("test_metadata")
            if meta_t:
                kind, dim = "dbt_generic", GENERIC.get(meta_t["name"])
                if dim is None:
                    fail("unsupported_test", f"Unclassified generic test {meta_t['name']}")
                target, col = index[t["attached_node"]], t["column_name"]
                text = {"not_null": f"Column {col} of {target} has no null values.",
                        "unique": f"Column {col} of {target} has no duplicate values.",
                        "relationships": f"Every non-null {col} of {target} exists in {', '.join(o for o in objects if o != target)}.",
                        "accepted_values": f"Column {col} of {target} contains only the documented values."}[meta_t["name"]]
                cols = (col,)
            else:
                kind = "dbt_singular"
                if name not in SINGULAR:
                    fail("unsupported_test", f"Unclassified singular test {name}")
                dim, text = SINGULAR[name]
                cols = ()
            checks.append(CheckDefinition(
                id=f"dq.dbt.{stable(name)}", name=name.replace("_", " ")[:200], dimension=dim, kind=kind,
                severity="warn" if severity == "warn" else "error", gates_publication=True, objects=tuple(objects),
                columns=cols, definition=text, expected="0 failing rows", source="dbt_run_results",
                dbt_name=name, dbt_unique_id=uid))
    except (KeyError, TypeError, AttributeError, ValidationError):
        fail("manifest", "A manifest test is missing required fields")
    for name, (dim, objects, text) in GATES.items():
        checks.append(CheckDefinition(id=f"dq.gate.{name}", name=name.replace("_", " "), dimension=dim, kind="publisher_gate",
                                      severity="error", gates_publication=True, objects=objects, definition=text,
                                      expected="check passes inside the publication transaction", source="publisher_transaction"))
    for name, (dim, objects, text) in RUNTIME.items():
        checks.append(CheckDefinition(id=f"dq.runtime.{name}", name=name.replace("_", " "), dimension=dim, kind="runtime_observation",
                                      severity="error", gates_publication=False, objects=objects, definition=text,
                                      expected="holds for the currently published dataset", source="runtime_observation"))
    models = [ModelDefinition(object_id=index[uid], unique_id=uid) for uid in index if uid.startswith("model.")]
    return q.seal_inventory(checks, models)


# ------------------------------------------------------------------ collector

def when(value):
    if value is None:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (ValueError, AttributeError):
        fail("timestamp", "Malformed timestamp")
    return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed.astimezone(timezone.utc)


def executed_at(result):
    for step in result.get("timing") or ():
        if isinstance(step, dict) and step.get("name") == "execute":
            return when(step.get("completed_at"))
    return None


def reconciliation_rows(rows):
    """Rows of (source_file, ledger, bronze, retained, reconciled) read from candidate.reconciliation. Exact types only:
    SQL NULLs (from the model's full join), floats, bools-as-ints and strings are rejected, not coerced."""
    out = []
    for row in rows:
        try:
            file, ledger, bronze, retained, ok = row
        except (TypeError, ValueError):
            fail("reconciliation", "A reconciliation row must have five fields")
        if type(file) is not str or any(type(v) is not int for v in (ledger, bronze, retained)) or type(ok) is not bool:
            fail("reconciliation", "Reconciliation values must be a file name, exact integers and a boolean")
        try:
            out.append(ReconciliationRow(source_file=file, ledger_rows=ledger, bronze_rows=bronze, retained_rows=retained, reconciled=ok))
        except ValidationError:
            fail("reconciliation", "Reconciliation row out of bounds")
    return tuple(sorted(out, key=lambda r: r.source_file))


def check_gates(gates):
    """Exactly the declared publisher gates, each a real bool. Truthy strings and integers are refused."""
    expected = {f"dq.gate.{g}" for g in GATES}
    if not isinstance(gates, dict) or set(gates) != expected or any(type(v) is not bool for v in gates.values()):
        fail("gates", "Gate results must be exactly the declared publisher checks, each a boolean")
    return gates


def batch_of(results):
    """The batch the artifact says it built. Required: absence is not evidence of a match."""
    args = results.get("args")
    if not isinstance(args, dict) or not isinstance(args.get("vars"), dict) or "batch_id" not in args["vars"]:
        fail("batch_missing", "run_results does not record the batch it was built for")
    value = args["vars"]["batch_id"]
    if type(value) is int:
        return value
    if type(value) is str and re.fullmatch(r"[1-9][0-9]{0,15}", value):
        return int(value)
    fail("batch_malformed", "run_results records a malformed batch identity")


def collect(run_results, manifest, identity, inventory, gates, reconciliation):
    """Validate and seal one invocation's artifacts. Raises QualityError (stable `code`) for anything that cannot be
    trusted. Returns evidence that may describe a FAILED execution (`blockers` decides eligibility)."""
    try:
        return gather(run_results, manifest, identity, inventory, gates, reconciliation)
    except QualityError:
        raise
    except (ValidationError, ValueError, TypeError, KeyError, AttributeError, RecursionError, OverflowError):
        fail("malformed", "Artifacts are malformed")


def gather(run_results, manifest, identity, inventory, gates, reconciliation):
    results_raw, _ = q.load_json(run_results, MAX_RUN_RESULTS, "run_results.json")
    manifest_raw, _ = q.load_json(manifest, MAX_MANIFEST, "manifest.json")
    if not isinstance(results_raw, dict) or not isinstance(manifest_raw, dict):
        fail("malformed", "Artifacts must be JSON objects")
    match = domain.VERSION.fullmatch(identity.dataset_version)
    if not match:
        fail("identity", "Malformed dataset version")
    source, archive, published_revision = match.groups()
    if published_revision != identity.definitions_revision:
        fail("revision_mismatch", "Dataset version revision differs from the publisher's definitions revision")
    meta, index, tests = read_manifest(manifest_raw)
    if meta.get("invocation_id") != identity.invocation_id:
        fail("invocation_mismatch", "Manifest belongs to another invocation")
    if q.validate_inventory(inventory).inventory_digest != build_inventory(manifest_raw).inventory_digest:
        fail("inventory_mismatch", "The inventory does not describe this manifest")
    gates = check_gates(gates)
    rows = reconciliation_rows(reconciliation)
    rmeta, entries = results_raw["metadata"], results_raw["results"]
    if rmeta["dbt_schema_version"] != RUN_RESULTS_SCHEMA:
        fail("schema_version", "Unsupported run_results schema version")
    if rmeta["invocation_id"] != identity.invocation_id:
        fail("invocation_mismatch", "run_results belong to another invocation")
    if rmeta["dbt_version"] != meta.get("dbt_version"):
        fail("invocation_mismatch", "Artifacts were produced by different dbt versions")
    if batch_of(results_raw) != identity.batch_id:
        fail("batch_mismatch", "run_results were produced for another batch")
    generated, started = when(rmeta["generated_at"]), when(rmeta.get("invocation_started_at"))
    if not isinstance(entries, list) or len(entries) > q.MAX_CHECKS + q.MAX_MODELS:
        fail("bounds", "Unexpected number of results")
    by_uid = {c.dbt_unique_id: c for c in inventory.checks if c.dbt_unique_id}
    model_uid = {m.unique_id: m.object_id for m in inventory.models}
    seen, models, recorded = set(), {}, {}
    for entry in entries:
        uid, status = entry["unique_id"], entry["status"]
        if type(uid) is not str or type(status) is not str:
            fail("malformed", "Result fields have the wrong type")
        if uid in seen:
            fail("duplicate_result", "A result identifier appears twice")
        seen.add(uid)
        if uid in by_uid:
            if status not in TEST_STATUS:
                fail("status", f"Unknown test status {status}")
            definition = by_uid[uid]
            failures = entry.get("failures")
            if failures is not None and (type(failures) is not int or not 0 <= failures <= q.MAX_COUNT):
                fail("malformed", "failures must be a non-negative integer")
            state = TEST_STATUS[status]
            if state == "passed" and failures not in (None, 0):
                fail("inconsistent_result", "A passing test reports failing rows")
            if state == "failed" and failures == 0:
                fail("inconsistent_result", "A failing test reports no failing rows")
            counted = state in ("passed", "failed")
            recorded[definition.id] = CheckResult(
                check_id=definition.id, status=state, evidence_ref=uid,
                completed_at=None if state == "skipped" else executed_at(entry),
                failure_rows=failures if counted else None,
                observed=f"{failures} failing rows" if counted and failures is not None else None,
                reason="dbt warn-severity result" if status == "warn" else None)
        elif uid in model_uid:
            if status not in MODEL_STATUS:
                fail("status", f"Unknown model status {status}")
            models[model_uid[uid]] = ModelExecution(object_id=model_uid[uid], status=MODEL_STATUS[status],
                                                    completed_at=executed_at(entry), evidence_ref=uid)
        else:
            fail("unknown_result", "A result does not belong to this manifest")
    for oid in model_uid.values():
        models.setdefault(oid, ModelExecution(object_id=oid, status="not_executed"))
    for c in inventory.checks:
        if c.source == "runtime_observation" or c.id in recorded:
            continue
        if c.source == "publisher_transaction":
            recorded[c.id] = CheckResult(check_id=c.id, status="passed" if gates[c.id] else "failed", evidence_ref=q.PUBLISHER_REF)
        else:
            recorded[c.id] = CheckResult(check_id=c.id, status="not_executed", reason="no_result_in_run_results")
    results = tuple(recorded[k] for k in sorted(recorded))
    model_list = tuple(models[k] for k in sorted(models))
    evidence = q.seal_evidence(
        schema_version=q.SCHEMA_VERSION, dataset_version=identity.dataset_version, source=source, archive_sha256=archive,
        definitions_revision=published_revision, batch_id=identity.batch_id, invocation_id=identity.invocation_id,
        dbt_version=rmeta["dbt_version"], generated_at=generated, invocation_started_at=started,
        inventory_digest=inventory.inventory_digest, models=model_list, results=results,
        completeness="complete" if q.is_complete(results, model_list) else "partial", reconciliation=rows)
    return q.validate_evidence(evidence, inventory)


def read_bounded(path, limit):
    """Read an artifact without ever holding more than `limit` bytes: oversized files are refused before parsing."""
    with open(path, "rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        fail("oversized", "Artifact exceeds the size bound")
    return data


def prepare(run_results, manifest, identity, gates, reconciliation, expected):
    """The publisher entry point. `expected` is the TRUSTED inventory generated from the approved project definitions
    (warehouse/quality_inventory.json); the artifacts must describe exactly it, so removing a test or model from both the
    manifest and run_results cannot shrink what is required. Returns (inventory, evidence, canonical record bytes)
    or raises QualityError."""
    try:
        inventory = q.validate_inventory(expected)
        evidence = collect(run_results, manifest, identity, inventory, gates, reconciliation)
        return inventory, evidence, q.dump_record(inventory, evidence)
    except QualityError:
        raise
    except (ValidationError, ValueError, TypeError, KeyError, AttributeError, RecursionError, OverflowError):
        fail("malformed", "Artifacts are malformed")


def main():
    """Build time: write the canonical inventory snapshot shipped in the API image. Every association is validated
    against the DP-06A catalog snapshot produced from the same manifest."""
    parser = argparse.ArgumentParser(description=main.__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--catalog", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    manifest, _ = q.load_json(open(args.manifest, "rb").read(MAX_MANIFEST + 1), MAX_MANIFEST, "manifest.json")
    inventory = q.check_catalog(build_inventory(manifest), domain.load_snapshot(open(args.catalog, "rb").read()))
    with open(args.out, "wb") as out:
        out.write(q.dump_inventory(inventory))


if __name__ == "__main__":
    main()
