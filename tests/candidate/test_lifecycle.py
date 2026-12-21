"""Portable fault injection. No Docker, database, guest clock or physical resume implied."""
import asyncio
import io
import time
from threading import Event, Lock
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest

from backend import candidate_watch as guest
from backend.copilot_control import Worker
from backend.copilot_readiness import Unavailable
from infra import candidate_operator as owner
from infra import candidate_supervisor as host

PROJECT = "dp05b5-synthetic-" + "a" * 32
GEN = "b" * 32
PIN = "c" * 64
NONCE = "d" * 32
EXIT = dict(Status="exited", Pid=0, Running=False, Restarting=False, Paused=False, Dead=False,
            OOMKilled=False, ExitCode=0)


def supervisor():
    instance = host.Supervisor(PROJECT, GEN)
    instance.inventory = PIN
    return instance


def frame(role="issuer", count=1, seq=0, generation=GEN, pin=PIN):
    return f"{generation} {role} {seq} {NONCE} {count} {pin} 0\n"


def test_invalid_transition_terminal_and_redacted(capsys):
    guard = supervisor()
    assert guard.state == "closed"
    with pytest.raises(RuntimeError):
        guard.move("open")
    assert guard.state == "unknown" and guard.stop.is_set()
    with pytest.raises(RuntimeError):
        guard.move("starting")
    assert PIN not in capsys.readouterr().out


def test_missing_ack_blocks_ready_and_still_attempts_containment():
    guard = supervisor()
    guard.move("starting")
    guard.ready["worker"].set()
    with pytest.raises(RuntimeError):
        guard.move("ready")
    guard.identify = Mock(side_effect=RuntimeError())
    guard.compose = Mock(return_value="")
    with patch.object(host, "docker", side_effect=RuntimeError()), pytest.raises(RuntimeError):
        guard.shutdown()
    guard.compose.assert_called_once()
    assert guard.state == "unknown"


@pytest.mark.parametrize("line", ["", "bad", frame("worker"), frame(generation="a" * 32),
                                  frame(pin="d" * 64), frame(seq=1), frame(count=2)])
def test_bad_start_ack_loses_supervision(line, capsys):
    guard = supervisor()
    guard.ids["issuer"] = "mock"
    guard.origin = (0, 0, 0)
    with patch.object(host.subprocess, "Popen") as start, patch.object(host, "clocks", return_value=guard.origin):
        start.return_value.stdout = io.StringIO(line)
        guard.monitor("issuer")
    assert guard.stop.is_set() and not guard.ready["issuer"].is_set()
    assert PIN not in capsys.readouterr().out


def test_missing_issuer_real_renewal_required_and_replay_rejected():
    guard = supervisor()
    with pytest.raises(RuntimeError):
        guard.observe(frame("worker"), "worker", 0, 0)
    guard.observe(frame(), "issuer", 0, 0)
    guard.observe(frame("worker"), "worker", 0, 0)
    assert not guard.ready["worker"].is_set()
    guard.observe(frame("worker", 2, 1), "worker", 1, 1)
    assert guard.ready["worker"].is_set()
    with pytest.raises(RuntimeError):
        guard.observe(frame("worker", 2, 1), "worker", 2, 2)
    guard.last_issuer = time.monotonic() - 3
    with pytest.raises(RuntimeError):
        guard.observe(frame("worker", 2, 2), "worker", 2, 2)


@pytest.mark.parametrize("now", [(2, 2, 2), (-1, 0, 0), (0.1, 1, 0.1), (300, 300, 0), (0.4, 0.4, 0.1)])
def test_simulated_host_gap_or_rollback(now):
    assert not host.continuous((0, 0, 0), now)
    assert host.continuous((0, 0), (0.1, 0.1))


def test_failed_renewal_cannot_report_old_acceptance():
    worker = Mock(accepted=2)
    worker._stop.is_set.return_value = False
    worker._gate.check.side_effect = Unavailable()
    with pytest.raises(Unavailable):
        Worker.status(worker)


def test_exchange_exception_revokes_and_stops():
    worker = Mock(_stop=Event())
    worker._gate.renewing = Lock()
    worker._exchange.side_effect = OSError("private")
    with pytest.raises(Unavailable):
        Worker.renew(worker)
    worker._gate.close.assert_called_once()
    assert worker._stop.is_set()
    worker._gate.check.side_effect = None
    worker._thread.is_alive.return_value = False
    with pytest.raises(Unavailable):
        Worker.status(worker)


def test_guest_waits_for_new_host_round_trip(monkeypatch):
    monkeypatch.setattr(guest, "lease_ns", lambda: 10)
    watch = guest.Watch()
    assert not watch.open
    with pytest.raises(Unavailable):
        watch.authorize("open", 1)
    watch.authorize("open", 2)
    calls = []

    async def app(scope, receive, send):
        await scope["datapilot_supervise"]()
        calls.append("admitted")

    async def closed(*args):
        calls.append("closed")

    async def exercise():
        wrapped = watch.wrap(app, Mock(), closed)
        task = asyncio.create_task(wrapped({"type": "http", "path": "/", "method": "POST"}, None, None))
        await asyncio.sleep(0)
        watch.authorize("open", 2)
        await asyncio.sleep(0.03)
        assert not calls
        watch.open = False
        with pytest.raises(Unavailable):
            await task
    asyncio.run(exercise())
    assert not calls
    monkeypatch.setattr(guest, "lease_ns", lambda: watch.until)
    with pytest.raises(Unavailable):
        watch.authorize("open", 2)


def test_fence_between_dispatch_and_success_prevents_forwarding(monkeypatch):
    monkeypatch.setattr(guest, "lease_ns", lambda: 10)
    watch = guest.Watch()
    watch.authorize("open", 2)
    forwarded = []

    async def app(scope, receive, send):
        watch.open = False
        await scope["datapilot_supervise"]()
        await send({"type": "http.response.start", "status": 200})

    async def send(event):
        forwarded.append(event)

    async def exercise():
        wrapped = watch.wrap(app, Mock(), None)
        task = asyncio.create_task(wrapped({"type": "http", "path": "/", "method": "POST"}, None, send))
        await asyncio.sleep(0)
        watch.authorize("open", 2)
        watch.authorize("open", 2)
        with pytest.raises(Unavailable):
            await task
    asyncio.run(exercise())
    assert not forwarded


def test_monitor_demands_drain_reply_and_exit():
    guard = supervisor()
    guard.ids["worker"] = "mock"
    guard.origin = (0, 0, 0)
    guard.last_issuer = time.monotonic()
    guard.stop.set()
    token = f"{GEN} worker 0 {NONCE}"
    with patch.object(host.subprocess, "Popen") as start, patch.object(host, "clocks", return_value=guard.origin):
        process = start.return_value
        process.stdout = io.StringIO(frame("worker") +
                                    f"drain=1 cancellations=1 pending_observed=1 unresolved=0 quarantined=0\n"
                                    f"{token} drained\n")
        process.wait.return_value = 0
        guard.monitor("worker")
        process.stdin.write.assert_called_once_with(token + " stop\n")
        assert guard.drained == {"worker"} and not guard.lost.is_set()


def test_no_receipt_cannot_disable_an_unknown_existing_role(tmp_path, monkeypatch):
    monkeypatch.setattr(owner, "PIN", tmp_path / GEN)
    monkeypatch.setattr(owner, "APPROVAL", tmp_path / "approval")
    with patch.object(owner, "owner") as connect, patch.object(owner, "_owner", return_value=5), \
            patch.object(owner, "contain") as contain:
        db = connect.return_value.__enter__.return_value
        db.execute.return_value.fetchone.return_value = ("datapilot_copilot",)
        with pytest.raises(Unavailable):
            owner.recover(Mock(), "unused")
        contain.assert_not_called()


@pytest.mark.parametrize("stage", ["start", "body"])
def test_stalled_send_is_bounded(stage):
    released = []

    async def send(event):
        if event == stage:
            await asyncio.Event().wait()

    async def app(scope, receive, send):
        try:
            await send("start")
            await send("body")
        finally:
            released.append(True)

    with pytest.raises(TimeoutError):
        asyncio.run(guest.bounded(app, {"type": "http"}, None, send, 0.01))
    assert released == [True]


@pytest.mark.parametrize("reason", ["quarantine", "sender", "transport", "thread", "none"])
def test_drain_requires_all_evidence(reason):
    server, service, worker = Mock(), Mock(), Mock()
    worker.executor.events = dict(cancel_requested=1, cancel_pending=int(reason == "sender"),
                                  cleanup_pending=0, quarantined=int(reason == "quarantine"))
    worker.drain.return_value = reason not in ("sender", "quarantine")
    worker.failed = False
    service.is_alive.return_value = reason == "thread"
    server.server_state = SimpleNamespace(tasks=[], connections=[1] if reason == "transport" else [])
    assert guest.drain(service, server, worker) is (reason == "none")
    assert server.should_exit
    service.join.assert_called_once()


@pytest.mark.parametrize("field,value", [("Running", True), ("Pid", 7), ("Status", "dead"),
                                         ("Restarting", True), ("Paused", True)])
def test_stop_command_is_not_proof(field, value):
    guard = supervisor()
    guard.inspect = Mock(return_value=EXIT | {field: value})
    with patch.object(host, "docker"), pytest.raises(RuntimeError):
        guard.terminate("id")
    assert guard.inspect.call_count == 2


@pytest.mark.parametrize("process,drain,db,expected", [(True, True, True, "confirmed"),
                          (True, False, True, "failed"), (False, True, True, "unknown"),
                          (True, True, False, "unknown")])
def test_shutdown_runs_containment_even_on_failed_verification(process, drain, db, expected):
    guard = supervisor()
    guard.move("starting")
    guard.drained = set(guard.ready) if drain else set()
    guard.identify = Mock(return_value="verified")
    guard.terminate = Mock(return_value=EXIT, side_effect=None if process else RuntimeError())
    guard.compose = Mock(return_value="Containment verified" if db else "")
    guard.probe = Mock()
    labels = {"com.docker.compose.project": PROJECT, "com.docker.compose.service": "bootstrap", "dp.generation": GEN}
    with patch.object(host, "docker", return_value=host.json.dumps(labels)):
        if expected == "unknown":
            with pytest.raises(RuntimeError):
                guard.shutdown()
        else:
            guard.shutdown()
    assert guard.state == expected and guard.stop.is_set()
    guard.compose.assert_called_once()


def test_surviving_database_session_blocks_proof():
    db = Mock()
    db.execute.return_value.fetchone.return_value = (False,)
    with pytest.raises(Unavailable):
        owner.sessions_clear(db)


@pytest.mark.parametrize("same,proof", [(True, True), (False, False), (False, True)])
def test_recovery_requires_distinct_generation_and_verified_receipt(tmp_path, monkeypatch, same, proof):
    old = {"generation": GEN}
    monkeypatch.setattr(owner, "STATE", tmp_path)
    monkeypatch.setattr(owner, "PIN", tmp_path / "new")
    monkeypatch.setattr(owner, "APPROVAL", tmp_path / "approval")
    new = GEN if same else "e" * 32
    with patch.object(owner, "read", return_value=owner.digest(old) if proof else "-"), \
            patch.object(owner, "owner") as connect, patch.object(owner, "sessions_clear"), \
            patch.object(owner, "provision", return_value={"inventory": PIN}) as grant, \
            patch.object(owner, "denied"), patch.object(owner, "attest", return_value=(Mock(), None)), \
            patch.object(owner, "check_pin"), patch.object(owner, "persist"):
        net = SimpleNamespace(server="172.30.252.2", cluster="123", client="172.30.252.3")
        if same or not proof:
            with pytest.raises(Unavailable):
                owner.bootstrap(net, "admin", "x" * 64, new, old)
            connect.assert_not_called()
        else:
            owner.bootstrap(net, "admin", "x" * 64, new, old)
            assert grant.call_args.kwargs["previous"] == old
