"""Portable policy and failure simulations. Real network checks live in test-candidate.ps1."""
import secrets
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

import pytest
import yaml

from backend.copilot_control import Network
from backend.copilot_readiness import Target, Unavailable
from infra import candidate_operator as boot
from infra import copilot_operator as operator

NET = Network("172.30.252.2", "172.30.252.3", "123")
TARGET = Target(NET.server, secrets.token_hex(32))
ROOT = Path(__file__).resolve().parents[2]
PIN = dict(address=NET.server, cluster=NET.cluster, database_oid=5, role_oid=7, inventory="a"*64,
           client=NET.client, expires="2026-01-01T00:00:00+00:00")


def test_isolated_composition():
    config = yaml.safe_load((ROOT / "infra/compose.candidate.yaml").read_text())
    services = config["services"]
    assert all(n["internal"] for n in config["networks"].values())
    for name, service in services.items():
        assert not service.get("ports") and not service.get("privileged")
        assert service["cpus"] and service["mem_limit"] and service["pids_limit"]
        assert service["pull_policy"] == "never"
        assert not any("docker.sock" in v or "pgdata" in v for v in service["volumes"])
        if name != "db":
            assert service["read_only"]
    identities = {"worker": (21002, "worker"), "issuer": (21001, "issuer"),
                  "analytics": (65534, "api"), "bootstrap": (21004, "bootstrap"), "contain": (21004, "recovery")}
    addresses = []
    for name, (uid, volume) in identities.items():
        service = services[name]
        assert service["user"] == f"{uid}:{uid}"
        assert "environment" not in service and "-i" in service["entrypoint"]
        assert [v for v in service["volumes"] if ":/identity" in v] == [volume + ":/identity:ro"]
        addresses.append(service["networks"]["private"]["ipv4_address"])
    assert addresses[0] == NET.client and len(set(addresses)) == len(addresses)
    assert set(services["worker"]["networks"]) == {"private"}
    mounts = services["worker"]["volumes"]
    assert "control:/control:ro" in mounts and "turns:/turns" in mounts
    assert not any(s in v for v in mounts for s in ("operator", "receipt", "pg-socket", "gate:", "issuer:"))
    assert "turns:/turns:ro" in services["router"]["volumes"]
    assert "switch" not in services
    router = (ROOT / "infra/candidate.cfg").read_text()
    assert "init-state fully-down" in router and "on-marked-down shutdown-sessions" in router
    assert "level admin" not in router and "default_backend analytics" in router


@pytest.mark.parametrize("failure", ["wrong_cluster", "existing", "inventory", "publication", "login",
                                     "second_inventory", "receipt", "commit", "success"])
def test_provision_boundaries(failure):
    db = MagicMock(autocommit=True)
    db.info.user, db.info.dbname = "postgres", "datapilot"
    db.pgconn.encrypt_password.return_value = b"synthetic"
    steps = []

    def sql(statement, *args, **kwargs):
        text = str(statement)
        if "pg_control_system" in text:
            return row_result(("wrong" if failure == "wrong_cluster" else NET.cluster, 5, NET.server, 5432))
        if "CREATE ROLE" in text:
            steps.append("create")
            if failure == "existing":
                raise RuntimeError()
        if "ALTER ROLE datapilot_copilot LOGIN PASSWORD" in text:
            steps.append("enable")
            assert "VALID UNTIL" in text
            if failure == "login":
                raise RuntimeError()
        if "clock_timestamp" in text:
            return row_result((datetime.now(UTC),))

    def inventory(conn, address, client, login):
        steps.append("inventory" if not login else "second_inventory")
        if steps[-1] == failure:
            raise RuntimeError()
        return (NET.cluster, 5), 7, PIN["inventory"]

    def remember(pin):
        steps.append("receipt")
        assert pin["role_oid"] == 7 and pin["client"] == NET.client
        if failure == "receipt":
            raise RuntimeError()

    db.execute.side_effect = sql
    if failure == "commit":
        db.transaction.return_value.__exit__.side_effect = RuntimeError()
    with patch.object(operator, "_inspect", inventory), patch.object(operator, "verify_publication") as validate, \
            patch.object(operator.psycopg, "connect") as connect:
        if failure == "publication":
            validate.side_effect = RuntimeError()
        if failure == "success":
            operator.provision(db, TARGET, NET.client, NET.cluster, remember)
        else:
            with pytest.raises(Unavailable):
                operator.provision(db, TARGET, NET.client, NET.cluster, remember)
        connect.assert_not_called()
    if failure in ("wrong_cluster", "existing", "inventory", "publication"):
        assert "enable" not in steps
    if failure in ("success", "commit"):
        assert steps == ["create", "inventory", "enable", "second_inventory", "receipt"]


def row_result(value):
    return Mock(fetchone=Mock(return_value=value))


@pytest.mark.parametrize("change", [{"role_oid": 8}, {"database_oid": 9}, {"cluster": "99"},
                                    {"inventory": "b"*64}, {"client": "172.30.252.4"}, {}])
def test_pin_rejects_replacement_or_short_validity(change):
    db = Mock()
    db.execute.return_value = row_result((False,))
    with pytest.raises(Unavailable):
        operator.check_pin(db, PIN | change, SimpleNamespace(**PIN), NET.client)
    if change:
        db.execute.assert_not_called()
    else:
        db.execute.return_value = row_result((True,))
        operator.check_pin(db, PIN, SimpleNamespace(**PIN), NET.client)


@pytest.mark.parametrize("stage", ["ambiguous", "interrupted", "denial", "fresh_inventory", "cleanup"])
def test_no_approval_after_uncertainty(tmp_path, monkeypatch, stage):
    monkeypatch.setattr(boot, "STATE", tmp_path)
    monkeypatch.setattr(boot, "PIN", tmp_path / "identity")
    monkeypatch.setattr(boot, "APPROVAL", tmp_path / "confirmed")

    def provision(db, target, client, cluster, remember):
        remember(PIN)
        if stage == "interrupted":
            raise KeyboardInterrupt
        if stage in ("ambiguous", "cleanup"):
            raise Unavailable()
        return PIN

    with patch.object(boot, "persist", lambda path, data: path.touch()), patch.object(boot, "owner"), \
            patch.object(boot, "provision", provision), patch.object(boot, "denied") as denied, \
            patch.object(boot, "attest", side_effect=Unavailable()), patch.object(boot, "recover") as recovery:
        if stage == "denial":
            denied.side_effect = Unavailable()
        if stage == "cleanup":
            recovery.side_effect = OSError()
        expected = {"interrupted": KeyboardInterrupt, "cleanup": OSError}.get(stage, Unavailable)
        with pytest.raises(expected):
            boot.bootstrap(NET, "unused", TARGET.password)
        assert boot.PIN.exists() and not boot.APPROVAL.exists()
        assert recovery.call_count == int(stage != "interrupted")


@pytest.mark.parametrize("oid,name,verified", [(9, "datapilot_copilot", True), (7, "renamed", True),
                                               (7, "datapilot_copilot", False), (7, "datapilot_copilot", True)])
def test_recovery_refuses_replaced_principal_and_checks_cleanup(oid, name, verified):
    db = MagicMock(autocommit=True)
    db.info.user, db.info.dbname = "postgres", "datapilot"
    match = oid == 7 and name == "datapilot_copilot"
    db.execute.side_effect = [row_result((NET.cluster, 5, NET.server, 5432)), None, None,
                              Mock(fetchall=Mock(return_value=[(oid, name)])),
                              None, None, row_result((verified,))]
    if match and verified:
        operator.contain(db, PIN)
    else:
        with pytest.raises(Unavailable):
            operator.contain(db, PIN)
    assert any("NOLOGIN PASSWORD NULL" in str(c) for c in db.execute.call_args_list) == match
