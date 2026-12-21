"""DP-06A-R: the real observation adapter against a disposable synthetic publication, as the restricted API role.
Needs the same database as test_api (CI `checks` service). Skips nothing silently: without PGHOST it errors like test_api."""

import os
import re

import psycopg
import pytest
from fastapi.testclient import TestClient

from backend import api, catalog as domain, catalog_build, catalog_http as http, main
from test_api import client as analytics, dates, published  # noqa: F401  (published is a fixture)
from test_silver import fixture
from warehouse import gold
from warehouse.gold import publish

BASE = "/api/v1/catalog"
VIEWS = {"gold.v_dataset", "gold.v_daily_kpis", "gold.v_daily_category_sales", "gold.v_quality_evidence"}
# DP-06D Phase 3 (infra/pipeline_monitor.sql): installed, the API role holds exactly these three more SELECT grants.
MONITORING = {"gold.v_pipeline_runs", "gold.v_pipeline_attempts", "gold.v_pipeline_status"}


@pytest.fixture(scope="module")
def cat():
    return domain.load_snapshot(domain.dump_snapshot(catalog_build.build_catalog(strict=True)))


def role_connection(user="datapilot_api", password=None):
    return psycopg.connect(user=user, password=password or os.environ["API_PASSWORD"], connect_timeout=2)


def test_observation_is_made_by_the_api_role_and_reports_publication_identity(published, cat):  # noqa: F811
    observation = http.observe_snapshot(cat)()
    with main.snapshot() as (db, meta):
        assert db.execute("select current_user as u").fetchone()["u"] == "datapilot_api"
    assert observation.source == "synthetic" and observation.dataset_version == meta["dataset_version"]
    assert observation.dataset_version == f"synthetic-{meta['dataset_version'].split('-')[1]}-{gold.revision()}"
    assert set(observation.view_columns) == set(domain.OBSERVABLE)
    result = domain.publication_evidence(cat, observation)
    assert result["identity"]["status"] == "recognized" and result["identity"]["published_revision"] == gold.revision()
    assert [v["columns_match"] for v in result["views"]] == [True] * 3


def test_matching_definitions_never_become_verified_execution(published, cat):  # noqa: F811
    result = domain.publication_evidence(cat, http.observe_snapshot(cat)())
    claims = {c["claim"]: c["status"] for c in result["claims"]}
    # The synthetic fixture was published by this checkout's own publisher, so definitions correspond if the worktree is LF.
    # With CRLF sources the raw revision differs: both outcomes are legitimate, neither may establish execution.
    assert claims["definitions_revision_correspondence"] in ("verified", "not_established")
    assert claims["transformation_execution"] == "not_established" and claims["publisher_gate"] == "source_inspected"
    assert result["definitions"] == ("identical" if result["identity"]["published_revision"] == cat.source_revision else "different")


def test_api_role_holds_exactly_the_four_view_grants(published):  # noqa: F811
    with role_connection() as db:
        rows = db.execute("""
            select table_schema || '.' || table_name, privilege_type from information_schema.table_privileges
            where grantee = current_user order by 1, 2""").fetchall()
        monitoring = db.execute("select to_regclass('gold.v_pipeline_status') is not null").fetchone()[0]
        assert {(r[0], r[1]) for r in rows} == {(v, "SELECT") for v in VIEWS | (MONITORING if monitoring else set())}
        assert db.execute("select rolsuper, rolcreatedb, rolcreaterole, rolreplication from pg_roles where rolname = current_user").fetchone() == (False,) * 4
        for relation in ("published.dataset", "published.fct_orders", "bronze.records", "silver.orders", "candidate.orders"):
            try:
                allowed = db.execute("select has_table_privilege(current_user, %s, 'SELECT')", (relation,)).fetchone()[0]
            except psycopg.errors.Error:
                db.rollback()  # relation or schema invisible: also a denial
                allowed = False
            assert allowed is False, relation


@pytest.mark.parametrize("statement", [
    "select * from published.dataset", "select * from published.fct_orders", "select * from bronze.records",
    "insert into gold.v_dataset select * from gold.v_dataset", "create table gold.x (a int)", "create table public.x (a int)"])
def test_unauthorized_direct_access_is_denied_to_the_api_role(published, statement):  # noqa: F811
    with role_connection() as db, pytest.raises(psycopg.errors.Error):
        db.execute(statement)


def test_observation_does_not_change_privileges(published, cat):  # noqa: F811
    def grants():
        with role_connection() as db:
            return db.execute("select table_schema, table_name, privilege_type from information_schema.table_privileges where grantee = current_user order by 1,2,3").fetchall()

    before = grants()
    http.observe_snapshot(cat)()
    assert grants() == before


def test_column_mismatch_is_reported_from_a_mutated_catalog(published, cat):  # noqa: F811
    index = next(i for i, o in enumerate(cat.objects) if o.id == "reporting.v_daily_kpis")
    objects = list(cat.objects)
    objects[index] = objects[index].model_copy(update={"columns": objects[index].columns[:-1]})
    mutated = cat.model_copy(update={"objects": tuple(objects)})
    result = domain.publication_evidence(mutated, http.observe_snapshot(mutated)())
    assert {v["object_id"]: v["columns_match"] for v in result["views"]} == {
        "reporting.v_dataset": True, "reporting.v_daily_kpis": False, "reporting.v_daily_category_sales": True}


def test_observation_failure_degrades_but_static_metadata_is_served(published, cat, monkeypatch):  # noqa: F811
    monkeypatch.setenv("API_PASSWORD", "invalid-test-value")
    client = TestClient(http.create_app(cat, http.observe_snapshot(cat)))
    body = client.get(BASE).json()
    assert body["publication"]["state"] == "not_observed" and body["publication"]["reason"] == "observation_failed"
    assert body["counts"]["objects"] == 50 and "invalid-test-value" not in client.get(BASE).text
    assert client.get(BASE + "/objects/silver.orders").status_code == 200
    assert client.get(BASE + "/objects/reporting.v_dataset").json()["publication"]["state"] == "not_observed"


def test_catalog_responses_follow_a_new_publication(published, make_archive, cat):  # noqa: F811
    client = TestClient(http.create_app(cat, http.observe_snapshot(cat)))
    first = client.get(BASE + "/objects/reporting.v_dataset").json()["publication"]["dataset_version"]
    publish(fixture(make_archive), "synthetic")  # different archive bytes than the fixture
    second = client.get(BASE + "/objects/reporting.v_dataset").json()["publication"]["dataset_version"]
    summary = client.get(BASE).json()["publication"]["dataset"]["dataset_version"]
    assert first != second == summary and re.fullmatch(r"synthetic-[0-9a-f]{64}-[0-9a-f]{64}", second)


def analytical():
    calls = (("dataset", None), ("summary", dates), ("timeseries", {**dates, "grain": "day"}), ("categories", dates))
    return [analytics.get("/api/v1/" + route, params=params).content for route, params in calls]


def test_existing_analytical_responses_are_unchanged_by_the_catalog(published, cat, tmp_path):  # noqa: F811
    before = analytical()
    path = tmp_path / "catalog.snapshot.json"
    path.write_bytes(domain.dump_snapshot(cat))
    http.load(api.app, path)
    for url in (BASE, BASE + "/objects", BASE + "/objects/reporting.v_dataset", BASE + "/lineage"):
        assert analytics.get(url).status_code == 200
    assert analytical() == before and all(b'"error"' not in body for body in before)


@pytest.fixture
def integrated(cat, tmp_path):
    path = tmp_path / "catalog.snapshot.json"
    path.write_bytes(domain.dump_snapshot(cat))
    http.load(api.app, path)
    yield TestClient(api.app)


def test_real_application_observes_through_the_restricted_role(published, integrated, cat):  # noqa: F811
    body = integrated.get(BASE, headers={"Origin": "http://localhost:5173"}).json()
    publication = body["publication"]
    assert publication["state"] == "observed" and publication["reason"] is None
    assert publication["identity"]["status"] == "recognized" and publication["dataset"]["source"] == "synthetic"
    assert [v["columns_match"] for v in publication["views"]] == [True] * 3
    claims = {c["claim"]: c["status"] for c in publication["claims"]}
    assert claims["transformation_execution"] == "not_established" and claims["dataset_identity"] == "observed"
    detail = integrated.get(BASE + "/objects/reporting.v_daily_kpis").json()["publication"]
    assert detail["state"] == "observed" and detail["dataset_version"] == publication["dataset"]["dataset_version"]
    assert integrated.get(BASE + "/objects/silver.orders").json()["publication"]["state"] == "not_observable"


def test_real_application_follows_publication_changes_like_the_dataset_route(published, integrated, make_archive):  # noqa: F811
    first = integrated.get(BASE + "/objects/reporting.v_dataset").json()["publication"]["dataset_version"]
    publish(fixture(make_archive), "synthetic")
    second = integrated.get(BASE + "/objects/reporting.v_dataset").json()["publication"]["dataset_version"]
    assert first != second and integrated.get(BASE).json()["publication"]["dataset"]["dataset_version"] == second
    assert analytics.get("/api/v1/dataset").json()["dataset_version"] == second


def test_real_application_degrades_and_recovers_with_the_database(published, integrated, monkeypatch):  # noqa: F811
    with monkeypatch.context() as patch:
        patch.setenv("API_PASSWORD", "invalid-test-value")
        body = integrated.get(BASE).json()
        assert body["publication"]["reason"] == "observation_failed" and body["counts"]["objects"] == 50
        assert integrated.get(BASE + "/lineage").status_code == 200 and integrated.get("/api/v1/dataset").status_code == 503
    assert integrated.get(BASE).json()["publication"]["state"] == "observed"
