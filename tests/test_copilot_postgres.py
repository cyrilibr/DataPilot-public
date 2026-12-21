"""Only run on the private, disposable DP-05B.2 fixture network."""

import asyncio
import json
import os
import secrets
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import date, timedelta
from threading import Event

import psycopg
import pytest

from backend import copilot_executor as runtime
from backend import copilot_results as results
from backend.copilot_guard import Rejected, validate
from backend.copilot_planner import Scope, interpret
from backend.copilot_readiness import Readiness, Target, Unavailable
from backend.copilot_sql import REGISTRY, compile_plan
if os.getenv("DP05_ISOLATED") != "synthetic":
    pytest.skip("disposable project only", allow_module_level=True)

from infra import copilot_operator as operator  # Operator files are absent in the normal checks image.
from test_copilot_http import BASE, BODY, HEADERS, PATH, app, checked
from backend.copilot_http import Admission
from fastapi.testclient import TestClient
HOST, CLIENT = "172.30.251.2", "172.30.251.3"
S1 = Scope(date(2018, 1, 7), date(2018, 1, 10), "synthetic-s1")


def _seed(db):
    from test_copilot import DAILY, SALES

    with db.transaction():
        db.execute("DELETE FROM published.daily_kpis")
        db.execute("DELETE FROM published.daily_category_sales")
        db.execute("DELETE FROM published.dataset")
        db.execute("""INSERT INTO published.dataset
            (batch_id,dataset_version,source,published_at,coverage_start,coverage_end)
            VALUES (1,'synthetic-s1','synthetic','2026-01-01 00:00:00+00','2018-01-07','2018-01-10')""")
        for day, r in DAILY.items():
            db.execute("""INSERT INTO published.daily_kpis VALUES
                (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
                       (day, r["orders_placed"], r["delivered_orders"], r["merchandise_orders"],
                        r["gmv_brl"], r["freight_brl"], r["canceled_orders"], int(day.day == 8),
                        r["delivery_time_orders"], r["delivery_seconds"], r["on_time_eligible_orders"],
                        r["on_time_orders"], r["reviewed_orders"], r["review_score_sum"]))
        for day, code, count, value in SALES:
            db.execute("INSERT INTO published.daily_category_sales VALUES (%s,%s,%s,%s,%s)",
                       (day, code, "Unknown" if code == "__unknown__" else code.upper(), count, value))
        operator.verify_publication(db)


def _existing(db):
    return [db.execute(q).fetchall() for q in (
        "SELECT rolname,rolsuper,rolcanlogin,rolconfig FROM pg_roles WHERE rolname<>'datapilot_copilot' ORDER BY 1",
        """SELECT datname,acl::text FROM pg_database, LATERAL aclexplode(datacl) acl
            WHERE datname=current_database() AND acl.grantee IS DISTINCT FROM to_regrole('datapilot_copilot')::oid
            ORDER BY 1,2""",
        """SELECT nspname,acl::text FROM pg_namespace, LATERAL aclexplode(nspacl) acl
            WHERE acl.grantee IS DISTINCT FROM to_regrole('datapilot_copilot')::oid ORDER BY 1,2""",
        """SELECT oid,relacl::text FROM pg_class WHERE relnamespace IN
            ('gold'::regnamespace,'bronze'::regnamespace,'published'::regnamespace) ORDER BY 1""",
    )]


@pytest.fixture(scope="module")
def cluster():
    with psycopg.connect(hostaddr=HOST, host=HOST, dbname="datapilot", user="postgres", connect_timeout=2,
                         password=os.environ["DP05_ADMIN"], autocommit=True) as db:
        assert db.info.server_version // 10000 == 16
        assert db.execute("SELECT host(inet_client_addr()),host(inet_server_addr())").fetchone() == (CLIENT, HOST)
        assert db.execute("SELECT count(*) FROM bronze.batches").fetchone() == (0,)
        assert not any(line.split()[1] == "00000000" for line in open("/proc/net/route").readlines()[1:])
        db.execute("INSERT INTO bronze.batches(archive_sha256) VALUES (repeat('1',64))")
        db.execute("CREATE TABLE gold.canary(id integer)")
        db.execute("CREATE VIEW gold.denied AS SELECT id FROM gold.canary")
        _seed(db)
        before = _existing(db)
        target = Target(HOST, os.environ["DP05_COPILOT"])
        cluster_id = db.execute("SELECT system_identifier::text FROM pg_control_system()").fetchone()[0]
        def fail_receipt(pin):
            assert pin["cluster"] == cluster_id
            raise OSError("receipt unavailable")

        with pytest.raises(Unavailable):
            operator.provision(db, target, CLIENT, cluster_id, fail_receipt)
        assert db.execute("SELECT to_regrole('datapilot_copilot')").fetchone() == (None,)
        assert before == _existing(db)
        pins = []
        assert operator.provision(db, target, CLIENT, cluster_id, pins.append) == pins[0]
        record, _ = operator.attest(db, HOST, CLIENT, secrets.token_hex(32), secrets.token_bytes(32))
        operator.check_pin(db, pins[0], record, CLIENT)
        assert before == _existing(db)
        assert db.execute("""
            SELECT datname, privilege_type, is_grantable FROM pg_database, LATERAL aclexplode(datacl)
            WHERE grantee='datapilot_copilot'::regrole
        """).fetchall() == [("datapilot", "CONNECT", False)]
        assert db.execute("""
            SELECT nspname, privilege_type, is_grantable FROM pg_namespace, LATERAL aclexplode(nspacl)
            WHERE grantee='datapilot_copilot'::regrole
        """).fetchall() == [("gold", "USAGE", False)]
        print(f"PostgreSQL {db.info.server_version}, previous principals and ACLs preserved")
        yield db, target


@pytest.fixture
def boundary(cluster):
    db, target = cluster
    key = secrets.token_bytes(32)
    gate = Readiness(HOST, key)
    operator.refresh(db, target, CLIENT, gate, key)
    return db, target, gate, key, runtime.Executor(target, gate)


@pytest.fixture
def http(boundary, monkeypatch):
    monkeypatch.setattr(app.state, "copilot_executor", boundary[-1], raising=False)
    monkeypatch.setattr(app.state, "copilot_admission", Admission())
    with TestClient(app, base_url=BASE) as client:
        yield client


def _turn(client, question, status=200, code=None, **changes):
    return checked(client.post(PATH, headers=HEADERS, json=BODY | {"question": question} | changes),
                   status, code)


def _connect(target):
    return psycopg.connect(**target.options(), autocommit=True)


def test_closed_boot_and_replay(cluster):
    db, target = cluster
    key = secrets.token_bytes(32)
    gate = Readiness(HOST, key)
    with pytest.raises(Unavailable):
        gate.check()
    record, tag = operator.attest(db, target.address, CLIENT, gate.challenge, key)
    with pytest.raises(Unavailable):
        gate.accept(replace(record, database_oid=1), tag)
    operator.refresh(db, target, CLIENT, gate, key)
    saved = gate.check()
    with pytest.raises(Unavailable):
        Readiness(HOST, key).accept(saved, saved.mac(key))
    gate.invalidate()
    with pytest.raises(Unavailable):
        gate.accept(saved, saved.mac(key))
    expired = replace(saved, challenge=gate.challenge)
    gate._started -= 301_000_000_000
    with pytest.raises(Unavailable):
        gate.accept(expired, expired.mac(key))


def test_login_restrictions(cluster):
    db, target = cluster
    with pytest.raises(psycopg.OperationalError):
        psycopg.connect(**{**target.options(), "dbname": "postgres"})
    with pytest.raises(psycopg.OperationalError):
        _connect(Target(HOST, secrets.token_hex(32)))
    with _connect(target) as role:
        for option, expected in operator.SETTINGS.items():
            assert role.execute("SHOW " + option).fetchone() == (expected,)
        with pytest.raises(psycopg.errors.ReadOnlySqlTransaction):
            role.execute("CREATE TABLE gold.forbidden(i int)")
    with pytest.raises(Unavailable):
        cluster_id = db.execute("SELECT system_identifier::text FROM pg_control_system()").fetchone()[0]
        operator.provision(db, target, CLIENT, cluster_id, pytest.fail)
    with _connect(target) as role:
        assert role.info.user == "datapilot_copilot"


def test_independent_session_check_detects_idle_restricted_connection(cluster):
    from infra.candidate_operator import sessions_clear

    db, target = cluster
    with _connect(target):
        with pytest.raises(Unavailable):
            sessions_clear(db)
    deadline = time.monotonic() + 2
    while True:
        try:
            sessions_clear(db)
            break
        except Unavailable:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.05)


def test_two_live_sessions_and_no_queue(boundary, monkeypatch):
    _, target, _, _, service = boundary
    ready = [Event(), Event()]
    release = Event()
    original = runtime._read
    slots = iter(ready)

    def observe(cursor, read):
        rows = original(cursor, read)
        if read.template == "meta":
            # Test instrumentation only. Check the real settings inside the pinned transaction.
            with cursor.connection.cursor() as diagnostic:
                for setting, expected in (("transaction_isolation", "repeatable read"),
                                          ("transaction_read_only", "on"),
                                          ("search_path", "pg_catalog, pg_temp")):
                    diagnostic.execute("SHOW " + setting)
                    assert diagnostic.fetchone() == (expected,)
            next(slots).set()
            release.wait(2)
        return rows

    monkeypatch.setattr(runtime, "_read", observe)
    plan = interpret("GMV", S1)
    with ThreadPoolExecutor(2) as pool:
        jobs = [pool.submit(service.execute, plan) for _ in ready]
        try:
            assert all(event.wait(1.5) for event in ready)
            with pytest.raises(runtime.Busy):
                service.execute(plan)
            with pytest.raises(psycopg.OperationalError):
                _connect(target)
        finally:
            release.set()
        assert all(j.result()["returned_rows"] == 1 for j in jobs)


@pytest.mark.parametrize("command", [
    "SELECT * FROM bronze.batches", "SELECT * FROM published.dataset",
    "SELECT * FROM gold.denied", "SELECT default_end FROM gold.v_dataset",
    "SELECT default_start FROM gold.v_dataset", "SELECT * FROM gold.v_dataset",
    "SELECT nextval('bronze.batches_batch_id_seq')", "INSERT INTO gold.canary VALUES (1)",
    "UPDATE gold.canary SET id=2", "DELETE FROM gold.canary", "TRUNCATE gold.canary",
    "CREATE TABLE gold.other(id int)", "CREATE SCHEMA other", "CREATE TEMP TABLE temp_probe(i int)",
    "SET ROLE datapilot_loader", "SET ROLE datapilot_dbt", "SET ROLE datapilot_api",
    "SET ROLE pg_read_all_data", "SET ROLE postgres", "CREATE ROLE escalation",
])
def test_database_denials(cluster, command):
    _, target = cluster
    with _connect(target) as role:
        role.execute("BEGIN READ WRITE")
        try:
            with pytest.raises(psycopg.errors.InsufficientPrivilege) as denied:
                role.execute(command)
            assert denied.value.sqlstate == "42501"
        finally:
            role.execute("ROLLBACK")


def test_no_regrant(cluster):
    _, target = cluster
    with _connect(target) as role:
        role.execute("BEGIN READ WRITE")
        try:
            try:
                role.execute("GRANT SELECT ON gold.canary TO datapilot_loader")
            except psycopg.errors.InsufficientPrivilege:
                role.execute("ROLLBACK")
            assert not role.execute("SELECT has_table_privilege('datapilot_loader','gold.canary','SELECT')").fetchone()[0]
        finally:
            role.execute("ROLLBACK")


QUESTIONS = ("show GMV", "show GMV by day", "orders placed by month", "cancellation rate by week",
             "top 2 categories by GMV", "top 3 categories by items sold")


def test_all_nine_native_types_and_descriptors(cluster):
    _, target = cluster
    observed = set()
    with _connect(target) as db:
        for question in QUESTIONS:
            plan = interpret(question, S1)
            for read in validate(plan, compile_plan(plan)):
                with psycopg.RawCursor(db) as cursor:
                    runtime._read(cursor, read)
                observed.add(read.template)
        # Direct diagnostic probe on the test login, outside the application executor.
        prepared = dict(db.execute("SELECT statement,parameter_types::oid[] FROM pg_prepared_statements").fetchall())
        assert observed == set(REGISTRY)
        for key in sorted(observed):
            entry = REGISTRY[key]
            expected = [{"date": 1082, "bigint": 20}[t] for t in entry.parameters]
            assert prepared[entry.sql.decode()] == expected
            print(key, expected, "descriptor OK")


@pytest.mark.parametrize("question,values", [
    ("How many orders were placed?", [6]), ("delivered orders", [4]), ("merchandise orders", [3]),
    ("canceled orders", [1]), ("GMV", ["160.00"]), ("freight", ["15.00"]), ("AOV", ["53.33"]),
    ("cancellation rate", ["16.67"]), ("average delivery hours", ["24.00"]),
    ("on-time rate", ["50.00"]), ("average review score", ["3.33"]),
    ("show cancellation rate by week", ["50.00", "0.00"]),
    ("show GMV by day", ["100.00", "60.00", "0.00"]), ("orders placed by month", [6]),
])
def test_kpis(http, question, values):
    payload = _turn(http, question)
    result = payload["result"]
    assert payload["dataset"]["dataset_version"] == S1.version
    assert payload["provider"] == {"mode": "deterministic", "grammar_revision": "en-1", "status": "not_applicable"}
    assert payload["timings_ms"]["inference"] == 0
    assert payload["citation"] == {"row": 0, "column": "value"}
    assert [row[2] for row in result["table"]["rows"]] == values
    evidence = result["evidence"]
    assert evidence["sql"].encode() == REGISTRY[evidence["template"]].sql
    assert evidence["bindings"] == ["2018-01-07", "2018-01-10"]
    if question == "show cancellation rate by week":
        assert result["table"]["rows"] == [["2018-01-07", "2018-01-08", "50.00", "1", 2],
                                            ["2018-01-08", "2018-01-10", "0.00", "0", 4]]


def test_rank_and_empty_and_edges(boundary):
    service = boundary[-1]
    result = service.execute(interpret(QUESTIONS[-2], S1))
    assert result["rows"] == [("a", "A", "70.00"), ("b", "B", "70.00")]
    assert result["truncated"] and result["available_rows"] == 3
    result = service.execute(interpret(QUESTIONS[-1], S1))
    assert result["rows"] == [("a", "A", 2), ("__unknown__", "Unknown", 1), ("b", "B", 1)]
    assert not result["truncated"]
    empty = Scope(date(2018, 1, 9), S1.end, S1.version)
    for question, value in [("orders placed", 0), ("AOV", None), ("average review score", None)]:
        assert service.execute(interpret(question, empty))["rows"][0][2] == value
    assert service.execute(interpret(QUESTIONS[-1], empty))["rows"] == []
    first = Scope(S1.start, S1.start + timedelta(days=1), S1.version)
    assert service.execute(interpret("GMV", first))["rows"][0][2] == "100.00"


def test_publication_race_and_stale_stop(boundary, monkeypatch):
    db, _, _, _, service = boundary
    original = runtime._read
    seen = []

    def observe(cursor, read):
        rows = original(cursor, read)
        seen.append(read.template)
        if seen == ["meta"]:
            with db.transaction():
                db.execute("UPDATE published.dataset SET dataset_version='synthetic-s2'")
                db.execute("UPDATE published.daily_kpis SET gmv_brl=101 WHERE purchase_date='2018-01-07'")
                db.execute("""UPDATE published.daily_category_sales SET gmv_brl=31
                              WHERE category_code='a' AND purchase_date='2018-01-07'""")
                operator.verify_publication(db)
        return rows

    monkeypatch.setattr(runtime, "_read", observe)
    try:
        assert service.execute(interpret("GMV", S1))["rows"][0][2] == "160.00"
        with pytest.raises(results.Changed):
            service.execute(interpret("GMV", S1))
        assert seen == ["meta", "total", "meta"]
        live = replace(S1, version="synthetic-s2")
        assert service.execute(interpret("GMV", live))["rows"][0][2] == "161.00"
        with pytest.raises(results.OutsideCoverage):
            service.execute(interpret("GMV", replace(live, end=live.end + timedelta(days=1))))
        assert seen[-1] == "meta"
    finally:
        _seed(db)


@pytest.mark.parametrize("command,question", [
    ("DELETE FROM published.dataset", "GMV"),
    ("DELETE FROM published.daily_kpis WHERE purchase_date='2018-01-08'", "GMV by week"),
    ("DELETE FROM published.daily_kpis WHERE purchase_date='2018-01-08'", QUESTIONS[-1]),
    ("UPDATE published.daily_category_sales SET category_label='changed' WHERE purchase_date='2018-01-07'",
     QUESTIONS[-2]),
    ("UPDATE published.daily_category_sales SET category_label=repeat('x',129)", QUESTIONS[-1]),
    ("UPDATE published.daily_category_sales SET items_sold=-10", QUESTIONS[-1]),
    ("UPDATE published.daily_category_sales SET gmv_brl=1.001", QUESTIONS[-2]),
    ("UPDATE published.daily_kpis SET reviewed_orders=100", "GMV"),
    ("UPDATE published.daily_kpis SET gmv_brl=1e30", "GMV"),
])
def test_bad_publication_closed(boundary, command, question):
    db, target, gate, key, service = boundary
    try:
        db.execute(command)
        with pytest.raises(Unavailable):
            service.execute(interpret(question, S1))
        with pytest.raises(Unavailable):
            operator.refresh(db, target, CLIENT, gate, key)
        with pytest.raises(Unavailable):
            gate.check()
    finally:
        _seed(db)


@pytest.mark.parametrize("change,restore", [
    ("GRANT SELECT ON gold.canary TO datapilot_copilot", "REVOKE SELECT ON gold.canary FROM datapilot_copilot"),
    ("GRANT datapilot_api TO datapilot_copilot", "REVOKE datapilot_api FROM datapilot_copilot"),
    ("ALTER ROLE datapilot_copilot IN DATABASE datapilot SET lock_timeout='1s'",
     "ALTER ROLE datapilot_copilot IN DATABASE datapilot SET lock_timeout='250ms'"),
    ("CREATE OR REPLACE VIEW gold.v_daily_category_sales AS SELECT purchase_date,category_code,"
     "category_label,items_sold,gmv_brl+1 AS gmv_brl FROM published.daily_category_sales",
     "CREATE OR REPLACE VIEW gold.v_daily_category_sales AS SELECT purchase_date,category_code,"
     "category_label,items_sold,gmv_brl FROM published.daily_category_sales"),
])
def test_independent_inventory_drift(boundary, change, restore):
    db, target, gate, key, service = boundary
    try:
        db.execute(change)
        with pytest.raises(Unavailable):
            operator.refresh(db, target, CLIENT, gate, key)
        with pytest.raises(Unavailable):
            service.execute(interpret("GMV", S1))
    finally:
        db.execute(restore)


def test_controlled_invalidation(boundary, monkeypatch):
    _, _, gate, _, service = boundary
    old = runtime._read

    def stop_after_meta(cursor, read):
        assert read.template == "meta"
        rows = old(cursor, read)
        gate.invalidate()
        return rows

    monkeypatch.setattr(runtime, "_read", stop_after_meta)
    with pytest.raises(Unavailable):
        service.execute(interpret("GMV", S1))
    assert service.drain()


def test_unregistered_never_connects(boundary, monkeypatch):
    service = boundary[-1]
    plan = interpret("GMV", S1)
    meta, total = compile_plan(plan)
    monkeypatch.setattr(psycopg, "connect", lambda **kw: pytest.fail("unexpected connection"))
    monkeypatch.setattr(runtime, "compile_plan", lambda p: (meta, replace(total, sql=total.sql + b" ")))
    with pytest.raises(Rejected):
        service.execute(plan)
    with pytest.raises(Rejected):
        service.execute(interpret("net revenue", S1))


def test_ranking_limit(boundary):
    db, _, _, _, service = boundary
    try:
        with db.transaction():
            db.execute("DELETE FROM published.daily_category_sales")
            db.execute("""INSERT INTO published.daily_category_sales
                SELECT '2018-01-07', lpad(i::text,3,'0'), 'tie', 1, 1 FROM generate_series(1,100) i""")
            db.execute("INSERT INTO published.daily_category_sales VALUES ('2018-01-08','101','tie',1,60)")
            operator.verify_publication(db)
        result = service.execute(interpret("top 100 categories by items sold", S1))
        assert result["returned_rows"] == 100 and result["available_rows"] == 101 and result["truncated"]
        assert [row[0] for row in result["rows"]] == [f"{i:03d}" for i in range(1, 101)]
    finally:
        _seed(db)


def test_lock_and_statement_deadlines(boundary):
    db, target, _, _, service = boundary
    plan = interpret("GMV", S1)
    with db.transaction():
        db.execute("LOCK TABLE published.daily_kpis IN ACCESS EXCLUSIVE MODE")
        start = time.monotonic()
        with pytest.raises(Unavailable):
            service.execute(plan)
        elapsed = time.monotonic() - start
        assert service.events["lock_timeout"] == 1 and 0.20 <= elapsed < 2
        # Diagnostic transaction isolates the role's 2s statement limit from its shorter lock limit.
        with _connect(target) as role:
            role.execute("BEGIN READ ONLY")
            role.execute("SET LOCAL lock_timeout='3s'")
            meta, total = validate(plan, compile_plan(plan))
            with psycopg.RawCursor(role) as cursor:
                results.metadata(S1, runtime._read(cursor, meta))
                start = time.monotonic()
                with pytest.raises(psycopg.errors.QueryCanceled):
                    runtime._read(cursor, total)
                statement = time.monotonic() - start
                assert 1.8 < statement < 3
            role.execute("ROLLBACK")
    print(f"lock {elapsed:.3f}s, statement {statement:.3f}s")
    assert service.execute(plan)["returned_rows"] == 1


def test_cancel_active_and_recover(boundary):
    db, _, _, _, service = boundary
    cancel = Event()
    plan = interpret("GMV", S1)
    with db.transaction(), ThreadPoolExecutor(1) as pool:
        db.execute("LOCK TABLE published.daily_kpis IN ACCESS EXCLUSIVE MODE")
        running = pool.submit(service.execute, plan, cancel=cancel)
        stop = time.monotonic() + 1
        while time.monotonic() < stop:
            db.execute("SELECT pg_stat_clear_snapshot()")
            if db.execute("""SELECT 1 FROM pg_stat_activity WHERE usename='datapilot_copilot'
                             AND wait_event_type='Lock'""").fetchone():
                break
        else:
            pytest.fail("Did not observe a waiting backend")
        start = time.monotonic()
        cancel.set()
        with pytest.raises(runtime.Cancelled):
            running.result(timeout=2)
        elapsed = time.monotonic() - start
        assert service.events["query_canceled"] == service.events["termination_confirmed"] == 1
    assert service.execute(plan)["returned_rows"] == 1
    print(f"cancel to rollback/close {elapsed * 1000:.1f}ms, recovery OK")


def test_capacity_quarantine_and_late_completion(boundary, monkeypatch):
    service = boundary[-1]
    plan = interpret("GMV", S1)
    original = runtime._read
    stalled, resume = Event(), Event()

    def stall(cursor, read):
        rows = original(cursor, read)
        if read.template == "meta" and not stalled.is_set():
            stalled.set()
            resume.wait(2.5)
        return rows

    monkeypatch.setattr(runtime, "_read", stall)
    with ThreadPoolExecutor(1) as pool:
        try:
            request = pool.submit(service.execute, plan, deadline=time.monotonic() + 0.4)
            assert stalled.wait(1)
            with pytest.raises(runtime.Cancelled):
                request.result(timeout=2)
            assert service.events["cleanup_pending"] == 1
            assert service._slots.acquire(blocking=False)
            try:
                with pytest.raises(Unavailable):
                    service.execute(plan)
            finally:
                service._slots.release()
        finally:
            resume.set()
    stop = time.monotonic() + 2
    while not service.events["termination_confirmed"] and time.monotonic() < stop:
        time.sleep(0.01)
    assert service.events["termination_confirmed"] == 1
    with pytest.raises(Unavailable):
        service.execute(plan)
    assert service.drain()


def test_http_rank_null_edges_and_changed(http):
    data = _turn(http, "Top 2 categories by GMV")
    rank = data["result"]
    assert rank["table"]["rows"] == [["a", "A", "70.00"], ["b", "B", "70.00"]]
    assert rank["truncated"] and rank["available_rows"] == 3
    assert rank["evidence"]["bindings"] == ["2018-01-07", "2018-01-10", 2]
    items = _turn(http, "Top 3 categories by items sold")["result"]
    assert items["table"]["rows"] == [["a", "A", 2], ["__unknown__", "Unknown", 1], ["b", "B", 1]]
    assert not items["truncated"]
    empty = {"start_date": "2018-01-09", "end_date": "2018-01-10"}
    for question, value in [("AOV by day", None), ("orders placed by day", 0), ("average review score", None)]:
        data = _turn(http, question, range=empty)
        assert data["result"]["table"]["rows"][0][2] == value
        chart = data["result"]["visualization"]["kind"]
        assert chart == {"AOV by day": "none", "orders placed by day": "line",
                         "average review score": "card"}[question]
    data = _turn(http, "Top 2 categories by GMV", range=empty)
    assert data["citation"] is None and data["result"]["visualization"] == {"kind": "none"}
    assert _turn(http, "GMV", range={"start_date": "2018-01-07", "end_date": "2018-01-08"}
                 )["result"]["table"]["rows"][0][2] == "100.00"
    _turn(http, "GMV", 409, "DATASET_CHANGED", expected_dataset_version="old")


@pytest.mark.parametrize("kind,text,reason", [
    ("clarification_required", "sales", "METRIC"),
    ("clarification_required", "GMV trend", "GRAIN"),
    ("clarification_required", "top categories by GMV", "TOP_N"),
    ("clarification_required", "GMV [2018-01-07,2018-01-08)", "DATES"),
    ("clarification_required", "GMV and AOV", "METRIC"),
    ("clarification_required", "same as last time", "INTENT_UNCERTAIN"),
    ("rejected", "net revenue", "UNSUPPORTED"),
    ("rejected", "GMV by state", "UNSUPPORTED"),
    ("rejected", "GMV; SELECT sentinel_private_text FROM bronze.records", "UNSAFE"),
])
def test_http_nonanswers_never_execute(http, monkeypatch, caplog, kind, text, reason):
    def forbidden(*args, **kwargs):
        pytest.fail("A non-answer invoked the executor")
    monkeypatch.setattr(runtime.Executor, "execute", forbidden)
    outcome = _turn(http, text)
    assert (outcome["status"], outcome["reason"]) == (kind, reason)
    assert "result" not in outcome
    assert "sentinel_private_text" not in repr(outcome) + caplog.text


def test_http_readiness_closed_and_rate_limit(http, boundary, monkeypatch):
    _, _, gate, _, _ = boundary
    gate.invalidate()
    def forbidden(*args, **kwargs):
        pytest.fail("Unready turn attempted connection")
    monkeypatch.setattr(runtime.psycopg, "connect", forbidden)
    for _ in range(10):
        _turn(http, "GMV", 503, "DATA_UNAVAILABLE")
    _turn(http, "GMV", 429, "BUSY")


def test_http_active_disconnect_and_lock_timeout(http, boundary):
    db, _, _, _, service = boundary
    async def disconnect_on_lock():
        events = []
        sent_body = False
        scope = {"type": "http", "asgi": {"version": "3.0"}, "method": "POST", "scheme": "http",
                 "path": PATH, "query_string": b"", "headers": [
                     (key.lower().encode(), value.encode()) for key, value in (HEADERS | {"Host": "localhost:8000"}).items()]}
        async def receive():
            nonlocal sent_body
            if not sent_body:
                sent_body = True
                return {"type": "http.request", "body": json.dumps(BODY).encode()}
            while True:
                db.execute("SELECT pg_stat_clear_snapshot()")
                if db.execute("""SELECT 1 FROM pg_stat_activity WHERE usename='datapilot_copilot'
                                 AND wait_event_type='Lock'""").fetchone():
                    return {"type": "http.disconnect"}
                await asyncio.sleep(0.005)

        async def send(event):
            events.append(event)

        await asyncio.wait_for(app(scope, receive, send), 2)
        assert events[0]["status"] == 204

    with db.transaction():
        db.execute("LOCK TABLE published.daily_kpis IN ACCESS EXCLUSIVE MODE")
        _turn(http, "GMV", 503, "DATA_UNAVAILABLE")
        asyncio.run(disconnect_on_lock())
        assert service.drain(2)
        assert service.events["query_canceled"] == 1
        assert service.events["termination_confirmed"] == 1
    assert not db.execute("SELECT 1 FROM pg_stat_activity WHERE usename='datapilot_copilot'").fetchone()


def test_http_saturation(http, monkeypatch):
    started = [Event(), Event()]
    release = Event()
    slots = iter(started)
    original = runtime.Executor.execute

    def wait(self, *args, **kwargs):
        next(slots).set()
        assert release.wait(3)
        return original(self, *args, **kwargs)

    monkeypatch.setattr(runtime.Executor, "execute", wait)
    with ThreadPoolExecutor(2) as pool:
        jobs = [pool.submit(_turn, http, "GMV") for _ in started]
        try:
            assert all(event.wait(1.5) for event in started)
            _turn(http, "GMV", 429, "BUSY")
        finally:
            release.set()
        assert all(job.result()["status"] == "answered" for job in jobs)


@pytest.mark.parametrize("size,expected,code", [
    (66000, 503, "RESULT_LIMIT"), (1000, 500, "INTERNAL_ERROR"),
])
def test_http_rejects_bad_final_payload(http, monkeypatch, caplog, size, expected, code):
    from backend import copilot_http

    original = copilot_http._answer
    sentinel = "sensitive_diagnostic"

    def altered(plan, summary):
        return original(plan, summary) | {"unexpected": sentinel + "x" * size}

    monkeypatch.setattr(copilot_http, "_answer", altered)
    payload = _turn(http, "GMV", expected, code)
    assert sentinel not in repr(payload) + caplog.text


def test_http_q22_adjusted_eligibility(http, boundary):
    db = boundary[0]
    try:
        db.execute("""UPDATE published.daily_kpis SET delivery_time_orders=0, delivery_seconds=0,
                      on_time_eligible_orders=0 WHERE purchase_date='2018-01-08'""")
        value = _turn(http, "average delivery hours")["result"]["table"]["rows"][0]
        assert value[2:] == ["48.00", "172800", 1]
    finally:
        _seed(db)


def test_http_expired_readiness(http, boundary, monkeypatch):
    from backend import copilot_readiness

    clock = copilot_readiness.lease_ns
    monkeypatch.setattr(copilot_readiness, "lease_ns", lambda: clock() + 301_000_000_000)
    _turn(http, "GMV", 503, "DATA_UNAVAILABLE")


def test_closed_gate_preserves_body_errors(http, boundary, monkeypatch):
    boundary[-1].drain()
    monkeypatch.setattr(psycopg, "connect", lambda **kw: pytest.fail("unexpected database access"))
    for body in (b"{", b"{}", b'{"question":1}'):
        checked(http.post(PATH, headers=HEADERS, content=body), 422, "VALIDATION_ERROR")
    checked(http.post(PATH, headers=HEADERS, content=iter([b"x" * 8192, b"x"])), 413, "REQUEST_LIMIT")
    assert _turn(http, "GMV", 503, "DATA_UNAVAILABLE")["provider"]["mode"] == "deterministic"


def test_closed_request_cannot_gain_lease_during_body_read(http, boundary, monkeypatch):
    from backend import copilot_http

    _, _, gate, key, _ = boundary
    old = gate.check()
    gate.invalidate()
    decode = copilot_http._decode

    async def reopen(*args):
        record = replace(old, challenge=gate.new_challenge())
        gate.accept(record, record.mac(key))
        return await decode(*args)

    monkeypatch.setattr(copilot_http, "_decode", reopen)
    monkeypatch.setattr(copilot_http, "interpret", lambda *args: pytest.fail("unadmitted turn reached planner"))
    _turn(http, "GMV", 503, "DATA_UNAVAILABLE")
    assert gate.check() is not old


@pytest.mark.parametrize("when", ["before", "expired", "start", "timeout", "disconnect"])
def test_response_start_boundary(http, boundary, when, caplog, monkeypatch):
    from backend import copilot_readiness
    from backend.copilot_http import CopilotDispatch

    service = boundary[-1]
    route = next(r for r in app.routes if r.path == PATH and "POST" in r.methods)
    events = []
    scope = {"type": "http", "method": "POST", "path": PATH, "query_string": b"", "headers": [
        (k.lower().encode(), v.encode()) for k, v in (HEADERS | {"Host": "localhost:8000"}).items()]}

    async def endpoint(request):
        result = await route.endpoint(request)
        if when == "before":
            assert not service.drain(0)
        if when == "expired":
            clock = copilot_readiness.lease_ns
            monkeypatch.setattr(copilot_readiness, "lease_ns", lambda: clock() + copilot_readiness.TTL_NS)
        if when == "timeout":
            result.deadline = 0
        return result

    async def receive():
        return {"type": "http.request", "body": json.dumps(BODY | {"question": "sales"}).encode()}

    async def send(event):
        events.append(event)
        if event["type"] == "http.response.start":
            if when == "start":
                assert not service.drain(0)
            if when == "disconnect":
                raise BrokenPipeError()
        else:
            assert service.drain(0)

    dispatch = CopilotDispatch(app, endpoint)
    if when == "disconnect":
        with caplog.at_level("INFO", logger="datapilot.copilot"), pytest.raises(BrokenPipeError):
            asyncio.run(dispatch(scope, receive, send))
        assert len(events) == 1 and "method=POST outcome=disconnected" in caplog.text
    else:
        asyncio.run(dispatch(scope, receive, send))
        assert len(events) == 2
        assert events[0]["status"] == {"before": 503, "expired": 503, "start": 200, "timeout": 504}[when]
        payload = json.loads(events[1]["body"])
        if when == "start":
            assert payload["status"] == "clarification_required"
        else:
            assert payload["error"]["code"] == ("TURN_TIMEOUT" if when == "timeout" else "DATA_UNAVAILABLE")
    assert app.state.copilot_admission.active == 0
    assert service.drain(0)


@pytest.mark.parametrize("question", ["GMV", "net revenue", "sales"])
def test_maintenance_during_serialization(http, boundary, monkeypatch, question):
    from backend import copilot_http

    service = boundary[-1]
    original = copilot_http.json.dumps
    observed = []

    def serialize(value, *args, **kwargs):
        body = original(value, *args, **kwargs)
        if isinstance(value, dict) and "timings_ms" in value:
            observed.append(service.drain(0))
        return body

    monkeypatch.setattr(copilot_http.json, "dumps", serialize)
    _turn(http, question, 503, "DATA_UNAVAILABLE")
    assert observed == [False]
    assert service.drain(0)


def test_maintenance_cancels_active_and_forbids_reopening(boundary):
    db, target, gate, key, service = boundary
    with db.transaction(), ThreadPoolExecutor(1) as pool:
        db.execute("LOCK TABLE published.daily_kpis IN ACCESS EXCLUSIVE MODE")
        running = pool.submit(service.execute, interpret("GMV", S1))
        stop = time.monotonic() + 1
        while time.monotonic() < stop:
            db.execute("SELECT pg_stat_clear_snapshot()")
            if db.execute("""SELECT 1 FROM pg_stat_activity WHERE usename='datapilot_copilot'
                             AND wait_event_type='Lock'""").fetchone():
                break
        else:
            pytest.fail("No active query")
        assert service.drain(2)
        with pytest.raises(Unavailable):
            running.result(1)
        assert service.events["termination_confirmed"] == 1
    with pytest.raises(Unavailable):
        operator.refresh(db, target, CLIENT, gate, key)
    with pytest.raises(Unavailable):
        service.begin_turn()


def test_prepare_operator_load(cluster):
    """Last fixture before the separate worker starts. Synthetic 100,000-row publication."""
    db, _ = cluster
    with db.transaction():
        db.execute("DELETE FROM published.daily_category_sales")
        db.execute("DELETE FROM published.daily_kpis")
        db.execute("UPDATE published.dataset SET coverage_end=coverage_start+1000")
        db.execute("""INSERT INTO published.daily_kpis
                      SELECT coverage_start+i,100,100,100,100,0,0,0,0,0,0,0,0,0
                      FROM published.dataset,generate_series(0,999) i""")
        db.execute("""INSERT INTO published.daily_category_sales
                      SELECT purchase_date,'c'||i,'Category '||i,1,1
                      FROM published.daily_kpis,generate_series(1,100) i""")
        operator.verify_publication(db)
