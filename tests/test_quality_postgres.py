"""DP-06B-I acceptance: the REAL publisher path (real dbt build, real PostgreSQL, real roles) with synthetic data.

Runs in the CI `checks` service like test_gold/test_catalog_postgres (database initialised by infra/bronze.sql, silver.sql,
gold.sql and quality.sql; roles from the repository bootstrap). It was written without a local database or dbt run
(resource policy), so its first execution is the compatibility acceptance for dbt 1.10.15 artifacts and the retention
transaction. Every publication here uses a unique archive so a later test never meets an `already_published` version.
"""
import json
import os

import psycopg
import pytest
from fastapi.testclient import TestClient

from backend import api, catalog_build, catalog_http as http, quality as q, quality_collect as c, quality_http
from test_silver import fixture
from tests import quality_scenarios as sc
from warehouse import gold
from warehouse.silver import locked_batch

BASE = "/api/v1/quality"
ORIGIN = {"Origin": "http://localhost:5173"}


def api_db():
    return psycopg.connect(user="datapilot_api", password=os.environ["API_PASSWORD"], autocommit=True)


def dbt_db():
    return psycopg.connect(user="datapilot_dbt", password=os.environ["DBT_PASSWORD"], autocommit=True)


def loader_db():
    return psycopg.connect(user="datapilot_loader", password=os.environ["PGPASSWORD"], autocommit=True)


def archive(make_archive, tag):
    """A unique successful Bronze batch (a new canceled order named by `tag`)."""
    return fixture(make_archive, extra_rows={"orders": [f"{tag},001,canceled,2018-01-03 12:00:00,,,,"]})


def state():
    with api_db() as db:
        return (db.execute("select dataset_version from gold.v_dataset").fetchall(),
                db.execute("select dataset_version, evidence_digest from gold.v_quality_evidence").fetchall())


def stored_record():
    with api_db() as db:
        return db.execute("select dataset_version, schema_version, inventory_digest, evidence_digest, record "
                          "from gold.v_quality_evidence").fetchone()


@pytest.fixture
def captured(monkeypatch):
    """The real artifacts of the controlled dbt invocation, seen exactly where the publisher consumes them."""
    seen = {}
    original = gold.retain_quality

    def spy(db, batch_id, version, rev, results, run_results, manifest):
        seen.update(run_results=run_results, manifest=manifest, version=version, batch=batch_id, rev=rev)
        return original(db, batch_id, version, rev, results, run_results, manifest)

    monkeypatch.setattr(gold, "retain_quality", spy)
    return seen


@pytest.fixture(scope="module")
def cat():
    return catalog_build.build_catalog(strict=True)


# ----------------------------------------------------------- successful publication and real artifacts

def test_publication_retains_eligible_evidence_atomically(make_archive, captured):
    batch = archive(make_archive, "qa1")
    assert gold.publish(batch, "synthetic") == "published"
    datasets, evidence = state()
    version, schema, inventory_digest, evidence_digest, record = stored_record()
    assert datasets == [(version,)] == [(captured["version"],)] and evidence == [(version, evidence_digest)]
    inventory, ev = q.load_record(record)  # PostgreSQL text round trip: exact canonical bytes survive
    assert (schema, inventory_digest, evidence_digest) == (q.SCHEMA_VERSION, inventory.inventory_digest, ev.evidence_digest)
    assert ev.dataset_version == version and ev.batch_id == batch and ev.completeness == "complete" and q.blockers(ev, inventory) == []
    assert ev.definitions_revision == captured["rev"] == gold.revision()
    assert [r.source_file for r in ev.reconciliation] == sorted(q.SOURCE_FILES) and all(r.reconciled for r in ev.reconciliation)
    assert record.encode("utf-8") == q.dump_record(inventory, ev)


def test_real_dbt_artifacts_match_what_the_collector_assumes(make_archive, captured):
    batch = archive(make_archive, "qa2")
    gold.publish(batch, "synthetic")
    run, manifest = json.loads(captured["run_results"]), json.loads(captured["manifest"])
    assert run["metadata"]["dbt_schema_version"] == c.RUN_RESULTS_SCHEMA and manifest["metadata"]["dbt_schema_version"] == c.MANIFEST_SCHEMA
    assert run["metadata"]["invocation_id"] == manifest["metadata"]["invocation_id"]
    assert run["metadata"]["dbt_version"] == manifest["metadata"]["dbt_version"] == "1.10.15"
    assert c.batch_of(run) == batch  # whatever representation dbt emits for --vars, it must name this batch
    inventory = c.build_inventory(manifest)
    assert inventory.inventory_digest == sc.INV.inventory_digest  # the synthetic fixture manifest still describes this project
    expected = {m.unique_id for m in inventory.models} | {x.dbt_unique_id for x in inventory.checks if x.dbt_unique_id}
    assert {r["unique_id"] for r in run["results"]} == expected
    for result in run["results"]:
        assert result["status"] in ("success", "pass")
        assert any(step["name"] == "execute" and step["completed_at"] for step in result["timing"])
        if result["unique_id"].startswith("test."):
            assert type(result["failures"]) is int and result["failures"] == 0
    assert all(set(m) >= {"unique_id", "status"} for m in run["results"])


def test_stored_record_contains_no_sql_paths_or_adapter_output(make_archive, captured):
    gold.publish(archive(make_archive, "qa3"), "synthetic")
    record = stored_record()[4]
    for forbidden in ("compiled_code", "adapter_response", "relation_name", "select ", "/tmp", "candidate.", "password"):
        assert forbidden not in record.lower(), forbidden


def test_repeat_publication_keeps_the_original_evidence(make_archive):
    batch = archive(make_archive, "qa4")
    assert gold.publish(batch, "synthetic") == "published"
    before = stored_record()
    with dbt_db() as db:
        recorded = db.execute("select recorded_at from published.quality_evidence").fetchone()
    assert gold.publish(batch, "synthetic") == "already_published"
    assert stored_record() == before
    with dbt_db() as db:
        assert db.execute("select recorded_at from published.quality_evidence").fetchone() == recorded


# ----------------------------------------------------------- every failure rolls back the whole publication

def failing(monkeypatch, how):
    original = c.prepare

    def prepare(run_results, manifest, identity, gates, rows, expected):
        inventory, evidence, record = original(run_results, manifest, identity, gates, rows, expected)
        if how == "collector":
            raise q.QualityError("malformed", "injected collector failure")
        if how == "eligibility":
            return original(run_results, manifest, identity, gates, rows[:-1], expected)
        if how == "identity":  # evidence describing a dataset that is not the one being published
            other = evidence.model_copy(update={"dataset_version": f"synthetic-{'9' * 64}-{identity.definitions_revision}"})
            return inventory, other, record
        if how == "insert":  # violates the table's own constraints
            return inventory, evidence, b"x"
        if how == "reload":  # insertable, but not a loadable record
            return inventory, evidence, b'{"a":1}'
        return inventory, evidence, record

    monkeypatch.setattr(gold.quality_collect, "prepare", prepare)


@pytest.mark.parametrize("how,error,code", [
    ("collector", q.QualityError, "malformed"),
    ("eligibility", q.QualityError, "not_eligible"),
    ("identity", psycopg.errors.ForeignKeyViolation, None),
    ("insert", psycopg.errors.CheckViolation, None),
    ("reload", q.QualityError, "schema")])
def test_failed_attempts_preserve_the_previous_publication_and_evidence(make_archive, monkeypatch, how, error, code):
    assert gold.publish(archive(make_archive, f"qb-{how}-1"), "synthetic") == "published"
    before_state, before = state(), stored_record()
    failing(monkeypatch, how)
    with pytest.raises(error) as failure:
        gold.publish(archive(make_archive, f"qb-{how}-2"), "synthetic")
    if code is not None:
        assert failure.value.code == code
    assert state() == before_state and stored_record() == before  # dataset AND evidence, both unchanged
    q.load_record(stored_record()[4])


def test_existing_validation_failure_still_rolls_back(make_archive, monkeypatch):
    gold.publish(archive(make_archive, "qc1"), "synthetic")
    before_state, before = state(), stored_record()

    def reject(db):
        raise ValueError("injected validation failure")

    monkeypatch.setattr(gold, "verify_publication", reject)
    with pytest.raises(ValueError, match="injected"):
        gold.publish(archive(make_archive, "qc2"), "synthetic")
    assert state() == before_state and stored_record() == before


def test_retention_must_be_installed_before_any_build():
    class NoTable:
        def execute(self, *args):
            class Row:
                def fetchone(self):
                    return (None,)
            return Row()
    with pytest.raises(RuntimeError, match="infra/quality.sql"):
        gold.require_retention(NoTable())


def test_concurrent_publication_is_rejected_and_changes_nothing(make_archive):
    gold.publish(archive(make_archive, "qd1"), "synthetic")
    before_state, before = state(), stored_record()
    batch = archive(make_archive, "qd2")
    with locked_batch(batch):
        with pytest.raises(RuntimeError, match="already running"):
            gold.publish(batch, "synthetic")
    assert state() == before_state and stored_record() == before


# ----------------------------------------------------------- roles and least privilege

def can(db, privilege, relation):
    try:
        return db.execute("select has_table_privilege(current_user, %s, %s)", (relation, privilege)).fetchone()[0]
    except psycopg.errors.Error:
        return False


def test_api_role_reads_only_the_quality_view(make_archive):
    gold.publish(archive(make_archive, "qe1"), "synthetic")
    with api_db() as db:
        assert len(db.execute("select * from gold.v_quality_evidence").fetchall()) == 1
        assert can(db, "SELECT", "gold.v_quality_evidence") and not can(db, "SELECT", "published.quality_evidence")
        for privilege in ("INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"):
            assert not can(db, privilege, "gold.v_quality_evidence") and not can(db, privilege, "published.quality_evidence")
        assert db.execute("select count(*) from pg_auth_members where member = current_user::regrole").fetchone() == (0,)
        for statement in ("select * from published.quality_evidence", "select * from silver.reconciliation",
                          "select * from candidate.reconciliation", "insert into gold.v_quality_evidence select * from gold.v_quality_evidence",
                          "delete from gold.v_quality_evidence", "update gold.v_quality_evidence set record = 'x'",
                          "create table gold.x (a int)"):
            with pytest.raises(psycopg.errors.Error):
                db.execute(statement)


def test_publisher_role_can_replace_but_never_edit_evidence(make_archive):
    gold.publish(archive(make_archive, "qf1"), "synthetic")
    with dbt_db() as db:
        for privilege, expected in (("SELECT", True), ("INSERT", True), ("DELETE", True), ("UPDATE", False), ("TRUNCATE", False),
                                    ("REFERENCES", False), ("TRIGGER", False)):
            assert can(db, privilege, "published.quality_evidence") is expected, privilege
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            db.execute("update published.quality_evidence set record = record")
    with loader_db() as db:
        assert not can(db, "SELECT", "published.quality_evidence") and not can(db, "SELECT", "gold.v_quality_evidence")


# ----------------------------------------------------------- the integrated API on a real publication

@pytest.fixture
def quality_client(cat, tmp_path, make_archive, request):
    batch = archive(make_archive, f"qg-{request.node.name}")
    assert gold.publish(batch, "synthetic") == "published"
    inventory, _ = q.load_record(stored_record()[4])
    path = tmp_path / "quality.inventory.json"
    path.write_bytes(q.dump_inventory(inventory))
    catalog = tmp_path / "catalog.snapshot.json"
    catalog.write_bytes(http.domain.dump_snapshot(cat))
    http.load(api.app, catalog)
    quality_http.load(api.app, path)
    yield TestClient(api.app)


def test_real_application_serves_retained_evidence_from_one_snapshot(quality_client):
    summary = quality_client.get(BASE, headers=ORIGIN).json()
    assert summary["publication"]["evidence"]["availability"] == "retained" and summary["by_status"]["passed"] == 59
    dataset = quality_client.get("/api/v1/dataset").json()["dataset_version"]
    assert summary["publication"]["dataset"]["dataset_version"] == dataset
    evidence = quality_client.get(BASE + "/evidence").json()
    assert evidence["identity"]["dataset_version"] == dataset and evidence["reconciliation_totals"]["files"] == 9
    assert quality_client.get(BASE + "/checks/dq.dbt.daily").json()["result"]["status"] == "passed"
    assert quality_client.get(BASE + "/checks?status=failed").json()["total_items"] == 0


def test_historical_publication_without_evidence_is_not_retained(quality_client):
    with dbt_db() as db:
        db.execute("delete from published.quality_evidence")  # exactly the state of a pre-retention publication
    body = quality_client.get(BASE).json()
    assert body["publication"]["evidence"]["availability"] == "not_retained" and body["by_status"]["passed"] == 4
    assert quality_client.get("/api/v1/dataset").status_code == 200


def test_corrupt_stored_evidence_is_invalid_not_absent(quality_client):
    with dbt_db() as db:
        row = db.execute("select dataset_version, record from published.quality_evidence").fetchone()
        db.execute("delete from published.quality_evidence")
        db.execute("insert into published.quality_evidence (dataset_version, schema_version, inventory_digest, evidence_digest, record) "
                   "values (%s, 'dp06b-2', %s, %s, %s)", (row[0], "0" * 64, "1" * 64, row[1].replace('"passed"', '"failed"', 1)))
    body = quality_client.get(BASE).json()
    assert body["publication"]["evidence"]["availability"] == "invalid" and body["by_status"]["passed"] == 4
    assert quality_client.get("/api/v1/dataset").status_code == 200 and quality_client.get("/api/v1/catalog").status_code == 200


def test_evidence_follows_a_new_publication(quality_client, make_archive):
    first = quality_client.get(BASE + "/checks").json()
    assert gold.publish(archive(make_archive, "qh1"), "synthetic") == "published"
    second = quality_client.get(BASE + "/checks").json()
    assert first["dataset_version"] != second["dataset_version"] and first["evidence_digest"] != second["evidence_digest"]
    assert second["evidence_availability"] == "retained"


def test_a_missing_migration_degrades_only_the_quality_routes(quality_client):
    real = quality_http.observe_quality

    def not_installed():
        snapshot = real()
        return quality_http.Snapshot(snapshot.observation, False)

    app = quality_http.create_app(api.app.state.quality_inventory, api.app.state.catalog, not_installed)
    body = TestClient(app).get(BASE).json()
    assert body["publication"]["evidence"]["availability"] == "not_installed" and body["by_status"]["passed"] == 4
    assert quality_client.get("/api/v1/dataset").status_code == 200


def test_observation_failure_degrades_without_leaking(quality_client, monkeypatch):
    monkeypatch.setenv("API_PASSWORD", "invalid-test-value")
    response = quality_client.get(BASE)
    assert response.status_code == 200 and response.json()["publication"]["evidence"]["availability"] == "unobserved"
    assert "invalid-test-value" not in response.text and quality_client.get("/api/v1/dataset").status_code == 503
