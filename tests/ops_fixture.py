"""Only mounted in the disposable two-identity acceptance project."""
import logging
import os
import secrets
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from threading import Event
from unittest import TestCase
from unittest.mock import patch

from backend import copilot_control as control
from backend.copilot_control import Network, SOCKET, Worker
from backend.copilot_readiness import Target, Unavailable

logging.basicConfig(level=logging.INFO, format="%(message)s")
network = Network("172.30.251.2", "172.30.251.3", os.environ["DP05_CLUSTER"])
key = bytes.fromhex(os.environ["DP05_KEY"])
blocked = TestCase().assertRaises


def until(predicate):
    stop = time.monotonic() + 8
    while not predicate():
        assert time.monotonic() < stop
        time.sleep(0.01)


def check_worker():
    from fastapi.testclient import TestClient
    from backend.main import app, contract
    from backend.copilot_http import PATH, attach

    attach(app, contract)

    assert not {"DP05_ADMIN", "API_PASSWORD", "DP05_DBT", "PGPASSWORD"} & os.environ.keys()
    assert "infra.copilot_operator" not in sys.modules
    target = Target(network.server, os.environ["DP05_COPILOT"])
    until(SOCKET.exists)
    worker = Worker(target, network, key)
    app.state.copilot_executor = worker.executor
    with TestClient(app, base_url="http://localhost:8000") as client:
        def turn(status):
            reply = client.post(PATH, headers={"Origin": "http://localhost:5173", "X-DataPilot-Copilot": "1"},
                                json={"question": "GMV", "expected_dataset_version": "synthetic-s1",
                                      "range": {"start_date": "2018-01-07", "end_date": "2018-01-10"}})
            assert reply.status_code == status
            if status == 200:
                assert reply.json()["result"]["table"]["rows"][0][-1] == "300.00"
            else:
                assert reply.json()["error"]["code"] == "DATA_UNAVAILABLE"

        turn(503)
        if os.environ["DP05_SCENARIO"] == "stale-hba":
            with blocked(Unavailable):
                worker.renew()
            turn(503)
            print("Active HBA mismatch blocked despite restored catalog file")
            return

        for candidate in (Worker(target, network, secrets.token_bytes(32)),
                          Worker(target, replace(network, client="172.30.251.6"), key),
                          Worker(replace(target, password=secrets.token_hex(32)), network, key)):
            with blocked(Unavailable):
                candidate.renew()
            with blocked(Unavailable):
                candidate.executor.begin_turn()
            assert candidate.drain()

        worker.renew()
        turn(200)
        # Keep a turn admitted while the operator verifies. It may still execute under its old lease.
        old = worker.executor.begin_turn()
        with ThreadPoolExecutor(1) as pool:
            replacement = pool.submit(worker.renew)
            try:
                until(lambda: worker._gate._paused)
                assert not replacement.done()
                turn(503)
                worker.executor.check_ready(old)
            finally:
                worker.executor.end_turn()
            replacement.result(5)
        with blocked(Unavailable):
            worker.executor.check_ready(old)
        turn(200)
        peer = control.peer
        active = worker.executor.begin_turn()
        try:
            with patch.object(control, "peer", lambda channel, uid: peer(channel, uid + 2)), blocked(Unavailable):
                worker.renew()
            with blocked(Unavailable):
                worker.executor.check_ready(active)
        finally:
            worker.executor.end_turn()
        turn(503)
        with blocked(Unavailable):
            worker.renew()
        assert worker.drain()

        # Real renewal loop, shortened only for this fixture.
        restart = Worker(target, network, key)
        app.state.copilot_executor = restart.executor
        turn(503)
        with patch.object(control, "RENEW", 0.25):
            restart.start()
            until(lambda: restart._previous is not None)
            first = restart._previous
            until(lambda: restart._previous is not first)
            turn(200)
            assert restart.drain()
            restart._thread.join(2)
            assert not restart._thread.is_alive()
        turn(503)
        # A late successful login cannot reopen a worker stopped during renewal.
        stop = Worker(target, network, key)
        entered, release = Event(), Event()
        login = control.login

        def delayed(*args):
            login(*args)
            entered.set()
            assert release.wait(5)

        with patch.object(control, "login", delayed), ThreadPoolExecutor(1) as pool:
            in_progress = pool.submit(stop.renew)
            try:
                assert entered.wait(8)
                assert not stop.executor.drain(0)
            finally:
                release.set()
            with blocked(Unavailable):
                in_progress.result(2)
        assert stop.drain()
        with blocked(Unavailable):
            stop.executor.begin_turn()
    print("Separate identities, wrong credentials, source, peer, renewal, restart and drain OK")


if sys.argv[1] == "issuer":
    assert "DP05_COPILOT" not in os.environ
    from infra.copilot_issuer import serve
    serve(network, key, os.environ["DP05_ADMIN"])
else:
    check_worker()
