"""DP-06D Phase 3: the monitoring views (infra/pipeline_monitor.sql) and the real reader on a real PostgreSQL.

Runs in the CI `checks` service after infra/pipeline.sql AND infra/pipeline_monitor.sql are applied. It never skips: if the
monitoring views are not installed, every test here fails. It was written without a local database (resource policy), so its
first CI run is the acceptance of the SQL it exercises. The ledger is driven through the real writer role and the real
publication fence by the Phase 1a helpers; the monitor only ever reads, through the restricted API role.

The module name starts with `test_pipeline` on purpose: the CI step that fails the job on a skipped pipeline test covers it.
The 55-run window test is LAST: the ledger is append-only, so it leaves a ledger that exceeds the window for later tests.
"""
import hashlib
import os
import secrets
from datetime import UTC, datetime
from pathlib import Path

import psycopg
import pytest

from backend import pipeline_monitor as pm
from test_pipeline_postgres import (  # noqa: F401  (clean_slate is an autouse fixture)
    RUN_KEY, Scenario, Supervisor, api_db, clean_slate, current, dbt_admin, in_thread, ledger, make_batch, orchestrated,
    publisher, recover, stage, wait_blocked)

MONITORING = ("gold.v_pipeline_runs", "gold.v_pipeline_attempts", "gold.v_pipeline_status")
EXISTING = ("gold.v_dataset", "gold.v_daily_kpis", "gold.v_daily_category_sales", "gold.v_quality_evidence")
COLUMNS = {"v_pipeline_status": pm.STATUS_COLUMNS, "v_pipeline_runs": pm.RUN_COLUMNS, "v_pipeline_attempts": pm.ATTEMPT_COLUMNS}
SQL_INSTALL = (Path(__file__).resolve().parents[1] / "infra/pipeline_monitor.sql").read_text(encoding="utf-8")
NEW_RUN = """INSERT INTO pipeline.runs (pipeline, source, archive_sha256, definitions_revision,
              target_dataset_version, supervisor_pid, supervisor_nonce)
             VALUES ('warehouse_refresh', 'synthetic', repeat('e', 64), repeat('f', 64),
                     'synthetic-' || repeat('e', 64) || '-' || repeat('f', 64), %s, %s)
             RETURNING run_id"""


def bootstrap(**kwargs):
    return psycopg.connect(user="postgres", password=os.environ["POSTGRES_PASSWORD"], **kwargs)


@pytest.fixture
def admin():
    db = bootstrap()
    try:
        yield db
    finally:
        db.rollback()
        db.close()


def probe():
    """The light observation the API would make: the one current publication, or none (the fixture starts without one)."""
    rows = current()
    if not rows:
        return {"database": "ok", "publication": "missing", "meta": None}
    version, published_at, _ = rows[0]
    return {"database": "ok", "publication": "observed", "meta": {"dataset_version": version, "published_at": published_at}}


def report():
    """What /ops/status would say now: the REAL reader as the API role, then the same section builder."""
    observation = pm.observe()
    assert observation["state"] in ("observed", "empty"), observation
    view, mismatch = pm.section(observation, datetime.now(UTC), probe())
    assert not mismatch
    return view


def newest(view):
    return view["runs"][0]


def ledger_row(run):
    return ledger().execute("SELECT state, outcome, error_class, recovered, cancel_requested_at IS NOT NULL "
                            "FROM pipeline.runs WHERE run_id = %s", (run,)).fetchone()


# --------------------------------------------------------------------------------------------- the privilege boundary

def test_monitoring_is_installed_and_the_api_role_holds_exactly_seven_select_grants():
    rows = api_db().execute("SELECT table_schema || '.' || table_name, privilege_type FROM information_schema.table_privileges "
                            "WHERE grantee = current_user ORDER BY 1, 2").fetchall()
    assert {(r[0], r[1]) for r in rows} == {(v, "SELECT") for v in (*EXISTING, *MONITORING)}
    assert len(rows) == 7


def test_the_views_expose_exactly_the_allowlisted_columns():
    db = api_db()
    for view, expected in COLUMNS.items():
        got = [r[0] for r in db.execute("SELECT column_name FROM information_schema.columns WHERE table_schema = 'gold' "
                                        "AND table_name = %s ORDER BY ordinal_position", (view,)).fetchall()]
        assert tuple(got) == expected, view
    assert dbt_admin().execute("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
                               "WHERE n.nspname = 'gold' AND c.relname LIKE 'v\\_pipeline\\_%' AND c.reloptions @> ARRAY['security_barrier=true']"
                               ).fetchone()[0] == 3


def test_the_api_role_reaches_nothing_in_schema_pipeline_and_no_function():
    db = api_db()
    assert db.execute("SELECT has_schema_privilege(current_user, 'pipeline', 'USAGE,CREATE')").fetchone()[0] is False
    privileges = dict(db.execute("""
        SELECT c.relname,
               has_table_privilege(current_user, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
               OR has_any_column_privilege(current_user, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'pipeline' AND c.relkind = 'r'
          AND c.relname IN ('runs', 'stage_attempts', 'publications')
    """).fetchall())
    assert privileges == {"runs": False, "stage_attempts": False, "publications": False}
    assert db.execute("SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'pipeline' "
                      "AND has_function_privilege(current_user, p.oid, 'EXECUTE')").fetchone()[0] == 0
    # the strongest statement: of every relation in the database, the API role can read exactly the seven gold views
    readable = {r[0] for r in db.execute(
        "SELECT n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
        "WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f') AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' "
        "AND has_any_column_privilege(current_user, c.oid, 'SELECT')").fetchall()}
    assert readable == {*EXISTING, *MONITORING}


@pytest.mark.parametrize("statement", [
    "SELECT * FROM pipeline.runs", "SELECT * FROM pipeline.stage_attempts", "SELECT * FROM pipeline.publications",
    "SELECT pipeline.supervised(1)", "SELECT pipeline.require_read_committed('ZPL01')",
    "SELECT supervisor_pid FROM gold.v_pipeline_runs", "SELECT supervisor_nonce FROM gold.v_pipeline_runs",
    "SELECT batch_id FROM gold.v_pipeline_runs", "SELECT archive_sha256 FROM gold.v_pipeline_runs",
    "SELECT target_dataset_version FROM gold.v_pipeline_runs", "SELECT definitions_revision FROM gold.v_pipeline_status",
    "SELECT fence_digest FROM gold.v_pipeline_attempts", "SELECT exit_code FROM gold.v_pipeline_attempts",
    "SELECT evidence_digest FROM gold.v_pipeline_status", "SELECT xact_id FROM gold.v_pipeline_runs",
    "INSERT INTO gold.v_pipeline_runs (run_id) VALUES (1)", "UPDATE gold.v_pipeline_status SET window_max = 1",
    "DELETE FROM gold.v_pipeline_attempts", "TRUNCATE gold.v_pipeline_runs", "CREATE VIEW gold.v_pipeline_extra AS SELECT 1",
    "CREATE TABLE gold.pipeline_copy AS SELECT 1",
    "ALTER VIEW gold.v_pipeline_runs OWNER TO datapilot_api"])
def test_every_other_path_is_denied_to_the_api_role(statement):
    with pytest.raises(psycopg.Error):
        api_db().execute(statement)


def test_the_monitor_changes_nothing_it_reads():
    def digest():
        pipeline = ledger()
        parts = [pipeline.execute(f"SELECT coalesce(string_agg(t::text, '|' ORDER BY t::text), '') FROM pipeline.{name} t").fetchone()[0]
                 for name in ("runs", "stage_attempts", "publications")]
        parts.append(dbt_admin().execute("SELECT coalesce(string_agg(t::text, '|'), '') FROM published.dataset t").fetchone()[0])
        return hashlib.sha256("\n".join(parts).encode()).hexdigest()
    before = digest()
    for _ in range(3):
        assert pm.observe()["state"] in ("observed", "empty")
    assert digest() == before


def test_a_rejected_credential_without_sqlstate_is_unreachable(monkeypatch):
    monkeypatch.setenv("API_PASSWORD", "not-the-password-" + secrets.token_hex(8))
    out = pm.observe()
    assert out == {"state": "unavailable", "reason": "unreachable"}


def test_observable_sql_permission_denial_and_recovery():
    # Commit a disposable revocation so the monitor's separate connection can see it.
    with bootstrap(autocommit=True) as db:
        db.execute("REVOKE SELECT ON gold.v_pipeline_status FROM datapilot_api")
        try:
            assert pm.observe() == {"state": "unavailable", "reason": "denied"}
        finally:
            db.execute("GRANT SELECT ON gold.v_pipeline_status TO datapilot_api")
    assert pm.observe()["state"] in ("observed", "empty")


def test_statement_timeout_then_recovers(admin):
    with ledger() as db:
        run = db.execute(NEW_RUN, (1, 1)).fetchone()[0]
        db.execute("UPDATE pipeline.runs SET state = 'failed', error_class = 'internal' WHERE run_id = %s", (run,))
    admin.execute("LOCK TABLE pipeline.stage_attempts IN ACCESS EXCLUSIVE MODE")
    try:
        assert pm.observe() == {"state": "unavailable", "reason": "timeout"}
    finally:
        admin.rollback()
    assert newest(report())["run_id"] == run


@pytest.mark.parametrize("drift", [
    "ALTER VIEW gold.v_pipeline_status OWNER TO datapilot_dbt",
    "GRANT SELECT ON gold.v_pipeline_status TO PUBLIC",
    "GRANT SELECT ON gold.v_pipeline_status TO datapilot_loader",
    "GRANT SELECT (run_id) ON gold.v_pipeline_runs TO datapilot_loader",
    "GRANT SELECT (run_id) ON gold.v_pipeline_runs TO datapilot_api",
    "GRANT SELECT ON gold.v_pipeline_status TO datapilot_api WITH GRANT OPTION",
    "GRANT datapilot_api TO datapilot_loader",
])
def test_reinstall_rejects_ownership_and_grant_drift(admin, drift):
    admin.execute(drift)
    body = SQL_INSTALL.split("\nBEGIN;\n", 1)[1].rsplit("\nCOMMIT;", 1)[0]
    with pytest.raises(psycopg.errors.RaiseException, match="Unexpected monitoring ownership or privileges"):
        with admin.transaction():
            admin.execute(body, prepare=False)


# --------------------------------------------------------------------------------------------- real ledger, real fence

def test_attribution_through_the_real_fence_historical_already_current_and_manual(make_archive):
    a_batch, a_sha = make_batch(make_archive, "pm-a")
    b_batch, b_sha = make_batch(make_archive, "pm-b")
    a = orchestrated(a_batch, a_sha)
    first = report()
    assert first["current_publication"]["attribution"] == "attributed" and first["current_publication"]["run_id"] == a.run
    assert first["current_publication"]["dataset_version"] == a.target
    run = newest(first)
    assert (run["run_id"], run["state"], run["outcome"], run["recovered"]) == (a.run, "succeeded", "published", False)
    assert run["publication"]["dataset_version"] == a.target and run["publication"]["is_current"] is True
    assert [(x["stage"], x["attempt"], x["state"], x["result"]) for x in run["attempts"]] == [
        ("ingest", 1, "succeeded", "loaded"), ("publish", 1, "succeeded", "published")]
    assert run["duration_seconds"] is not None and run["duration_seconds"] >= 0 and run["supervision"] == "not_applicable"
    assert ledger_row(a.run)[:2] == ("succeeded", "published")

    b = orchestrated(b_batch, b_sha)
    second = report()
    by_id = {r["run_id"]: r for r in second["runs"]}
    assert by_id[a.run]["publication"]["is_current"] is False  # historical: it was published, then replaced
    assert by_id[b.run]["publication"]["is_current"] is True and second["current_publication"]["run_id"] == b.run

    repeat = Scenario(b_batch, b_sha)  # the target IS the current publication: a no-op that is never attributed
    repeat.ingest(result="already_loaded")
    repeat.begin_publish()
    repeat.finish("publish", 1, "succeeded", result="already_current")
    repeat.finish_run("succeeded", outcome="already_current")
    noop = report()
    assert newest(noop)["outcome"] == "already_current" and newest(noop)["publication"] is None
    assert noop["current_publication"]["run_id"] == b.run  # still owned by the run that really published it

    manual = publisher()  # no orchestration context: an ordinary manual publication of an OLDER version
    stage(manual, a)
    manual.commit()
    after = report()
    expected = "outside_window" if after["window"]["truncated"] else "unattributed"
    assert after["current_publication"]["attribution"] == expected and after["current_publication"]["run_id"] is None
    assert current()[0][0] == a.target  # the SAME dataset_version as run A's publication ...
    assert {r["run_id"]: r["publication"] for r in after["runs"] if r["publication"]}[a.run]["is_current"] is False  # ... is not its publication


def test_running_supervision_cancellation_loss_and_recovery(make_archive):
    batch_id, sha = make_batch(make_archive, "pm-live")
    live = Scenario(batch_id, sha)
    live.ingest()
    live.begin_publish()
    view = report()
    run = newest(view)
    assert (run["run_id"], run["state"], run["supervision"], run["awaiting_recovery"]) == (live.run, "running", "held", False)
    assert run["elapsed_seconds"] is not None and run["finished_at"] is None and run["cancel_requested_at"] is None
    assert [(a["stage"], a["state"]) for a in run["attempts"]] == [("ingest", "succeeded"), ("publish", "running")]
    assert view["totals"]["running"] >= 1 and view["current_publication"]["attribution"] == "no_publication"

    live.cancel()
    pending = newest(report())
    assert pending["state"] == "running" and pending["cancel_requested_at"] is not None  # a pending request, nothing more

    live.sup.lose()  # the supervisor's connection is gone; the ledger still says running until a recovery records otherwise
    lost = newest(report())
    assert (lost["state"], lost["supervision"]) == ("running", "not_held")
    assert lost["awaiting_recovery"] is None  # younger than the startup grace: one absent observation is not yet conclusive
    assert ledger_row(live.run)[0] == "running"

    assert recover(live) == "interrupted"
    done = newest(report())
    assert (done["state"], done["error_class"], done["recovered"], done["supervision"]) == ("interrupted", "orchestrator_lost", True, "not_applicable")
    assert done["attempts"][-1]["state"] == "interrupted" and done["awaiting_recovery"] is False
    assert ledger_row(live.run) == ("interrupted", None, "orchestrator_lost", True, True)


def test_a_wrong_pid_or_a_missing_nonce_is_never_supervision(make_archive):
    batch_id, sha = make_batch(make_archive, "pm-impostor")
    run = Scenario(batch_id, sha, hold=False)
    run.sup.hold(run.run, nonce=False)  # the recorded backend holds the run key but NOT the nonce key
    assert newest(report())["supervision"] == "not_held"
    impostor = Supervisor()  # another backend holds BOTH keys, with the right nonce: the recorded pid is what counts
    assert impostor.db.execute("SELECT pg_try_advisory_lock(%s, %s)", (71004, run.run)).fetchone()[0] is False  # held by the real one
    run.sup.lose()
    assert impostor.db.execute("SELECT pg_try_advisory_lock(%s, %s)", (71004, run.run)).fetchone()[0]
    assert impostor.db.execute("SELECT pg_try_advisory_lock(%s)", (run.sup.nonce,)).fetchone()[0]
    assert newest(report())["supervision"] == "not_held"
    impostor.lose()
    recover(run)
    assert newest(report())["state"] == "interrupted"


def test_supervision_rejects_the_right_keys_on_another_database():
    with bootstrap(dbname="postgres", autocommit=True) as foreign, ledger() as db:
        assert foreign.info.dbname != db.info.dbname
        nonce = secrets.randbits(62) | 1
        rid = db.execute(NEW_RUN, (foreign.info.backend_pid, nonce)).fetchone()[0]
        foreign.execute("SELECT pg_advisory_lock(%s, %s), pg_advisory_lock(%s::bigint)", (RUN_KEY, rid, nonce))
        assert db.execute("SELECT count(*) FROM pg_locks WHERE pid = %s AND locktype = 'advisory' AND granted",
                          (foreign.info.backend_pid,)).fetchone()[0] == 2
        assert newest(report())["supervision"] == "not_held"
        db.execute("UPDATE pipeline.runs SET state = 'failed', error_class = 'internal' WHERE run_id = %s", (rid,))


def test_a_waiting_run_lock_is_not_supervision(make_archive):
    batch_id, sha = make_batch(make_archive, "pm-waiting")
    sc = Scenario(batch_id, sha, hold=False)
    sc.sup.db.execute("SELECT pg_advisory_lock(%s::bigint)", (sc.sup.nonce,))
    with ledger() as holder:
        holder.execute("SELECT pg_advisory_lock(%s, %s)", (RUN_KEY, sc.run))
        sc.sup.db.execute("SET statement_timeout = '15s'")
        thread, result = in_thread(lambda: sc.sup.db.execute("SELECT pg_advisory_lock(%s, %s)", (RUN_KEY, sc.run)))
        try:
            wait_blocked(sc.sup.pid)
            assert newest(report())["supervision"] == "not_held"
        finally:
            sc.sup.db.cancel()
            thread.join(20)
            assert not thread.is_alive()
        assert isinstance(result.get("error"), psycopg.errors.QueryCanceled)
    sc.sup.hold(sc.run)
    assert newest(report())["supervision"] == "held"
    sc.finish_run("failed", error_class="internal")


@pytest.mark.parametrize("error", sorted(pm.ERROR_CLASSES))
def test_postgres_error_class_parity_for_run_and_attempt(error):
    with ledger() as db, db.transaction():
        rid = db.execute(NEW_RUN, (1, 1)).fetchone()[0]
        db.execute("INSERT INTO pipeline.stage_attempts (run_id, stage, attempt) VALUES (%s, 'ingest', 1)", (rid,))
        db.execute("UPDATE pipeline.stage_attempts SET state = 'failed', error_class = %s WHERE run_id = %s", (error, rid))
        db.execute("UPDATE pipeline.runs SET state = 'failed', error_class = %s WHERE run_id = %s", (error, rid))
    run = newest(report())
    assert run["run_id"] == rid and run["error_class"] == run["attempts"][0]["error_class"] == error


def test_view_rows_equal_what_the_ledger_holds(make_archive):
    batch_id, sha = make_batch(make_archive, "pm-equal")
    sc = Scenario(batch_id, sha)
    sc.ingest()
    sc.begin_publish()
    sc.finish("publish", 1, "failed", error_class="dbt_exit_1")
    sc.finish_run("failed", error_class="dbt_exit_1")
    run = newest(report())
    state, outcome, error_class, recovered, cancelled = ledger_row(sc.run)
    assert (run["state"], run["outcome"], run["error_class"], run["recovered"], run["cancel_requested_at"] is not None) == (
        state, outcome, error_class, recovered, cancelled)
    assert [a["state"] for a in run["attempts"]] == ["succeeded", "failed"] and run["attempts"][-1]["error_class"] == "dbt_exit_1"
    direct = ledger().execute("SELECT stage, attempt, state, result, error_class FROM pipeline.stage_attempts WHERE run_id = %s "
                              "ORDER BY started_at, stage, attempt", (sc.run,)).fetchall()
    assert [(a["stage"], a["attempt"], a["state"], a["result"], a["error_class"]) for a in run["attempts"]] == direct


# --------------------------------------------------------------------------------------------- bounded reads (last: it grows the ledger)

def test_the_window_is_fifty_runs_in_a_deterministic_order_and_the_response_is_ten(make_archive):
    batch_id, sha = make_batch(make_archive, "pm-outside-window")
    old = orchestrated(batch_id, sha)
    assert report()["current_publication"]["run_id"] == old.run
    db = ledger()
    for _ in range(55):
        with db.transaction():
            run = db.execute(NEW_RUN, (1, 1)).fetchone()[0]
            db.execute("UPDATE pipeline.runs SET state = 'failed', error_class = 'internal' WHERE run_id = %s", (run,))
    window = [r[0] for r in db.execute("SELECT run_id FROM pipeline.runs ORDER BY run_id DESC LIMIT 50").fetchall()]
    api = api_db()
    assert [r[0] for r in api.execute("SELECT run_id FROM gold.v_pipeline_runs ORDER BY run_id DESC").fetchall()] == window
    status = api.execute("SELECT window_runs, window_truncated, runs_failed FROM gold.v_pipeline_status").fetchone()
    assert status[0] == 50 and status[1] is True and status[2] <= 50
    assert api.execute("SELECT count(*) FROM gold.v_pipeline_attempts").fetchone()[0] <= 250
    assert api.execute("SELECT count(*) FROM gold.v_pipeline_attempts WHERE run_id < %s", (window[-1],)).fetchone()[0] == 0
    view = report()
    assert view["window"] == {"max_runs": 50, "runs": 50, "truncated": True} and len(view["runs"]) == pm.RUNS
    assert [r["run_id"] for r in view["runs"]] == window[:pm.RUNS]
    assert view["totals"]["scope"] == "recent_window" and sum(view["totals"][s] for s in pm.STATES) == 50
    identity = current()[0][:2]
    assert old.run < window[-1]
    assert view["current_publication"] == {"attribution": "outside_window", "run_id": None,
                                          "dataset_version": identity[0], "published_at": identity[1]}


def test_query_plans_bound_ledger_work_on_a_populated_history(admin, make_archive):
    batch_id, sha = make_batch(make_archive, "pm-plan")
    old = orchestrated(batch_id, sha)
    # Seed history in a rolled-back bootstrap transaction. Real guard and fence behavior is tested separately.
    admin.execute("SET LOCAL session_replication_role = replica")
    admin.execute("""
        INSERT INTO pipeline.runs (pipeline, source, archive_sha256, definitions_revision, target_dataset_version,
                                   supervisor_pid, supervisor_nonce, state, outcome, batch_id, finished_at)
        SELECT 'warehouse_refresh', 'synthetic', repeat('e', 64), repeat('f', 64),
               'synthetic-' || repeat('e', 64) || '-' || repeat('f', 64), 1, 1, 'succeeded', 'published', %s, clock_timestamp()
        FROM generate_series(1, 4000)
    """, (batch_id,))
    admin.execute("""
        INSERT INTO pipeline.stage_attempts (run_id, stage, attempt, state, result, fence_digest, finished_at)
        SELECT run_id, stage, 1, 'succeeded', CASE stage WHEN 'ingest' THEN 'loaded' ELSE 'published' END,
               CASE stage WHEN 'publish' THEN repeat('a', 64) END, finished_at
        FROM pipeline.runs CROSS JOIN (VALUES ('ingest'), ('publish')) AS s(stage) WHERE run_id > %s
    """, (old.run,))
    admin.execute("""
        INSERT INTO pipeline.publications (run_id, attempt, dataset_version, published_at, batch_id, evidence_digest, xact_id)
        SELECT run_id, 1, target_dataset_version, finished_at, batch_id, repeat('b', 64), pg_current_xact_id()
        FROM pipeline.runs WHERE run_id > %s
    """, (old.run,))
    admin.execute("ANALYZE pipeline.runs, pipeline.stage_attempts, pipeline.publications")
    admin.execute("SET LOCAL ROLE datapilot_api")
    ids = admin.execute("SELECT run_id FROM gold.v_pipeline_runs ORDER BY run_id DESC LIMIT 10").fetchall()
    queries = [
        ("SELECT * FROM gold.v_pipeline_status LIMIT 2", ()),
        ("SELECT * FROM gold.v_pipeline_runs ORDER BY run_id DESC LIMIT 10", ()),
        ("SELECT * FROM gold.v_pipeline_attempts WHERE run_id = ANY(%s::integer[]) ORDER BY run_id DESC, started_at, stage, attempt LIMIT 50",
         ([row[0] for row in ids],)),
    ]

    def ledger_rows(plan):
        hits = 0
        if plan.get("Relation Name") in {"runs", "stage_attempts", "publications"}:
            hits = plan["Actual Loops"] * (plan["Actual Rows"] + plan.get("Rows Removed by Filter", 0)
                                         + plan.get("Rows Removed by Index Recheck", 0))
        return hits + sum(ledger_rows(child) for child in plan.get("Plans", ()))

    for query, params in queries:
        plan = admin.execute("EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) " + query, params).fetchone()[0][0]["Plan"]
        assert 0 < ledger_rows(plan) <= 300, query
