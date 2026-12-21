"""HTTP boundary tests without database access. Real PostgreSQL cases live in the isolated suite."""

import asyncio
import json
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.openapi.utils import get_openapi
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator, FormatChecker

from backend.api import app
from backend.main import contract
from backend.copilot_http import PATH

BASE = "http://localhost:8000"
HEADERS = {"Origin": "http://localhost:5173", "X-DataPilot-Copilot": "1", "Content-Type": "application/json"}
BODY = {"question": "GMV", "expected_dataset_version": "synthetic-s1",
        "range": {"start_date": "2018-01-07", "end_date": "2018-01-10"}}


def checked(response, status, code=None):
    assert response.status_code == status, response.text
    data = response.json()
    schema = contract["paths"][PATH]["post"]["responses"][str(status)]["content"]["application/json"]["schema"]
    Draft202012Validator({**schema, "components": contract["components"]},
                         format_checker=FormatChecker()).validate(data)
    assert response.headers["cache-control"] == "no-store"
    assert (data["request_id"] if status == 200 else data["error"]["request_id"]) == response.headers["x-request-id"]
    if code:
        assert data["error"]["code"] == code
    return data


@pytest.fixture
def client():
    with TestClient(app, base_url=BASE) as instance:
        yield instance


@pytest.fixture(autouse=True)
def reset_admission(monkeypatch):
    from backend.copilot_http import Admission

    monkeypatch.setattr(app.state, "copilot_admission", Admission())


def test_frozen_parity(client):
    frozen = json.loads((Path(__file__).parents[1] / "docs/DP05A.openapi.json").read_text())
    served = client.get("/openapi.json").json()
    assert served["paths"][PATH] == frozen["paths"][PATH]
    for name, schema in frozen["components"]["schemas"].items():
        assert served["components"]["schemas"][name] == schema
    paths = get_openapi(title="test", version="1", routes=app.routes)["paths"]
    assert list(paths[PATH]) == ["post"]
    assert paths[PATH]["post"]["operationId"] == frozen["paths"][PATH]["post"]["operationId"]
    assert len(paths) == 17  # 7 existing + 4 catalog (DP-06A-I) + 4 quality (DP-06B-I) + 2 operations (DP-06E)


@pytest.mark.parametrize("changes", [
    {"Origin": "null"}, {"Origin": "https://example.test"}, {"Origin": None},
    {"Host": "localhost:9000"}, {"Host": "localhost:8000.evil"}, {"X-DataPilot-Copilot": "0"},
    {"X-DataPilot-Copilot": None},
])
def test_origin_and_host(client, changes):
    headers = {k: v for k, v in (HEADERS | changes).items() if v is not None}
    response = client.post(PATH, headers=headers, json=BODY)
    checked(response, 403, "ORIGIN_DENIED")
    assert "access-control-allow-origin" not in response.headers


@pytest.mark.parametrize("name", ["Origin", "Host", "X-DataPilot-Copilot"])
def test_duplicate_headers(client, name):
    headers = list((HEADERS | {"Host": "localhost:8000"}).items())
    headers.append((name, dict(headers)[name]))
    checked(client.post(PATH, headers=headers, json=BODY), 403, "ORIGIN_DENIED")


def test_preflight(client):
    headers = {"Origin": HEADERS["Origin"], "Access-Control-Request-Method": "POST",
               "Access-Control-Request-Headers": "content-type,X-DataPilot-Copilot"}
    r = client.options(PATH, headers=headers)
    assert r.status_code == 204 and not r.content
    assert r.headers["access-control-allow-methods"] == "POST"
    assert r.headers["access-control-allow-origin"] == HEADERS["Origin"]
    assert "access-control-allow-credentials" not in r.headers
    assert r.headers["cache-control"] == "no-store"
    for extra in [{"Access-Control-Request-Method": "GET"}, {"Access-Control-Request-Headers": "authorization"},
                  {"Access-Control-Request-Private-Network": "true"}, {"Origin": "https://evil.test"}]:
        checked(client.options(PATH, headers=headers | extra), 403, "ORIGIN_DENIED")
    assert client.options("/api/v1/dataset", headers=headers).status_code == 400


@pytest.mark.parametrize("body", [
    b'{"x":0,"x":1}', b"\xff", b"NaN", b"{}{}", b"[" * 1024, br'{"question":"\ud800"}',
    json.dumps(BODY | {"question": "GMV\u202e"}).encode(),
    json.dumps(BODY | {"range": {"start_date": "2018-02-29", "end_date": "2018-03-01"}}).encode(),
    json.dumps(BODY | {"mode": "fixture"}).encode(),
    json.dumps(BODY | {"question": 42}).encode(),
])
def test_invalid_json_and_schema(client, body):
    checked(client.post(PATH, headers=HEADERS, content=body), 422, "VALIDATION_ERROR")


def test_bounded_media_and_unavailable(client, caplog):
    checked(client.post(PATH, headers=HEADERS | {"Content-Encoding": "gzip"}, json=BODY), 415, "UNSUPPORTED_MEDIA")
    checked(client.post(PATH, headers=HEADERS | {"Content-Type": "text/plain"}, json=BODY), 415, "UNSUPPORTED_MEDIA")
    checked(client.post(PATH, headers=HEADERS, content=b" " * 8193), 413, "REQUEST_LIMIT")
    checked(client.post(PATH, headers=HEADERS, content=iter([b" " * 4096, b" " * 4097])), 413, "REQUEST_LIMIT")
    secret = "sentinel-private-question"
    with patch("psycopg.connect", side_effect=AssertionError("unexpected connection")) as connect:
        r = client.post(PATH, headers=HEADERS, json=BODY | {"question": secret})
        checked(r, 503, "DATA_UNAVAILABLE")
        checked(client.post(PATH + "?key=" + secret, headers=HEADERS, json=BODY), 422, "VALIDATION_ERROR")
        connect.assert_not_called()
    assert secret not in r.text and secret not in caplog.text


def test_body_deadline_and_disconnect(client, monkeypatch, caplog):
    from backend import copilot_http as http

    async def run(message, send_delay):
        events = []
        scope = {"type": "http", "asgi": {"version": "3.0"}, "method": "POST", "scheme": "http",
                 "path": PATH, "query_string": b"", "headers": [
                     (key.lower().encode(), value.encode()) for key, value in (HEADERS | {"Host": "localhost:8000"}).items()]}
        async def receive():
            await asyncio.sleep(send_delay)
            return message
        async def send(event):
            events.append(event)
        await app(scope, receive, send)
        return events

    caplog.set_level("INFO", logger="datapilot.copilot")
    headers = {"Origin": HEADERS["Origin"], "Access-Control-Request-Method": "POST",
               "Access-Control-Request-Headers": "content-type,x-datapilot-copilot"}
    assert client.options(PATH, headers=headers).status_code == 204
    checked(client.options(PATH, headers=headers | {"Origin": "null"}), 403, "ORIGIN_DENIED")
    monkeypatch.setattr(http, "TURN_SECONDS", 0.02)
    expired = asyncio.run(run({"type": "http.request", "body": b""}, 0.1))
    assert expired[0]["status"] == 504
    assert json.loads(expired[1]["body"])["error"]["code"] == "TURN_TIMEOUT"
    disconnected = asyncio.run(run({"type": "http.disconnect"}, 0))
    assert disconnected[0]["status"] == 204
    observations = [r.getMessage().split()[1:4] for r in caplog.records if "application_ms=" in r.getMessage()]
    assert observations == [
        ["method=OPTIONS", "outcome=response", "status=204"],
        ["method=OPTIONS", "outcome=response", "status=403"],
        ["method=POST", "outcome=response", "status=504"],
        ["method=POST", "outcome=disconnected", "status=204"],
    ]


def test_rolling_limit():
    from backend import copilot_http as http

    admission = http.Admission()
    with patch.object(http.time, "monotonic", return_value=100) as now:
        for i in range(10):
            admission.enter()
            admission.leave()
        now.return_value = 159.999
        with pytest.raises(http.Busy):
            admission.enter()
        now.return_value = 160
        admission.enter()
        admission.enter()
        with pytest.raises(http.Busy):
            admission.enter()
