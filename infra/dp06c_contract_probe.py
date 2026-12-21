"""DP-06C acceptance: existing-contract probe. Runs INSIDE the real API image (stdin: `python - < this file`), against
the server on its own loopback, with the image's own contract file. Prints one JSON report and exits non-zero on any
failure. Every documented GET path must be exercised: an uncovered path is a failure, never a silent skip."""

import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

import yaml
from jsonschema import Draft202012Validator, FormatChecker

BASE = "http://127.0.0.1:8000"
CONTRACT_PATH = "/app/contracts/openapi.yaml"
OPERATIONS_PATHS = ("/api/v1/operations/health", "/api/v1/operations/pipeline")
OPERATIONS_ORIGIN = "http://localhost:5173"


def http_get(base, path, params=None, headers=None):
    url = base + path + ("?" + urllib.parse.urlencode(params) if params else "")
    request = urllib.request.Request(url, headers=headers or {})
    try:
        response = urllib.request.urlopen(request, timeout=15)
    except urllib.error.HTTPError as error:
        response = error
    return response.code, {k.lower(): v for k, v in response.headers.items()}, response.read().decode("utf-8")


def run(contract_path=CONTRACT_PATH, base=BASE, operations_enabled=None, fetcher=None):
    if operations_enabled is None:
        operations_enabled = os.environ.get("OPERATIONS_API") == "enabled"
    get = fetcher or (lambda path, params=None, headers=None: http_get(base, path, params, headers))
    with open(contract_path, encoding="utf-8") as handle:
        contract = yaml.safe_load(handle)
    failures, covered = [], []

    def resolve(node):
        while "$ref" in node:
            target = contract
            for part in node["$ref"][2:].split("/"):
                target = target[part]
            node = target
        return node

    def check(template, path, params, expected, headers=None):
        covered.append(template)
        status, resp_headers, text = get(path, params, headers)
        if status != expected:
            failures.append(f"{template}: status {status}, expected {expected}")
            return None, resp_headers
        body = json.loads(text)
        responses = contract["paths"][template]["get"]["responses"]
        schema = resolve(responses[str(status)])["content"]["application/json"]["schema"]
        errors = list(Draft202012Validator({**schema, "components": contract["components"]},
                                           format_checker=FormatChecker()).iter_errors(body))
        if errors:
            failures.append(f"{template}: schema violation at {list(errors[0].absolute_path)}")
        if not re.fullmatch(r"[0-9a-f]{32}", resp_headers.get("x-request-id", "")):
            failures.append(f"{template}: missing or malformed X-Request-ID")
        if resp_headers.get("cache-control") != "no-store":
            failures.append(f"{template}: Cache-Control is not no-store")
        return body, resp_headers

    status, _, text = get("/openapi.json", None, None)
    if status != 200 or json.loads(text) != contract:
        failures.append("/openapi.json differs from contracts/openapi.yaml")

    dataset, _ = check("/api/v1/dataset", "/api/v1/dataset", None, 200)
    window = {"start_date": dataset["default_range"]["start_date"], "end_date": dataset["default_range"]["end_date"]} if dataset else {}
    check("/api/v1/summary", "/api/v1/summary", window, 200)
    check("/api/v1/timeseries", "/api/v1/timeseries", {**window, "grain": "day"}, 200)
    check("/api/v1/categories", "/api/v1/categories", window, 200)
    check("/api/v1/catalog", "/api/v1/catalog", None, 200)
    objects, _ = check("/api/v1/catalog/objects", "/api/v1/catalog/objects", None, 200)
    object_id = objects["items"][0]["id"] if objects and objects["items"] else None
    if object_id is None:
        failures.append("catalog has no objects")
    else:
        check("/api/v1/catalog/objects/{object_id}", "/api/v1/catalog/objects/" + urllib.parse.quote(object_id), None, 200)
        check("/api/v1/catalog/lineage", "/api/v1/catalog/lineage", {"object_id": object_id}, 200)
    check("/api/v1/quality", "/api/v1/quality", None, 200)
    checks, _ = check("/api/v1/quality/checks", "/api/v1/quality/checks", None, 200)
    if checks and checks["items"]:
        check("/api/v1/quality/checks/{check_id}", "/api/v1/quality/checks/" + urllib.parse.quote(checks["items"][0]["id"]), None, 200)
    else:
        failures.append("quality has no checks")
    check("/api/v1/quality/evidence", "/api/v1/quality/evidence", None, 200)
    # The acceptance scenario publishes no Forecasting Lab artifact: the documented answer is 503 with the standard envelope.
    check("/api/v1/forecasting-lab/comparison", "/api/v1/forecasting-lab/comparison", None, 503)
    check("/api/v1/forecasting-lab/backtest", "/api/v1/forecasting-lab/backtest", {"run_id": "0" * 64, "model": "naive"}, 503)

    # DP-06E Operations API: default-disabled routes must answer 404 even with a trusted Origin;
    # explicitly enabled routes (OPERATIONS_API=enabled) must answer 200 with the trusted Origin and 404 without it.
    for path in OPERATIONS_PATHS:
        if operations_enabled:
            body, resp_headers = check(path, path, None, 200, headers={"Origin": OPERATIONS_ORIGIN})
            if body is not None:
                if resp_headers.get("access-control-allow-origin") != OPERATIONS_ORIGIN:
                    failures.append(f"{path}: missing or mismatched Access-Control-Allow-Origin")
                if resp_headers.get("access-control-expose-headers") != "X-Request-ID":
                    failures.append(f"{path}: Access-Control-Expose-Headers is not X-Request-ID")
            no_origin_status, no_origin_headers, _ = get(path, None, None)
            if no_origin_status != 404:
                failures.append(f"{path}: missing Origin returned {no_origin_status}, expected 404")
            if "access-control-allow-origin" in no_origin_headers:
                failures.append(f"{path}: missing Origin leaked Access-Control-Allow-Origin")
        else:
            body, _ = check(path, path, None, 404, headers={"Origin": OPERATIONS_ORIGIN})
            if body is not None and body.get("error", {}).get("code") != "NOT_FOUND":
                failures.append(f"{path}: disabled route error code is not NOT_FOUND")

    documented = sorted(path for path, operations in contract["paths"].items() if "get" in operations)
    uncovered = sorted(set(documented) - set(covered))
    if uncovered:
        failures.append(f"documented GET paths not exercised: {uncovered}")
    return {
        "documented": documented,
        "covered": sorted(set(covered)),
        "operations_mode": "enabled" if operations_enabled else "disabled",
        "failures": failures,
    }


def parse_operations_mode(argv=None):
    """Return True/False when an explicit --operations-mode flag is passed, else None (fall back to env)."""
    args = sys.argv[1:] if argv is None else list(argv)
    if not args:
        return None
    if args == ["--operations-mode=disabled"]:
        return False
    if args == ["--operations-mode=enabled"]:
        return True
    raise SystemExit(f"Unsupported arguments: {args!r}")


if __name__ == "__main__":
    report = run(operations_enabled=parse_operations_mode())
    print(json.dumps(report))
    sys.exit(1 if report["failures"] else 0)
