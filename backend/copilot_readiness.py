"""One serving process, one target. No database or operator credentials in a lease."""

import hashlib
import hmac
import json
import re
import secrets
import time
from dataclasses import astuple, dataclass, field
from ipaddress import IPv4Address, IPv4Network
from threading import Condition, Lock

import sqlglot

from backend.copilot_catalog import COLUMNS, VERSION
from backend.copilot_guard import POLICY
from backend.copilot_oracles import DIGESTS
from backend.copilot_sql import REGISTRY

ROLE = "datapilot_copilot"
DATABASE = "datapilot"
TTL_NS = 300_000_000_000


def lease_ns():
    # Linux CLOCK_BOOTTIME charges suspend to both challenge and lease age.
    return time.clock_gettime_ns(time.CLOCK_BOOTTIME)


def private_address(address):
    return type(address) is str and any(IPv4Address(address) in IPv4Network(net)
                                        for net in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))


class Unavailable(Exception):
    """Public failure, deliberately carries no underlying diagnostic."""


@dataclass(frozen=True, slots=True)
class Target:
    address: str
    password: str = field(repr=False)

    def __post_init__(self):
        if (not private_address(self.address) or type(self.password) is not str
                or len(self.password) < 24 or self.password.startswith("replace-with-") or "\0" in self.password):
            raise ValueError("Invalid restricted connection configuration")

    def options(self):
        return dict(host=self.address, hostaddr=self.address, port=5432, dbname=DATABASE,
                    user=ROLE, password=self.password, connect_timeout=2, require_auth="scram-sha-256",
                    application_name="datapilot-copilot", options="", client_encoding="UTF8")


def digest(value):
    return hashlib.sha256(json.dumps(value, separators=(",", ":"), sort_keys=True).encode()).hexdigest()


def manifest():
    return digest([VERSION, POLICY, sqlglot.__version__, dict(COLUMNS), dict(DIGESTS),
                   {key: (hashlib.sha256(s.sql).hexdigest(), s.view, s.outputs, s.parameters)
                    for key, s in REGISTRY.items()}])


@dataclass(frozen=True, slots=True)
class Record:
    challenge: str
    address: str
    database: str
    role: str
    cluster: str
    database_oid: int
    role_oid: int
    server_version: int
    inventory: str
    manifest: str

    def payload(self):
        return json.dumps(astuple(self), separators=(",", ":")).encode()

    def mac(self, key: bytes):
        return hmac.digest(key, self.payload(), "sha256")


class Readiness:
    """Lease age starts before issuing the single-use worker challenge."""

    def __init__(self, address: str, key: bytes, domain=None):
        if type(key) is not bytes or len(key) < 32:
            raise ValueError("Missing lease key")
        self._key = key
        self._lock = Condition()
        self.renewing = Lock()
        self._active = 0
        self._paused = self._closed = False
        self.address = address
        self._baseline = None
        self._domain = domain
        self._clock = domain() if domain else None
        self.invalidate()

    def invalidate(self):
        with self._lock:
            self._current = None
            if not self._closed:
                self.new_challenge()
            self._lock.notify_all()

    def new_challenge(self):
        with self._lock:
            if self._closed:
                raise Unavailable()
            self._started = lease_ns()
            self.challenge = secrets.token_hex(32)
            return self.challenge

    def close(self):
        with self._lock:
            first = not self._closed
            self._closed = True
            self.invalidate()
            return first

    def begin(self, previous=None):
        with self._lock:
            if self._paused and (previous is None or not self._active):
                raise Unavailable()
            lease = self.check(previous)
            self._active += 1
            return lease

    def end(self):
        with self._lock:
            self._active -= 1
            self._lock.notify_all()

    def pause(self, record, tag, previous, deadline_ns):
        with self._lock:
            self._candidate(record, tag)
            self._paused = True
            while True:
                remaining = (deadline_ns - lease_ns()) / 1e9
                if self._closed or remaining <= 0:
                    raise Unavailable()
                if previous is not None:
                    self.check(previous)
                if not self._active:
                    return
                self._lock.wait(min(0.1, remaining))

    def drained(self, deadline):
        with self._lock:
            if not self._lock.wait_for(lambda: not self._active, max(0, deadline - time.monotonic())):
                return False
        if not self.renewing.acquire(timeout=max(0, deadline - time.monotonic())):
            return False
        self.renewing.release()
        return True

    def _verify(self, record, tag, started):
        if (type(record) is not Record or type(tag) is not bytes
                or not hmac.compare_digest(record.mac(self._key), tag)
                or record.address != self.address or record.database != DATABASE or record.role != ROLE
                or not all(type(v) is int and 0 < v < 2**32
                           for v in (record.database_oid, record.role_oid, record.server_version))
                or record.server_version // 10000 != 16 or record.manifest != manifest()
                or type(record.cluster) is not str or not re.fullmatch("[1-9][0-9]{0,19}", record.cluster)
                or type(record.inventory) is not str or not re.fullmatch("[a-f0-9]{64}", record.inventory)
                or (self._domain and self._domain() != self._clock)
                or not 0 <= lease_ns() - started < TTL_NS):
            raise Unavailable()

    def _candidate(self, record, tag):
        self._verify(record, tag, self._started)
        identity = (record.cluster, record.database_oid, record.role_oid, record.server_version, record.inventory)
        if record.challenge != self.challenge or self._baseline not in (None, identity):
            raise Unavailable()
        return identity

    def accept(self, record: Record, tag: bytes, previous=None, *, deadline_ns=None):
        with self._lock:
            started = self._started
            try:
                if self._closed or self._active:
                    raise Unavailable()
                if previous is not None:
                    self.check(previous)
                identity = self._candidate(record, tag)
                if deadline_ns is not None and lease_ns() >= deadline_ns:
                    raise Unavailable()
            finally:
                self.invalidate()
            self._baseline = identity
            self._current = record, tag, started
            self._paused = False

    def handoff(self, lease, deadline, send, event):
        # Serialize response-start invocation with close. Never await while holding this lock.
        with self._lock:
            self.check(lease)
            if time.monotonic() >= deadline:
                return None
            return send(event)

    def check(self, previous=None):
        with self._lock:
            if not self._current or (previous is not None and previous is not self._current[0]):
                raise Unavailable()
            try:
                self._verify(*self._current)
            except Exception:
                self.close()
                raise Unavailable() from None
            return self._current[0]
