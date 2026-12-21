#!/usr/bin/env python3
"""DP-06D Phase 3: isolated Docker acceptance of the durable pipeline MONITORING (Linux CI; Docker CLI + Compose >= 2.24; stdlib).

    python3 infra/dp06d_monitor_acceptance.py [--report PATH] [--claim PATH | --cleanup-claim PATH]

Reuses the accepted Phase 2 harness (infra/dp06d_acceptance.py, loaded by path and NOT modified) for everything it already does:
a unique Compose project, image tags, volume and network, no host port, an empty environment file, the real orchestrator as PID 1
of its own container, the real ingest and dbt publication of synthetic archives, ownership-proven cleanup and the before/after
fingerprint of the active environment. On top of it this adds the project's own API service (real `datapilot_api` role, real
views, no host port: it is reached with `docker exec` on 127.0.0.1:8000) and walks M1-M9:

    M1 monitoring views not installed       M4 success, then an already-current repeat   M7 killed orchestrator: supervision
    M2 installed, empty ledger              M5 cancelled run                                 lost, awaiting recovery, recovered
    M3 running run, supervisor held         M6 publish timeout                            M8 manual republish stays unattributed
                                                                                          M9 database outage and recovery

The run FAILS on: a failed assertion, an exception, a mandatory assertion that was never evaluated, a monitoring response that
carries an undeclared key or a forbidden string, a changed frozen file, or a leftover resource. See
docs/DP06D_MONITORING_ACCEPTANCE.md. The scenario logic talks to Docker only through a backend and is exercised, with deliberate
defects, by tests/dp06d_monitor_tooling_check.py. Docker and PostgreSQL are NOT run locally.
"""

import argparse
import copy
import hashlib
import importlib.util
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MONITOR_OVERRIDE = ROOT / "infra/compose.dp06d-monitor.yaml"


def _load(name, path):  # the accepted harnesses are reused unchanged, by path (infra/ is not a package)
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


acc = _load("dp06d_acceptance", ROOT / "infra/dp06d_acceptance.py")
dp06c = _load("dp06c_acceptance", ROOT / "infra/dp06c_acceptance.py")
parse_metrics, metric, redact, Registry = dp06c.parse_metrics, dp06c.metric, acc.redact, acc.Registry

# Files that Phase 3 must not change (the accepted engine, fence, schema, images and harness). Hashed before and after.
FROZEN = ("infra/pipeline.sql", "infra/gold.sql", "infra/quality.sql", "infra/silver.sql", "infra/bronze.sql", "infra/copilot_role.sql",
          "infra/compose.pipeline.yaml", "infra/compose.dp06d-acceptance.yaml", "infra/dp06d_acceptance.py", "compose.yaml",
          "warehouse/pipeline.py", "warehouse/pipeline_stage.py", "backend/main.py", "backend/api.py")

P = "datapilot_orchestration_"
NAMES = frozenset(P + n for n in (
    "ledger_state", "observed_timestamp_seconds", "window_runs", "window_runs_recovered", "window_truncated",
    "last_success_in_window_timestamp_seconds", "latest_run_state", "latest_run_started_timestamp_seconds",
    "latest_run_finished_timestamp_seconds", "latest_run_duration_seconds", "latest_run_cancel_requested", "latest_run_recovered",
    "latest_run_awaiting_recovery", "latest_run_attempts", "current_publication_attribution"))
MAX_SERIES = 43
LABEL_NAMES = frozenset({"state", "component"})
LABEL_VALUES = frozenset({"observed", "empty", "not_installed", "incompatible", "unavailable", "running", "succeeded", "failed",
                          "cancelled", "interrupted", "timed_out", "ingest", "publish", "attributed", "unattributed",
                          "outside_window", "no_publication", "publication_changed", "unobserved"})
STATUS_KEYS = frozenset({"generated_at", "evidence_legend", "readiness", "process", "http", "publication", "quality", "pipeline",
                         "orchestration", "components"})  # the DP-06C keys plus the one additive section
LEGACY_TYPES = {name: kind for kind, names in {
    "counter": ("http_requests_total", "database_errors_total", "observability_errors_total"),
    "histogram": ("http_request_duration_seconds",),
    "gauge": ("process_start_time_seconds", "ready", "database_up", "publication_observed",
              "publication_published_timestamp_seconds", "quality_evidence_state", "quality_checks",
              "pipeline_last_run_duration_seconds"),
}.items() for name in names}
EVIDENCE_STATES = {"retained", "not_retained", "not_installed", "unobserved", "unavailable", "invalid", "incompatible",
                   "inventory_unavailable", "publication_unobserved", "publication_changed"}
BUCKETS = ("0.005", "0.01", "0.025", "0.05", "0.1", "0.25", "0.5", "1.0", "2.5", "5.0", "10.0", "+Inf")
ALLOWED = {
    "orchestration": {"evidence", "state", "reason", "observed_at", "window", "totals", "last_success_in_window_finished_at",
                      "current_publication", "runs", "note"},
    "window": {"max_runs", "runs", "truncated"},
    "totals": {"scope", "running", "succeeded", "failed", "cancelled", "interrupted", "recovered"},
    "current_publication": {"attribution", "run_id", "dataset_version", "published_at"},
    "run": {"run_id", "source", "state", "outcome", "error_class", "recovered", "cancel_requested_at", "started_at", "finished_at",
            "duration_seconds", "elapsed_seconds", "supervision", "awaiting_recovery", "publication", "attempts"},
    "publication": {"dataset_version", "published_at", "publish_attempt", "is_current"},
    "attempt": {"stage", "attempt", "state", "result", "error_class", "started_at", "finished_at", "duration_seconds"}}
FORBIDDEN = ("supervisor_pid", "supervisor_nonce", "fence_digest", "exit_code", "evidence_digest", "batch_id", "archive_sha256",
             "definitions_revision", "target_dataset_version", "datapilot_api", "datapilot_pipeline", "Traceback", "psycopg",
             "SELECT ", "pipeline.runs", "stage_attempts", "advisory")

WATCH_WITHIN = 60       # the monitor caches an observation for 5 s; a ledger change must show within this bound
OUTAGE_WITHIN = 90      # a stopped database must be reported as unavailable within this bound
RECOVER_WITHIN = 120    # an awaiting-recovery supervisor loss needs the 30 s startup grace plus the cache TTL
PROBE_CODE = ("import json,sys,urllib.request as u,urllib.error as e\n"
              "q=u.Request('http://127.0.0.1:8000'+sys.argv[1],headers=json.loads(sys.argv[2]))\n"
              "try: r=u.urlopen(q,timeout=8)\n"
              "except e.HTTPError as x: r=x\n"
              "print(json.dumps({'status':r.code,'headers':{k.lower():v for k,v in r.headers.items()},'body':r.read().decode()}))\n")

MANDATORY = (
    "preflight.compose_version", "preflight.isolation", "preflight.clean_start", "build.images", "database.schema", "api.started",
    "m1.not_installed", "m1.metrics", "m1.readiness_unchanged",
    "m2.install", "m2.empty", "m2.metrics",
    "m3.barrier", "m3.running_held", "m3.attempts", "m3.metrics",
    "m4.exit_ok", "m4.attributed", "m4.metrics", "m4.readiness", "m4.already_current", "m4.attribution_kept",
    "m5.barrier", "m5.running_publish", "m5.exit_cancelled", "m5.cancelled", "m5.no_new_attribution", "m5.contained",
    "m6.timed_out", "m6.no_attribution",
    "m7.barrier", "m7.held_before_kill", "m7.killed", "m7.supervision_lost", "m7.recovered",
    "inv.terminal_states", "inv.no_running", "inv.attribution_exact", "inv.evidence_coherent", "inv.analytics_observed",
    "logs.well_formed", "logs.no_secrets", "logs.no_unexpected_events",
    "m8.unattributed", "m8.historical_not_current",
    "m9.unavailable", "m9.readyz_503", "m9.no_leakage", "m9.recovered",
    "sec.keys_and_strings", "sec.metrics_bounded", "sec.compat", "sec.read_only", "sec.api_logs",
    "regression.copilot_boundary", "regression.pipeline_boundary", "regression.monitor_boundary",
    "frozen.unchanged", "cleanup.complete", "cleanup.fingerprint_unchanged",
)


# ------------------------------------------------------------------ pure helpers (unit tested)

def isolation_problems(config, run, archive_dir, owner, lab_dir):
    """Phase 2's static model checks, then the API service this harness adds. The invocation label the Phase 2 check does not
    expect on the `api` network is verified here and removed before delegating, so the accepted function stays unchanged."""
    cfg, out = copy.deepcopy(config), []
    network = (cfg.get("networks") or {}).get("api")
    if network is not None and network.pop("labels", None) != {acc.OWNER_LABEL: owner}:
        out.append("the api network lacks the exact invocation label")
    out += acc.isolation_problems(cfg, run, archive_dir, owner)
    api = (cfg.get("services") or {}).get("api")
    if api is None:
        return out + ["api service missing"]
    if api.get("ports"):
        out.append("api publishes a host port")
    if api.get("image") != f"dp06d-{run}/warehouse:api":
        out.append("api uses an unexpected image")
    if api.get("labels") != {acc.OWNER_LABEL: owner}:
        out.append("api lacks the exact invocation label")
    if api.get("profiles") != ["api"] or (api.get("build") or {}).get("target") != "api":
        out.append("api profile or build target differs")
    if (api.get("build") or {}).get("labels") != {acc.OWNER_LABEL: owner}:
        out.append("api image build lacks the invocation label")
    mounts = api.get("volumes") or []
    if [(m.get("type"), m.get("source"), m.get("read_only", False)) for m in mounts] != [("bind", lab_dir, True)]:
        out.append("api mounts something other than the empty scratch directory")
    if not (api.get("environment") or {}).get("API_PASSWORD"):
        out.append("api has no generated password")
    if set(api.get("networks") or {}) - {"warehouse", "api"}:
        out.append("api has unexpected network attachments")
    return out


def key_problems(section):
    """Keys the orchestration section may carry are an explicit allowlist: nothing else leaves the process."""
    out = []

    def check(obj, kind):
        extra = sorted(set(obj) - ALLOWED[kind]) if isinstance(obj, dict) else []
        if extra:
            out.append(f"{kind} carries undeclared keys {extra}")

    check(section, "orchestration")
    for key in ("window", "totals", "current_publication"):
        check(section.get(key), key)
    for run in section.get("runs") or ():
        check(run, "run")
        check(run.get("publication"), "publication")
        for attempt in run.get("attempts") or ():
            check(attempt, "attempt")
    return out


def string_problems(section, metrics_text, secrets_):
    """Forbidden words and credentials in the orchestration JSON and in the orchestration metric lines."""
    text = json.dumps(section) + "\n" + "\n".join(l for l in metrics_text.splitlines() if l.startswith(("# HELP " + P, "# TYPE " + P, P)))
    return [f"forbidden text {w!r}" for w in FORBIDDEN if w in text] + ["a generated credential" for s in secrets_ if s in text]


def metric_problems(text):
    """Fixed names, fixed labels, a fixed maximum number of series, whatever the ledger holds."""
    parsed = parse_metrics(text)
    ours = {name: samples for name, samples in parsed.items() if name.startswith(P)}
    out = [f"unexpected metric {name}" for name in ours if name not in NAMES]
    series = sum(len(samples) for samples in ours.values())
    if series > MAX_SERIES:
        out.append(f"{series} orchestration series, more than {MAX_SERIES}")
    for name, samples in ours.items():
        for labels, value in samples:
            if set(labels) - LABEL_NAMES or set(labels.values()) - LABEL_VALUES:
                out.append(f"{name} carries labels {labels}")
            if value != value or value in (float("inf"), float("-inf")):
                out.append(f"{name} is not finite")
    return out


def response_problems(path, response, expected):
    status, headers, text = response
    content_type = "text/plain; version=0.0.4; charset=utf-8" if path == "/metrics" and status == 200 else "application/json"
    if (status not in expected or headers.get("content-type") != content_type or headers.get("cache-control") != "no-store"
            or not re.fullmatch(r"[a-f0-9]{32}", headers.get("x-request-id", ""))):
        return [f"{path} returned unexpected status or headers"]
    if status in (404, 422):
        body = json.loads(text)
        err = body.get("error", {})
        if (set(body) != {"error"} or set(err) != {"code", "message", "request_id"}
                or err["code"] != {404: "NOT_FOUND", 422: "VALIDATION_ERROR"}[status]
                or err["request_id"] != headers["x-request-id"] or not err["message"]):
            return [f"{path} changed the refusal envelope"]
    return []


def legacy_status_problems(s):
    optional = {"catalog", "quality_inventory"}
    shapes = {
        "readiness": {"status", "checks", "optional", "evidence", "observed_at"},
        "process": {"evidence", "started_at", "uptime_seconds"},
        "http": {"evidence", "requests_total", "by_status_class", "server_error_rate"},
        "quality": {"evidence", "observed_at", "availability", "dataset_version", "declared", "by_status", "coverage", "note"},
        "pipeline": {"evidence", "observed_at", "dataset_version", "last_run", "reason", "history"},
        "components": optional | {"forecasting_lab", "copilot"},
        "evidence_legend": {"observed", "historical", "unavailable", "process_local"},
    }
    if set(s) != STATUS_KEYS or any(set(s[key]) != fields for key, fields in shapes.items()):
        return ["DP-06C status shape changed"]
    ready, pub, quality, pipe, http = (s[name] for name in ("readiness", "publication", "quality", "pipeline", "http"))
    checks = ready["checks"]
    observed = pub.get("evidence") == "observed"
    retained = quality["availability"] == "retained"
    run = pipe["last_run"]
    try:
        assert set(checks) == {"database", "publication"} and set(ready["optional"]) == optional
        assert checks["database"] in {"ok", "failed"} and checks["publication"] in {"observed", "missing", "unknown"}
        assert observed == (checks == {"database": "ok", "publication": "observed"})
        assert ready["status"] == ("not_ready" if not observed else "degraded" if "unavailable" in ready["optional"].values() else "ready")
        assert ready["evidence"] == "observed" and all(ready["optional"][k] == s["components"][k] for k in optional)
        assert set(ready["optional"].values()) <= {"loaded", "unavailable"}
        assert s["components"]["forecasting_lab"] in {"available", "stale", "missing", "invalid", "unobservable"}
        assert s["components"]["copilot"] in {"configured", "not_activated"}
        for value in (s["generated_at"], s["process"]["started_at"], ready["observed_at"], pub["observed_at"]):
            assert datetime.fromisoformat(value).utcoffset() is not None
        assert s["process"]["evidence"] == http["evidence"] == "process_local" and s["process"]["uptime_seconds"] >= 0
        counts = http["by_status_class"]
        total = http["requests_total"]
        assert all(type(count) is int and count >= 0 for count in counts.values()) and total == sum(counts.values())
        assert http["server_error_rate"] == (counts.get("5xx", 0) / total if total else None)
        if observed:
            assert set(pub) == {"evidence", "observed_at", "dataset_version", "source", "published_at", "published_age_seconds", "coverage", "note"}
            assert pub["source"] == "synthetic" and pub["dataset_version"].startswith("synthetic-")
            assert set(pub["coverage"]) == {"start_date", "end_date"} and pub["coverage"]["start_date"] < pub["coverage"]["end_date"]
            published = datetime.fromisoformat(pub["published_at"])
            assert pub["published_age_seconds"] == max(0, int((datetime.fromisoformat(s["generated_at"]) - published).total_seconds()))
        else:
            assert set(pub) == {"evidence", "observed_at", "reason"} and pub["evidence"] == "unavailable"
            assert pub["reason"] == checks["publication"]
        assert quality["availability"] in EVIDENCE_STATES and quality["evidence"] == ("historical" if retained else "unavailable")
        if quality["by_status"] is not None:
            assert set(quality["coverage"]) == {"executed", "declared"}
            assert quality["declared"] == quality["coverage"]["declared"] == sum(quality["by_status"].values())
            assert 0 <= quality["coverage"]["executed"] <= quality["declared"]
        else:
            assert not retained and quality["declared"] is quality["coverage"] is None
        assert pipe["history"].startswith("unavailable:") and pipe["evidence"] == ("historical" if run else "unavailable")
        assert pipe["reason"] == (None if run else quality["availability"])
        if run:
            assert set(run) == {"started_at", "recorded_at", "duration_seconds", "models", "completeness"}
            assert run["duration_seconds"] == (datetime.fromisoformat(run["recorded_at"]) - datetime.fromisoformat(run["started_at"])).total_seconds() >= 0
        return dp06c.violations({"status": s, "metrics": {}})
    except (AssertionError, KeyError, TypeError, ValueError):
        return ["DP-06C nested status semantics changed"]


def legacy_metric_problems(text, status=None):
    declarations = dict(re.findall(r"^# TYPE datapilot_(\w+) (\w+)$", text, re.M))
    parsed = parse_metrics(text)
    m = {name.removeprefix("datapilot_"): samples for name, samples in parsed.items() if name.startswith("datapilot_")}
    try:
        assert {k: v for k, v in declarations.items() if not k.startswith("orchestration_")} == LEGACY_TYPES
        assert all(math.isfinite(v) and v >= 0 for name, samples in m.items() if not name.startswith("orchestration_") for _, v in samples)
        for gauge in ("ready", "database_up", "publication_observed"):
            assert m[gauge] in ([({}, 0.0)], [({}, 1.0)])
        published = metric(m, "publication_observed")
        assert metric(m, "ready") == published <= metric(m, "database_up")
        assert ("publication_published_timestamp_seconds" in m) == bool(published)
        assert metric(m, "process_start_time_seconds") > 0
        for counter in ("database_errors_total", "observability_errors_total"):
            assert metric(m, counter).is_integer()
        requests = m["http_requests_total"]
        assert all(set(labels) == {"route", "method", "status_class"} and v.is_integer() for labels, v in requests)
        histogram = "http_request_duration_seconds"
        for route in {labels["route"] for labels, _ in requests}:
            counts = [metric(m, histogram + "_bucket", route=route, le=bucket) for bucket in BUCKETS]
            assert all(v is not None and v.is_integer() for v in counts) and counts == sorted(counts)
            assert counts[-1] == metric(m, histogram + "_count", route=route) == sum(v for labels, v in requests if labels["route"] == route)
            assert metric(m, histogram + "_sum", route=route) >= 0
        states = {labels["state"]: v for labels, v in m["quality_evidence_state"]}
        assert set(states) == EVIDENCE_STATES and set(states.values()) <= {0, 1} and sum(states.values()) == 1
        assert all(set(labels) == {"status"} and v.is_integer() for labels, v in m.get("quality_checks", []))
        assert not states["retained"] or "quality_checks" in m
        assert "quality_checks" not in m or published
        assert "pipeline_last_run_duration_seconds" not in m or states["retained"]
        if status is not None:  # checked at a stable fixture barrier
            ready, pub, quality, pipe = (status[k] for k in ("readiness", "publication", "quality", "pipeline"))
            assert abs(metric(m, "process_start_time_seconds") - datetime.fromisoformat(status["process"]["started_at"]).timestamp()) <= 0.000001
            assert metric(m, "database_up") == (ready["checks"]["database"] == "ok")
            assert states[quality["availability"]] == 1
            assert dict((labels["status"], v) for labels, v in m.get("quality_checks", [])) == (quality["by_status"] or {})
            assert metric(m, "pipeline_last_run_duration_seconds") == (pipe["last_run"] or {}).get("duration_seconds")
            expected_stamp = datetime.fromisoformat(pub["published_at"]).timestamp() if pub["evidence"] == "observed" else None
            assert metric(m, "publication_published_timestamp_seconds") == expected_stamp
        return dp06c.violations({"status": status, "metrics": parsed}) if status else []
    except (AssertionError, AttributeError, KeyError, TypeError, ValueError):
        return ["DP-06C metric families or semantics changed"]


def newest(section):
    return section["runs"][0] if section and section["runs"] else None


def find(section, run_id):
    return next((r for r in section["runs"] if r["run_id"] == run_id), None) if section else None


def stages(run):
    return [(a["stage"], a["state"]) for a in run["attempts"]]


def attributed(section, run_id):
    cp = section["current_publication"]
    return cp["attribution"] == "attributed" and cp["run_id"] == run_id


# ------------------------------------------------------------------ scenario

class MonitorAcceptance(acc.Acceptance):
    def __init__(self, backend, registry=None):
        super().__init__(backend, registry or Registry(MANDATORY, backend.secrets))
        self.sections, self.statuses, self.metric_texts, self.frozen0 = [], [], [], None
        self.http_problems = []

    # -- observation of the monitor itself
    def request(self, path, expected, headers=None):
        response = self.b.http(path, headers)
        self.http_problems.extend(response_problems(path, response, expected))
        return response

    def orch(self):
        status, _, text = self.request("/ops/status", (200,))
        body = json.loads(text)
        self.statuses.append(body)
        self.sections.append(body["orchestration"])
        return body["orchestration"], body, status

    def metrics(self):
        _, _, text = self.request("/metrics", (200,))
        self.metric_texts.append(text)
        return parse_metrics(text)

    def watch(self, condition, timeout=WATCH_WITHIN, *, status_check=None):
        """Observable barrier on the monitor's own output (never a fixed sleep). None when the bound expires."""
        start = self.b.now()
        while True:
            section, body, code = self.orch()
            if code == 200 and condition(section) and (status_check is None or status_check(body)):
                return section
            if self.b.now() - start >= timeout:
                return None
            self.b.sleep(1)

    def ready(self):
        status, _, text = self.request("/readyz", (200, 503))
        body = json.loads(text)
        if (set(body) != {"status", "checks", "optional", "observed_at"}
                or set(body["checks"]) != {"database", "publication"} or set(body["optional"]) != {"catalog", "quality_inventory"}
                or status != (503 if body["status"] == "not_ready" else 200)):
            self.http_problems.append("/readyz changed its response contract")
        return status, body

    def latest(self, run_id):
        return self.watch(lambda s: bool(newest(s)) and newest(s)["run_id"] == run_id and newest(s)["state"] != "running")

    # -- phases
    def run(self):
        r, b = self.r, self.b
        self.frozen0 = b.frozen()
        info = b.preflight()
        r.check("preflight.compose_version", info["compose_version"] >= (2, 24), str(info["compose_version"]))
        problems = isolation_problems(info["config"], info["run"], info["archive_dir"], info["owner"], info["lab_dir"])
        r.check("preflight.isolation", not problems, "; ".join(problems))
        r.check("preflight.clean_start", not info["leftovers"], f"pre-existing resources, left untouched: {info['leftovers']}")
        if not all(r.results[n][0] for n in ("preflight.compose_version", "preflight.isolation", "preflight.clean_start")):
            b.record_preflight_rejection()
            raise RuntimeError("preflight failed; nothing was started and nothing will be removed")
        b.claim()
        b.build()
        r.check("build.images", True)
        b.up_db()
        b.apply_sql()  # the accepted Phase 1a SQL only: the monitoring views are NOT installed yet
        r.check("database.schema", True)
        self.sha = b.archives()
        b.start_api()
        r.check("api.started", b.wait_api(60))
        self.m1()
        self.m2()
        self.m3_m4()
        self.m5()
        self.m6()
        self.m7()
        self.invariants()  # before M8: a manual republication deliberately breaks "dataset == last attributed publication"
        retained = self.watch(lambda _: True, status_check=lambda s: s["quality"].get("availability") == "retained"
                              and bool(s["pipeline"].get("last_run")))
        if retained is None:
            self.http_problems.append("no stable sample of retained DP-06C quality and dbt evidence")
        else:
            self.metrics()
            self.http_problems.extend(legacy_metric_problems(self.metric_texts[-1], self.statuses[-1]))
        self.m8()
        self.m9()
        self.exposure()
        self.read_only_check()
        self.regression()
        self.monitor_boundary()
        r.check("frozen.unchanged", b.frozen() == self.frozen0, "an accepted file changed during the run")

    def m1(self):
        r = self.r
        s, status, _ = self.orch()
        r.check("m1.not_installed", s["state"] == "not_installed" and s["evidence"] == "unavailable" and s["reason"] is None
                and s["runs"] == [] and s["window"] is None and s["totals"] is None, json.dumps(s)[:300])
        m = self.metrics()
        self.http_problems.extend(legacy_metric_problems(self.metric_texts[-1], status))
        r.check("m1.metrics", metric(m, P + "ledger_state", state="not_installed") == 1.0 and metric(m, P + "ledger_state", state="empty") == 0.0
                and P + "window_runs" not in m and P + "latest_run_state" not in m, str(sorted(k for k in m if k.startswith(P))))
        code, body = self.ready()
        r.check("m1.readiness_unchanged", code == 503 and body["checks"] == {"database": "ok", "publication": "missing"}
                and set(status) >= STATUS_KEYS and status["pipeline"]["history"].startswith("unavailable"), f"{code} {body}")

    def m2(self):
        r, b = self.r, self.b
        code, tail = b.sql_file("infra/pipeline_monitor.sql")
        r.check("m2.install", code == 0, tail)
        s = self.watch(lambda s: s["state"] != "not_installed", 30)
        r.check("m2.empty", s is not None and s["state"] == "empty" and s["evidence"] == "observed" and s["runs"] == []
                and s["window"] == {"max_runs": 50, "runs": 0, "truncated": False}
                and s["totals"] == {"scope": "recent_window", "running": 0, "succeeded": 0, "failed": 0, "cancelled": 0, "interrupted": 0, "recovered": 0}
                and s["last_success_in_window_finished_at"] is None and s["current_publication"]["attribution"] == "no_publication"
                and s["current_publication"]["run_id"] is None, json.dumps(s)[:300])
        m = self.metrics()
        r.check("m2.metrics", metric(m, P + "ledger_state", state="empty") == 1.0 and metric(m, P + "window_runs", state="running") == 0.0
                and metric(m, P + "window_truncated") == 0.0 and P + "latest_run_state" not in m
                and P + "last_success_in_window_timestamp_seconds" not in m
                and metric(m, P + "current_publication_attribution", state="no_publication") == 1.0, str(sorted(k for k in m if k.startswith(P))))

    def m3_m4(self):
        r, b = self.r, self.b
        with b.hold("bronze.batches"):  # the ingest child is blocked at its INSERT while the monitor observes the run
            h = self.launch("a")
            o = self.barrier("m3.barrier", self.until(lambda o: (rid := self.run_id(o["ledger"], h)) is not None
                                                      and acc.stage_running(o["ledger"], rid, "ingest")
                                                      and acc.waiting(o["sessions"], "datapilot_loader"), acc.BARRIER_WITHIN, h["container"]))
            rid = self.run_id(o["ledger"], h)
            s = self.watch(lambda s: bool(newest(s)) and newest(s)["run_id"] == rid)
            run = newest(s) if s else None
            r.check("m3.running_held", run is not None and run["state"] == "running" and run["supervision"] == "held"
                    and run["awaiting_recovery"] is False and run["finished_at"] is None and run["duration_seconds"] is None
                    and run["cancel_requested_at"] is None and run["publication"] is None and s["totals"]["running"] == 1
                    and s["current_publication"]["attribution"] == "no_publication", json.dumps(run)[:300])
            r.check("m3.attempts", run is not None and [(a["stage"], a["attempt"], a["state"], a["result"], a["finished_at"])
                                                         for a in run["attempts"]] == [("ingest", 1, "running", None, None)],
                    json.dumps(run and run["attempts"])[:200])
            m = self.metrics()
            r.check("m3.metrics", metric(m, P + "latest_run_state", state="running") == 1.0 and metric(m, P + "latest_run_awaiting_recovery") == 0.0
                    and metric(m, P + "window_runs", state="running") == 1.0 and P + "latest_run_finished_timestamp_seconds" not in m
                    and metric(m, P + "latest_run_attempts", component="ingest", state="running") == 1.0,
                    str(sorted(k for k in m if k.startswith(P))))
        code = self.finish(h)
        snap = b.snapshot(analytics=False)
        version = (snap["dataset"] or {}).get("dataset_version")
        r.check("m4.exit_ok", code == 0 and version is not None, self.tail(h))
        s = self.watch(lambda s: bool(newest(s)) and newest(s)["run_id"] == rid and newest(s)["state"] == "succeeded"
                       and s["current_publication"]["attribution"] == "attributed")
        run = newest(s) if s else None
        pub = run and run["publication"]
        r.check("m4.attributed", run is not None and run["outcome"] == "published" and pub is not None and pub["dataset_version"] == version
                and pub["is_current"] is True and pub["publish_attempt"] == 1 and attributed(s, rid)
                and s["current_publication"]["dataset_version"] == version and s["current_publication"]["published_at"] == pub["published_at"]
                and [(a["stage"], a["state"], a["result"]) for a in run["attempts"]] == [("ingest", "succeeded", "loaded"), ("publish", "succeeded", "published")]
                and run["duration_seconds"] is not None and run["duration_seconds"] >= 0 and run["supervision"] == "not_applicable"
                and run["awaiting_recovery"] is False and run["recovered"] is False and s["totals"]["succeeded"] == 1,
                json.dumps(run)[:400])
        m = self.metrics()
        r.check("m4.metrics", metric(m, P + "latest_run_state", state="succeeded") == 1.0 and metric(m, P + "window_runs", state="succeeded") == 1.0
                and metric(m, P + "current_publication_attribution", state="attributed") == 1.0
                and P + "latest_run_duration_seconds" in m and P + "last_success_in_window_timestamp_seconds" in m
                and P + "latest_run_awaiting_recovery" in m and metric(m, P + "latest_run_awaiting_recovery") == 0.0,
                str(sorted(k for k in m if k.startswith(P))))
        code, body = self.ready()
        r.check("m4.readiness", code == 200 and body["status"] == "ready", f"{code} {body}")
        self.first = {"run": rid, "version": version}
        # the same archive again: a no-op that must not take over the attribution
        h2 = self.launch("a")
        code = self.finish(h2)
        rid2 = self.run_id(b.snapshot(analytics=False), h2)
        s = self.watch(lambda s: bool(newest(s)) and newest(s)["run_id"] == rid2 and newest(s)["state"] == "succeeded")
        run2, run1 = (newest(s), find(s, rid)) if s else (None, None)
        r.check("m4.already_current", code == 0 and run2 is not None and run2["outcome"] == "already_current" and run2["publication"] is None
                and [(a["stage"], a["state"], a["result"]) for a in run2["attempts"]]
                == [("ingest", "succeeded", "already_loaded"), ("publish", "succeeded", "already_current")] and s["totals"]["succeeded"] == 2,
                json.dumps(run2)[:300])
        r.check("m4.attribution_kept", s is not None and attributed(s, rid) and run1 is not None and run1["publication"]["is_current"] is True,
                json.dumps(s and s["current_publication"]))

    def first_still_owns(self, s):
        return s is not None and attributed(s, self.first["run"]) and s["current_publication"]["dataset_version"] == self.first["version"]

    def m5(self):
        r, b = self.r, self.b
        with b.hold("published.dim_date"):  # the publish child blocks at its first DELETE: a barrier that cannot expire early
            x = self.launch("u")
            o = self.barrier("m5.barrier", self.until(lambda o: (rid := self.run_id(o["ledger"], x)) is not None
                                                      and acc.stage_running(o["ledger"], rid, "publish")
                                                      and acc.waiting(o["sessions"], "datapilot_dbt"), acc.BARRIER_WITHIN, x["container"]))
            rid = self.run_id(o["ledger"], x)
            s = self.watch(lambda s: bool(newest(s)) and newest(s)["run_id"] == rid and stages(newest(s))[-1:] == [("publish", "running")])
            run = newest(s) if s else None
            r.check("m5.running_publish", run is not None and run["state"] == "running" and run["supervision"] == "held"
                    and run["awaiting_recovery"] is False and stages(run) == [("ingest", "succeeded"), ("publish", "running")]
                    and self.first_still_owns(s) and run["publication"] is None, json.dumps(run)[:300])
            code_cancel, out = b.cli(["cancel", str(rid)])
            code = self.finish(x)
        r.check("m5.exit_cancelled", code_cancel == 0 and code == 4, f"cancel {code_cancel}; {self.tail(x)}")
        s = self.latest(rid)
        run = newest(s) if s else None
        r.check("m5.cancelled", run is not None and run["state"] == "cancelled" and run["outcome"] is None and run["error_class"] is None
                and run["cancel_requested_at"] is not None and run["finished_at"] is not None and run["recovered"] is False
                and stages(run) == [("ingest", "succeeded"), ("publish", "cancelled")] and run["supervision"] == "not_applicable"
                and run["awaiting_recovery"] is False and run["publication"] is None, json.dumps(run)[:400])
        r.check("m5.no_new_attribution", self.first_still_owns(s) and sum(1 for x in s["runs"] if x["publication"]) == 1,
                json.dumps(s and s["current_publication"]))
        r.check("m5.contained", self.settle(), "database sessions of the cancelled stage remained")

    def m6(self):
        r, b = self.r, self.b
        with b.hold("published.dim_date"):
            h = self.launch("u", env={"PIPELINE_PUBLISH_TIMEOUT_S": "10"})
            code = self.finish(h, acc.TIMEOUT_RUN_BOUND * 2)
        settled = self.settle()
        rid = self.run_id(b.snapshot(analytics=False), h)
        s = self.latest(rid)
        run = newest(s) if s else None
        publish = run and run["attempts"][-1]
        r.check("m6.timed_out", code == 5 and settled and run is not None and run["state"] == "failed" and run["error_class"] == "timeout"
                and run["outcome"] is None and stages(run) == [("ingest", "succeeded"), ("publish", "timed_out")]
                and publish["error_class"] == "timeout" and publish["finished_at"] is not None and run["publication"] is None,
                f"exit {code}; {json.dumps(run)[:300]}")
        r.check("m6.no_attribution", self.first_still_owns(s) and sum(1 for x in s["runs"] if x["publication"]) == 1,
                json.dumps(s and s["current_publication"]))

    def m7(self):
        r, b = self.r, self.b
        with b.hold("published.dim_date"):
            x = self.launch("u")
            o = self.barrier("m7.barrier", self.until(lambda o: (rid := self.run_id(o["ledger"], x)) is not None
                                                      and acc.stage_running(o["ledger"], rid, "publish")
                                                      and acc.waiting(o["sessions"], "datapilot_dbt"), acc.BARRIER_WITHIN, x["container"]))
            rid = self.run_id(o["ledger"], x)
            s = self.watch(lambda s: bool(newest(s)) and newest(s)["run_id"] == rid and newest(s)["supervision"] == "held")
            run = newest(s) if s else None
            r.check("m7.held_before_kill", run is not None and run["state"] == "running" and run["awaiting_recovery"] is False,
                    json.dumps(run)[:300])
            pids = [p["pid"] for p in b.top(x["container"]) or ()]
            b.kill(x["container"])
            self.collect(x)
            state = b.state(x["container"])
            r.check("m7.killed", state["status"] == "exited" and state["exit_code"] == 137 and self.gone(pids), str(state))
        self.settle()
        # the ledger still says `running`: only the supervisor's locks are gone. One observation, reported as such.
        s = self.watch(lambda s: bool(newest(s)) and newest(s)["run_id"] == rid and newest(s)["supervision"] == "not_held"
                       and newest(s)["awaiting_recovery"] is True, RECOVER_WITHIN)
        run = newest(s) if s else None
        m = self.metrics()
        r.check("m7.supervision_lost", run is not None and run["state"] == "running" and run["finished_at"] is None
                and run["elapsed_seconds"] is not None and run["elapsed_seconds"] >= 30 and s["totals"]["running"] == 1
                and metric(m, P + "latest_run_awaiting_recovery") == 1.0, json.dumps(run)[:400])
        rec = self.launch(self.current_archive(b.snapshot(analytics=False)))
        code = self.finish(rec)
        rec_id = self.run_id(b.snapshot(analytics=False), rec)
        s = self.watch(lambda s: bool(newest(s)) and newest(s)["run_id"] == rec_id and newest(s)["state"] != "running")
        old, new = (find(s, rid), newest(s)) if s else (None, None)
        r.check("m7.recovered", code == 0 and old is not None and old["state"] == "interrupted" and old["recovered"] is True
                and old["error_class"] == "orchestrator_lost" and old["awaiting_recovery"] is False and old["supervision"] == "not_applicable"
                and old["publication"] is None and new["state"] == "succeeded" and s["totals"]["running"] == 0
                and self.first_still_owns(s), f"exit {code}; {json.dumps(old)[:300]}")

    def m8(self):
        r, b = self.r, self.b
        version = b.psql("UPDATE published.dataset SET published_at = clock_timestamp() RETURNING dataset_version").strip().splitlines()[0]
        s = self.watch(lambda s: s["current_publication"]["attribution"] == "unattributed")
        cp = s and s["current_publication"]
        self.manual = cp
        r.check("m8.unattributed", s is not None and cp["run_id"] is None and cp["dataset_version"] == version and cp["published_at"] is not None
                and s["window"]["truncated"] is False and metric(self.metrics(), P + "current_publication_attribution", state="unattributed") == 1.0,
                json.dumps(cp))
        owner = find(s, self.first["run"]) if s else None
        r.check("m8.historical_not_current", owner is not None and owner["publication"]["dataset_version"] == version
                and owner["publication"]["is_current"] is False
                and all(x["publication"] is None or x["publication"]["is_current"] is False for x in s["runs"]), json.dumps(owner and owner["publication"]))

    def m9(self):
        r, b = self.r, self.b
        before = b.api_identity()
        b.stop_db()
        s = self.watch(lambda s: s["state"] == "unavailable", OUTAGE_WITHIN)
        code, ready = self.ready()
        live, _, text = self.request("/livez", (200,))
        m = self.metrics()
        r.check("m9.unavailable", s is not None and s["reason"] == "unreachable" and s["evidence"] == "unavailable" and s["runs"] == []
                and s["window"] is None and s["totals"] is None and s["current_publication"]["attribution"] == "unobserved"
                and s["current_publication"]["run_id"] is None and metric(m, P + "ledger_state", state="unavailable") == 1.0
                and P + "window_runs" not in m and P + "latest_run_state" not in m, json.dumps(s)[:300])
        r.check("m9.readyz_503", live == 200 and json.loads(text) == {"status": "alive"} and code == 503
                and ready["checks"]["database"] != "ok", f"live {live}, ready {code}")
        outage = [json.dumps(x) for x in self.sections[-2:]] + [json.dumps(ready), text]
        r.check("m9.no_leakage", not any(w in "\n".join(outage) for w in (*b.secrets, "psycopg", "OperationalError", "Traceback", "db:5432")),
                "an outage response carries internals")
        b.start_db()
        s = self.watch(lambda s: s["state"] == s["evidence"] == "observed" and bool(s["runs"])
                       and s["current_publication"]["attribution"] == "unattributed" and s["current_publication"] == self.manual,
                       RECOVER_WITHIN, status_check=lambda body: body["readiness"]["checks"] == {"database": "ok", "publication": "observed"}
                       and body["readiness"]["status"] in {"ready", "degraded"}
                       and all(body["publication"].get(k) == self.manual[k] for k in ("dataset_version", "published_at")))
        r.check("m9.recovered", s is not None and b.api_identity() == before, f"identity {before} -> {b.api_identity()}")

    def exposure(self):
        if not __debug__:
            raise RuntimeError("Run acceptance with Python assertions enabled")
        r, b = self.r, self.b
        problems = [p for s in self.sections for p in key_problems(s)]
        problems += [p for s in self.sections for p in string_problems(s, "", b.secrets)]
        problems += [p for t in self.metric_texts for p in string_problems({}, t, b.secrets)]
        r.check("sec.keys_and_strings", not problems and len(self.sections) > 10, "; ".join(sorted(set(problems))[:5]))
        bad = [p for t in self.metric_texts for p in metric_problems(t)]
        r.check("sec.metrics_bounded", not bad and len(self.metric_texts) > 5, "; ".join(sorted(set(bad))[:5]))
        for path in ("/ops/status", "/metrics", "/readyz", "/livez"):
            for headers in ({"Host": "ops.example.com"}, {"Origin": "http://localhost:5173"},
                            {"Forwarded": "x"}, {"X-Forwarded-For": "x"}, {"X-Forwarded-Proto": "x"}):
                self.request(path, (404,), headers)
            self.request(path + "?x=1", (422,))
        self.request("/metrics", (200,), {"Host": "localhost:8000"})
        self.http_problems.extend(p for s in self.statuses for p in legacy_status_problems(s))
        self.http_problems.extend(p for t in self.metric_texts for p in legacy_metric_problems(t))
        r.check("sec.compat", not self.http_problems, "; ".join(sorted(set(self.http_problems))))
        out = b.api_logs()
        hits = [w for w in (*b.secrets, "Traceback", "SELECT ") if w in out]
        r.check("sec.api_logs", not hits and bool(out), f"{len(hits)} forbidden occurrences in the API log")

    def read_only_check(self):
        """The monitor changes nothing it reads: the ledger, the publication and the evidence are identical around a burst."""
        before = self.b.snapshot(analytics=False)
        for _ in range(3):
            self.orch()
        self.r.check("sec.read_only", before == self.b.snapshot(analytics=False), "an observation changed the ledger or the publication")

    def monitor_boundary(self):
        code, tail = self.b.sql_file("tests/pipeline_monitor_boundary.sql")
        self.r.check("regression.monitor_boundary", code == 0, tail)


def execute(backend, registry=None):
    """Runs the scenario, ALWAYS runs cleanup (which removes only what this run owns), then verifies the registry."""
    acceptance = MonitorAcceptance(backend, registry)
    failure = None
    try:
        acceptance.run()
    except BaseException as error:  # noqa: BLE001 - reported, then cleanup still runs
        failure = f"{type(error).__name__}: {error}"
    try:
        leftovers = backend.cleanup()
    except Exception as error:  # noqa: BLE001
        leftovers = [f"cleanup raised {type(error).__name__}: {error}"]
    acceptance.r.check("cleanup.complete", not leftovers, str(leftovers))
    try:
        same = backend.fingerprint() == backend.fingerprint_before
    except Exception:  # noqa: BLE001
        same = False
    acceptance.r.check("cleanup.fingerprint_unchanged", same, "active environment changed or could not be compared")
    return [acceptance.r.redact(p) for p in ([f"exception: {failure}"] if failure else []) + acceptance.r.problems()], acceptance


def report(problems, acceptance):
    return acc.report(problems, acceptance).replace("## DP-06D isolated acceptance", "## DP-06D Phase 3 monitoring acceptance", 1)


# ------------------------------------------------------------------ real Docker backend (Phase 2's, plus the API service)

class MonitorBackend(acc.DockerBackend):
    def __init__(self, claim_path=None):
        super().__init__(claim_path)
        self.lab_owned = False
        self.set_lab_dir()

    def set_lab_dir(self):
        parent = Path(tempfile.gettempdir()).resolve()
        self.lab_dir = str(parent / f"dp06d-lab-{self.run_id}-{self.owner}")
        self.env["DP06D_LAB_DIR"] = self.lab_dir

    def claim(self):
        if os.path.lexists(self.lab_dir):
            raise RuntimeError("Lab scratch path already exists")
        super().claim()
        Path(self.lab_dir).mkdir(mode=0o755)
        self.lab_owned = True
        os.chmod(self.lab_dir, 0o755)  # readable by the image's unprivileged user

    def restore_claim(self, path):
        if not super().restore_claim(path):
            return False
        self.set_lab_dir()
        self.lab_owned = True
        return True

    @property
    def api_name(self):
        # `p9001` matches the Phase 2 ownership pattern `p<number>` for this project's containers without colliding with its counter.
        return f"{self.project}-p9001"

    def dc(self, *args, **kw):
        return self.sh("docker", "compose", "--env-file", self.env_file, "-p", self.project, "-f", str(ROOT / "compose.yaml"),
                       "-f", str(acc.BASE_OVERRIDE), "-f", str(acc.OVERRIDE), "-f", str(MONITOR_OVERRIDE),
                       "--profile", "pipeline", "--profile", "api", *args, **kw)

    def preflight(self):
        return {**super().preflight(), "lab_dir": self.lab_dir}

    def project_resources(self):
        tag, found = f"{self.project}/warehouse:api", []
        for kind, ident, name, owned in super().project_resources():
            if kind == "image" and name == tag:  # Phase 2 proves ownership of its own tag only; this one carries the same label
                labels = json.loads(self.sh("docker", "image", "inspect", "-f", "{{json .Config.Labels}}", name).stdout) or {}
                owned = labels.get(acc.OWNER_LABEL) == self.owner
            found.append((kind, ident, name, owned))
        return found

    def build(self):
        self.dc("build", "pipeline", "api", timeout=2400)

    def start_api(self):
        self.dc("run", "-d", "--no-deps", "--name", self.api_name, "api", timeout=120)
        self.containers.append(self.api_name)

    def wait_api(self, seconds):
        end = self.now() + seconds
        while self.now() < end:
            try:
                if self.http("/livez")[0] == 200:
                    return True
            except (RuntimeError, ValueError, subprocess.TimeoutExpired):
                pass  # startup errors are expected until the server answers
            self.sleep(1)
        return False

    def http(self, path, headers=None):
        done = self.sh("docker", "exec", "-i", self.own(self.api_name), "python", "-c", PROBE_CODE, path, json.dumps(headers or {}), timeout=30)
        answer = json.loads(done.stdout)
        return answer["status"], answer["headers"], answer["body"]

    def stop_db(self):
        self.dc("stop", "db", timeout=120)

    def start_db(self):
        self.dc("up", "-d", "--wait", "db", timeout=300)

    def api_identity(self):
        return self.sh("docker", "inspect", "-f", "{{.State.StartedAt}}|{{.RestartCount}}|{{.State.Running}}", self.own(self.api_name)).stdout.strip()

    def api_logs(self):
        return self.logs(self.api_name)

    def frozen(self):
        return {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in FROZEN}

    def cleanup(self):
        left = super().cleanup()
        if self.lab_owned:
            # The validated run and owner derive this empty directory. rmdir cannot follow a symlink or remove contents.
            try:
                Path(self.lab_dir).rmdir()
            except FileNotFoundError:
                pass
        return left


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--report", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--claim", type=Path)
    mode.add_argument("--cleanup-claim", type=Path)
    args = parser.parse_args(argv)
    backend = MonitorBackend(args.claim)
    if args.cleanup_claim:
        try:
            if not backend.restore_claim(args.cleanup_claim):
                print("DP-06D monitoring preflight rejected the invocation before resource creation; cleanup skipped")
                return 0
            left = backend.cleanup()
            if left:
                raise RuntimeError(f"resources remain: {left}")
        except Exception as error:
            print(redact(f"DP-06D monitoring cleanup failed: {error}", backend.secrets))
            return 1
        finally:
            for path in (backend.archive_dir, backend.work):
                shutil.rmtree(path, ignore_errors=True)
        return 0
    try:
        problems, acceptance = execute(backend)
    except BaseException as error:  # noqa: BLE001 - never let a traceback carry a generated credential to the log
        problems, acceptance = [redact(f"harness error {type(error).__name__}: {error}", backend.secrets)], None
    print("\nACCEPTANCE " + ("FAILED" if problems else "PASSED"))
    for problem in problems:
        print(" -", redact(problem, backend.secrets))
    if args.report and acceptance:
        args.report.write_text(report(problems, acceptance), encoding="utf-8")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
