"""DP-06B-I domain, collector, eligibility and HTTP tests. Portable: synthetic fixtures only (no dbt, no database).
The dbt run_results here are SYNTHETIC; tests/test_quality_postgres.py runs the real publisher path."""
import copy
import json
import pathlib

import pytest
from fastapi.testclient import TestClient

from backend import catalog as domain
from backend import quality as q, quality_collect as c, quality_http
from tests import dbt_fixture as fx
from tests import quality_scenarios as sc

ROOT = pathlib.Path(__file__).parents[1]
INV, IDENT, VERSION = sc.INV, sc.IDENT, sc.VERSION
ROWS = fx.reconciliation_input()


@pytest.fixture(scope="module")
def cat():
    return sc.catalog()


def code(fn):
    with pytest.raises(q.QualityError) as exc:
        fn()
    return exc.value.code


def evidence(run=None, **kw):
    """Collected evidence that may describe a FAILED run (eligibility is decided separately)."""
    return c.collect(run if run is not None else fx.run_results(), kw.get("manifest", fx.manifest_bytes()),
                     kw.get("identity", IDENT), INV, fx.gates() if kw.get("gates") is None else kw["gates"],
                     kw.get("rows", ROWS))


def prepare(run=None, **kw):
    return sc.prepared(run, kw.get("manifest"), kw.get("identity", IDENT), kw.get("gates"), kw.get("rows"))


# ------------------------------------------------------------- inventory

def test_inventory_is_deterministic_and_complete():
    assert len(INV.checks) == 59 and len(INV.models) == 22
    kinds = {k: sum(x.kind == k for x in INV.checks) for k in ("dbt_generic", "dbt_singular", "publisher_gate", "runtime_observation")}
    assert kinds == {"dbt_generic": 40, "dbt_singular": 8, "publisher_gate": 7, "runtime_observation": 4}
    assert c.build_inventory(copy.deepcopy(fx.MANIFEST)).inventory_digest == INV.inventory_digest
    assert {x.dimension for x in INV.checks} == set(q.Dimension.__args__)
    assert q.load_inventory(q.dump_inventory(INV)) == INV


def test_inventory_references_real_catalog_objects(cat):
    q.check_catalog(INV, cat)
    bad = INV.checks[0].model_copy(update={"objects": ("gold.nope",)})
    assert code(lambda: q.check_catalog(INV.model_copy(update={"checks": (bad,)}), cat)) == "objects"
    bad_model = INV.models[0].model_copy(update={"object_id": "gold.nope"})
    assert code(lambda: q.check_catalog(INV.model_copy(update={"models": (bad_model,)}), cat)) == "objects"


def test_source_files_equal_the_reconciliation_model_and_headers():
    from warehouse.olist import HEADERS
    assert set(q.SOURCE_FILES) == set(HEADERS)
    sql = (ROOT / "warehouse/dbt/models/reconciliation.sql").read_text(encoding="utf-8")
    assert all(f"'{name}'" in sql for name in q.SOURCE_FILES)


def test_unclassified_tests_are_refused():
    m = copy.deepcopy(fx.MANIFEST)
    key = next(k for k, n in m["nodes"].items() if n.get("test_metadata") and n["test_metadata"]["name"] == "not_null")
    m["nodes"][key]["test_metadata"]["name"] = "mystery"
    assert code(lambda: c.build_inventory(m)) == "unsupported_test"
    m = copy.deepcopy(fx.MANIFEST)
    m["nodes"][next(k for k, n in m["nodes"].items() if n["name"] == "daily")]["name"] = "brand_new"
    assert code(lambda: c.build_inventory(m)) == "unsupported_test"


def test_inventory_tamper_is_detected():
    forged = INV.checks[0].model_copy(update={"severity": "warn" if INV.checks[0].severity == "error" else "error"})
    assert code(lambda: q.validate_inventory(INV.model_copy(update={"checks": (forged, *INV.checks[1:])}))) == "digest"
    assert code(lambda: q.load_inventory(q.dump_inventory(INV)[:-5])) in ("malformed", "schema")
    # DP8-01: a CRLF terminator stays non-canonical; checkouts are fixed by .gitattributes, never by relaxing this.
    assert code(lambda: q.load_inventory(q.dump_inventory(INV)[:-1] + b"\r\n")) == "not_canonical"


# ------------------------------------------------------------- the successful path

def test_eligible_publication_round_trips_as_canonical_text():
    inventory, ev, record = prepare()
    assert ev.completeness == "complete" and q.blockers(ev, inventory) == []
    assert all(r.status == "passed" for r in ev.results) and len(ev.results) == 55
    text = record.decode("utf-8")  # what PostgreSQL stores
    inv2, ev2 = q.load_record(text)
    assert (inv2, ev2) == (inventory, ev) and q.dump_record(inv2, ev2) == record
    assert prepare()[2] == record  # deterministic
    assert record.endswith(b"\n") and len(record) < q.MAX_RECORD_BYTES


def test_models_and_checks_are_bound_to_the_manifest_inventory():
    _, ev, _ = prepare()
    assert [m.object_id for m in ev.models] == [m.object_id for m in INV.models]
    assert {m.evidence_ref for m in ev.models} == {m.unique_id for m in INV.models}
    retained = [x for x in INV.checks if x.kind != "runtime_observation"]
    assert [r.check_id for r in ev.results] == [x.id for x in retained]
    for r, definition in zip(ev.results, retained):
        assert r.evidence_ref == (q.PUBLISHER_REF if definition.kind == "publisher_gate" else definition.dbt_unique_id)


# ------------------------------------------------------------- completeness is not eligibility

def test_complete_evidence_of_a_failed_run_is_not_eligible():
    ev = evidence(fx.run_results(failed=("daily",)))
    assert ev.completeness == "complete"  # every result was recorded
    assert q.blockers(ev, INV) == ["check_not_passed:dq.dbt.daily"]
    assert code(lambda: prepare(fx.run_results(failed=("daily",)))) == "not_eligible"


@pytest.mark.parametrize("kwargs,expected", [
    ({"failed": ("grains",)}, "check_not_passed:dq.dbt.grains"),
    ({"warned": ("rollups",)}, "check_not_passed:dq.dbt.rollups"),
    ({"errored": ("reviews",)}, "check_not_passed:dq.dbt.reviews"),
    ({"skipped": ("cohorts",)}, "check_not_passed:dq.dbt.cohorts"),
    ({"omitted": ("reconciled",)}, "check_not_passed:dq.dbt.reconciled"),
    ({"errored": ("fct_orders",)}, "model_not_successful:gold.fct_orders"),
    ({"skipped": ("dim_date",)}, "model_not_successful:gold.dim_date"),
    ({"omitted": ("daily_kpis",)}, "model_not_successful:gold.daily_kpis")])
def test_each_mandatory_dbt_failure_independently_blocks(kwargs, expected):
    run = fx.run_results(**kwargs)
    assert expected in q.blockers(evidence(run), INV)
    assert code(lambda: prepare(run)) == "not_eligible"


def test_each_publisher_gate_failure_blocks():
    for gate in c.GATES:
        gates = {**fx.gates(), f"dq.gate.{gate}": False}
        assert q.blockers(evidence(gates=gates), INV) == [f"gate_not_passed:dq.gate.{gate}"]
        assert code(lambda: prepare(gates=gates)) == "not_eligible"


def test_every_reconciliation_file_failure_blocks():
    for name in q.SOURCE_FILES:
        failed = [(f, a, b, d, False) if f == name else (f, a, b, d, ok) for f, a, b, d, ok in ROWS]
        assert q.blockers(evidence(rows=failed), INV) == [f"reconciliation_failed:{name}"]
        missing = [r for r in ROWS if r[0] != name]
        assert q.blockers(evidence(rows=missing), INV) == [f"reconciliation_missing:{name}"]
        assert code(lambda: prepare(rows=missing)) == "not_eligible"


def test_failed_run_never_becomes_a_retained_record():
    ev = evidence(fx.run_results(failed=("daily",)))
    assert code(lambda: q.dump_record(INV, ev)) == "not_eligible"
    record = prepare()[2]
    forged = record.replace(b'"status":"passed"', b'"status":"failed"', 1)
    assert code(lambda: q.load_record(forged)) in ("digest", "result", "completeness", "not_canonical", "not_eligible")


# ------------------------------------------------------------- batch identity

@pytest.mark.parametrize("args,expected", [
    (None, "batch_missing"), ({}, "batch_missing"), ({"vars": {}}, "batch_missing"), ({"vars": None}, "batch_missing"),
    ({"vars": "batch_id: 1"}, "batch_missing"), ({"vars": []}, "batch_missing"), ({"vars": {"other": 1}}, "batch_missing"),
    ({"vars": {"batch_id": None}}, "batch_malformed"), ({"vars": {"batch_id": True}}, "batch_malformed"),
    ({"vars": {"batch_id": 1.0}}, "batch_malformed"), ({"vars": {"batch_id": "abc"}}, "batch_malformed"),
    ({"vars": {"batch_id": " 1"}}, "batch_malformed"), ({"vars": {"batch_id": "01"}}, "batch_malformed"),
    ({"vars": {"batch_id": [1]}}, "batch_malformed"),
    ({"vars": {"batch_id": 2}}, "batch_mismatch"), ({"vars": {"batch_id": "2"}}, "batch_mismatch")])
def test_batch_identity_is_required_and_exact(args, expected):
    assert code(lambda: evidence(fx.run_results(args=args))) == expected


def test_batch_accepts_only_the_exact_int_or_decimal_text():
    for value in (1, "1"):
        assert evidence(fx.run_results(args={"vars": {"batch_id": value}})).batch_id == 1


def test_identity_mismatches_are_rejected():
    other = "22222222-2222-4222-8222-222222222222"
    assert code(lambda: evidence(fx.run_results(invocation=other))) == "invocation_mismatch"
    assert code(lambda: evidence(manifest=fx.manifest_bytes(fx.mutated(invocation_id=other)))) == "invocation_mismatch"
    wrong_rev = c.Identity(dataset_version=VERSION, batch_id=1, invocation_id=fx.INVOCATION, definitions_revision="c" * 64)
    assert code(lambda: evidence(identity=wrong_rev)) == "revision_mismatch"
    bad = c.Identity(dataset_version="bad", batch_id=1, invocation_id=fx.INVOCATION, definitions_revision=sc.REVISION)
    assert code(lambda: evidence(identity=bad)) == "identity"
    assert code(lambda: evidence(fx.run_results(schema="https://schemas.getdbt.com/dbt/run-results/v5.json"))) == "schema_version"
    assert code(lambda: evidence(manifest=fx.manifest_bytes(fx.mutated(dbt_schema_version="x")))) == "schema_version"
    assert code(lambda: evidence(manifest=fx.manifest_bytes(fx.mutated(dbt_version="1.0.0")))) == "invocation_mismatch"


def test_inventory_for_another_manifest_is_rejected():
    m = copy.deepcopy(fx.MANIFEST)
    del m["nodes"][next(k for k, n in m["nodes"].items() if n["name"] == "line_keys")]
    assert code(lambda: evidence(manifest=fx.manifest_bytes(m))) == "inventory_mismatch"


# ------------------------------------------------------------- publisher gates

@pytest.mark.parametrize("value", ["false", "true", "", 1, 0, None, [], {}, "False"])
def test_gates_must_be_real_booleans(value):
    assert code(lambda: evidence(gates=fx.gates(value))) == "gates"
    assert code(lambda: evidence(gates={**fx.gates(), "dq.gate.metadata_valid": value})) == "gates"


def test_gate_inventory_is_exact():
    full = fx.gates()
    assert code(lambda: evidence(gates={k: v for k, v in list(full.items())[1:]})) == "gates"
    assert code(lambda: evidence(gates={**full, "dq.gate.extra": True})) == "gates"
    assert code(lambda: c.collect(fx.run_results(), fx.manifest_bytes(), IDENT, INV, [True] * 7, ROWS)) == "gates"
    assert code(lambda: c.collect(fx.run_results(), fx.manifest_bytes(), IDENT, INV, None, ROWS)) == "gates"


# ------------------------------------------------------------- reconciliation

def test_reconciliation_is_mandatory_and_exact():
    assert code(lambda: prepare(rows=[])) == "not_eligible"
    assert q.blockers(evidence(rows=[]), INV) == [f"reconciliation_missing:{n}" for n in q.SOURCE_FILES]
    assert code(lambda: evidence(rows=[*ROWS, ("unknown.csv", 1, 1, 1, True)])) in ("bounds", "reconciliation")
    swapped = [("unknown.csv", 1, 1, 1, True), *ROWS[1:]]
    assert code(lambda: evidence(rows=swapped)) == "reconciliation"
    assert code(lambda: evidence(rows=[*ROWS[:8], ROWS[0]])) == "reconciliation"
    first = q.SOURCE_FILES[0]
    mismatched = [(f, a, b + 1, d, False) if f == first else (f, a, b, d, ok) for f, a, b, d, ok in ROWS]
    assert q.blockers(evidence(rows=mismatched), INV) == [f"reconciliation_failed:{first}"]
    lie = [(f, a, b + 1, d, True) if f == first else (f, a, b, d, ok) for f, a, b, d, ok in ROWS]
    assert code(lambda: evidence(rows=lie)) == "reconciliation"  # `reconciled` cannot contradict its own counts


@pytest.mark.parametrize("row", [
    (None, 1, 1, 1, True), ("a.csv", None, 1, 1, True), ("a.csv", 1, 1, 1, None), ("a.csv", 1.0, 1, 1, True),
    ("a.csv", True, 1, 1, True), ("a.csv", 1, 1, 1, 1), ("a.csv", "1", 1, 1, True), ("a.csv", -1, 1, 1, False),
    ("a.csv", 2**53, 1, 1, False), ("../a.csv", 1, 1, 1, True), ("a.csv", 1, 1, True), "abc", 5])
def test_reconciliation_values_are_never_coerced(row):
    assert code(lambda: c.reconciliation_rows([row])) == "reconciliation"


def test_reconciliation_precision_boundary():
    big = c.reconciliation_rows([(q.SOURCE_FILES[0], 2**53 - 1, 2**53 - 1, 2**53 - 1, True)])
    assert big[0].ledger_rows == 2**53 - 1


# ------------------------------------------------------------- artifact validation

def test_failed_record_semantics():
    ev = evidence(fx.run_results(failed=("daily",)))
    r = next(r for r in ev.results if r.check_id == "dq.dbt.daily")
    assert r.failure_rows == 3 and r.observed == "3 failing rows"
    assert next(r for r in ev.results if r.check_id == "dq.dbt.grains").failure_rows == 0  # reported by dbt, not invented
    run = json.loads(fx.run_results())
    for e in run["results"]:
        e.pop("failures", None)
    assert all(r.failure_rows is None for r in evidence(json.dumps(run).encode()).results)  # absent = unknown, never 0
    summary = q.summarize(q.merged(INV, ev))
    assert summary["failure_rows"]["sum_of_reported_rows"] == 3 and "distinct" in summary["failure_rows"]["note"]


def test_duplicate_unknown_and_malformed_results_are_rejected():
    run = json.loads(fx.run_results())

    def with_(edit):
        r = copy.deepcopy(run)
        edit(r)
        return json.dumps(r).encode()

    def test_entry(r):
        return next(e for e in r["results"] if e["unique_id"].startswith("test."))

    assert code(lambda: evidence(with_(lambda r: r["results"].append(r["results"][0])))) == "duplicate_result"
    assert code(lambda: evidence(with_(lambda r: r["results"][0].update(unique_id="test.other.thing")))) == "unknown_result"
    assert code(lambda: evidence(with_(lambda r: test_entry(r).update(status="weird")))) == "status"
    assert code(lambda: evidence(with_(lambda r: r["results"][0].pop("unique_id")))) == "malformed"
    assert code(lambda: evidence(with_(lambda r: r["results"][0].update(unique_id=5)))) == "malformed"
    assert code(lambda: evidence(with_(lambda r: r["results"].__setitem__(0, 5)))) == "malformed"
    assert code(lambda: evidence(with_(lambda r: r.update(results={})))) == "bounds"
    assert code(lambda: evidence(with_(lambda r: test_entry(r).update(failures=-1)))) == "malformed"
    assert code(lambda: evidence(with_(lambda r: test_entry(r).update(failures=2**60)))) == "malformed"
    assert code(lambda: evidence(with_(lambda r: test_entry(r).update(failures=1.5)))) == "malformed"
    assert code(lambda: evidence(with_(lambda r: test_entry(r).update(failures=5)))) == "inconsistent_result"
    assert code(lambda: evidence(with_(lambda r: test_entry(r).update(status="fail", failures=0)))) == "inconsistent_result"
    assert code(lambda: evidence(with_(lambda r: test_entry(r).update(timing=[{"name": "execute", "completed_at": "nonsense"}])))) == "timestamp"


@pytest.mark.parametrize("blob", [b"", b"{", b"[]", b'{"metadata": 1}', b'{"a":1,"a":2}', b'{"x": NaN}', b"\xff\xfe", b"null", b'"x"'])
def test_malformed_artifacts_raise_controlled_errors(blob):
    allowed = ("malformed", "duplicate_key", "non_finite", "manifest")
    assert code(lambda: c.collect(blob, fx.manifest_bytes(), IDENT, INV, fx.gates(), ROWS)) in allowed
    assert code(lambda: c.collect(fx.run_results(), blob, IDENT, INV, fx.gates(), ROWS)) in allowed
    assert code(lambda: c.prepare(blob, blob, IDENT, fx.gates(), ROWS, INV)) in allowed


def test_non_bytes_inputs_raise_controlled_errors():
    for bad in (None, 5, object(), [1]):
        assert code(lambda: c.collect(bad, fx.manifest_bytes(), IDENT, INV, fx.gates(), ROWS)) in ("malformed", "schema")


def test_oversized_artifacts_are_rejected():
    assert code(lambda: c.collect(b" " * (c.MAX_RUN_RESULTS + 1), fx.manifest_bytes(), IDENT, INV, fx.gates(), ROWS)) == "oversized"
    assert code(lambda: c.collect(fx.run_results(), b" " * (c.MAX_MANIFEST + 1), IDENT, INV, fx.gates(), ROWS)) == "oversized"
    assert code(lambda: q.load_record(b"x" * (q.MAX_RECORD_BYTES + 1))) == "oversized"


def test_sensitive_content_is_never_retained():
    data = prepare()[2].decode()
    for secret in (fx.SECRET_SQL, fx.SECRET_PATH, "compiled_code", "adapter_response", "relation_name", "secret_customer_email",
                   "candidate.", "message"):
        assert secret not in data


# ------------------------------------------------------------- strict records, tamper, evidence references

def mutate(path, value):
    raw = json.loads(prepare()[2])
    target = raw
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = value
    return json.dumps(raw, sort_keys=True, separators=(",", ":")) + "\n"


EV = ("evidence",)


@pytest.mark.parametrize("path,value,expected", [
    (EV + ("results", 0, "status"), "failed", "result"),
    (EV + ("results", 3, "status"), "unavailable", "completeness"),
    (EV + ("dataset_version",), f"synthetic-{'c' * 64}-{sc.REVISION}", "identity"),
    (EV + ("source",), "olist", "identity"),
    (EV + ("definitions_revision",), "d" * 64, "identity"),
    (EV + ("schema_version",), "dp06b-1", "schema_version"),
    (EV + ("inventory_digest",), "e" * 64, "inventory_mismatch"),
    (EV + ("completeness",), "partial", "completeness"),
    (EV + ("evidence_digest",), "f" * 64, "digest"),
    (EV + ("invocation_id",), "not an id", "identity"),
    (EV + ("results", 0, "evidence_ref"), "test.datapilot.arbitrary", "evidence_ref"),
    (EV + ("results", 0, "evidence_ref"), None, "evidence_ref"),
    (EV + ("models", 0, "evidence_ref"), "model.datapilot.other", "evidence_ref"),
    (("schema_version",), "dp06b-3", "schema_version"),
    (("inventory", "inventory_digest"), "0" * 64, "digest")])
def test_tampered_records_are_rejected(path, value, expected):
    assert code(lambda: q.load_record(mutate(path, value))) == expected


@pytest.mark.parametrize("path,value", [
    (EV + ("batch_id",), "1"), (EV + ("batch_id",), 1.0), (EV + ("batch_id",), True), (EV + ("results", 0, "failure_rows"), "0"),
    (EV + ("results", 0, "failure_rows"), 0.0), (EV + ("reconciliation", 0, "reconciled"), 1),
    (EV + ("reconciliation", 0, "ledger_rows"), "5"), (EV + ("reconciliation", 0, "ledger_rows"), 5.0),
    (EV + ("generated_at",), 5), (EV + ("results", 0, "status"), 1)])
def test_json_values_are_never_coerced(path, value):
    assert code(lambda: q.load_record(mutate(path, value))) == "schema"


def test_unsupported_fields_and_non_canonical_text_are_rejected():
    raw = json.loads(prepare()[2])
    raw["compiled_code"] = fx.SECRET_SQL
    assert code(lambda: q.load_record(json.dumps(raw))) == "schema"
    raw = json.loads(prepare()[2])
    raw["evidence"]["results"][0]["message"] = "x"
    assert code(lambda: q.load_record(json.dumps(raw))) == "schema"
    record = prepare()[2]
    assert code(lambda: q.load_record(record.replace(b",", b", ", 1))) == "not_canonical"
    assert code(lambda: q.load_record(record[:-1] + b" \n")) in ("not_canonical", "malformed")
    assert code(lambda: q.load_record(b'{"a":1,"a":2}')) == "duplicate_key"
    assert code(lambda: q.load_record(b"")) == "malformed"
    huge = json.loads(record)
    huge["evidence"]["results"][0]["reason"] = "x" * (q.MAX_STRING + 1)
    assert code(lambda: q.load_record(json.dumps(huge))) == "oversized"


def test_model_coverage_is_exact():
    inventory, ev, _ = prepare()

    def reseal(**kw):
        return q.seal_evidence(**{**{k: getattr(ev, k) for k in q.PublicationEvidence.model_fields if k != "evidence_digest"}, **kw})

    assert code(lambda: q.validate_evidence(reseal(models=ev.models[1:], completeness="complete"), inventory)) == "model_inventory"
    extra = q.ModelExecution(object_id="gold.unexpected", status="success", evidence_ref="model.datapilot.unexpected")
    assert code(lambda: q.validate_evidence(reseal(models=tuple(sorted((*ev.models, extra), key=lambda m: m.object_id))), inventory)) == "model_inventory"
    assert code(lambda: q.validate_evidence(reseal(models=(ev.models[0], *ev.models)), inventory)) == "duplicate_model"
    swapped = ev.models[0].model_copy(update={"evidence_ref": ev.models[1].evidence_ref})
    assert code(lambda: q.validate_evidence(reseal(models=(swapped, *ev.models[1:])), inventory)) == "evidence_ref"


def test_duplicate_and_unordered_results_are_rejected():
    inventory, ev, _ = prepare()
    dup = ev.model_copy(update={"results": (ev.results[0], *ev.results)})
    assert code(lambda: q.validate_evidence(dup, inventory)) == "duplicate_check"
    assert code(lambda: q.validate_evidence(ev.model_copy(update={"results": tuple(reversed(ev.results))}), inventory)) == "duplicate_check"


def test_a_consistent_reseal_validates_but_differs():
    _, ev, _ = prepare()
    forged = q.seal_evidence(**{**{k: getattr(ev, k) for k in q.PublicationEvidence.model_fields if k != "evidence_digest"},
                                "invocation_id": "33333333-3333-4333-8333-333333333333"})
    assert q.validate_evidence(forged, INV).evidence_digest != ev.evidence_digest  # integrity, not authenticity


def test_retained_inventory_is_never_reinterpreted_with_a_newer_one():
    inventory, ev, record = prepare()
    changed = list(inventory.checks)
    changed[0] = changed[0].model_copy(update={"definition": "A later wording."})
    newer = q.seal_inventory(changed, inventory.models)
    assert newer.inventory_digest != inventory.inventory_digest
    assert code(lambda: q.validate_evidence(ev, newer)) == "inventory_mismatch"  # evidence belongs to its own inventory
    assert q.load_record(record)[0] == inventory  # the record carries, and is loaded with, the inventory that produced it


# ------------------------------------------------------------- summary & catalog association

def test_summary_denominators_never_count_unavailable_as_passed():
    s = q.summarize(q.merged(INV, None, reason="not_retained"))
    assert s["declared"] == 59 and s["by_status"]["unavailable"] == 59 and s["by_status"]["passed"] == 0
    assert s["coverage"] == {"executed": 0, "declared": 59} and sum(d["declared"] for d in s["by_dimension"].values()) == 59
    _, ev, _ = prepare()
    s = q.summarize(q.merged(INV, ev))
    assert s["by_status"]["passed"] == 55 and s["by_status"]["unavailable"] == 4 and "score" not in json.dumps(s)


def test_object_claims_associate_checks_with_catalog_objects(cat):
    inventory, ev, _ = prepare()
    claims = q.object_claims(ev, inventory)
    assert set(claims["objects"]) <= {o.id for o in cat.objects}
    assert claims["objects"]["gold.fct_orders"]["model_execution"] == "success"
    assert claims["objects"]["gold.fct_orders"]["checks"]["passed"] > 0
    before = domain.canonical(cat)
    q.object_claims(ev, inventory)
    assert domain.canonical(cat) == before  # the catalog is never changed or elevated


# ------------------------------------------------------------- HTTP (isolated app over the production router)

def client(cat, observe, inventory=INV):
    return TestClient(quality_http.create_app(inventory, cat, observe), raise_server_exceptions=False)


def state_of(response):
    return response.json()["publication"]["evidence"]


def test_summary_with_retained_evidence(cat):
    record = prepare()[2]
    r = client(cat, lambda: sc.snap(cat, record=record)).get("/api/v1/quality")
    body = r.json()
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store" and r.headers["x-request-id"]
    assert body["publication"]["evidence"]["availability"] == "retained" and body["inventory_origin"] == "publication"
    assert body["by_status"]["passed"] == 59 and body["coverage"] == {"executed": 59, "declared": 59}
    assert body["publication"]["dataset"]["dataset_version"] == VERSION


def test_retained_inventory_is_used_not_the_current_one(cat):
    record = prepare()[2]
    older = q.seal_inventory([x for x in INV.checks if x.id != "dq.runtime.coverage_range"], INV.models)
    body = client(cat, lambda: sc.snap(cat, record=record), inventory=older).get("/api/v1/quality").json()
    assert body["inventory_digest"] == INV.inventory_digest and body["declared"] == 59


@pytest.mark.parametrize("kwargs,availability,rejection", [
    ({"installed": False}, "not_installed", None), ({"row": None, "read_failed": True}, "unavailable", "read_failed"),
    ({"row": None}, "not_retained", None)])
def test_degraded_states_are_distinct_and_never_passing(cat, kwargs, availability, rejection):
    r = client(cat, lambda: sc.snap(cat, **kwargs)).get("/api/v1/quality")
    assert r.status_code == 200 and state_of(r)["availability"] == availability and state_of(r)["rejection_code"] == rejection
    assert r.json()["by_status"]["passed"] == 4 and r.json()["by_status"]["unavailable"] == 55  # only runtime observations
    ev = client(cat, lambda: sc.snap(cat, **kwargs)).get("/api/v1/quality/evidence").json()
    assert ev["identity"] is None and ev["models"] == [] and ev["reconciliation_totals"] is None


def test_unobserved_publication_and_secrets(cat):
    def boom():
        raise RuntimeError("db password=hunter2")
    r = client(cat, boom).get("/api/v1/quality")
    assert r.status_code == 200 and state_of(r)["availability"] == "unobserved" and "hunter2" not in r.text
    assert r.json()["by_status"]["unavailable"] == 59 and r.json()["publication"]["dataset"] is None
    assert client(cat, None).get("/api/v1/quality").status_code == 200


def test_invalid_evidence_is_never_shown_and_is_not_confused_with_absence(cat):
    record = prepare()[2]
    text = record.decode()
    ineligible = q.canonical(q.RetainedRecord(schema_version=q.SCHEMA_VERSION, inventory=INV,
                                              evidence=evidence(fx.run_results(failed=("daily",))))).decode() + "\n"
    good_row = fx.snapshot_row(record)
    cases = {
        "stale_or_foreign": lambda: sc.snap(cat, f"synthetic-{'9' * 64}-{sc.REVISION}", record=record),
        "digest": lambda: sc.snap(cat, row={**good_row, "record": text.replace('"passed"', '"failed"', 1)}),
        "not_eligible": lambda: sc.snap(cat, row=fx.snapshot_row(ineligible)),
        "envelope_mismatch": lambda: sc.snap(cat, row={**good_row, "evidence_digest": "0" * 64}),
        "envelope_malformed": lambda: sc.snap(cat, row={"dataset_version": VERSION}),
        "malformed": lambda: sc.snap(cat, row={**good_row, "record": "not json"}),
    }
    for expected, observe in cases.items():
        r = client(cat, observe).get("/api/v1/quality")
        got = state_of(r)
        assert got["availability"] == "invalid", expected
        assert got["rejection_code"] == expected or (expected == "digest" and got["rejection_code"] in ("digest", "result", "completeness")), (expected, got)
        assert r.json()["by_status"]["passed"] == 4 and got["evidence_digest"] is None
        assert client(cat, observe).get("/api/v1/quality/evidence").json()["identity"] is None


def test_unknown_schema_version_is_incompatible_not_corrupt(cat):
    record = json.loads(prepare()[2])
    record["schema_version"] = "dp06b-9"
    row = {**fx.snapshot_row(prepare()[2]), "record": json.dumps(record)}
    r = client(cat, lambda: sc.snap(cat, row=row)).get("/api/v1/quality")
    assert state_of(r)["availability"] == "incompatible" and state_of(r)["rejection_code"] == "schema_version"


def test_identity_problems_are_invalid(cat):
    r = client(cat, lambda: sc.snap(cat, "weird")).get("/api/v1/quality")
    assert state_of(r)["availability"] == "invalid" and state_of(r)["rejection_code"].startswith("identity_")


def test_runtime_view_mismatch_is_a_failed_check(cat):
    body = client(cat, lambda: sc.snap(cat, row=None, columns={"reporting.v_dataset": ("wrong",)})).get(
        "/api/v1/quality/checks?status=failed").json()
    assert [i["id"] for i in body["items"]] == ["dq.runtime.columns_v_dataset"]


def test_every_response_carries_publication_identity(cat):
    inventory, ev, record = prepare()
    app = client(cat, lambda: sc.snap(cat, record=record))
    for url in ("/api/v1/quality/checks", "/api/v1/quality/checks/dq.dbt.daily"):
        body = app.get(url).json()
        assert body["dataset_version"] == VERSION and body["evidence_digest"] == ev.evidence_digest
        assert body["evidence_availability"] == "retained"
    assert app.get("/api/v1/quality").json()["publication"]["dataset"]["dataset_version"] == VERSION
    assert app.get("/api/v1/quality/evidence").json()["identity"]["dataset_version"] == VERSION


def test_checks_filters_pagination_and_detail(cat):
    record = prepare()[2]
    app = client(cat, lambda: sc.snap(cat, record=record))
    body = app.get("/api/v1/quality/checks?page_size=10&page=2").json()
    assert body["total_items"] == 59 and len(body["items"]) == 10 and body["page"] == 2
    assert {i["dimension"] for i in app.get("/api/v1/quality/checks?dimension=uniqueness").json()["items"]} == {"uniqueness"}
    items = app.get("/api/v1/quality/checks?object_id=gold.fct_orders&page_size=100").json()["items"]
    assert items and all("gold.fct_orders" in i["objects"] for i in items)
    detail = app.get("/api/v1/quality/checks/dq.dbt.daily").json()
    assert detail["result"]["status"] == "passed" and detail["definition"]["dimension"] == "aggregation_reconciliation"
    assert detail["result"]["evidence_ref"].startswith("test.datapilot.daily")


@pytest.mark.parametrize("url,status", [
    ("/api/v1/quality/checks?page_size=101", 422), ("/api/v1/quality/checks?page=0", 422), ("/api/v1/quality/checks?status=bad", 422),
    ("/api/v1/quality/checks?status=passed&status=failed", 422), ("/api/v1/quality/checks?unknown=1", 422),
    ("/api/v1/quality/checks?object_id=x", 422), ("/api/v1/quality?x=1", 422), ("/api/v1/quality/evidence?x=1", 422),
    ("/api/v1/quality/checks/dq.dbt.nope", 404), ("/api/v1/quality/checks/..%2f..", 404), ("/api/v1/quality/other", 404),
    ("/api/v1/quality/checks/BAD", 422)])
def test_validation_and_not_found_use_one_envelope(cat, url, status):
    r = client(cat, lambda: sc.snap(cat, row=None)).get(url)
    assert r.status_code == status and set(r.json()) == {"error"} and r.json()["error"]["request_id"] == r.headers["x-request-id"]
    assert r.headers["cache-control"] == "no-store"


def test_only_get_and_inventory_unavailable(cat):
    app = client(cat, lambda: sc.snap(cat, row=None))
    for method in ("post", "put", "patch", "delete"):
        r = getattr(app, method)("/api/v1/quality")
        assert r.status_code == 405 and r.headers["allow"] == "GET"
    r = TestClient(quality_http.create_app(None)).get("/api/v1/quality")
    assert r.status_code == 503 and r.json()["error"]["code"] == "DATA_UNAVAILABLE"


def test_evidence_route_exposes_identity_and_reconciliation_only(cat):
    record = prepare()[2]
    body = client(cat, lambda: sc.snap(cat, record=record)).get("/api/v1/quality/evidence").json()
    assert body["reconciliation_totals"]["files"] == 9 and body["reconciliation_totals"]["reconciled_files"] == 9
    assert body["identity"]["invocation_id"] == fx.INVOCATION and len(body["models"]) == 22
    text = json.dumps(body)
    for secret in (fx.SECRET_SQL, fx.SECRET_PATH, "compiled", "adapter"):
        assert secret not in text


def test_production_attach_degrades_only_the_quality_routes(tmp_path, cat):
    from fastapi import FastAPI
    app = FastAPI()
    app.state.catalog = cat
    quality_http.attach(app, tmp_path / "missing.json")
    assert app.state.quality_inventory is None
    bad = tmp_path / "bad.json"
    bad.write_bytes(q.dump_inventory(INV)[:-5])
    quality_http.load(app, bad)
    assert app.state.quality_inventory is None
    good = tmp_path / "good.json"
    good.write_bytes(q.dump_inventory(INV))
    quality_http.load(app, good)
    assert app.state.quality_inventory == INV
    stranger = q.seal_inventory([INV.checks[0].model_copy(update={"objects": ("gold.nope",)}), *INV.checks[1:]], INV.models)
    good.write_bytes(q.dump_inventory(stranger))
    quality_http.load(app, good)
    assert app.state.quality_inventory is None  # associations are validated against the catalog


# ------------------------------------------------------------- integrated contract

def test_routes_are_registered_in_the_production_app_and_contract():
    from backend import api, main
    paths = {r.path for r in api.app.routes}
    assert set(quality_http.PATHS) <= paths and set(quality_http.PATHS) <= set(main.contract["paths"])
    assert {p for p in main.contract["paths"] if p.startswith("/api/v1/quality")} == set(quality_http.PATHS)
    for path in quality_http.PATHS:
        assert list(main.contract["paths"][path]) == ["get"]
    names = main.contract["components"]["schemas"]
    assert all(n.startswith("Quality") for n in names if "quality" in n.lower()) and "QualitySummary" in names


def blocks(text):
    for name, indent in (("paths", 2), ("schemas", 4)):
        begin = " " * indent + quality_http.BEGIN.format(name)
        end = " " * indent + quality_http.END.format(name) + "\n"
        yield name, begin, end, text.split(begin, 1)[1].split(end, 1)[0]


def test_contract_blocks_match_the_implementation():
    import yaml
    fragment = json.loads(json.dumps(sc.fragment(), default=str))
    text = (ROOT / "contracts/openapi.yaml").read_bytes().decode().replace("\r\n", "\n")
    for name, _, _, body in blocks(text):
        assert yaml.safe_load(body) == fragment[name], f"quality {name} drifted"


def test_contract_examples_validate_against_their_schemas():
    from jsonschema import Draft202012Validator, FormatChecker
    from backend import main
    for path in quality_http.PATHS:
        schema = main.contract["paths"][path]["get"]["responses"]["200"]["content"]["application/json"]
        examples = [e["value"] for e in schema.get("examples", {}).values()] + ([schema["example"]] if "example" in schema else [])
        assert examples
        for example in examples:
            Draft202012Validator({**schema["schema"], "components": main.contract["components"]},
                                 format_checker=FormatChecker()).validate(example)
    summary = main.contract["paths"][quality_http.PATHS[0]]["get"]["responses"]["200"]["content"]["application/json"]["examples"]
    assert set(summary) == {"retained_synthetic", "historical_olist", "not_installed", "invalid_evidence", "observation_unavailable"}


def test_existing_analytical_and_catalog_contract_text_is_untouched():
    text = (ROOT / "contracts/openapi.yaml").read_bytes().decode().replace("\r\n", "\n")
    for _, begin, end, body in blocks(text):
        text = text.replace(begin + body + end, "")
    assert "/api/v1/quality" not in text and "Quality" not in text


# ------------------------------------------------------------- Copilot boundary and migration (static regression)

def test_copilot_role_and_operator_do_not_know_the_quality_view():
    role = (ROOT / "infra/copilot_role.sql").read_text(encoding="utf-8")
    operator = (ROOT / "infra/copilot_operator.py").read_text(encoding="utf-8")
    assert "quality" not in role and "quality" not in operator
    assert role.count(" ON gold.") == 3  # exactly the three approved reporting views, column by column
    migration = (ROOT / "infra/quality.sql").read_text(encoding="utf-8")
    assert "copilot" not in migration.lower() and "REVOKE ALL ON gold.v_quality_evidence FROM PUBLIC" in migration


def test_migration_is_additive_idempotent_and_least_privilege():
    sql = (ROOT / "infra/quality.sql").read_text(encoding="utf-8")
    code_lines = "\n".join(line for line in sql.splitlines() if not line.strip().startswith("--"))
    assert code_lines.count("BEGIN;") == 1 and code_lines.count("COMMIT;") == 1 and "ON_ERROR_STOP" in code_lines
    assert "CREATE TABLE IF NOT EXISTS published.quality_evidence" in code_lines
    assert "CREATE OR REPLACE VIEW gold.v_quality_evidence" in code_lines
    assert "GRANT SELECT, INSERT, DELETE ON published.quality_evidence TO datapilot_dbt" in code_lines
    assert "GRANT SELECT ON gold.v_quality_evidence TO datapilot_api" in code_lines
    assert "jsonb" not in code_lines.lower() and "record text NOT NULL" in code_lines
    assert "datapilot_api" not in code_lines.split("CREATE OR REPLACE VIEW")[0]  # no API privilege on the private table
    for forbidden in ("DROP ", "TRUNCATE", "ALTER ROLE", "CREATE ROLE", "ALTER DEFAULT", "UPDATE"):
        assert forbidden not in code_lines


# ------------------------------------------------------------- publisher glue against a recording stub (no database)

class Result:
    def __init__(self, rows):
        self.rows = rows

    def fetchall(self):
        return self.rows

    def fetchone(self):
        return self.rows[0] if self.rows else None


class StubDB:
    """Records what retain_quality sends. The real database behaviour is covered by tests/test_quality_postgres.py."""
    def __init__(self, rows):
        self.rows, self.calls, self.stored = rows, [], None

    def execute(self, query, params=()):
        text = " ".join(str(query).split())
        self.calls.append(text.split(" ")[0])
        if "FROM candidate.reconciliation" in text:
            return Result(self.rows)
        if text.startswith("INSERT INTO published.quality_evidence"):
            self.stored = params
            return Result([])
        if "JOIN published.dataset" in text:
            return Result([(self.stored[4], self.stored[0], self.stored[3])])
        return Result([])


def retain(rows, run=None, db=None):
    from warehouse import gold
    run = run if run is not None else fx.run_results()
    db = db or StubDB(rows)
    gold.retain_quality(db, 1, VERSION, sc.REVISION, json.loads(run), run, fx.manifest_bytes())
    return db


def test_publisher_glue_stores_the_eligible_record_after_replacing_old_evidence():
    db = retain(ROWS)
    assert db.calls == ["SELECT", "DELETE", "INSERT", "SELECT"]
    version, schema, inv_digest, ev_digest, record = db.stored
    inventory, ev = q.load_record(record)
    assert (version, schema, inv_digest, ev_digest) == (VERSION, q.SCHEMA_VERSION, inventory.inventory_digest, ev.evidence_digest)


def test_publisher_glue_refuses_anything_not_eligible_before_writing():
    from warehouse import gold
    for run, rows in ((fx.run_results(failed=("daily",)), ROWS), (fx.run_results(), ROWS[:-1]), (fx.run_results(args=None), ROWS),
                      (fx.run_results(), [(f, a, b, d, False) for f, a, b, d, _ in ROWS])):
        db = StubDB(rows)
        with pytest.raises(q.QualityError):
            gold.retain_quality(db, 1, VERSION, sc.REVISION, json.loads(run), run, fx.manifest_bytes())
        assert db.stored is None and "DELETE" not in db.calls and "INSERT" not in db.calls


def test_publisher_refuses_to_build_without_the_retention_table():
    from warehouse import gold

    class NoTable:
        def execute(self, *args):
            return Result([(None,)])
    with pytest.raises(RuntimeError, match="infra/quality.sql"):
        gold.require_retention(NoTable())


def test_publish_retains_inside_the_publication_transaction_in_order():
    """Structural guard (the behavioural proof is tests/test_quality_postgres.py): retention happens in the SAME
    db.transaction() block, after replace_snapshot and verify_publication, and the build precedes it."""
    import ast
    tree = ast.parse((ROOT / "warehouse/gold.py").read_text(encoding="utf-8"))
    publish = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "publish")
    blocks = [n for n in ast.walk(publish) if isinstance(n, ast.With) and "transaction" in ast.unparse(n.items[0].context_expr)]
    assert len(blocks) == 1
    calls = [ast.unparse(s.value.func) for s in blocks[0].body if isinstance(s, ast.Expr) and isinstance(s.value, ast.Call)]
    assert calls == ["replace_snapshot", "verify_publication", "retain_quality"]
    source = ast.unparse(publish)
    assert source.index("require_retention") < source.index("subprocess.run") < source.index("db.transaction")
    assert "mkdtemp" in source and "rmtree" in source  # invocation-specific artifact directory


# ------------------------------------------------------------- trusted expected inventory

def drop_everywhere(name_part):
    """Remove one node from BOTH the manifest and run_results, as an attacker (or a broken build) would."""
    manifest = copy.deepcopy(fx.MANIFEST)
    uid = next(k for k in manifest["nodes"] if name_part in k)
    del manifest["nodes"][uid]
    run = json.loads(fx.run_results())
    run["results"] = [r for r in run["results"] if r["unique_id"] != uid]
    return json.dumps(run).encode(), fx.manifest_bytes(manifest), uid


@pytest.mark.parametrize("fragment", ["not_null_customers_customer_id", "test.datapilot.daily", "model.datapilot.dim_date"])
def test_removing_a_check_or_model_from_both_artifacts_blocks_publication(fragment):
    run, manifest, uid = drop_everywhere(fragment)
    # self-derived inventory would accept this (58 checks, zero blockers); the trusted one does not
    assert code(lambda: c.prepare(run, manifest, IDENT, fx.gates(), ROWS, INV)) in ("inventory_mismatch", "manifest")


def test_an_unexpected_identity_in_both_artifacts_blocks_publication():
    manifest = copy.deepcopy(fx.MANIFEST)
    uid = next(k for k in manifest["nodes"] if "not_null_customers_customer_id" in k)
    node = manifest["nodes"].pop(uid)
    manifest["nodes"][uid + "x"] = node
    run = json.loads(fx.run_results())
    for r in run["results"]:
        if r["unique_id"] == uid:
            r["unique_id"] = uid + "x"
    assert code(lambda: c.prepare(json.dumps(run).encode(), fx.manifest_bytes(manifest), IDENT, fx.gates(), ROWS, INV)) == "inventory_mismatch"


def test_the_packaged_expected_inventory_matches_the_project_manifest():
    from warehouse import gold
    assert gold.expected_inventory().inventory_digest == INV.inventory_digest  # fixture is a projection of a real dbt parse


def test_packaged_inventory_matches_a_real_dbt_parse(tmp_path):
    import shutil
    import subprocess
    if shutil.which("dbt") is None:
        pytest.skip("dbt is not installed on this host; the CI checks image runs this")
    from warehouse import gold
    env = {"PGHOST": "unused", "PGDATABASE": "unused", "DBT_ENV_SECRET_PASSWORD": "unused", "DP_SCHEMA": "candidate",
           "DBT_SEND_ANONYMOUS_USAGE_STATS": "false", "PATH": __import__("os").environ["PATH"], "HOME": str(tmp_path),
           "DBT_PROFILES_DIR": str(ROOT / "warehouse/dbt"), "DBT_PROJECT_DIR": str(ROOT / "warehouse/dbt")}
    subprocess.run(["dbt", "parse", "--vars", "batch_id: 1", "--no-partial-parse", "--target-path", str(tmp_path / "t"),
                    "--log-path", str(tmp_path / "l")], env=env, check=True, capture_output=True)
    manifest, _ = q.load_json((tmp_path / "t/manifest.json").read_bytes(), c.MAX_MANIFEST, "m")
    assert c.build_inventory(manifest).inventory_digest == gold.expected_inventory().inventory_digest


# ------------------------------------------------------------- bounded artifact reads

def test_artifact_reads_are_bounded_before_parsing(tmp_path):
    big = tmp_path / "big.json"
    big.write_bytes(b" " * 1025)
    assert code(lambda: c.read_bounded(big, 1024)) == "oversized"
    ok = tmp_path / "ok.json"
    ok.write_bytes(b"{}" + b" " * 1022)
    assert c.read_bounded(ok, 1024).startswith(b"{}")
    reads = []

    class Spy:
        def __enter__(self):
            return self
        def __exit__(self, *a):
            return False
        def read(self, n=-1):
            reads.append(n)
            return b"x" * (n if n >= 0 else 10**9)
    import builtins
    real = builtins.open
    builtins.open = lambda *a, **k: Spy()
    try:
        assert code(lambda: c.read_bounded("anything", 100)) == "oversized"
    finally:
        builtins.open = real
    assert reads == [101]  # never an unbounded read


def test_publish_reads_artifacts_only_through_the_bounded_reader():
    source = (ROOT / "warehouse/gold.py").read_text(encoding="utf-8")
    assert source.count("read_bounded(") == 2 and "read_bytes()" not in source.split("def publish")[1]
