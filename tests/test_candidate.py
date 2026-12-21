"""Candidate serving boundary without Docker or a database."""
import os
import secrets
import stat
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from fastapi.testclient import TestClient

from backend import candidate
from backend.copilot_http import Admission
from backend.copilot_readiness import Unavailable
from test_copilot_http import BASE, BODY, HEADERS, PATH, app, checked


@pytest.mark.parametrize("extra", ["PGHOST", "API_PASSWORD", "DP05_ADMIN", "PYTHONHOME"])
def test_worker_environment_and_permissions(monkeypatch, tmp_path, extra):
    monkeypatch.setattr(candidate, "IDENTITY", tmp_path)
    for name in ("geteuid", "getegid"):
        monkeypatch.setattr(os, name, lambda: 21002, raising=False)
    names = {"restricted", "mac"}
    for key in names:
        (tmp_path / key).write_text(secrets.token_hex(32))
    with patch.dict(os.environ, {"PYTHONPATH": "/suite:/parser.whl"}, clear=True):
        with patch.object(candidate, "check_file") as check:
            assert set(candidate.credentials(21002, names)) == names
            check.assert_any_call(tmp_path / "mac", 21002, 21002, stat.S_IFREG | 0o400)
            with pytest.raises(Unavailable):
                candidate.credentials(21001, names)
            with patch.dict(os.environ, {extra: "unexpected"}), pytest.raises(Unavailable):
                candidate.credentials(21002, names)
            (tmp_path / "admin").touch()
            with pytest.raises(Unavailable):
                candidate.credentials(21002, names)
    path = Mock()
    path.lstat.return_value = SimpleNamespace(st_uid=21002, st_gid=21002, st_mode=stat.S_IFREG | 0o440)
    with pytest.raises(Unavailable):
        candidate.check_file(path, 21002, 21002, stat.S_IFREG | 0o400)


def test_closed_router_preserves_get_and_error_contract(monkeypatch):
    monkeypatch.setattr(app.state, "copilot_admission", Admission())
    assert not hasattr(app.state, "copilot_executor")
    with TestClient(candidate.analytics_only, base_url=BASE) as client:
        assert client.get("/openapi.json").status_code == 200
        assert client.get("/api/v1/summary").status_code == 422
        checked(client.post(PATH, headers=HEADERS, json=BODY), 503, "DATA_UNAVAILABLE")
        checked(client.post(PATH, headers=HEADERS, json={}), 422, "VALIDATION_ERROR")
        checked(client.options(PATH, headers={"Origin": HEADERS["Origin"],
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "content-type,x-datapilot-copilot"}), 403, "ORIGIN_DENIED")
    with TestClient(candidate.worker_app(SimpleNamespace(executor=None)), base_url=BASE) as client:
        assert client.get("/api/v1/dataset").status_code == 404
        assert client.get("/openapi.json").status_code == 404
        checked(client.post(PATH, headers=HEADERS, json=BODY), 503, "DATA_UNAVAILABLE")
