"""DP-06D Phase 3: monitoring of the durable pipeline ledger. Portable: no database, network or Docker.

The warehouse is replaced by doubles that return what the three monitoring views would; the real views, grants and fence are
exercised by tests/test_pipeline_monitor_postgres.py and tests/pipeline_monitor_boundary.sql (PostgreSQL, CI)."""

import logging
import re
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import psycopg
import pytest
import sqlglot
from fastapi.testclient import TestClient

from backend import api, main, observability, pipeline_monitor as pm

ROOT = Path(__file__).resolve().parent.parent
SECRET = "hunter2-secret"
T0 = datetime(2026, 5, 1, 12, 0, tzinfo=UTC)
NOW = T0 + timedelta(hours=1)
VERSION = f"synthetic-{'a' * 64}-{'b' * 64}"
PUBLISHED = T0 + timedelta(minutes=5)
META = {"dataset_version": VERSION, "source": "synthetic", "published_at": PUBLISHED, "currency": "BRL",
        "coverage_start": date(2016, 9, 4), "coverage_end": date(2018, 10, 18),
        "default_start": date(2018, 1, 1), "default_end": date(2018, 10, 18)}
DENIED = ("supervisor_pid", "supervisor_nonce", "fence_digest", "xact_id", "evidence_digest", "recorded_at", "batch_id",
          "exit_code", "definitions_revision", "archive_sha256", "target_dataset_version")


# --------------------------------------------------------------------------- what the views would return

def at(minutes):
    return T0 + timedelta(minutes=minutes)


def run(run_id, state="succeeded", **over):
    finished = None if state == "running" else at(run_id * 10 + 8)
    row = {"run_id": run_id, "source": "synthetic", "state": state, "outcome": "published" if state == "succeeded" else None,
           "error_class": {"failed": "timeout", "interrupted": "orchestrator_lost"}.get(state), "recovered": state == "interrupted",
           "cancel_requested_at": at(run_id * 10 + 2) if state == "cancelled" else None, "started_at": at(run_id * 10),
           "finished_at": finished, "supervision": "held" if state == "running" else "not_applicable",
           "published_dataset_version": None, "published_at": None, "publish_attempt": None, "is_current_publication": False}
    if state == "succeeded" and over.get("outcome", "published") == "published":
        row.update(published_dataset_version=f"synthetic-{run_id:064x}-{'b' * 64}", published_at=at(run_id * 10 + 5), publish_attempt=1)
    row.update(over)
    return row


def attempt(run_id, stage="ingest", number=1, state="succeeded", **over):
    row = {"run_id": run_id, "stage": stage, "attempt": number, "state": state,
           "result": {"succeeded": "loaded" if stage == "ingest" else "published"}.get(state), "error_class": None,
           "started_at": at(run_id * 10 + 1), "finished_at": None if state == "running" else at(run_id * 10 + 4)}
    if state in ("failed", "timed_out", "interrupted"):
        row["error_class"] = "timeout"
    row.update(over)
    return row


def world(*runs, attempts=(), truncated=False, current=(None, None, None)):
    states = [r["state"] for r in runs]
    status = {"schema_version": pm.SCHEMA, "window_max": 50, "window_runs": len(runs) + (50 - len(runs) if truncated else 0),
              "window_truncated": truncated, **{f"runs_{s}": states.count(s) for s in pm.STATES},
              "runs_recovered": sum(r["recovered"] for r in runs),
              "last_success_finished_at": max((r["finished_at"] for r in runs if r["state"] == "succeeded"), default=None),
              "current_dataset_version": current[0], "current_published_at": current[1], "current_run_id": current[2]}
    if truncated:
        status["runs_failed"] += 50 - len(runs)
    return status, list(runs), list(attempts), NOW


def seen(*args, **kw):
    return pm.build(*world(*args, **kw))


# --------------------------------------------------------------------------- normalization and ledger vocabulary

def test_every_run_state_keeps_the_ledger_vocabulary_and_derives_durations():
    out = seen(run(5, "running"), run(4, "interrupted"), run(3, "cancelled"), run(2, "failed"), run(1, "succeeded"))
    assert out["state"] == "observed" and [r["state"] for r in out["runs"]] == ["running", "interrupted", "cancelled", "failed", "succeeded"]
    by_id = {r["run_id"]: r for r in out["runs"]}
    assert by_id[1]["duration_seconds"] == 480.0 and by_id[1]["elapsed_seconds"] is None
    assert by_id[5]["duration_seconds"] is None and by_id[5]["elapsed_seconds"] == (NOW - at(50)).total_seconds()
    assert by_id[4]["recovered"] and by_id[4]["error_class"] == "orchestrator_lost" and by_id[3]["cancel_requested_at"] == at(32)
    assert out["totals"] == {"scope": "recent_window", "running": 1, "succeeded": 1, "failed": 1, "cancelled": 1, "interrupted": 1, "recovered": 1}


def test_attempts_carry_stage_state_result_and_duration_and_a_clock_step_is_not_a_negative_duration():
    out = seen(run(1), attempts=[attempt(1), attempt(1, "publish", 1), attempt(1, "publish", 2, "failed", finished_at=at(5))])
    assert [(a["stage"], a["attempt"], a["state"]) for a in out["runs"][0]["attempts"]] == [("ingest", 1, "succeeded"), ("publish", 1, "succeeded"), ("publish", 2, "failed")]
    assert out["runs"][0]["attempts"][0]["duration_seconds"] == 180.0
    assert out["runs"][0]["attempts"][2]["duration_seconds"] is None  # finished before it started
    assert seen(run(1, started_at=at(9), finished_at=at(1), state="failed"))["runs"][0]["duration_seconds"] is None


def test_empty_ledger_is_empty_not_failed_and_nothing_is_invented():
    out = seen(current=(VERSION, PUBLISHED, None))
    assert out["state"] == "empty" and out["runs"] == [] and out["totals"]["running"] == 0
    view, _ = pm.section(out, NOW, {"database": "ok", "publication": "observed", "meta": META})
    assert view["evidence"] == "observed" and view["runs"] == [] and view["last_success_in_window_finished_at"] is None
    assert view["current_publication"]["attribution"] == "unattributed"  # a publication exists that no run owns


@pytest.mark.parametrize("supervision,age,expected", [
    ("held", 3600, False), ("not_held", 3600, True), ("not_held", 5, None), ("unknown", 3600, None),
    ("not_applicable", 3600, False)])
def test_awaiting_recovery_is_derived_only_when_justified(supervision, age, expected):
    state = "succeeded" if supervision == "not_applicable" else "running"
    start = NOW - timedelta(seconds=age)
    row = run(1, state, supervision=supervision, started_at=start, **({"finished_at": NOW} if state != "running" else {}))
    assert seen(row)["runs"][0]["awaiting_recovery"] is expected


def test_a_run_with_lost_supervision_stays_running_and_is_never_relabelled_interrupted():
    out = seen(run(1, "running", supervision="not_held", started_at=NOW - timedelta(days=2)))
    first = out["runs"][0]
    assert first["state"] == "running" and first["awaiting_recovery"] is True and first["supervision"] == "not_held"
    assert out["totals"]["interrupted"] == 0


def test_cancellation_request_is_visible_on_a_running_run():
    first = seen(run(1, "running", cancel_requested_at=at(3)))["runs"][0]
    assert first["state"] == "running" and first["cancel_requested_at"] == at(3)


@pytest.mark.parametrize("mutate", [
    lambda s, r, a, n: s.update(schema_version="dp06d-m2"),
    lambda s, r, a, n: s.update(window_max=51),
    lambda s, r, a, n: s.update(runs_running=7),  # the counts no longer add up to the window
    lambda s, r, a, n: r[0].update(state="paused"),
    lambda s, r, a, n: r[0].update(source="hospital"),
    lambda s, r, a, n: r[0].update(supervision="maybe"),
    lambda s, r, a, n: r[0].update(supervision="held"),  # a finished run cannot be supervised
    lambda s, r, a, n: r[0].update(started_at=datetime(2026, 1, 1)),  # naive timestamp
    lambda s, r, a, n: r[0].update(error_class="Bad Class!"),
    lambda s, r, a, n: r[0].update(published_at=None),  # a half publication
    lambda s, r, a, n: r[0].update(is_current_publication=True, published_dataset_version=None, published_at=None, publish_attempt=None),
    lambda s, r, a, n: a.append(attempt(99)),  # attempt of a run that was not listed
    lambda s, r, a, n: a.append(attempt(1, "backup")),
    lambda s, r, a, n: a.append(attempt(1, state="exploded")),
    lambda s, r, a, n: a.extend(attempt(1, number=1 + i % 3) for i in range(6)),
    lambda s, r, a, n: s.update(current_run_id=1),  # a run id without an identity
    lambda s, r, a, n: s.update(current_dataset_version=VERSION),  # half an identity
    lambda s, r, a, n: s.update(window_runs=1, window_truncated=True),
])
def test_anything_outside_the_expected_shape_is_incompatible_and_never_interpreted(mutate):
    status, runs, attempts, now = world(run(1, "succeeded"))
    mutate(status, runs, attempts, now)
    with pytest.raises(pm.Incompatible):
        pm.build(status, runs, attempts, now)


def test_more_rows_than_the_response_window_is_incompatible():
    with pytest.raises(pm.Incompatible):
        pm.build(*world(*(run(i) for i in range(12, 0, -1))))


@pytest.mark.parametrize("error", sorted(pm.ERROR_CLASSES))
def test_each_accepted_error_class_is_reported_for_runs_and_attempts(error):
    observed = seen(run(1, "failed", error_class=error), attempts=[attempt(1, state="failed", error_class=error)])
    assert observed["runs"][0]["error_class"] == observed["runs"][0]["attempts"][0]["error_class"] == error


@pytest.mark.parametrize("which", ["run", "attempt"])
def test_an_unknown_error_class_fails_closed(which):
    status, runs, attempts, now = world(run(1, "failed"), attempts=[attempt(1, state="failed")])
    (runs if which == "run" else attempts)[0]["error_class"] = "some_future_class"
    with pytest.raises(pm.Incompatible):
        pm.build(status, runs, attempts, now)


def test_error_allowlist_matches_the_accepted_ledger_domain():
    domain = sql_text("infra/pipeline.sql").split("CREATE DOMAIN pipeline.error_class", 1)[1].split(";", 1)[0]
    assert pm.ERROR_CLASSES == set(re.findall(r"'([a-z0-9_]+)'", domain))


# --------------------------------------------------------------------------- the one database observation

class Rows:
    def __init__(self, rows):
        self.rows = rows

    def fetchone(self):
        return self.rows[0]

    def fetchall(self):
        return list(self.rows)


class FakeDb:
    def __init__(self, data=None, present=(True, True, True), fail=None):
        self.data, self.present, self.fail, self.sql = data, present, fail, []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params=None):
        self.sql.append((sql, params))
        if self.fail and self.fail[0] in sql:
            raise self.fail[1]
        status, runs, attempts, now = self.data or world()
        if sql.startswith("SET"):
            return Rows([])
        if "to_regclass" in sql:
            return Rows([dict(zip(("status", "runs", "attempts"), self.present))])
        if "gold.v_pipeline_status" in sql:
            return Rows([status])
        if "gold.v_pipeline_runs" in sql:
            return Rows(runs[:params[0]])
        if "gold.v_pipeline_attempts" in sql:
            wanted = set(params[0])
            return Rows([a for a in attempts if a["run_id"] in wanted][:params[1]])
        if "clock_timestamp" in sql:
            return Rows([{"now": now}])
        raise AssertionError(sql)


def connecting(monkeypatch, db):
    seen_args = {}

    def connect(**kwargs):
        seen_args.update(kwargs)
        return db
    monkeypatch.setattr(psycopg, "connect", connect)
    monkeypatch.setenv("API_PASSWORD", SECRET)
    return seen_args


def test_the_observation_is_one_read_only_repeatable_read_snapshot_over_the_three_views_only(monkeypatch):
    db = FakeDb(world(run(2, "running"), run(1), attempts=[attempt(2, state="running"), attempt(1)]))
    args = connecting(monkeypatch, db)
    out = pm.observe()
    assert out["state"] == "observed" and [r["run_id"] for r in out["runs"]] == [2, 1]
    assert args["user"] == "datapilot_api" and args["connect_timeout"] == 2
    statements = [sql for sql, _ in db.sql]
    assert statements[0] == "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"
    assert statements[1] == "SET LOCAL statement_timeout = '2s'"
    body = " ".join(statements[2:])
    assert not re.search(r"\b(insert|update|delete|truncate|create|alter|drop|grant|call|do)\b", body, re.I)
    assert set(re.findall(r"\bgold\.[a-z_]+", body)) == {"gold.v_pipeline_status", "gold.v_pipeline_runs", "gold.v_pipeline_attempts"}
    assert "pipeline." not in body.replace("gold.v_pipeline_", "") and "*" not in body
    for name in DENIED:
        assert name not in body
    runs_call = next(p for s, p in db.sql if "FROM gold.v_pipeline_runs" in s)
    assert runs_call == (pm.RUNS,) and "ORDER BY run_id DESC LIMIT" in next(s for s, _ in db.sql if "FROM gold.v_pipeline_runs" in s)
    assert next(p for s, p in db.sql if "FROM gold.v_pipeline_attempts" in s)[1] == pm.RUNS * pm.MAX_ATTEMPTS


def test_not_installed_partial_and_empty_installations(monkeypatch):
    connecting(monkeypatch, FakeDb(present=(False, False, False)))
    assert pm.observe() == {"state": "not_installed", "reason": None}
    connecting(monkeypatch, FakeDb(present=(True, False, True)))
    assert pm.observe()["state"] == "incompatible"
    connecting(monkeypatch, FakeDb(world()))
    assert pm.observe()["state"] == "empty"


@pytest.mark.parametrize("error,state,reason", [
    (psycopg.OperationalError(f"connection refused host=10.0.0.5 password={SECRET}"), "unavailable", "unreachable"),
    (psycopg.errors.QueryCanceled("canceling statement due to statement timeout"), "unavailable", "timeout"),
    (psycopg.errors.InsufficientPrivilege(f"permission denied for view gold.v_pipeline_runs {SECRET}"), "unavailable", "denied"),
    (psycopg.errors.AdminShutdown("terminating connection"), "unavailable", "unreachable"),
    (psycopg.errors.InvalidPassword(f"password authentication failed {SECRET}"), "unavailable", "denied"),
    (psycopg.errors.UndefinedColumn("column x does not exist"), "incompatible", None),
    (psycopg.errors.UndefinedTable("relation does not exist"), "incompatible", None),
    (psycopg.errors.DataError("SELECT 1/0"), "unavailable", "read_failed"),
    (ZeroDivisionError(f"{SECRET}"), "unavailable", "read_failed")])
def test_failures_map_to_fixed_codes_and_never_leak_text(monkeypatch, caplog, error, state, reason):
    caplog.set_level(logging.DEBUG)
    connecting(monkeypatch, FakeDb(world(run(1)), fail=("v_pipeline_runs", error)))
    out = pm.observe()
    assert (out["state"], out["reason"]) == (state, reason)
    assert SECRET not in repr(out) and "10.0.0.5" not in repr(out)
    assert all(SECRET not in r.getMessage() and "10.0.0.5" not in r.getMessage() for r in caplog.records)


def test_connection_refusal_and_missing_credentials_are_unreachable(monkeypatch):
    def refuse(**kwargs):
        raise psycopg.OperationalError(f"password={SECRET}")
    monkeypatch.setattr(psycopg, "connect", refuse)
    monkeypatch.setenv("API_PASSWORD", SECRET)
    assert pm.observe() == {"state": "unavailable", "reason": "unreachable"}
    monkeypatch.delenv("API_PASSWORD")
    assert pm.observe() == {"state": "unavailable", "reason": "unreachable"}


def test_an_invalid_snapshot_is_incompatible_not_a_crash(monkeypatch):
    status, runs, attempts, now = world(run(1))
    runs[0]["state"] = "paused"
    connecting(monkeypatch, FakeDb((status, runs, attempts, now)))
    assert pm.observe() == {"state": "incompatible", "reason": None}


# --------------------------------------------------------------------------- publication attribution

PROBE = {"database": "ok", "publication": "observed", "meta": META}


def owner_run(**over):
    return run(3, published_dataset_version=VERSION, published_at=PUBLISHED, publish_attempt=1, is_current_publication=True, **over)


def attributed():
    return seen(owner_run(), run(2), current=(VERSION, PUBLISHED, 3))


def test_attributed_publication_reports_run_and_complete_identity():
    view, mismatch = pm.section(attributed(), NOW, PROBE)
    assert not mismatch and view["current_publication"] == {"attribution": "attributed", "run_id": 3, "dataset_version": VERSION, "published_at": PUBLISHED}
    assert [r["publication"]["is_current"] for r in view["runs"]] == [True, False]


def test_already_current_historical_and_manual_publications_stay_distinct():
    already = run(4, outcome="already_current")
    historical = run(2)  # published once, replaced since
    view, _ = pm.section(seen(already, owner_run(), historical, current=(VERSION, PUBLISHED, 3)), NOW, PROBE)
    by_id = {r["run_id"]: r for r in view["runs"]}
    assert by_id[4]["outcome"] == "already_current" and by_id[4]["publication"] is None
    assert by_id[3]["publication"]["is_current"] is True and by_id[2]["publication"]["is_current"] is False
    manual, _ = pm.section(seen(historical, current=(VERSION, PUBLISHED, None)), NOW, PROBE)
    assert manual["current_publication"]["attribution"] == "unattributed" and manual["current_publication"]["run_id"] is None
    assert manual["runs"][0]["publication"]["is_current"] is False


def test_a_full_window_without_an_owner_cannot_claim_the_publication_is_manual():
    view, _ = pm.section(seen(*(run(i) for i in range(12, 2, -1)), truncated=True, current=(VERSION, PUBLISHED, None)), NOW, PROBE)
    assert view["current_publication"]["attribution"] == "outside_window" and view["window"]["truncated"] is True


def test_the_same_dataset_version_with_another_published_at_is_not_the_same_publication():
    """A manual republish of an older version keeps its dataset_version but gets a new published_at (T2)."""
    republished = {**PROBE, "meta": {**META, "published_at": PUBLISHED + timedelta(hours=3)}}
    view, mismatch = pm.section(attributed(), NOW, republished)
    assert mismatch and view["current_publication"]["attribution"] == "publication_changed"
    assert view["current_publication"]["dataset_version"] is None and all(r["publication"] is None or r["publication"]["is_current"] is None for r in view["runs"])
    # and the other direction: ledger saw the republished identity, the light probe still shows the first one
    assert pm.attribute(seen(run(2), current=(VERSION, PUBLISHED + timedelta(hours=3), None)), PROBE) == ("publication_changed", True)


def test_a_target_version_alone_never_attributes_anything():
    """A run whose publication carries the current dataset_version but another published_at is not current, whatever its target."""
    stale = run(3, published_dataset_version=VERSION, published_at=PUBLISHED - timedelta(days=1), publish_attempt=1)
    view, _ = pm.section(seen(stale, current=(VERSION, PUBLISHED, None)), NOW, PROBE)
    assert view["current_publication"]["attribution"] == "unattributed" and view["runs"][0]["publication"]["is_current"] is False


@pytest.mark.parametrize("probe,ledger_current,expected,mismatch", [
    (PROBE, (None, None, None), "publication_changed", True),  # the probe sees a publication the ledger snapshot did not
    ({"database": "ok", "publication": "missing", "meta": None}, (None, None, None), "no_publication", False),
    ({"database": "ok", "publication": "missing", "meta": None}, (VERSION, PUBLISHED, None), "publication_changed", True),
    ({"database": "failed", "publication": "unknown", "meta": None}, (VERSION, PUBLISHED, 3), "unobserved", False),
    (None, (VERSION, PUBLISHED, 3), "unobserved", False)])
def test_publication_that_cannot_be_tied_is_withheld(probe, ledger_current, expected, mismatch):
    run_id = ledger_current[2]
    runs = [owner_run()] if run_id else [run(1)]
    view, flagged = pm.section(seen(*runs, current=ledger_current), NOW, probe)
    assert (view["current_publication"]["attribution"], flagged) == (expected, mismatch)
    assert view["current_publication"]["run_id"] is None
    if expected != "no_publication":  # is_current belongs to another instant than the response, so it is withheld
        assert all(r["publication"] is None or r["publication"]["is_current"] is None for r in view["runs"])
    assert view["runs"] and view["totals"]  # the run history is not publication-scoped and stays reported


@pytest.mark.parametrize("observation", [{"state": "not_installed", "reason": None}, {"state": "incompatible", "reason": None},
                                         {"state": "unavailable", "reason": "timeout"}, None, {"state": "bogus"}])
def test_unobserved_ledger_states_report_nothing_as_health_or_failure(observation):
    view, mismatch = pm.section(observation, NOW, PROBE)
    assert not mismatch and view["evidence"] == "unavailable" and view["runs"] == [] and view["totals"] is None
    assert view["current_publication"]["attribution"] == "unobserved" and view["state"] in pm.LEDGER_STATES
    assert view["reason"] in (None, *pm.REASONS)


# --------------------------------------------------------------------------- Prometheus families

def series(view):
    return [(name, labels, value) for name, _, _, samples in pm.families(view) for labels, value in samples]


def test_series_count_is_fixed_whatever_the_ledger_holds():
    busy_window = [run(i, "failed", error_class=error) for i, error in zip(range(10, 1, -1), sorted(pm.ERROR_CLASSES))] + [run(1)]
    attempts = [attempt(10, stage, n, "failed") for stage in ("ingest", "publish") for n in (1, 2)]
    busy, _ = pm.section(seen(*busy_window, attempts=attempts, truncated=True, current=(VERSION, PUBLISHED, None)), NOW, PROBE)
    quiet, _ = pm.section(seen(run(1)), NOW, PROBE)
    empty, _ = pm.section(seen(current=(VERSION, PUBLISHED, None)), NOW, PROBE)
    down, _ = pm.section(None, NOW, PROBE)
    assert len(series(busy)) == 43  # the documented maximum: the most a ledger can ever add
    assert len(series(quiet)) <= 43 and len(series(empty)) < 43 and len(series(down)) == 11  # fixed whatever the ledger holds


def seen_view_with_everything():
    view, _ = pm.section(seen(run(2, "running", cancel_requested_at=at(3)), run(1), attempts=[attempt(2, state="running")], current=(VERSION, PUBLISHED, None)), NOW, PROBE)
    return view


def test_labels_are_fixed_enumerations_and_no_identifier_ever_reaches_a_metric():
    view, _ = pm.section(seen(owner_run(), run(2, "failed", error_class="dbt_exit_2"),
                              attempts=[attempt(3, "publish")], current=(VERSION, PUBLISHED, 3)), NOW, PROBE)
    allowed = {"state": set(pm.LEDGER_STATES) | set(pm.STATES) | set(pm.ATTEMPT_STATES) | set(pm.ATTRIBUTIONS), "component": set(pm.STAGES)}
    for name, labels, value in series(view):
        assert name.startswith("datapilot_orchestration_") and not name.startswith("datapilot_pipeline_")
        for key, label in labels:
            assert label in allowed[key], (name, key, label)
        assert isinstance(value, (int, float)) and not isinstance(value, bool)
    text = repr(series(view))
    for forbidden in (VERSION, "dbt_exit_2", "synthetic-"):
        assert forbidden not in text


def test_gauges_are_absent_not_zero_when_the_fact_is_not_established():
    down, _ = pm.section({"state": "unavailable", "reason": "timeout"}, NOW, PROBE)
    assert {n for n, *_ in series(down)} == {"datapilot_orchestration_ledger_state", "datapilot_orchestration_current_publication_attribution"}
    running, _ = pm.section(seen(run(1, "running", supervision="unknown")), NOW, PROBE)
    names = {n for n, *_ in series(running)}
    assert "datapilot_orchestration_latest_run_awaiting_recovery" not in names  # unknown supervision: not established
    assert "datapilot_orchestration_latest_run_finished_timestamp_seconds" not in names
    assert "datapilot_orchestration_latest_run_duration_seconds" not in names
    assert "datapilot_orchestration_last_success_in_window_timestamp_seconds" not in names
    lost, _ = pm.section(seen(run(1, "running", supervision="not_held", started_at=at(-600))), NOW, PROBE)
    assert ("datapilot_orchestration_latest_run_awaiting_recovery", (), 1) in series(lost)


def test_window_counts_are_labelled_as_the_window_never_as_a_lifetime():
    names = {n for n, *_ in series(seen_view_with_everything())}
    assert "datapilot_orchestration_window_runs" in names and not any("lifetime" in n or n.endswith("runs_total") for n in names)
    assert seen_view_with_everything()["totals"]["scope"] == "recent_window"


# --------------------------------------------------------------------------- the application (DP-06C compatibility)

@pytest.fixture
def app(monkeypatch):
    monkeypatch.setattr(observability, "metrics", observability.Metrics())
    monkeypatch.setenv("API_PASSWORD", SECRET)
    monkeypatch.delenv("OPS_ALLOWED_HOSTS", raising=False)
    for name in ("catalog", "quality_inventory"):
        monkeypatch.setattr(api.app.state, name, None, raising=False)
    ops = api.app.state.ops
    for cache in (ops.light, ops.heavy, ops.orchestration):
        monkeypatch.setattr(cache, "ttl", 0)
        cache.clear()
        cache._stale = False

    @contextmanager
    def snapshot(params=None):
        yield None, META
    monkeypatch.setattr(main, "snapshot", snapshot)
    yield api.app
    for cache in (ops.light, ops.heavy, ops.orchestration):
        cache.clear()


@pytest.fixture
def client(app):
    return TestClient(app, base_url="http://localhost:8000", raise_server_exceptions=False)


def serve_ledger(monkeypatch, observation, calls=None):
    def observe():
        if calls is not None:
            calls.append(1)
        if isinstance(observation, Exception):
            raise observation
        return observation
    monkeypatch.setattr(pm, "observe", observe)


def test_status_gains_one_additive_key_and_every_dp06c_key_keeps_its_meaning(client, monkeypatch):
    serve_ledger(monkeypatch, attributed())
    body = client.get("/ops/status").json()
    assert list(body) == ["generated_at", "evidence_legend", "readiness", "process", "http", "publication", "quality", "pipeline",
                          "orchestration", "components"]
    assert set(body["evidence_legend"]) == {"observed", "historical", "unavailable", "process_local"}
    assert set(body["pipeline"]) == {"evidence", "observed_at", "dataset_version", "last_run", "reason", "history"}
    assert body["pipeline"]["history"].startswith("unavailable") and "orchestration" in body["pipeline"]["history"]
    assert "no run history exists" not in body["pipeline"]["history"]
    section = body["orchestration"]
    assert section["evidence"] == "observed" and section["state"] == "observed"
    assert section["current_publication"]["attribution"] == "attributed" and section["current_publication"]["run_id"] == 3
    assert section["runs"][0]["run_id"] == 3 and section["totals"]["scope"] == "recent_window"
    assert set(body["components"]) == {"catalog", "quality_inventory", "forecasting_lab", "copilot"}  # no new component entry


def test_existing_metric_families_keep_their_names_and_the_dbt_evidence_family_is_unrelated(client, monkeypatch):
    serve_ledger(monkeypatch, attributed())
    text = client.get("/metrics").text
    for name in ("datapilot_process_start_time_seconds", "datapilot_http_requests_total", "datapilot_http_request_duration_seconds",
                 "datapilot_database_errors_total", "datapilot_observability_errors_total", "datapilot_ready", "datapilot_database_up",
                 "datapilot_publication_observed", "datapilot_publication_published_timestamp_seconds", "datapilot_quality_evidence_state",
                 "datapilot_quality_checks", "datapilot_pipeline_last_run_duration_seconds"):
        assert f"# TYPE {name} " in text
    assert "datapilot_orchestration_ledger_state{state=\"observed\"} 1" in text
    assert 'datapilot_orchestration_current_publication_attribution{state="attributed"} 1' in text
    assert re.search(r"^datapilot_orchestration_latest_run_state\{state=\"succeeded\"\} 1$", text, re.M)
    labels = set(re.findall(r"([a-z_]+)=\"", "\n".join(l for l in text.splitlines() if l.startswith("datapilot_orchestration_"))))
    assert labels <= {"state", "component"}


@pytest.mark.parametrize("retained", [False, True])
def test_acceptance_compatibility_checks_the_real_asgi_contract(client, monkeypatch, retained):
    from infra.dp06d_monitor_acceptance import legacy_metric_problems, legacy_status_problems, response_problems

    serve_ledger(monkeypatch, attributed())
    if retained:
        monkeypatch.setattr(observability, "probe_evidence", lambda app: {
            "identity": (VERSION, PUBLISHED), "availability": "retained", "lab": {"state": "missing"},
            "summary": {"declared": 1, "by_status": {"passed": 1}, "coverage": {"declared": 1, "executed": 1}},
            "pipeline": {"started_at": PUBLISHED - timedelta(seconds=2), "recorded_at": PUBLISHED,
                         "duration_seconds": 2.0, "models": {"success": 1}, "completeness": "complete"},
        })
    status = client.get("/ops/status")
    metrics = client.get("/metrics")
    assert not legacy_status_problems(status.json())
    assert not legacy_metric_problems(metrics.text, status.json())
    for path in ("/ops/status", "/metrics", "/readyz", "/livez"):
        for headers, query, expected in (({}, "", 200), ({"Origin": "http://localhost:5173"}, "", 404), ({}, "?x=1", 422)):
            reply = client.get(path + query, headers=headers)
            assert not response_problems(path, (reply.status_code, reply.headers, reply.text), (expected,))


@pytest.mark.parametrize("observation", [{"state": "unavailable", "reason": "unreachable"}, RuntimeError(SECRET), None])
def test_a_monitoring_failure_never_changes_readiness_or_analytics(client, monkeypatch, observation):
    serve_ledger(monkeypatch, observation)
    ready = client.get("/readyz")
    assert ready.status_code == 200 and ready.json()["status"] == "degraded" and ready.json()["checks"] == {"database": "ok", "publication": "observed"}
    assert client.get("/api/v1/dataset").status_code == 200
    body = client.get("/ops/status")
    assert body.status_code == 200 and body.json()["orchestration"]["evidence"] == "unavailable"
    assert body.json()["orchestration"]["state"] == "unavailable"
    assert client.get("/metrics").status_code == 200
    assert SECRET not in body.text and SECRET not in client.get("/metrics").text


def test_liveness_and_readiness_never_read_the_ledger(client, monkeypatch):
    serve_ledger(monkeypatch, AssertionError("the ledger was read by a probe"))
    assert client.get("/livez").status_code == 200 and client.get("/readyz").status_code == 200
    assert client.get("/api/v1/dataset").status_code == 200


def test_the_ledger_is_observed_once_per_ttl_whatever_the_scrape_rate(client, app, monkeypatch):
    calls = []
    serve_ledger(monkeypatch, attributed(), calls)
    monkeypatch.setattr(app.state.ops.orchestration, "ttl", 60)
    app.state.ops.orchestration.clear()
    for _ in range(10):
        client.get("/ops/status")
        client.get("/metrics")
    assert len(calls) == 1


def test_a_publication_change_withholds_attribution_and_refreshes_each_cache_once_per_floor(client, app, monkeypatch):
    calls = []
    serve_ledger(monkeypatch, attributed(), calls)
    ops = app.state.ops
    monkeypatch.setattr(ops.orchestration, "ttl", 60)
    ops.orchestration.clear()
    first = client.get("/ops/status").json()["orchestration"]
    assert first["current_publication"]["attribution"] == "attributed"
    newer = {**META, "published_at": PUBLISHED + timedelta(hours=1)}

    @contextmanager
    def snapshot(params=None):
        yield None, newer
    monkeypatch.setattr(main, "snapshot", snapshot)
    ops.light.clear()
    changed = client.get("/ops/status").json()["orchestration"]
    assert changed["current_publication"]["attribution"] == "publication_changed"
    assert changed["current_publication"]["dataset_version"] is None and changed["runs"]
    assert ops.orchestration._stale and ops.light._stale  # both refresh, but never sooner than their 2 s floor
    for _ in range(5):
        client.get("/ops/status")
    assert len(calls) == 1  # the floor holds: no stream of observations


def test_an_outage_after_a_good_observation_never_serves_the_old_ledger(client, monkeypatch):
    serve_ledger(monkeypatch, attributed())
    assert client.get("/ops/status").json()["orchestration"]["runs"]
    serve_ledger(monkeypatch, {"state": "unavailable", "reason": "unreachable"})
    after = client.get("/ops/status").json()["orchestration"]
    assert after["state"] == "unavailable" and after["runs"] == [] and after["totals"] is None
    metrics = client.get("/metrics").text
    assert "datapilot_orchestration_latest_run_state{" not in "\n".join(l for l in metrics.splitlines() if not l.startswith("#"))


def test_database_error_counter_keeps_its_dp06c_meaning(client, monkeypatch):
    connecting(monkeypatch, FakeDb(fail=("v_pipeline_status", psycopg.errors.QueryCanceled("x"))))  # the real reader, against a double
    body = client.get("/ops/status").json()["orchestration"]
    assert (body["state"], body["reason"]) == ("unavailable", "timeout")
    assert observability.metrics.snapshot()[2] == 0  # ledger read errors are the orchestration state, not datapilot_database_errors_total


def test_exposure_guard_applies_to_the_new_section(client, monkeypatch):
    serve_ledger(monkeypatch, attributed())
    assert client.get("/ops/status", headers={"Host": "evil.example"}).status_code == 404
    assert client.get("/ops/status", headers={"Origin": "http://localhost:5173"}).status_code == 404
    assert client.get("/ops/status", headers={"X-Forwarded-For": "10.0.0.1"}).status_code == 404
    assert client.get("/ops/status?x=1").status_code == 422
    assert client.get("/ops/status").status_code == 200
    assert client.get("/openapi.json").json() == main.contract and "/ops/status" not in main.contract["paths"]


def test_nothing_sensitive_reaches_json_metrics_or_logs(client, monkeypatch, caplog):
    caplog.set_level(logging.DEBUG)
    serve_ledger(monkeypatch, attributed())
    texts = [client.get("/ops/status").text, client.get("/metrics").text]
    texts.append("\n".join(observability.JsonFormatter().format(r) for r in caplog.records if r.name.startswith(("backend", "datapilot"))))
    for text in texts:
        for name in DENIED:
            assert name not in text
        for needle in ("fence", "nonce", "pg_locks", "supervisor_", SECRET):
            assert needle not in text


# --------------------------------------------------------------------------- the SQL, statically (PostgreSQL proves the rest)

def sql_text(name="infra/pipeline_monitor.sql"):
    return (ROOT / name).read_text(encoding="utf-8")


def sql_code(name="infra/pipeline_monitor.sql"):
    return "\n".join(line.split("--", 1)[0] for line in sql_text(name).splitlines())


def views():
    return {s.this.sql(): s for s in (sqlglot.parse_one(m, read="postgres") for m in re.findall(r"CREATE OR REPLACE VIEW .*?;", sql_code(), re.S))}


def test_view_columns_are_exactly_the_allowlist_the_reader_names():
    found = {name: tuple(tree.expression.named_selects) for name, tree in views().items()}
    assert found == {"gold.v_pipeline_status": pm.STATUS_COLUMNS, "gold.v_pipeline_runs": pm.RUN_COLUMNS,
                     "gold.v_pipeline_attempts": pm.ATTEMPT_COLUMNS}
    assert set(found) == set(pm.VIEWS)
    assert not set(DENIED) & {c for cols in found.values() for c in cols}
    assert not set(DENIED) & (set(pm.STATUS_COLUMNS) | set(pm.RUN_COLUMNS) | set(pm.ATTEMPT_COLUMNS))


def test_install_script_is_atomic_additive_and_grants_exactly_three_selects_to_the_api_role():
    code = sql_code()
    assert code.index("BEGIN;") < code.index("CREATE OR REPLACE VIEW") < code.index("COMMIT;") and code.count("COMMIT;") == 1
    assert "\\set ON_ERROR_STOP on" in code
    assert len(re.findall(r"\bsecurity_barrier = true\b", code)) == 3
    grants = re.findall(r"^\s*(GRANT\b[^;]*;)", code, re.I | re.M)
    assert len(grants) == 1 and re.fullmatch(r"GRANT SELECT ON gold\.v_pipeline_runs, gold\.v_pipeline_attempts, gold\.v_pipeline_status TO datapilot_api;", grants[0])
    for forbidden in ("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION", "SECURITY DEFINER", "ALTER ROLE", "CREATE ROLE", "ALTER TABLE",
                      "CREATE TABLE", "CREATE TRIGGER", "DROP ", "TRUNCATE ", "GRANT USAGE", "datapilot_copilot", "datapilot_pipeline",
                      "pipeline.supervised", "pipeline.fence", "ALTER DEFAULT PRIVILEGES"):
        assert forbidden.lower() not in code.lower(), forbidden
    assert not re.search(r"GRANT[^;]*(EXECUTE|ALL)", code, re.I)


def test_supervision_is_inline_over_pg_locks_with_the_phase_1a_matching_and_calls_no_pipeline_function():
    code = sql_code()
    assert "pipeline.supervised" not in code
    for part in ("k.locktype = 'advisory'", "k.granted", "k.pid = r.supervisor_pid", "pg_catalog.current_database()", "k.objsubid = 2",
                 "k.classid = 71004::oid", "k.objid = r.run_id::oid", "k.objsubid = 1", "r.supervisor_nonce", "pg_catalog.pg_is_in_recovery()"):
        assert part in code, part
    reference = sql_code("infra/pipeline.sql")  # Phase 1a, unchanged: the two expressions must agree on every condition
    for part in ("k.locktype = 'advisory'", "k.granted", "k.pid = r.supervisor_pid", "k.objsubid = 2", "k.classid = 71004::oid",
                 "k.objid = r.run_id::oid", "k.objsubid = 1", "r.supervisor_nonce"):
        assert part in reference, part
    # the supervision text never exposes the pid, the nonce or a lock row
    assert re.search(r"'held'\s*ELSE 'not_held'\s*END AS supervision", code)


def test_every_view_is_bounded_deterministically_and_nothing_scans_the_whole_ledger():
    code = sql_code()
    reads = re.findall(r"FROM pipeline\.runs\b", code)
    bounded = re.findall(r"FROM pipeline\.runs\b[^()]*?ORDER BY [a-z.]*run_id DESC LIMIT (?:50|51)\b", code)
    assert len(reads) == len(bounded) == 5  # every read of the ledger is a primary-key-ordered LIMIT
    assert code.count("FROM pipeline.stage_attempts") == 1 and "LIMIT 5" in code.split("FROM pipeline.stage_attempts")[1].split(";")[0]
    assert not re.search(r"count\(\*\)\s+FROM\s+pipeline\.", code)  # no unbounded aggregate
    assert "published.dataset" in code and "FROM pipeline.publications" in code


def test_rollback_removes_only_the_three_views_and_keeps_the_ledger():
    code = sql_code("infra/pipeline_monitor_rollback.sql")
    statements = [t.strip() for t in code.replace("\\set ON_ERROR_STOP on", "").split(";") if t.strip()]
    assert statements == ["BEGIN", "DROP VIEW IF EXISTS gold.v_pipeline_status, gold.v_pipeline_attempts, gold.v_pipeline_runs", "COMMIT"]
    assert "CASCADE" not in code.upper()
