"""Deterministic lifecycle regressions without process or database access."""
import asyncio
import io
import json
import sys
from threading import Event, Thread
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest

from backend import candidate_watch as guest, copilot_http as http, copilot_readiness as readiness
from backend.candidate import worker_app
from backend.copilot_control import Worker
from backend.copilot_executor import Executor
from infra import candidate_supervisor as host

GEN = "b" * 32
PROJECT = "dp05b5-synthetic-" + "a" * 32
PIN = "c" * 64


@pytest.fixture
def worker(monkeypatch):
    monkeypatch.setattr(guest, "lease_ns", lambda: 10)
    monkeypatch.setattr(readiness, "lease_ns", lambda: 10)
    address, key = "172.30.252.2", b"x" * 32
    gate = readiness.Readiness(address, key)

    def issue():
        record = readiness.Record(gate.new_challenge(), address, readiness.DATABASE, readiness.ROLE,
                                  "123", 1, 2, 160000, PIN, readiness.manifest())
        return record, record.mac(key)

    gate.accept(*issue())
    worker = Worker.__new__(Worker)
    worker._stop, worker._gate = Event(), gate
    worker.failed = False
    worker._thread = Thread()
    worker.accepted = 2
    worker.executor = Executor(readiness.Target(address, "a" * 64), gate)
    return worker, gate, issue


def test_renewal_failure_between_status_and_stop(worker, monkeypatch, capsys):
    worker, gate, _ = worker
    worker._thread.is_alive = Mock(return_value=True)
    worker._exchange = Mock(side_effect=OSError())
    monkeypatch.setattr(sys, "argv", ["worker", "worker", "123", GEN])
    monkeypatch.setattr(guest, "signal", Mock())
    terminated = Event()
    server = SimpleNamespace(should_exit=False, server_state=SimpleNamespace(connections=[], tasks=[]))

    def stop_after_status(size):
        frame = capsys.readouterr().out.split()
        assert frame[4] == "2"
        with pytest.raises(readiness.Unavailable):
            worker.renew()
        worker._thread.is_alive.return_value = False
        return " ".join(frame[:4]) + " stop\n"

    def shutdown(service):
        server.should_exit = True
        terminated.set()
        return guest.drain(service, server, worker)

    monkeypatch.setattr(sys, "stdin", Mock(readline=stop_after_status))
    with pytest.raises(readiness.Unavailable):
        guest.supervise("worker", guest.Watch(), terminated.wait, worker.status,
                        shutdown, stopping=lambda: server.should_exit)
    assert worker.failed
    assert " failed\n" in capsys.readouterr().out


@pytest.mark.parametrize("expire", [True, False])
def test_readiness_closure_after_stop_status(worker, monkeypatch, capsys, expire):
    worker, gate, _ = worker
    watch = guest.Watch()
    monkeypatch.setattr(gate, "_domain", watch.check)
    worker._thread.is_alive = lambda: not worker._stop.is_set()
    monkeypatch.setattr(sys, "argv", ["worker", "worker", "123", GEN])
    monkeypatch.setattr(guest, "signal", Mock())
    terminated = Event()
    server = SimpleNamespace(should_exit=False, server_state=SimpleNamespace(connections=[], tasks=[]))
    samples = []

    def status():
        result = worker.status()
        samples.append(result)
        if expire and len(samples) == 2:
            monkeypatch.setattr(readiness, "lease_ns", lambda: 10 + readiness.TTL_NS)
            with pytest.raises(readiness.Unavailable):
                worker.executor.check_ready()
            assert not worker.failed
        return result

    def shutdown(service):
        server.should_exit = True
        terminated.set()
        return guest.drain(service, server, worker)

    def stop(size):
        frame = capsys.readouterr().out.split()
        return " ".join(frame[:4]) + " stop\n"

    monkeypatch.setattr(sys, "stdin", Mock(readline=stop))

    def supervise():
        guest.supervise("worker", watch, terminated.wait, status, shutdown,
                        stopping=lambda: server.should_exit, close_admission=worker.close_admission)

    if expire:
        with pytest.raises(readiness.Unavailable):
            supervise()
    else:
        supervise()
    assert samples == [(2, PIN), (2, PIN)]
    assert worker.failed == expire
    assert (" failed\n" if expire else " drained\n") in capsys.readouterr().out
    with pytest.raises(readiness.Unavailable):
        gate.check()


def test_service_exception_between_status_and_stop(monkeypatch, capsys):
    monkeypatch.setattr(guest, "lease_ns", lambda: 10)
    monkeypatch.setattr(sys, "argv", ["issuer", "issuer", "123", GEN])
    monkeypatch.setattr(guest, "signal", Mock())
    fail = Event()
    stopping = Event()

    def run():
        assert fail.wait(2)
        raise RuntimeError("unexpected service failure")

    def stop_after_status(size):
        frame = capsys.readouterr().out.split()
        fail.set()
        return " ".join(frame[:4]) + " stop\n"

    def shutdown(service):
        service.join(2)
        stopping.set()
        return not service.is_alive()

    monkeypatch.setattr(sys, "stdin", Mock(readline=stop_after_status))
    with pytest.raises(readiness.Unavailable):
        guest.supervise("issuer", guest.Watch(), run, lambda: (1, PIN), shutdown, stopping=stopping.is_set)
    assert " failed\n" in capsys.readouterr().out


@pytest.mark.parametrize("stage", ["startup", "shutdown", "recovery"])
def test_broken_output_still_attempts_containment(stage, monkeypatch):
    if stage != "startup":
        supervisor = host.Supervisor(PROJECT, GEN)
    labels = {"com.docker.compose.project": PROJECT, "com.docker.compose.service": "bootstrap", "dp.generation": GEN}
    monkeypatch.setattr(host, "print", Mock(side_effect=BrokenPipeError()), raising=False)
    monkeypatch.setattr(host, "docker", Mock(return_value=json.dumps(labels)))
    if stage == "startup":
        supervisor = host.Supervisor(PROJECT, GEN)
    supervisor.identify = Mock(return_value="verified")
    supervisor.terminate = Mock(return_value=dict(Status="exited", ExitCode=0, OOMKilled=False))
    supervisor.compose = Mock(return_value="Containment verified")
    supervisor.probe = Mock()
    if stage in ("startup", "shutdown"):
        supervisor.state = "open"
        supervisor.drained = set(supervisor.ready)
    supervisor.shutdown()
    supervisor.compose.assert_called_once_with("run", "-T", "--rm", "--no-deps", "contain")
    assert supervisor.terminate.call_count == 3
    assert supervisor.state != "confirmed"


@pytest.mark.parametrize("evidence", [
    "drain=0 cancellations=1 pending_observed=1 unresolved=1 quarantined=1",
    "drain=1 cancellations=1 pending_observed=0 unresolved=0 quarantined=1",
    "drain=1 cancellations=1 pending_observed=1 unresolved=1 quarantined=0",
    "drain=1 cancellations=0 pending_observed=1 unresolved=0 quarantined=0",
])
def test_contradictory_drain_acknowledgement(evidence):
    supervisor = host.Supervisor(PROJECT, GEN)
    supervisor.inventory = PIN
    supervisor.ids["worker"] = "mock"
    supervisor.last_issuer = host.time.monotonic()
    supervisor.origin = (0, 0, 0)
    supervisor.stop.set()
    token = f"{GEN} worker 0 {'d' * 32}"
    with patch.object(host.subprocess, "Popen") as start, patch.object(host, "clocks", return_value=supervisor.origin):
        process = start.return_value
        process.stdout = io.StringIO(f"{token} 1 {PIN} 0\n{evidence}\n{token} drained\n")
        process.wait.return_value = 0
        supervisor.monitor("worker")
    assert supervisor.lost.is_set()
    assert not supervisor.drained


@pytest.mark.parametrize("fault", [None, "worker-replaced", "already-closed", "wrong-port", "wrong-reason"])
def test_proxy_fault_verifies_connection_and_gets_while_paused(fault, monkeypatch):
    supervisor = host.Supervisor(PROJECT, GEN)
    worker = "d" * 64
    router = "e" * 64
    supervisor.identify = Mock(return_value=worker)
    supervisor.compose = Mock(return_value=router)
    running = dict(Running=True, Paused=False, Pid=42, StartedAt="original")
    paused = running | {"Paused": True}
    supervisor.inspect = Mock(side_effect=[running, paused, paused | {"Pid": 43 if fault == "worker-replaced" else 42},
                                          paused, paused])
    operations = []

    def docker(command, target, *args, **kwargs):
        operations.append(command)
        if command == "inspect":
            return json.dumps({"com.docker.compose.project": PROJECT, "com.docker.compose.service": "router"})
        if command == "logs":
            if target == "upload":
                return "proxy_upload_port=40000"
            if "pause" not in operations:
                return ("Server worker/turns is UP\n" +
                        ("candidate_proxy_upload 40000 worker/turns SH" if fault == "already-closed" else ""))
            port = 40001 if fault == "wrong-port" else 40000
            reason = "SH" if fault == "wrong-reason" else "DH"
            return f"Server worker/turns is DOWN\ncandidate_proxy_upload {port} worker/turns {reason}"
        if command == "wait":
            assert target == "upload"
            return "0"
        assert command in ("pause", "unpause") and target == worker
        if command == "unpause":
            assert supervisor.lost.is_set()

    def probe(mode):
        assert mode == "fenced"
        operations.append("probe")

    monkeypatch.setattr(host, "docker", docker)
    supervisor.probe = probe
    if fault is None:
        supervisor.proxy_fault("upload")
    else:
        with pytest.raises(RuntimeError):
            supervisor.proxy_fault("upload")
    expected = ["inspect", "logs", "logs"]
    if fault != "already-closed":
        expected += ["pause", "logs", "wait", "logs"]
        if fault in (None, "worker-replaced"):
            expected.append("probe")
        if fault is None:
            expected.append("logs")
        expected.append("unpause")
    assert operations == expected


@pytest.mark.parametrize(("fault", "expected"), [
    ("pause", 503), ("invalid-during-pause", 422), ("deadline", 504), ("revoked", 503), ("stalled", 504),
])
def test_supervised_post_authorization(worker, monkeypatch, fault, expected):
    worker, gate, issue = worker
    watch = guest.Watch()
    watch.authorize("open", 2)
    app = watch.wrap(worker_app(worker), worker, worker_app())
    headers = [(b"host", b"localhost:8000"), (b"origin", b"http://localhost:5173"),
               (b"x-datapilot-copilot", b"1"), (b"content-type", b"application/json")]
    scope = dict(type="http", path=http.PATH, method="POST", headers=headers, query_string=b"")
    body = {"question": "sales", "expected_dataset_version": "synthetic-s1",
            "range": {"start_date": "2018-01-07", "end_date": "2018-01-10"}}
    now = [0]
    clock = SimpleNamespace(monotonic=lambda: now[0], monotonic_ns=lambda: now[0] * 10**9)
    monkeypatch.setattr(http, "time", clock)
    monkeypatch.setattr(readiness, "time", clock)
    if "pause" in fault:
        old = gate.check()
        record, tag = issue()
        gate.pause(record, tag, old, 100)

    async def exercise():
        events = []
        exchanges = 0

        async def exchange(_):
            nonlocal exchanges
            exchanges += 1
            if exchanges == 1 and "pause" in fault:
                gate.accept(record, tag, old)
            if exchanges == 2 and fault == "deadline":
                now[0] = 21
            if exchanges == 2 and fault == "revoked":
                gate.close()
            if exchanges == 2 and fault == "stalled":
                now[0] = 21
                await asyncio.Event().wait()
            watch.authorize("open", 2)
            watch.authorize("open", 2)

        async def receive():
            if "pause" in fault and gate.check() is old:
                gate.accept(record, tag, old)
            return {"type": "http.request", "body": json.dumps({} if expected == 422 else body).encode()}

        async def send(event):
            events.append(event)

        monkeypatch.setattr(guest, "asyncio", SimpleNamespace(sleep=exchange))
        if fault == "stalled":
            monkeypatch.setattr(http, "TURN_SECONDS", 0.05)
        await app(scope, receive, send)
        assert events[0]["status"] == expected
        assert json.loads(events[1]["body"])["error"]["code"] == (
            {422: "VALIDATION_ERROR", 503: "DATA_UNAVAILABLE", 504: "TURN_TIMEOUT"}[expected])
        assert gate._active == 0

    asyncio.run(exercise())
