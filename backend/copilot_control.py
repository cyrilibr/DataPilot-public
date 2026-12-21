"""Linux-only control plane. No operator credentials, SQL or HTTP listener."""

import hmac
import json
import os
import re
import secrets
import socket
import stat
import struct
import time
from dataclasses import astuple, dataclass
from pathlib import Path
from threading import Event, Thread
from uuid import UUID

import psycopg

from backend.copilot_executor import Executor
from backend.copilot_readiness import DATABASE, ROLE, Readiness, Record, Unavailable, lease_ns, manifest, private_address
from backend.copilot_results import require
from backend.copilot_telemetry import logger, phase

OPERATOR = 21001
WORKER = 21002
SOCKET = Path("/control/lease")
EXCHANGE = 30
RENEW = 240


def clock_domain():
    info = time.get_clock_info("monotonic")
    require(info.monotonic and not info.adjustable and info.implementation == "clock_gettime(CLOCK_MONOTONIC)")
    namespace = os.readlink("/proc/self/ns/time")
    require(re.fullmatch(r"time:\[[1-9][0-9]*\]", namespace))
    boot = UUID(Path("/proc/sys/kernel/random/boot_id").read_text().strip())
    require(boot.int)
    return str(boot), namespace, time.CLOCK_BOOTTIME


@dataclass(frozen=True)
class Network:
    server: str
    client: str
    cluster: str

    def __post_init__(self):
        require(private_address(self.server) and private_address(self.client) and self.server != self.client
                and re.fullmatch("[1-9][0-9]{0,19}", self.cluster))

    def proof(self, key, nonce, challenge, initial):
        require(type(key) is bytes and len(key) == 32 and len(nonce) == len(challenge) == 32)
        context = json.dumps(["dp05b-local-deadline-1", astuple(self), manifest(), initial]).encode()
        return hmac.digest(key, context + nonce + challenge, "sha256")


def permissions(path, mode):
    info = path.lstat()
    require((info.st_uid, info.st_gid, info.st_mode) == (OPERATOR, WORKER, mode))


def peer(channel, uid):
    _, user, group = struct.unpack("3i", channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    require(user == group == uid and os.geteuid() != uid)


def packet(channel, limit):
    data = channel.recv(limit + 1)
    require(0 < len(data) <= limit)
    return data


def denied(options, reason="pg_hba.conf rejects"):
    # A timeout, exhausted connection limit or unsupported auth is not evidence of denial.
    try:
        with psycopg.connect(**options):
            raise Unavailable()
    except psycopg.OperationalError as error:
        require(reason in str(error))


def login(target, network, record):
    options = target.options()
    with psycopg.connect(**options, autocommit=True) as db:
        with socket.fromfd(db.fileno(), socket.AF_INET, socket.SOCK_STREAM) as tcp:
            require(tcp.getsockname()[0] == network.client and tcp.getpeername() == (network.server, 5432))
        require(db.info.user == ROLE and db.info.dbname == DATABASE and db.info.server_version == record.server_version)
        require(db.execute("""
            SELECT d.oid, r.oid FROM pg_catalog.pg_database d, pg_catalog.pg_roles r
            WHERE d.datname=current_database() AND r.rolname=current_user
        """).fetchone() == (record.database_oid, record.role_oid))
        require(len(db.execute("SELECT dataset_version FROM gold.v_dataset LIMIT 2").fetchall()) == 1)
        try:
            db.execute("SELECT default_start FROM gold.v_dataset LIMIT 0")
        except psycopg.errors.InsufficientPrivilege:
            pass
        else:
            raise Unavailable()
    denied(options | {"password": secrets.token_hex(32)}, "password authentication failed")
    denied(options | {"dbname": "postgres"})
    denied(options | {"replication": "true"})


class Worker:
    """One generation. Any renewal failure requires supervised recovery."""

    def __init__(self, target, network, key, *, supervision=None, first_renewal=None):
        require(os.geteuid() == WORKER and target.address == network.server
                and not any(k.startswith("PG") for k in os.environ)
                and len(key) == 32 and key.hex() != target.password and key != target.password.encode())
        self.network, self._key, self._target = network, key, target

        def domain():
            if supervision is not None:
                supervision()
            return clock_domain()

        self._gate = Readiness(network.server, key, domain)
        self._first_renewal = first_renewal
        self.accepted = 0
        self.executor = Executor(target, self._gate)
        self._stop = Event()
        self.failed = False
        self._previous = None
        self._thread = Thread(target=self._run, daemon=True)

    def start(self):
        self._thread.start()

    def _run(self):
        try:
            while not self._stop.is_set():
                self.renew()
                delay = self._first_renewal if self.accepted == 1 and self._first_renewal else RENEW
                if self._stop.wait(delay):
                    break
        except Exception:
            logger.warning("readiness=blocked")
        finally:
            if not self._stop.is_set():
                self.failed = True
            self._gate.close()

    def renew(self):
        with self._gate.renewing, phase("renewal", "-"):
            require(not self._stop.is_set())
            try:
                self._exchange()
            except Exception:
                self.failed = True
                self._gate.close()
                self._stop.set()
            else:
                return
            raise Unavailable()

    def _exchange(self):
        previous = self._previous
        if previous is not None:
            self._gate.check(previous)
        deadline_ns = lease_ns() + EXCHANGE * 1_000_000_000
        challenge = bytes.fromhex(self._gate.new_challenge())
        permissions(SOCKET.parent, stat.S_IFDIR | 0o750)
        permissions(SOCKET, stat.S_IFSOCK | 0o660)
        with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as channel:
            channel.settimeout(2)
            channel.connect(str(SOCKET))
            peer(channel, OPERATOR)
            nonce = packet(channel, 32)
            initial = previous is None
            proof = self.network.proof(self._key, nonce, challenge, initial)
            require(channel.send(bytes([initial]) + challenge + proof) == 65)
            channel.settimeout((deadline_ns - lease_ns()) / 1e9)
            data = packet(channel, 2048)
        tag, body = data[:32], data[32:]
        require(hmac.compare_digest(tag, hmac.digest(self._key, body, "sha256")))
        fields = json.loads(body)
        require(type(fields) is list)
        record = Record(*fields)
        require(record.cluster == self.network.cluster and record.challenge == challenge.hex())
        self._gate.pause(record, tag, previous, deadline_ns)
        login(self._target, self.network, record)
        self._gate.accept(record, tag, previous, deadline_ns=deadline_ns)
        self._previous = record
        self.accepted += 1

    def status(self):
        require(self._thread.is_alive() and not self._stop.is_set() and not self.failed)
        if not self.accepted:
            return 0, "-"
        record = self._gate.check()
        return self.accepted, record.inventory

    def close_admission(self):
        # A concurrent readiness failure can win the gate lock before intentional shutdown.
        if not self._gate.close():
            self.failed = True
        self._stop.set()

    def drain(self, timeout=6):
        self._stop.set()
        deadline = time.monotonic() + timeout
        drained = self.executor.drain(timeout)
        if self._thread.ident is not None:
            self._thread.join(max(0, deadline - time.monotonic()))
        return drained and not self._thread.is_alive()
