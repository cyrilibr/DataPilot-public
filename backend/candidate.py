"""Linux-only isolated service entry points. Never load privileged modules here."""
import logging
import os
import socket
import stat
import sys
import threading
from pathlib import Path

import uvicorn
import yaml
from fastapi import FastAPI

from backend.copilot_control import Network, WORKER, Worker
from backend.copilot_http import PATH, attach
from backend.copilot_readiness import Target, digest
from backend.candidate_watch import Watch, bounded, drain, supervise
from backend.copilot_results import require

ROUTER = 21003
IDENTITY = Path("/identity")
HTTP = Path("/turns/http")


def check_file(path, uid, gid, mode):
    info = path.lstat()
    require((info.st_uid, info.st_gid, info.st_mode) == (uid, gid, mode))


def credentials(uid, names):
    require(os.geteuid() == os.getegid() == uid)
    require(set(os.environ) <= {"PATH", "LC_CTYPE", "PYTHONDONTWRITEBYTECODE", "PYTHONPATH"}
            and os.environ.get("PYTHONPATH") == "/suite:/parser.whl")
    check_file(IDENTITY, uid, uid, stat.S_IFDIR | 0o500)
    require({p.name for p in IDENTITY.iterdir()} == set(names))
    values = {}
    for name in names:
        path = IDENTITY / name
        check_file(path, uid, uid, stat.S_IFREG | 0o400)
        require(path.stat().st_nlink == 1 and path.stat().st_size == 64)
        value = path.read_text("ascii")
        require(bytes.fromhex(value).hex() == value)
        values[name] = value
    require(len(set(values.values())) == len(values))
    return values


def network():
    # Fixed addresses belong only to the isolated candidate network.
    return Network("172.30.252.2", "172.30.252.3", sys.argv[2])


def worker_app(worker=None):
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)
    attach(app, yaml.safe_load(Path("contracts/openapi.yaml").read_text("utf-8")))
    app.state.copilot_executor = worker.executor if worker else None
    return app


async def analytics_only(scope, receive, send):
    from backend.api import app

    # Keep the frozen closed-gate body/error precedence. Never grant a disabled preflight.
    if scope["type"] == "http" and scope["path"] == PATH and scope["method"] == "OPTIONS":
        scope = dict(scope, headers=[h for h in scope["headers"] if h[0].lower() != b"origin"])
    await app(scope, receive, send)


def run():
    config = dict(access_log=False, proxy_headers=False, log_config=None, workers=1, ws="none")
    if sys.argv[1] == "analytics":
        api = credentials(65534, {"analytics"})
        os.environ.update(API_PASSWORD=api["analytics"], PGHOST="172.30.252.2", PGDATABASE="datapilot")
        uvicorn.run(analytics_only, host="172.30.253.2", port=8000, **config)
        return
    require(sys.argv[1] == "worker")
    secrets = credentials(WORKER, {"restricted", "mac", "generation"})
    require(secrets["generation"] == digest(sys.argv[3]))
    target = network()
    logging.disable(logging.CRITICAL)
    threading.excepthook = lambda _: None
    watch = Watch()
    worker = Worker(Target(target.server, secrets["restricted"]), target, bytes.fromhex(secrets["mac"]),
                    supervision=watch.check, first_renewal=2)
    serving = worker_app(worker)
    app = watch.wrap(serving, worker, worker_app())

    async def transport(scope, receive, send):
        await bounded(app, scope, receive, send)

    server = uvicorn.Server(uvicorn.Config(transport, timeout_graceful_shutdown=2,
                                           timeout_keep_alive=1, **config))
    check_file(HTTP.parent, WORKER, ROUTER, stat.S_IFDIR | 0o750)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(str(HTTP))
        os.chown(HTTP, -1, ROUTER)
        os.chmod(HTTP, 0o660)
        check_file(HTTP, WORKER, ROUTER, stat.S_IFSOCK | 0o660)
        worker.start()
        supervise("worker", watch, lambda: server.run(sockets=[listener]),
                  lambda: worker.status() if server.started else (0, "-"),
                  lambda service: drain(service, server, worker), serving.state.copilot_admission,
                  stopping=lambda: server.should_exit and server.started, close_admission=worker.close_admission)


if __name__ == "__main__":
    try:
        run()
    except Exception:
        sys.exit("candidate unavailable")
