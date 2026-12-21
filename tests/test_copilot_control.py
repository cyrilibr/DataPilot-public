"""Linux lease and lifecycle negatives. No external sockets or database needed."""

import secrets
import socket
import time
from dataclasses import replace
from unittest.mock import Mock, patch

import psycopg
import pytest

from backend import copilot_control as control
from backend.copilot_readiness import DATABASE, ROLE, TTL_NS, Readiness, Record, Unavailable, manifest

HOST = "172.30.251.2"
NETWORK = control.Network(HOST, "172.30.251.3", "123")
KEY = secrets.token_bytes(32)


def proposal(gate):
    return Record(gate.new_challenge(), HOST, DATABASE, ROLE, "123", 1, 2, 160000, "a" * 64, manifest())


def opened(domain=None):
    gate = Readiness(HOST, KEY, domain)
    record = proposal(gate)
    gate.accept(record, record.mac(KEY))
    return gate, record


@pytest.mark.parametrize("changes", [
    {"role": "postgres"}, {"database": "postgres"}, {"address": "172.30.251.4"}, {"cluster": "456"},
    {"database_oid": True}, {"role_oid": -1}, {"inventory": "b" * 64}, {"server_version": 160001},
    {"manifest": "a" * 64}, {"challenge": "0" * 64}, {},
])
def test_bad_replacement_revokes(changes):
    gate, old = opened()
    candidate = replace(proposal(gate), **changes)
    with pytest.raises(Unavailable):
        gate.accept(candidate, candidate.mac(KEY) if changes else b"bad", old)
    with pytest.raises(Unavailable):
        gate.begin()


def test_single_use_and_expiry_while_paused(monkeypatch):
    now = 123456
    monkeypatch.setattr(time, "clock_gettime_ns", lambda clock: now)
    gate, old = opened()
    now += TTL_NS - 1
    fresh = proposal(gate)
    gate.pause(fresh, fresh.mac(KEY), old, now + 1_000_000_000)
    now += 1
    with pytest.raises(Unavailable):
        gate.accept(fresh, fresh.mac(KEY), old)
    with pytest.raises(Unavailable):
        gate.check()
    gate, current = opened()
    with pytest.raises(Unavailable):
        gate.accept(current, current.mac(KEY))
    with pytest.raises(Unavailable):
        gate.begin()


def test_time_domain_is_pinned_and_age_includes_delivery(monkeypatch):
    domain = Mock(return_value=control.clock_domain())
    gate, _ = opened(domain)
    domain.return_value = None
    with pytest.raises(Unavailable):
        gate.check()
    with patch.object(control.os, "readlink", return_value="unknown"), pytest.raises(Unavailable):
        control.clock_domain()
    for delta in (-1, TTL_NS):
        gate = Readiness(HOST, KEY)
        record = proposal(gate)
        with monkeypatch.context() as clock:
            clock.setattr(time, "clock_gettime_ns", lambda clock: gate._started + delta)
            with pytest.raises(Unavailable):
                gate.accept(record, record.mac(KEY))


def test_suspend_counts_against_exchange_and_lease(monkeypatch):
    now = 100

    def boot(clock):
        assert clock == time.CLOCK_BOOTTIME
        return now

    monkeypatch.setattr(time, "clock_gettime_ns", boot)
    monkeypatch.setattr(time, "monotonic_ns", lambda: 100)
    gate, old = opened(control.clock_domain)
    fresh = proposal(gate)
    delayed = Readiness(HOST, KEY)
    initial = proposal(delayed)
    deadline = now + control.EXCHANGE * 1_000_000_000
    delayed.pause(initial, initial.mac(KEY), None, deadline)
    now = deadline
    with pytest.raises(Unavailable):
        delayed.accept(initial, initial.mac(KEY), deadline_ns=deadline)
    with pytest.raises(Unavailable):
        delayed.begin()
    with pytest.raises(Unavailable):
        gate.pause(fresh, fresh.mac(KEY), old, deadline)
    now = 100 + TTL_NS
    with pytest.raises(Unavailable):
        gate.check(old)


def test_loss_of_lease_clock_closes_generation():
    gate, old = opened()
    with patch.object(time, "clock_gettime_ns", side_effect=OSError()), pytest.raises(Unavailable):
        gate.check(old)
    with pytest.raises(Unavailable):
        gate.begin()


def test_mutual_identity_bounded_packet_and_proof():
    left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    with left, right:
        for uid in (control.OPERATOR, control.WORKER):
            with pytest.raises(Unavailable):
                control.peer(left, uid)
        left.send(b"x" * 2049)
        with pytest.raises(Unavailable):
            control.packet(right, 2048)
    a, b = secrets.token_bytes(32), secrets.token_bytes(32)
    proof = NETWORK.proof(KEY, a, b, True)
    assert proof != NETWORK.proof(KEY, b, a, True)
    assert proof != NETWORK.proof(KEY, a, b, False)
    assert proof != replace(NETWORK, cluster="456").proof(KEY, a, b, True)
    for address in ("127.0.0.1", "169.254.1.1", "8.8.8.8", HOST):
        with pytest.raises(Unavailable):
            replace(NETWORK, client=address)


@pytest.mark.parametrize("error", ["connection timeout", "role connection limit", "password authentication failed"])
def test_negative_probe_requires_specific_rejection(error):
    with patch.object(psycopg, "connect", side_effect=psycopg.OperationalError(error)), pytest.raises(Unavailable):
        control.denied({})
    with patch.object(psycopg, "connect"), pytest.raises(Unavailable):
        control.denied({})


def test_unclamped_telemetry(caplog):
    with caplog.at_level("INFO", logger="datapilot.copilot"):
        with patch.object(time, "monotonic_ns", side_effect=[0, 5_123_000_000]):
            with pytest.raises(ValueError), control.phase("cancel_wait", "-"):
                raise ValueError("private diagnostic")
    assert "outcome=failed elapsed_ms=5123" in caplog.text
    assert "private" not in caplog.text
