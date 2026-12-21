"""Private PID 1 protocol on Docker's attached pipes. No listener or runtime credentials."""
import asyncio
import os
import re
import secrets
import signal
import sys
import time
from threading import Thread

from backend.copilot_readiness import Unavailable, lease_ns
from backend.copilot_results import require

WINDOW = 3


class Watch:
    def __init__(self):
        self.open = False
        self.sequence = 0
        self.until = lease_ns() + WINDOW * 10**9

    def check(self):
        require(lease_ns() < self.until)

    def authorize(self, command, accepted):
        self.check()
        require(command == "hold" and not self.open or command == "open" and accepted >= 2)
        self.until = lease_ns() + WINDOW * 10**9
        self.open = command == "open"
        self.sequence += 1

    def wrap(self, app, worker, closed):
        async def round_trip():
            # One challenge issued after this point must return from the host.
            target = self.sequence + 2
            while self.sequence < target:
                require(self.open)
                worker.executor.check_ready()
                await asyncio.sleep(0.02)
            require(self.open)
            worker.executor.check_ready()

        async def supervised(scope, receive, send):
            if scope["type"] != "http":
                return await app(scope, receive, send)
            check = scope["path"] == "/supervised"
            try:
                require(self.open)
                worker.executor.check_ready()
            except Unavailable:
                if not check:
                    if scope["method"] == "OPTIONS":
                        scope = dict(scope, headers=[h for h in scope["headers"] if h[0].lower() != b"origin"])
                    return await closed(scope, receive, send)
                status = 503
            else:
                status = 204 if check else None
            if status is not None:
                await send({"type": "http.response.start", "status": status, "headers": []})
                return await send({"type": "http.response.body", "body": b""})

            await app(dict(scope, datapilot_supervise=round_trip), receive, send)
        return supervised


async def bounded(app, scope, receive, send, seconds=23):
    if scope["type"] != "http":
        return await app(scope, receive, send)
    async with asyncio.timeout(seconds):
        await app(scope, receive, send)


def supervise(role, watch, run, status, shutdown, admission=None, *, stopping, close_admission=None):
    generation = sys.argv[3]
    require(re.fullmatch("[0-9a-f]{32}", generation))
    signal.signal(signal.SIGALRM, lambda *_: os._exit(72))
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(73))
    signal.alarm(WINDOW)
    service_failed = False

    def serve():
        nonlocal service_failed
        try:
            run()
        except BaseException:
            service_failed = True
        else:
            service_failed = not stopping()

    service = Thread(target=serve, daemon=True)
    service.start()
    requested = False
    ready_at_stop = False
    try:
        while service.is_alive():
            try:
                count, inventory = status()
            except Exception:
                print("readiness_lost", flush=True)
                raise
            token = f"{generation} {role} {watch.sequence} {secrets.token_hex(16)}"
            print(token, count, inventory, admission.active if admission else 0, flush=True)
            line = sys.stdin.readline(160)
            require(line.startswith(token + " ") and line.endswith("\n"))
            command = line[len(token) + 1:-1].removesuffix("\r")
            if command == "stop":
                requested = True
                try:
                    watch.check()
                    status()
                except Exception:
                    pass
                else:
                    ready_at_stop = True
                break
            watch.authorize(command, count)
            signal.alarm(WINDOW)
    finally:
        signal.alarm(10)
        watch.open = False
        try:
            if close_admission is not None:
                close_admission()
        except Exception:
            ready_at_stop = False
        finally:
            watch.until = 0
        ok = shutdown(service) and ready_at_stop and not service_failed
        if requested:
            print(token, "drained" if ok else "failed", flush=True)
        signal.alarm(0)
    require(requested and ok)


def drain(service, server, worker):
    server.should_exit = True
    deadline = time.monotonic() + 8
    drained = worker.drain(6)
    service.join(max(0, deadline - time.monotonic()))
    state = server.server_state
    events = worker.executor.events
    unresolved = not drained or service.is_alive() or bool(state.connections or state.tasks)
    quarantined = events["quarantined"]
    ok = not unresolved and not quarantined and not worker.failed
    print("drain=%d cancellations=%d pending_observed=%d unresolved=%d quarantined=%d" % (
        ok, events["cancel_requested"], events["cancel_pending"] + events["cleanup_pending"],
        unresolved, quarantined), flush=True)
    return ok
