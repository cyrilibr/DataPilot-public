"""Private test client. Never receives database or worker secrets."""
import socket
import sys
import time
from pathlib import Path

import httpx

TURN = "/copilot/turns"
ORIGIN = "http://localhost:5173"
HEADERS = {"Origin": ORIGIN, "X-DataPilot-Copilot": "1"}


def check(client, enabled, brief=False):
    for _ in range(40):
        try:
            meta = client.get("/dataset")
            if meta.status_code == 200:
                break
        except httpx.TransportError:
            pass
        time.sleep(0.25)
    else:
        raise AssertionError("analytics unavailable")
    dataset = meta.json()
    assert dataset["dataset_version"] == "synthetic-lab-1"
    dates = dataset["default_range"]
    for path in ("/summary", "/timeseries", "/categories"):
        reply = client.get(path, params=dates)
        assert reply.status_code == 200 and reply.json()["dataset_version"] == "synthetic-lab-1"
    identity = client.get("/forecasting-lab/comparison").json()["identity"]
    assert identity["dataset_version"] == "synthetic-lab-1"
    assert client.get("/forecasting-lab/backtest", params={"run_id": identity["run_id"],
                      "model": "naive"}).json()["identity"] == identity
    for _ in range(20):
        preflight = client.options(TURN, headers={"Origin": ORIGIN, "Access-Control-Request-Method": "POST",
                                   "Access-Control-Request-Headers": "content-type,x-datapilot-copilot"})
        if preflight.status_code == (204 if enabled else 403):
            break
        assert enabled and preflight.status_code == 403
        time.sleep(0.1)
    else:
        raise AssertionError("route unavailable")
    body = {"expected_dataset_version": "synthetic-lab-1", "question": "GMV", "range": dates}
    if brief:
        assert client.post(TURN, headers=HEADERS, json=body).status_code == 503
        return
    for headers in ({"Origin": ORIGIN}, HEADERS | {"Origin": "null"},
                    list(HEADERS.items()) + [("Origin", ORIGIN)]):
        assert client.post(TURN, headers=headers, json=body).status_code == 403
    assert client.post(TURN, headers=HEADERS, json={}).status_code == 422
    assert client.post(TURN, headers=HEADERS, content=b"{}").status_code == 415
    if enabled:
        assert client.post(TURN, headers=HEADERS, json=body | {"expected_dataset_version": "synthetic-old"}).status_code == 409
    reply = client.post(TURN, headers=HEADERS, json=body)
    assert reply.headers["cache-control"] == "no-store"
    if enabled:
        assert reply.status_code == 200 and reply.json()["status"] == "answered"
        assert reply.json()["result"]["table"]["rows"][0][2] == "0.00"
        assert reply.headers["x-request-id"] == reply.json()["request_id"]
        assert reply.headers["access-control-allow-origin"] == ORIGIN
    else:
        assert reply.status_code == 503 and reply.json()["error"]["code"] == "DATA_UNAVAILABLE"


def upload(client, *, proxy=False):
    assert client.get("/dataset").status_code == 200
    with socket.create_connection(("172.30.254.2", 8000), timeout=8 if proxy else 12) as sock:
        deadline = time.monotonic() + 8
        connection = b""
        if proxy:
            print(f"proxy_upload_port={sock.getsockname()[1]}", flush=True)
            connection = b"Connection: close\r\nX-DataPilot-Proxy-Probe: 1\r\n"
        sock.sendall(b"POST /api/v1/copilot/turns HTTP/1.1\r\nHost: localhost:8000\r\n"
                     b"Origin: http://localhost:5173\r\nX-DataPilot-Copilot: 1\r\n"
                     b"Content-Type: application/json\r\nContent-Length: 128\r\n" + connection + b"\r\n{")
        try:
            data = sock.recv(256)
            assert not data or data.startswith((b"HTTP/1.1 5", b"HTTP/1.0 5"))
            if proxy:
                # Require termination before the ordinary proxy or app request timeouts.
                while data:
                    sock.settimeout(max(0.001, deadline - time.monotonic()))
                    data = sock.recv(4096)
        except ConnectionResetError:
            pass
        if proxy:
            assert time.monotonic() < deadline
    assert client.get("/dataset").status_code == 200


if __name__ == "__main__":
    action = sys.argv[1]
    assert action in ("open", "closed", "fenced", "upload", "proxy-upload")
    assert not Path("/turns/http").exists() and not Path("/identity").exists()
    with socket.socket() as sock:
        sock.settimeout(1)
        assert sock.connect_ex(("172.30.252.3", 8000)) != 0
    with httpx.Client(base_url="http://172.30.254.2:8000/api/v1", headers={"Host": "localhost:8000"},
                      trust_env=False, timeout=5) as client:
        if action in ("upload", "proxy-upload"):
            upload(client, proxy=action == "proxy-upload")
        else:
            check(client, action == "open", action == "fenced")
    print("Candidate check passed", action)
