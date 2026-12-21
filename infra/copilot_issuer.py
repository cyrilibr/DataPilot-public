"""One private socket, one designated worker, one independent check per challenge."""

import hmac
import logging
import os
import secrets
import socket
import stat
import time

import psycopg

from backend.copilot_control import OPERATOR, SOCKET, WORKER, denied, packet, peer, permissions
from backend.copilot_readiness import DATABASE, ROLE
from backend.copilot_results import require
from infra.copilot_operator import attest, check_pin

logger = logging.getLogger(__name__)


def issue(channel, network, key, password, pin=None):
    channel.settimeout(3)
    peer(channel, WORKER)
    nonce = secrets.token_bytes(32)
    require(channel.send(nonce) == 32)
    request = packet(channel, 65)
    require(len(request) == 65 and request[0] in (0, 1))
    initial, challenge = bool(request[0]), request[1:33]
    require(hmac.compare_digest(request[33:], network.proof(key, nonce, challenge, initial)))
    options = dict(user=ROLE, dbname=DATABASE, password=secrets.token_hex(32), connect_timeout=2, port=5432)
    for host in ("/var/run/postgresql", network.server):
        denied(options | {"host": host})
        denied(options | {"host": host, "replication": "true"})
    with psycopg.connect(host=network.server, hostaddr=network.server, port=5432, dbname=DATABASE,
                         user="postgres", password=password, require_auth="scram-sha-256",
                         autocommit=True, connect_timeout=2) as db:
        if initial:
            require(not db.execute("SELECT 1 FROM pg_stat_activity WHERE usename='datapilot_copilot'").fetchone())
        record, tag = attest(db, network.server, network.client, challenge.hex(), key)
        require(record.cluster == network.cluster)
        if pin is not None:
            check_pin(db, pin, record, network.client)
    response = tag + record.payload()
    require(channel.send(response) == len(response))


def serve(network, key, password, pin=None, *, listening=None, stop=None):
    import resource

    require(os.geteuid() == OPERATOR and not any(k.startswith("PG") for k in os.environ)
            and len(key) == 32 and key.hex() != password and key != password.encode())
    permissions(SOCKET.parent, stat.S_IFDIR | 0o750)
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as listener:
        listener.bind(str(SOCKET))
        try:
            os.chown(SOCKET, -1, WORKER)
            os.chmod(SOCKET, 0o660)
            listener.listen(1)
            if listening is not None:
                listener.settimeout(0.2)
                listening.set()
            while stop is None or not stop.is_set():
                try:
                    channel, _ = listener.accept()
                except TimeoutError:
                    continue
                with channel:
                    start, cpu = time.monotonic_ns(), time.process_time_ns()
                    outcome = "blocked"
                    try:
                        issue(channel, network, key, password, pin)
                        outcome = "issued"
                    except Exception:
                        pass  # Closing without a record revokes the worker.
                    finally:
                        logger.info("attestation=%s elapsed_ms=%d cpu_ms=%d process_peak_kib=%d", outcome,
                                    (time.monotonic_ns() - start) // 1_000_000,
                                    (time.process_time_ns() - cpu) // 1_000_000,
                                    resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
        finally:
            SOCKET.unlink()
