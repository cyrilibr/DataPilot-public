"""No database. Fail closed on driver, publication and evidence inconsistencies."""

import secrets
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from decimal import Decimal
from threading import Event
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from backend import copilot_executor as executor
from backend import copilot_results as results
from backend.copilot_metrics import measure, ranking_value
from backend.copilot_planner import Scope, interpret
from backend.copilot_readiness import DATABASE, ROLE, Readiness, Record, Target, Unavailable, manifest

SCOPE = Scope(date(2018, 1, 7), date(2018, 1, 10), "synthetic-s1")
PLAN = interpret("top 2 categories by GMV", SCOPE)
A = ("a", "A", "A", Decimal("70.00"))
B = ("b", "B", "B", Decimal("70.00"))


@pytest.mark.parametrize("rows", [
    [B, A], [A, A], [A], [A, B, B], [A, ("b", "B", "B", Decimal("80"))],
    [A, ("b", "B", "X", Decimal(1))], [A, ("b", "x" * 129, "x" * 129, Decimal(1))],
    [A, ("b", "A\u202e", "A\u202e", Decimal(1))], [A, ("", "B", "B", Decimal(1))],
])
def test_bad_ranking(rows):
    with pytest.raises(Unavailable):
        results.evidence(PLAN, {}, "rank_gmv", rows, 2)


def test_one_aggregate_without_inventing_a_companion():
    assert ranking_value("gmv_brl", Decimal(0)) == "0.00"
    assert ranking_value("items_sold", Decimal(1)) == 1
    with pytest.raises(ValueError):
        measure("gmv_brl", [{"gmv_brl": Decimal("12.34")}], categories=True)
    with pytest.raises(results.ResultLimit):
        results.evidence(PLAN, {"padding": "x" * 65536}, "rank_gmv", [A, B], 2)


@pytest.mark.parametrize("metric,value", [
    ("gmv_brl", "10.10"), ("gmv_brl", Decimal("1.001")), ("items_sold", Decimal("1.5")),
    ("items_sold", Decimal(0)), ("items_sold", Decimal(2**53)), ("aov_brl", Decimal("1")),
])
def test_invalid_selected_sum(metric, value):
    with pytest.raises(ValueError):
        ranking_value(metric, value)


@pytest.mark.parametrize("name,oid,value", [
    ("n", 20, 1), ("days", 23, 1), ("days", 20, True), ("days", 20, None), ("days", 20, Decimal(1)),
])
def test_descriptors(name, oid, value):
    cursor = Mock(description=[SimpleNamespace(name=name, type_code=oid)], rowcount=1)
    cursor.fetchall.return_value = [(value,)]
    with pytest.raises(Unavailable):
        results.fetch(cursor, "days")


def test_defensive_kpi_boundaries():
    plan = interpret("orders placed", SCOPE)
    for first, last, days in [(SCOPE.start, SCOPE.end, 3), (SCOPE.start, date(2018, 1, 9), 2)]:
        with pytest.raises(Unavailable):
            results.evidence(plan, {}, "total", [(first, last, days, *([Decimal(0)] * 12))], None)


def test_no_fallback_or_raw_details(monkeypatch):
    address = "172.30.251.2"
    target = Target(address, secrets.token_hex(32))
    key = secrets.token_bytes(32)
    gate = Readiness(address, key)
    lease = Record(gate.challenge, address, DATABASE, ROLE, "1", 1, 2, 160000, "a"*64, manifest())
    gate.accept(lease, lease.mac(key))
    connection = Mock(side_effect=RuntimeError("sensitive diagnostic"))
    monkeypatch.setattr(executor.psycopg, "connect", connection)
    with pytest.raises(Unavailable) as error:
        executor.Executor(target, gate).execute(PLAN)
    assert not str(error.value) and error.value.__context__ is None
    assert target.password not in repr(target)
    connection.assert_called_once_with(**target.options(), autocommit=True)


def test_failed_cleanup_cannot_recycle_permit(monkeypatch):
    address = "172.30.251.2"
    target = Target(address, secrets.token_hex(32))
    key = secrets.token_bytes(32)
    gate = Readiness(address, key)
    lease = Record(gate.challenge, address, DATABASE, ROLE, "1", 1, 2, 160000, "a"*64, manifest())
    gate.accept(lease, lease.mac(key))
    connection = Mock()
    connection.info = SimpleNamespace(server_version=160000, user=ROLE, dbname=DATABASE,
                                      hostaddr=address, transaction_status=executor.psycopg.pq.TransactionStatus.INERROR)
    connection.execute.side_effect = RuntimeError("unconfirmed rollback")
    monkeypatch.setattr(executor.psycopg, "connect", Mock(return_value=connection))
    service = executor.Executor(target, gate)
    for _ in range(2):
        with pytest.raises(Unavailable):
            service.execute(PLAN)
    assert service.events["quarantined"] == 1
    with pytest.raises(Unavailable):
        service.execute(PLAN)
    assert connection.close.call_count == 1
    with pytest.raises(Unavailable):
        renewed = Record(gate.challenge, address, DATABASE, ROLE, "1", 1, 2, 160000, "a"*64, manifest())
        gate.accept(renewed, renewed.mac(key))
    assert not service.drain(timeout=0)


@pytest.mark.parametrize("timeout", [False, True])
def test_cleanup_cannot_recycle_during_cancel_send(timeout):
    address, key = "172.30.251.2", secrets.token_bytes(32)
    gate = Readiness(address, key)
    lease = Record(gate.challenge, address, DATABASE, ROLE, "1", 1, 2, 160000, "a" * 64, manifest())
    gate.accept(lease, lease.mac(key))
    service = executor.Executor(Target(address, secrets.token_hex(32)), gate)
    assert service._slots.acquire(False) and service._slots.acquire(False)
    work = executor._Work("-")
    entered, release, finished = Event(), Event(), Event()

    def blocked_sender(**kwargs):
        entered.set()
        release.wait(5)
        finished.set()

    db = work.connection = Mock(closed=False)
    db.info.transaction_status = executor.psycopg.pq.TransactionStatus.IDLE
    db.close.side_effect = lambda: setattr(db, "closed", True)
    db.cancel_safe.side_effect = blocked_sender
    with ThreadPoolExecutor(1) as pool:
        cancel = pool.submit(service._cancel, work)
        try:
            assert entered.wait(1)
            service._cleanup(db, work)
            assert work.confirmed and work.done.is_set() and not finished.is_set()
            assert not service._slots.acquire(False)
            with pytest.raises(executor.Busy):
                service.execute(PLAN)
            if timeout:
                cancel.result(2)
                assert service.events["cancel_pending"] == 1
                with pytest.raises(Unavailable):
                    service.begin_turn()
        finally:
            release.set()
        cancel.result(2)
    assert finished.wait(1)
    service._slots.release()
    assert service.drain(0) is (not timeout)
