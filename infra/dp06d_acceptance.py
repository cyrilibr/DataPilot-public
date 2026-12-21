#!/usr/bin/env python3
"""DP-06D Phase 2: isolated Docker acceptance of the REAL pipeline orchestrator (Linux CI; Docker CLI + Compose >= 2.24; stdlib).

    python3 infra/dp06d_acceptance.py [--report PATH]

Builds the real warehouse image and runs `python -m warehouse.pipeline` as the exec-form Linux PID 1 of its own container,
against a throwaway PostgreSQL with the real ledger (infra/pipeline.sql), the real ingest and the real dbt publication, using
synthetic archives only. Unique Compose project, image tags, volume and network; no host port; Compose is pinned to an empty
environment file and loses every inherited COMPOSE_* variable; the active environment's fingerprint must be identical before
and after. Scenarios: success, idempotent repeat, second publication, concurrent run, cancellation, crash with recovery
(deterministic pre-admission and race-tolerant during dbt), timeout, credential and runtime boundaries.

The run FAILS on: a failed assertion, an exception, a mandatory assertion that was never evaluated (a skipped step cannot pass),
an unexpected application event, a credential anywhere in application output, or a leftover resource.
See docs/DP06D_ACCEPTANCE.md. Scenario logic lives in `Acceptance` and talks to Docker only through a backend, so it is
verified without Docker against a simulated backend (tests/dp06d_tooling_check.py). Docker and PostgreSQL are NOT run locally.
"""

import argparse
import importlib.util
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE_OVERRIDE = ROOT / "infra/compose.pipeline.yaml"
OVERRIDE = ROOT / "infra/compose.dp06d-acceptance.yaml"
SQL = ("infra/silver.sql", "infra/gold.sql", "infra/quality.sql", "infra/pipeline.sql")
PASSWORDS = ("POSTGRES_PASSWORD", "LOADER_PASSWORD", "DBT_PASSWORD", "API_PASSWORD", "PIPELINE_PASSWORD")
FIXED_TAGS = ("datapilot-warehouse:bronze", "datapilot-warehouse:silver", "datapilot-warehouse:checks",
              "datapilot-warehouse:pipeline")
OWNER_LABEL = "io.datapilot.dp06d.invocation"
PROJECT_LABEL = "com.docker.compose.project"
DB_IMAGE = "postgres:16-alpine@sha256:1a66d744c1b459e13b05a8fca341da84cb63383e99ce262210efee5a319d4551"


def _load(name, path):  # DP-06C tooling is reused unchanged, by path (infra/ is not a package)
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


redact, clean_environment, Registry = (lambda m: (m.redact, m.clean_environment, m.Registry))(
    _load("dp06c_acceptance", ROOT / "infra/dp06c_acceptance.py"))

BARRIER_WITHIN = 300    # a real dbt build runs before the publish barrier
RUN_WITHIN = 900        # one orchestrator run that is not blocked on purpose
SETTLE_WITHIN = 90      # database sessions of a killed or cancelled stage to disappear
KILL_WITHIN = 30        # host processes of a killed container to disappear
TIMEOUT_RUN_BOUND = 150  # 10 s publish timeout + ingest + SIGTERM grace + confirmation, with margin

MANDATORY = (
    "preflight.compose_version", "preflight.isolation", "preflight.clean_start", "build.image", "database.schema",
    "a.clean_start", "a.ingest_barrier", "a.exit_ok", "a.run_and_stages", "a.attribution", "a.evidence_identity",
    "b.exit_ok", "b.already_current", "b.no_new_attribution", "b.publication_unchanged",
    "c.exit_ok", "c.published", "c.identity_changed", "c.evidence_changed", "c.history_intact",
    "d.publish_barrier", "d.exit_busy", "d.no_ledger_row", "d.holder_unaffected",
    "e.cancel_recorded", "e.exit_cancelled", "e.cancelled_state", "e.previous_publication_intact", "e.late_cancel_refused",
    "e.contained",
    "f1.barrier", "f1.container_stopped", "f1.no_survivors", "f1.pre_admission_state", "f1.recovery_exit_ok",
    "f1.recovered_interrupted", "f1.publication_unchanged",
    "f2.barrier", "f2.container_stopped", "f2.no_survivors", "f2.recovery_exit_ok", "f2.reconciled_consistently",
    "g.exit_timeout", "g.timed_out_state", "g.no_attribution", "g.bounded", "g.no_survivors",
    "h.container_hardening", "h.no_test_bypass", "h.pid1_orchestrator", "h.supervisor_protected", "h.ingest_credentials",
    "h.dbt_process_observed", "h.publish_credentials", "h.dbt_disk_log_scanned", "h.config_error_redacted", "h.input_error_redacted",
    "inv.terminal_states", "inv.no_running", "inv.attribution_exact", "inv.evidence_coherent", "inv.analytics_observed",
    "logs.well_formed", "logs.no_secrets", "logs.no_unexpected_events",
    "regression.copilot_boundary", "regression.pipeline_boundary",
    "cleanup.complete", "cleanup.fingerprint_unchanged",
)
# Fixed application vocabulary (warehouse/pipeline.py `emit`). Anything else on stderr is unexpected.
EVENTS = frozenset({"run_started", "stage_started", "stage_ended", "run_finished", "recovered", "retry", "busy"})
VALUE = re.compile(r"[A-Za-z0-9_]{1,40}")

SNAPSHOT_SQL = """SELECT json_build_object(
 'runs', coalesce((SELECT json_agg(r ORDER BY r.run_id) FROM (SELECT run_id, source, archive_sha256, definitions_revision,
    target_dataset_version, state, outcome, error_class::text AS error_class, recovered, batch_id,
    cancel_requested_at IS NOT NULL AS cancel_requested, finished_at IS NOT NULL AS finished FROM pipeline.runs) r), '[]'::json),
 'attempts', coalesce((SELECT json_agg(a ORDER BY a.run_id, a.started_at) FROM (SELECT run_id, stage, attempt, state, result,
    started_at, error_class::text AS error_class FROM pipeline.stage_attempts) a), '[]'::json),
 'publications', coalesce((SELECT json_agg(p ORDER BY p.run_id) FROM pipeline.publications p), '[]'::json),
 'dataset', (SELECT row_to_json(d) FROM published.dataset d),
 'evidence', (SELECT jsonb_build_object('record_sha256', encode(sha256(convert_to(e.record, 'UTF8')), 'hex'))
              || (to_jsonb(e) - 'record') FROM published.quality_evidence e))"""
# Mirrors warehouse.gold.MODELS without importing the Docker image's dependencies.
ANALYTICAL_TABLES = ("dim_date", "dim_customer", "dim_product", "dim_seller", "fct_orders",
                     "fct_order_items", "fct_order_payments", "daily_kpis", "daily_category_sales")
ANALYTICAL_LIMIT = 10_000
TABLE_NAMES = ", ".join(f"('{table}')" for table in ANALYTICAL_TABLES)
# Seven tables are created by the first publication. Generate queries only for relations present in this same snapshot.
ANALYTICAL_SQL = rf"""
SELECT CASE WHEN EXISTS (SELECT 1 FROM published.dataset WHERE source <> 'synthetic')
                 OR to_regclass('published.' || name) IS NULL
            THEN format('SELECT json_build_array(%L, NULL)', name)
            ELSE format($query$
                SELECT json_build_array(%L, json_build_object('rows', count(*), 'sha256',
                    encode(sha256(convert_to(coalesce(string_agg(digest, '' ORDER BY digest COLLATE "C"), ''), 'UTF8')), 'hex')))
                FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text, 'UTF8')), 'hex') AS digest
                      FROM (SELECT * FROM published.%I LIMIT {ANALYTICAL_LIMIT + 1}) t) sample
                $query$, name, name)
       END
FROM (VALUES {TABLE_NAMES}) AS tables(name) ORDER BY name
\gexec
"""
SESSIONS_SQL = """SELECT coalesce(json_agg(json_build_object('usename', usename, 'application_name', application_name,
 'wait_event_type', wait_event_type)), '[]'::json) FROM pg_stat_activity
 WHERE datname = 'datapilot' AND usename IN ('datapilot_pipeline', 'datapilot_dbt', 'datapilot_loader')"""
LOCKABLE = ("bronze.batches", "published.dim_date")

PROC_CODE = r'''
import json, os, sys
secrets = json.load(sys.stdin)
me = os.getpid()
def read(path, limit=None):
    with open(path, "rb") as handle:
        return handle.read(limit)
procs = []
for entry in sorted((n for n in os.listdir("/proc") if n.isdigit()), key=int):
    pid = int(entry)
    if pid == me:
        continue
    try:
        cmd = read(f"/proc/{pid}/cmdline")
        if not cmd:  # no userspace command line for a zombie
            continue
        ppid = int(next(line.split()[1] for line in read(f"/proc/{pid}/status").splitlines() if line.startswith(b"PPid:")))
        owner = os.stat(f"/proc/{pid}/environ").st_uid
        try:
            env = read(f"/proc/{pid}/environ")
        except PermissionError:
            if pid != 1:
                raise
            env = None
    except (FileNotFoundError, ProcessLookupError):
        continue  # process exited during inspection
    argv = cmd.rstrip(b"\0").split(b"\0")
    dbt = (len(argv) >= 2 and os.path.basename(argv[0]) == b"dbt" and argv[1] == b"build"
           or len(argv) >= 3 and os.path.basename(argv[0]).startswith(b"python")
           and os.path.basename(argv[1]) == b"dbt" and argv[2] == b"build")
    entries = (env or b"").split(b"\0")
    names = sorted({i.split(b"=", 1)[0].decode("utf-8", "replace") for i in entries if i})
    expected = {"PGPASSWORD": "loader", "DBT_PASSWORD": "dbt", "DBT_ENV_SECRET_PASSWORD": "dbt"}
    procs.append({"pid": pid, "ppid": ppid, "dbt_build": dbt,
                  "cmd": cmd.replace(b"\0", b" ").decode("utf-8", "replace").strip()[:160], "owner_uid": owner,
                  "environ_readable": env is not None, "names": names,
                  "verified": [key for key, secret in expected.items() if f"{key}={secrets[secret]}".encode() in entries],
                  "has": {k: env is not None and v.encode() in env for k, v in secrets.items()}})
result = {"procs": procs}
if len(sys.argv) > 1:
    limit = 64 * 1024 * 1024
    try:
        log = read("/tmp/logs/dbt.log", limit + 1)
    except FileNotFoundError:
        log = b""
    result["dbt_log"] = {"complete": 0 < len(log) <= limit, "size": len(log),
                         "hits": {k: log.count(v.encode()) for k, v in secrets.items()}}
print(json.dumps(result))
'''


# ------------------------------------------------------------------ pure helpers (unit tested)

def isolation_problems(config, run, archive_dir, owner):
    """Static checks of the rendered Compose model: nothing can leave the isolated project, and the pipeline service has the
    shape the orchestrator requires (docs/DP06D.md 12.1)."""
    out, services = [], config.get("services", {})
    project = f"dp06d-{run}"
    labels = {OWNER_LABEL: owner}
    if config.get("name") != project:
        out.append("unexpected project name")
    inactive = {"warehouse": ["tools"], "silver": ["tools"], "checks": ["tools"],
                "lab": ["tools"], "lab-publisher": ["tools"], "api": ["api"]}
    active = {name for name, service in services.items() if name not in inactive or service.get("profiles") != inactive[name]}
    if active != {"db", "pipeline"}:
        out.append("expected only db and pipeline in the active profile model")
    if {key for key in config if not key.startswith("x-")} - {"name", "services", "networks", "volumes"}:
        out.append("unexpected top-level Compose configuration")
    expected_mounts = {
        "db": {"/var/lib/postgresql/data": ("volume", "pgdata", False),
               "/docker-entrypoint-initdb.d/10-bronze.sql": ("bind", str(ROOT / "infra/bronze.sql"), True)},
        "pipeline": {"/archive": ("bind", archive_dir, True), "/tmp": ("tmpfs", None, False)},
    }
    common = {"image", "command", "entrypoint", "environment", "labels", "networks", "volumes"}
    for name in ("db", "pipeline"):
        service = services.get(name, {})
        if service.get("ports"):
            out.append(f"{name} publishes a host port")
        allowed = {"healthcheck"} if name == "db" else {
            "build", "profiles", "depends_on", "init", "user", "read_only", "cap_drop", "security_opt", "pids_limit"}
        for field in sorted(set(service) - common - allowed):
            out.append(f"{name} sets unexpected {field}")
        if name == "db" and service.get("entrypoint") is not None:
            out.append("db entrypoint must inherit the image default")
        if service.get("image") != (DB_IMAGE if name == "db" else f"{project}/warehouse:pipeline"):
            out.append(f"{name} uses an unexpected image")
        if service.get("labels") != labels:
            out.append(f"{name} lacks the exact invocation label")
        if service.get("networks") != {"warehouse": None} and service.get("networks") != {"warehouse": {}}:
            out.append(f"{name} has unexpected network attachments")
        mounts = service.get("volumes") or []
        seen = {}
        for index, mount in enumerate(mounts):
            kind, target = mount.get("type"), mount.get("target")
            source = mount.get("source") or None
            seen[target] = (kind, source, mount.get("read_only", False))
            options = mount.get(kind) or {}
            if (set(mount) - {"type", "source", "target", "read_only", kind}
                    or (kind == "bind" and options not in ({}, {"create_host_path": False}))
                    or (kind == "volume" and options)
                    or (kind == "tmpfs" and options not in ({"size": 268435456}, {"size": "268435456"}))):
                out.append(f"{name} has unexpected mount options at volumes[{index}]")
        if seen != expected_mounts[name] or len(mounts) != len(seen):
            out.append(f"{name} has unexpected mounts (database or archive/tmpfs)")
    pipeline = services.get("pipeline", {})
    env = pipeline.get("environment") or {}
    if pipeline.get("build") != {"context": str(ROOT), "dockerfile": "infra/warehouse.Dockerfile",
                                 "target": "silver", "labels": labels}:
        out.append("pipeline build differs from the isolated image build")
    if pipeline.get("profiles") != ["pipeline"] or set(pipeline.get("depends_on") or {}) != {"db"}:
        out.append("pipeline profile or dependencies differ")
    for key, want in (("entrypoint", ["python", "-m", "warehouse.pipeline"]), ("user", "65534:65534"), ("read_only", True),
                      ("cap_drop", ["ALL"])):
        if pipeline.get(key) != want:
            out.append(f"pipeline {key} is not {want!r}")
    if pipeline.get("init") not in (None, False):
        out.append("pipeline runs an init process")
    if pipeline.get("security_opt") not in (["no-new-privileges:true"], ["no-new-privileges=true"]):
        out.append("pipeline security options differ from no-new-privileges")
    if "PIPELINE_TEST_MODE" in env:
        out.append("pipeline carries the PIPELINE_TEST_MODE bypass")
    keys = ("PGPASSWORD", "DBT_PASSWORD", "PIPELINE_PASSWORD")
    if not all(env.get(k) for k in keys) or len({env.get(k) for k in keys}) != 3:
        out.append("the three credentials are not configured as three distinct values")
    volumes, networks = config.get("volumes") or {}, config.get("networks") or {}
    if volumes != {"pgdata": {"name": f"{project}_pgdata", "labels": labels}}:
        out.append("unexpected volume name or configuration (including external volumes)")
    # Compose may retain the definition of the unused API network in its rendered model.
    expected_networks = {"warehouse": {"name": f"{project}_warehouse", "internal": True, "labels": labels}}
    if "api" in networks:
        expected_networks["api"] = {"name": f"{project}_api"}
    # The typed Compose JSON renderer emits an empty IPAM object even when no IPAM was configured.
    if networks.keys() != expected_networks.keys() or any(
            networks[key] not in (spec, {**spec, "ipam": {}}) for key, spec in expected_networks.items()):
        out.append("unexpected network name or configuration (including external networks)")
    return out


def container_problems(info, project):
    """The RUNNING container, from `docker inspect` (names only, never values)."""
    out = []
    mounts = {m["destination"]: m for m in info["mounts"]}
    for ok, text in (
            (info["pid_mode"] in ("", None), "shares a PID namespace"), (not info["init"], "runs an init process"),
            (not info["privileged"], "privileged"), (info["readonly"], "writable root filesystem"),
            ("ALL" in (info["cap_drop"] or ()) and not info["cap_add"], "capabilities not dropped"),
            (info["user"] == "65534:65534", "not the unprivileged user"), (not info["ports"], "host port bound"),
            (info["network_mode"] == f"{project}_warehouse", "not on the project's internal network"),
            (info["entrypoint"] == ["python", "-m", "warehouse.pipeline"], "entrypoint is not the exec-form orchestrator"),
            ("PIPELINE_TEST_MODE" not in info["env_names"], "test bypass variable present"),
            ({"PGPASSWORD", "DBT_PASSWORD", "PIPELINE_PASSWORD"} <= set(info["env_names"]), "credential variables missing"),
            (set(mounts) - {"/tmp"} == {"/archive"} and not mounts["/archive"]["rw"], "mounts differ from the read-only archive (and /tmp)")):
        if not ok:
            out.append(text)
    return out


def pid1(procs):
    return next((p for p in procs if p["pid"] == 1), None)


def stage_children(procs, stage=None):
    return [p for p in procs if p["ppid"] == 1 and f"warehouse.pipeline_stage {stage or ''}" in p["cmd"]]


def dbt_children(procs):
    publishers = {p["pid"] for p in stage_children(procs, "publish")}
    return [p for p in procs if p["ppid"] in publishers and p["dbt_build"]]


def pid1_problems(procs):
    one = pid1(procs)
    if one is None:
        return ["no PID 1 visible in the container"]
    return [] if one["cmd"].startswith("python -m warehouse.pipeline run ") else ["PID 1 is not the orchestrator `run` command"]


def protection_problems(procs):
    """PID 1 environment unreadable to the stage user, WITH a positive control: the same user reads a stage child's."""
    one, kids = pid1(procs), stage_children(procs)
    out = []
    if one is None or one["environ_readable"] or one["owner_uid"] != 0:
        out.append("PID 1 environment is readable by the stage user, or is not root-owned (supervisor protection not observed)")
    if not kids or not all(k["environ_readable"] and k["owner_uid"] != 0 for k in kids):
        out.append("no readable stage child to prove the control")
    return out


def credential_problems(stage, procs):
    own, other = ("loader", "dbt") if stage == "ingest" else ("dbt", "loader")
    kids = stage_children(procs, stage)
    out = [] if kids else [f"no {stage} stage child observed"]
    if stage == "publish":
        dbt = dbt_children(procs)
        if not dbt:
            out.append("no dbt build child of the publisher observed")
        kids += dbt
    for p in procs:
        if p["pid"] == 1:
            continue
        label = f"pid {p['pid']} ({p['cmd'][:40]})"
        if not p["environ_readable"]:
            out.append(f"{label} environment unreadable")
        if p["has"]["ledger"] or "PIPELINE_PASSWORD" in p["names"]:
            out.append(f"{label} holds the ledger credential")
        if p["has"][other]:
            out.append(f"{label} holds the {other} credential")
    for kid in kids:
        variable = "DBT_ENV_SECRET_PASSWORD" if kid["dbt_build"] else ("DBT_PASSWORD" if stage == "publish" else "PGPASSWORD")
        if variable not in kid["verified"]:
            out.append(f"pid {kid['pid']} lacks its {own} credential in {variable}")
    return out


def survivors(sessions):
    """Database sessions of the orchestrator or its stages. The database healthcheck (a psql loader session) is not one."""
    return [s for s in sessions if s["usename"] in ("datapilot_pipeline", "datapilot_dbt")
            or (s["usename"] == "datapilot_loader" and s["application_name"] != "psql")]


def waiting(sessions, user):
    return any(s["usename"] == user and s["wait_event_type"] == "Lock" for s in sessions)


def stage_running(snap, run, stage):
    return any(a["run_id"] == run and a["stage"] == stage and a["state"] == "running" for a in snap["attempts"])


def row(snap, run):
    return next((r for r in snap["runs"] if r["run_id"] == run), None)


def attempts_of(snap, run):
    return [(a["stage"], a["attempt"], a["state"], a["result"], a["error_class"]) for a in snap["attempts"] if a["run_id"] == run]


def expect(snap, run, attempts, **fields):
    """Problems between a run's recorded state and the expectation."""
    found = row(snap, run)
    if found is None:
        return [f"run {run} is not in the ledger"]
    out = [f"run {run} {k}={found[k]!r}, expected {v!r}" for k, v in fields.items() if found[k] != v]
    if attempts_of(snap, run) != attempts:
        out.append(f"run {run} attempts {attempts_of(snap, run)}, expected {attempts}")
    return out


def publication(snap, run):
    return next((p for p in snap["publications"] if p["run_id"] == run), None)


def unchanged(a, b):
    return all(a[key] == b[key] for key in ("publications", "dataset", "evidence", "analytics"))


def analytics_observed(snap):
    observed = snap["analytics"]
    return set(observed) == set(ANALYTICAL_TABLES) and all(
        digest is not None and 0 <= digest["rows"] <= ANALYTICAL_LIMIT and re.fullmatch(r"[0-9a-f]{64}", digest["sha256"])
        for digest in observed.values())


def ledger_problems(snap):
    """Whole-ledger invariants: {terminal, running, attribution, evidence} -> problems."""
    terminal, running, attribution, evidence = [], [], [], []
    pubs = {p["run_id"]: p for p in snap["publications"]}
    for r in snap["runs"]:
        rid, state = r["run_id"], r["state"]
        if state == "running":
            running.append(f"run {rid} is running")
        elif state not in ("succeeded", "failed", "cancelled", "interrupted") or not r["finished"]:
            terminal.append(f"run {rid} has no terminal state")
        if (state == "succeeded") != (r["outcome"] in ("published", "already_current")):
            terminal.append(f"run {rid} state {state} with outcome {r['outcome']}")
        if state in ("failed", "interrupted") and not r["error_class"]:
            terminal.append(f"run {rid} {state} without an error class")
        if state == "cancelled" and not r["cancel_requested"]:
            terminal.append(f"run {rid} cancelled without a recorded request")
        if r["recovered"] and state not in ("succeeded", "interrupted"):
            terminal.append(f"run {rid} recovered but {state}")
        running += [f"run {rid} {a['stage']} attempt {a['attempt']} is running" for a in snap["attempts"]
                    if a["run_id"] == rid and a["state"] == "running" and state != "running"]
        pub = pubs.get(rid)
        if r["outcome"] == "published":
            if pub is None:
                attribution.append(f"run {rid} published without attribution")
            elif (pub["dataset_version"], pub["batch_id"]) != (r["target_dataset_version"], r["batch_id"]):
                attribution.append(f"run {rid} attribution differs from its target or batch")
        elif pub is not None:
            attribution.append(f"run {rid} ({state}/{r['outcome']}) has a publication")
    attribution += [f"publication of unknown run {rid}" for rid in pubs if row(snap, rid) is None]
    if pubs:
        last = pubs[max(pubs)]
        dataset = snap["dataset"] or {}
        if not dataset.get("published_at") or any(dataset.get(k) != last.get(k) for k in ("dataset_version", "batch_id", "published_at")):
            evidence.append("the published dataset is not the last attributed publication")
        ev = snap["evidence"]
        if not ev or (ev["dataset_version"], ev["evidence_digest"]) != (last["dataset_version"], last["evidence_digest"]):
            evidence.append("retained quality evidence does not match the last attributed publication")
    return {"terminal": terminal, "running": running, "attribution": attribution, "evidence": evidence}


def scan_logs(text, secrets_, allowed=EVENTS):
    """(malformed lines, secret hits, unexpected events) for ONE container's application output (stderr JSON lines)."""
    malformed, hits, unexpected = [], [], []
    for line in filter(None, (x.rstrip() for x in text.splitlines())):
        hits += ["secret value" for secret in secrets_ if secret in line]
        hits += [word.strip() for word in ("Traceback", "SELECT ", "password", "/archive", ".zip") if word in line]
        line = redact(line, secrets_)
        try:
            record = json.loads(line)
        except ValueError:
            malformed.append(line[:80])
            continue
        values = [v for k, v in record.items() if k != "event"] if isinstance(record, dict) else []
        if (not isinstance(record, dict) or not isinstance(record.get("event"), str)
                or any(not (v is None or type(v) is int or (isinstance(v, str) and VALUE.fullmatch(v))) for v in values)):
            malformed.append(line[:80])
        elif record["event"] not in allowed:
            unexpected.append(record["event"])
    return malformed, hits, unexpected


def parse_time(text):
    found = re.fullmatch(r"(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d+))?Z", text)
    if not found:
        return None
    *parts, fraction = found.groups()
    return datetime(*map(int, parts), int(((fraction or "") + "000000")[:6]), tzinfo=timezone.utc)


def seconds_between(started, finished):
    a, b = parse_time(started), parse_time(finished)
    return None if a is None or b is None or b < a else (b - a).total_seconds()


# ------------------------------------------------------------------ scenario

class Acceptance:
    def __init__(self, backend, registry=None):
        self.b = backend
        self.r = registry or Registry(MANDATORY, backend.secrets)
        self.logs, self.facts, self.rt = [], {}, {"pid1": [], "protection": [], "seen": 0}
        self.sha = {}

    # -- helpers
    def observe(self, container=None):
        o = {"ledger": self.b.snapshot(analytics=False), "sessions": self.b.sessions()}
        if container:
            o["top"] = self.b.top(container)
        return o

    def until(self, condition, timeout, container=None, interval=1):
        """Observable barrier: polls until `condition`, the container is gone, or the bound expires. Never a fixed sleep."""
        start = self.b.now()
        while True:
            o = self.observe(container)
            if container and o["top"] is None:
                return None
            if condition(o):
                return o
            if self.b.now() - start >= timeout:
                return None
            self.b.sleep(interval)

    def launch(self, name, env=None, allow=(), archive=None):
        base = max((r["run_id"] for r in self.b.snapshot(analytics=False)["runs"]), default=0)
        container = self.b.launch(["run", "--archive", archive or f"/archive/{name}.zip", "--source", "synthetic"], env)
        return {"container": container, "name": name, "base": base, "allow": set(allow), "code": None}

    def run_id(self, snap, h):
        runs = [r["run_id"] for r in snap["runs"] if r["run_id"] > h["base"] and r["archive_sha256"] == self.sha.get(h["name"])]
        return max(runs, default=None)

    def collect(self, h):
        self.logs.append((h["container"], EVENTS | h["allow"], self.b.logs(h["container"])))

    def finish(self, h, timeout=RUN_WITHIN):
        h["code"] = self.b.exit_code(h["container"], timeout)
        self.collect(h)
        return h["code"]

    def tail(self, h):
        return f"exit {h['code']}; " + self.r.redact(" | ".join(self.b.logs(h["container"]).splitlines()[-3:]))[-300:]

    def barrier(self, name, o):
        self.r.check(name, o is not None, "barrier not reached (container ended, or the bound expired)")
        if o is None:
            raise RuntimeError(f"barrier not reached: {name}")
        return o

    def settle(self):
        return self.until(lambda o: not survivors(o["sessions"]), SETTLE_WITHIN) is not None

    def gone(self, pids):
        end = self.b.now() + KILL_WITHIN
        while self.b.host_alive(pids):
            if self.b.now() >= end:
                return False
            self.b.sleep(1)
        return bool(pids)

    def current_archive(self, snap):
        version = (snap["dataset"] or {}).get("dataset_version", "")
        return next(name for name, sha in self.sha.items() if f"-{sha}-" in version)

    def runtime_checks(self, procs, stage):
        self.rt["seen"] += 1
        self.rt["pid1"] += pid1_problems(procs)
        self.rt["protection"] += protection_problems(procs)
        problems = credential_problems(stage, procs)
        self.r.check(f"h.{stage}_credentials", not problems, "; ".join(problems))

    def dbt_log_check(self, h):
        log = self.b.procs(h["container"], disk_log=True)["dbt_log"]
        self.facts["dbt disk log (not application output)"] = (
            f"observed {log['size']} bytes; dbt credential occurrences {log['hits']['dbt']}; "
            f"ledger {log['hits']['ledger']}, loader {log['hits']['loader']}")
        self.r.check("h.dbt_disk_log_scanned", log["complete"] and not log["hits"]["ledger"]
                     and not log["hits"]["loader"], f"observed {log}")

    def hardening(self, h):
        info = self.b.inspect(h["container"])
        problems = container_problems(info, self.b.project)
        self.r.check("h.container_hardening", not problems, "; ".join(problems))
        self.r.check("h.no_test_bypass", "PIPELINE_TEST_MODE" not in info["env_names"], "bypass variable present")

    # -- phases
    def run(self):
        r, b = self.r, self.b
        info = b.preflight()
        r.check("preflight.compose_version", info["compose_version"] >= (2, 24), str(info["compose_version"]))
        problems = isolation_problems(info["config"], info["run"], info["archive_dir"], info["owner"])
        r.check("preflight.isolation", not problems, "; ".join(problems))
        r.check("preflight.clean_start", not info["leftovers"], f"pre-existing resources, left untouched: {info['leftovers']}")
        if not all(r.results[n][0] for n in ("preflight.compose_version", "preflight.isolation", "preflight.clean_start")):
            b.record_preflight_rejection()
            raise RuntimeError("preflight failed; nothing was started and nothing will be removed")
        b.claim()  # ownership starts here: from now on, and only now, cleanup may remove what carries this run's names
        b.build()
        r.check("build.image", True)
        b.up_db()
        b.apply_sql()
        r.check("database.schema", True)
        self.sha = b.archives()
        self.success_and_repeat()
        self.second_publication()
        self.concurrency_and_cancellation()
        self.crash_before_admission()
        self.crash_during_dbt()
        self.timeout()
        self.redaction()
        self.invariants()
        self.regression()

    def success_and_repeat(self):
        r, b = self.r, self.b
        empty = b.snapshot()
        r.check("a.clean_start", not empty["runs"] and not empty["publications"] and empty["dataset"] is None
                and empty["evidence"] is None and all(table is None or table["rows"] == 0 for table in empty["analytics"].values()),
                "the isolated ledger, dataset or analytical tables are not empty")
        with b.hold("bronze.batches"):  # deterministic barrier: the ingest child is blocked at its INSERT while observed
            h = self.launch("a")
            self.barrier("a.ingest_barrier", self.until(lambda o: (rid := self.run_id(o["ledger"], h)) is not None
                                                        and stage_running(o["ledger"], rid, "ingest")
                                                        and waiting(o["sessions"], "datapilot_loader"), BARRIER_WITHIN, h["container"]))
            self.hardening(h)
            self.runtime_checks(b.procs(h["container"])["procs"], "ingest")
        code = self.finish(h)
        snap = b.snapshot()
        rid = self.run_id(snap, h)
        r.check("a.exit_ok", code == 0, self.tail(h))
        problems = expect(snap, rid, [("ingest", 1, "succeeded", "loaded", None), ("publish", 1, "succeeded", "published", None)],
                          state="succeeded", outcome="published", error_class=None, recovered=False, cancel_requested=False) if rid else ["no run"]
        r.check("a.run_and_stages", not problems, "; ".join(problems))
        run, pub, dataset, evidence = row(snap, rid) or {}, publication(snap, rid) or {}, snap["dataset"] or {}, snap["evidence"] or {}
        r.check("a.attribution", len(snap["publications"]) == 1 and pub.get("attempt") == 1
                and pub.get("dataset_version") == run.get("target_dataset_version") == dataset.get("dataset_version")
                and pub.get("batch_id") == run.get("batch_id") == dataset.get("batch_id") and dataset.get("source") == "synthetic"
                and pub.get("published_at") and pub["published_at"] == dataset.get("published_at"),
                f"publication {pub}; dataset {dataset}")
        revision = run.get("definitions_revision", "")
        r.check("a.evidence_identity", run.get("archive_sha256") == self.sha["a"] and re.fullmatch(r"[0-9a-f]{64}", revision) is not None
                and run.get("target_dataset_version") == f"synthetic-{self.sha['a']}-{revision}"
                and evidence.get("dataset_version") == run.get("target_dataset_version")
                and re.fullmatch(r"[0-9a-f]{64}", evidence.get("evidence_digest") or "") is not None
                and re.fullmatch(r"[0-9a-f]{64}", evidence.get("record_sha256") or "") is not None
                and evidence.get("recorded_at") is not None
                and evidence.get("evidence_digest") == pub.get("evidence_digest"), f"run {run}; evidence {evidence}")
        self.a = {"run": rid, "snap": snap}
        # B: the same archive again
        h = self.launch("a")
        code = self.finish(h)
        after = b.snapshot()
        rid2 = self.run_id(after, h)
        r.check("b.exit_ok", code == 0, self.tail(h))
        problems = expect(after, rid2, [("ingest", 1, "succeeded", "already_loaded", None), ("publish", 1, "succeeded", "already_current", None)],
                          state="succeeded", outcome="already_current", error_class=None, recovered=False, cancel_requested=False) if rid2 else ["no run"]
        r.check("b.already_current", not problems, "; ".join(problems))
        r.check("b.no_new_attribution", rid2 is not None and publication(after, rid2) is None and after["publications"] == snap["publications"])
        r.check("b.publication_unchanged", unchanged(after, snap))

    def second_publication(self):
        r, b = self.r, self.b
        before = b.snapshot()
        h = self.launch("b")
        code = self.finish(h)
        after = b.snapshot()
        rid = self.run_id(after, h)
        r.check("c.exit_ok", code == 0, self.tail(h))
        problems = expect(after, rid, [("ingest", 1, "succeeded", "loaded", None), ("publish", 1, "succeeded", "published", None)],
                          state="succeeded", outcome="published", error_class=None, recovered=False) if rid else ["no run"]
        r.check("c.published", not problems and publication(after, rid) is not None, "; ".join(problems))
        run, dataset, evidence = row(after, rid) or {}, after["dataset"] or {}, after["evidence"] or {}
        old, new = before["dataset"] or {}, run.get("target_dataset_version")
        r.check("c.identity_changed", new == f"synthetic-{self.sha['b']}-{run.get('definitions_revision')}"
                and dataset.get("dataset_version") == new != old.get("dataset_version") and dataset.get("batch_id") != old.get("batch_id"),
                f"before {old}; after {dataset}")
        r.check("c.evidence_changed", evidence.get("dataset_version") == new
                and evidence.get("evidence_digest") not in (None, (before["evidence"] or {}).get("evidence_digest"))
                and evidence.get("evidence_digest") == (publication(after, rid) or {}).get("evidence_digest"), f"evidence {evidence}")
        first = publication(before, self.a["run"])
        r.check("c.history_intact", first is not None and publication(after, self.a["run"]) == first
                and first["dataset_version"] == old.get("dataset_version") and len(after["publications"]) == 2
                and row(after, self.a["run"]) == row(before, self.a["run"]), f"first publication {first}")

    def concurrency_and_cancellation(self):
        r, b = self.r, self.b
        before = b.snapshot()
        with b.hold("published.dim_date"):  # the publish child blocks at its first DELETE: a barrier that cannot expire early
            x = self.launch("u")
            o = self.barrier("d.publish_barrier", self.until(lambda o: (rid := self.run_id(o["ledger"], x)) is not None
                                                             and stage_running(o["ledger"], rid, "publish")
                                                             and waiting(o["sessions"], "datapilot_dbt"), BARRIER_WITHIN, x["container"]))
            rid = self.run_id(o["ledger"], x)
            self.dbt_log_check(x)
            held = b.snapshot()
            y = self.launch("b")
            code = self.finish(y)
            after = b.snapshot()
            r.check("d.exit_busy", code == 3, self.tail(y))
            r.check("d.no_ledger_row", after["runs"] == held["runs"] and after["attempts"] == held["attempts"]
                    and after["publications"] == held["publications"], "the busy orchestrator changed the ledger")
            r.check("d.holder_unaffected", b.state(x["container"])["status"] == "running"
                    and (row(after, rid) or {}).get("state") == "running" and stage_running(after, rid, "publish"))
            code_cancel, out = b.cli(["cancel", str(rid)])
            r.check("e.cancel_recorded", code_cancel == 0 and out.strip() == json.dumps({"run_id": rid, "cancel": "recorded"}), f"exit {code_cancel}")
            code = self.finish(x)
            snap = b.snapshot()
            r.check("e.exit_cancelled", code == 4, self.tail(x))
            problems = expect(snap, rid, [("ingest", 1, "succeeded", "loaded", None), ("publish", 1, "cancelled", None, None)],
                              state="cancelled", outcome=None, error_class=None, cancel_requested=True, recovered=False)
            r.check("e.cancelled_state", not problems, "; ".join(problems))
            r.check("e.previous_publication_intact", unchanged(snap, before), "publication or evidence changed")
            late, _ = b.cli(["cancel", str(rid)])
            unknown, _ = b.cli(["cancel", "2147483647"])
            r.check("e.late_cancel_refused", (late, unknown) == (9, 8), f"finished run: {late}; unknown run: {unknown}")
        r.check("e.contained", self.settle(), "database sessions of the cancelled stage remained")

    def crash_before_admission(self):
        r, b = self.r, self.b
        before = b.snapshot()
        with b.hold("published.dim_date"):
            x = self.launch("u")
            o = self.barrier("f1.barrier", self.until(lambda o: (rid := self.run_id(o["ledger"], x)) is not None
                                                      and stage_running(o["ledger"], rid, "publish")
                                                      and waiting(o["sessions"], "datapilot_dbt"), BARRIER_WITHIN, x["container"]))
            rid = self.run_id(o["ledger"], x)
            pids = [p["pid"] for p in b.top(x["container"]) or ()]
            b.kill(x["container"])
            self.collect(x)
            state = b.state(x["container"])
            r.check("f1.container_stopped", state["status"] == "exited" and state["exit_code"] == 137, str(state))
            r.check("f1.no_survivors", self.gone(pids), f"host processes of the container's PID namespace: {pids}")
        settled = self.settle()
        mid = b.snapshot()
        problems = expect(mid, rid, [("ingest", 1, "succeeded", "already_loaded", None), ("publish", 1, "running", None, None)],
                          state="running", outcome=None, error_class=None, recovered=False)
        r.check("f1.pre_admission_state", settled and not problems and unchanged(mid, before),
                f"sessions settled: {settled}; " + "; ".join(problems))
        rec = self.launch(self.current_archive(mid))
        code = self.finish(rec)
        after = b.snapshot()
        rec_id = self.run_id(after, rec)
        problems = expect(after, rec_id, [("ingest", 1, "succeeded", "already_loaded", None), ("publish", 1, "succeeded", "already_current", None)],
                          state="succeeded", outcome="already_current") if rec_id else ["no recovery run"]
        r.check("f1.recovery_exit_ok", code == 0 and not problems, self.tail(rec) + "; " + "; ".join(problems))
        problems = expect(after, rid, [("ingest", 1, "succeeded", "already_loaded", None), ("publish", 1, "interrupted", None, "orchestrator_lost")],
                          state="interrupted", outcome=None, error_class="orchestrator_lost", recovered=True)
        r.check("f1.recovered_interrupted", not problems and publication(after, rid) is None and not ledger_problems(after)["running"],
                "; ".join(problems))
        r.check("f1.publication_unchanged", unchanged(after, before), "publication or evidence changed")

    def crash_during_dbt(self):
        r, b = self.r, self.b
        before = b.snapshot()
        x = self.launch("v")

        def dbt_barrier(o):
            rid = self.run_id(o["ledger"], x)
            if rid is None or not stage_running(o["ledger"], rid, "publish"):
                return False
            if not any(re.search(r"(?:^|[/ ])dbt build(?: |$)", t["args"]) for t in o["top"]):
                return False
            o["procs"] = b.procs(x["container"])["procs"]
            return bool(dbt_children(o["procs"]))

        observed = self.until(dbt_barrier, BARRIER_WITHIN, x["container"])
        r.check("h.dbt_process_observed", observed is not None, "publisher and its dbt build child were not observed together")
        o = self.barrier("f2.barrier", observed)
        self.runtime_checks(o["procs"], "publish")
        rid = self.run_id(o["ledger"], x)
        pids = [t["pid"] for t in o["top"]]
        b.kill(x["container"])
        self.collect(x)
        state = b.state(x["container"])
        r.check("f2.container_stopped", state["status"] == "exited" and state["exit_code"] == 137, str(state))
        r.check("f2.no_survivors", self.gone(pids), f"host processes of the container's PID namespace: {pids}")
        settled = self.settle()
        mid = b.snapshot()
        rec = self.launch(self.current_archive(mid))
        code = self.finish(rec)
        after = b.snapshot()
        rec_id = self.run_id(after, rec)
        r.check("f2.recovery_exit_ok", settled and code == 0 and (row(after, rec_id) or {}).get("state") == "succeeded", self.tail(rec))
        attributed = publication(after, rid) is not None
        run = row(after, rid) or {}
        if attributed:  # the commit won the race: attribution is atomic with it, so recovery must report success
            problems = expect(after, rid, [("ingest", 1, "succeeded", "loaded", None), ("publish", 1, "succeeded", "published", None)],
                              state="succeeded", outcome="published", error_class=None, recovered=True)
            problems += [] if (after["dataset"] or {}).get("dataset_version") == run.get("target_dataset_version") else ["dataset is not the run's target"]
        else:
            problems = expect(after, rid, [("ingest", 1, "succeeded", "loaded", None), ("publish", 1, "interrupted", None, "orchestrator_lost")],
                              state="interrupted", outcome=None, error_class="orchestrator_lost", recovered=True)
            problems += [] if unchanged(after, before) else ["publication or evidence changed without an attribution"]
        problems += ledger_problems(after)["running"]
        self.facts["f2 outcome"] = "commit won the race (attributed)" if attributed else "interrupted before commit"
        r.check("f2.reconciled_consistently", not problems, "; ".join(problems))

    def timeout(self):
        r, b = self.r, self.b
        before = b.snapshot()
        with b.hold("published.dim_date"):
            h = self.launch("u", env={"PIPELINE_PUBLISH_TIMEOUT_S": "10"})
            code = self.finish(h, TIMEOUT_RUN_BOUND * 2)
        settled = self.settle()
        snap = b.snapshot()
        rid = self.run_id(snap, h)
        r.check("g.exit_timeout", code == 5, self.tail(h))
        problems = expect(snap, rid, [("ingest", 1, "succeeded", "already_loaded", None), ("publish", 1, "timed_out", None, "timeout")],
                          state="failed", outcome=None, error_class="timeout", recovered=False) if rid else ["no run"]
        r.check("g.timed_out_state", not problems, "; ".join(problems))
        r.check("g.no_attribution", rid is not None and publication(snap, rid) is None and unchanged(snap, before))
        state = b.state(h["container"])
        r.check("g.bounded", state["duration"] is not None and state["duration"] <= TIMEOUT_RUN_BOUND, f"duration {state['duration']}")
        r.check("g.no_survivors", settled and state["status"] == "exited", "database sessions of the timed-out stage remained")

    def redaction(self):
        r, b = self.r, self.b
        token = b.sentinel()
        self.r.secrets += (token,)
        h = self.launch("a", env={"PIPELINE_DEADLINE_S": token}, allow={"config_error"})
        code = self.finish(h)
        text = b.logs(h["container"])
        r.check("h.config_error_redacted", code == 2 and token not in text and '"variable":"PIPELINE_DEADLINE_S"' in text, self.tail(h))
        h = self.launch("a", allow={"input_error"}, archive=f"/archive/missing-{token}.zip")
        code = self.finish(h)
        text = b.logs(h["container"])
        r.check("h.input_error_redacted", code == 2 and token not in text and "missing" not in text and '"event":"input_error"' in text, self.tail(h))
        r.check("h.pid1_orchestrator", self.rt["seen"] >= 2 and not self.rt["pid1"], "; ".join(self.rt["pid1"][:3]) or "never observed")
        r.check("h.supervisor_protected", self.rt["seen"] >= 2 and not self.rt["protection"], "; ".join(self.rt["protection"][:3]) or "never observed")

    def invariants(self):
        r = self.r
        snap = self.b.snapshot()
        problems = ledger_problems(snap)
        for name, key in (("terminal_states", "terminal"), ("no_running", "running"), ("attribution_exact", "attribution"),
                          ("evidence_coherent", "evidence")):
            r.check(f"inv.{name}", not problems[key], "; ".join(problems[key]))
        r.check("inv.analytics_observed", analytics_observed(snap), "missing or unbounded analytical table observation")
        malformed, hits, unexpected = [], [], []
        for _, allowed, text in self.logs:
            m, h, u = scan_logs(text, self.r.secrets, allowed)
            malformed, hits, unexpected = malformed + m, hits + h, unexpected + u
        r.check("logs.well_formed", not malformed and any(text for _, _, text in self.logs), str(malformed[:3]))
        r.check("logs.no_secrets", not hits, str(sorted(set(hits))))
        r.check("logs.no_unexpected_events", not unexpected, str(sorted(set(unexpected))))

    def regression(self):
        r = self.r
        for name, files in (("regression.copilot_boundary", ("infra/copilot_role.sql", "tests/copilot_quality_boundary.sql")),
                            ("regression.pipeline_boundary", ("tests/pipeline_boundary.sql",))):
            results = [self.b.sql_file(f) for f in files]
            r.check(name, all(code == 0 for code, _ in results), "; ".join(tail for code, tail in results if code))


def execute(backend, registry=None):
    """Runs the scenario, ALWAYS runs cleanup (which removes only what this run owns), then verifies the registry.
    Returns (problems, acceptance); problems empty = pass. Everything it returns or prints is redacted."""
    acceptance = Acceptance(backend, registry)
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
    """Concise Markdown evidence: one line per mandatory assertion, plus observations. Redacted; safe for a job summary."""
    r = acceptance.r
    ok = sum(1 for n in r.mandatory if r.results.get(n, (False,))[0])
    lines = [f"## DP-06D isolated acceptance: {'FAILED' if problems else 'PASSED'}", "",
             f"{ok} of {len(r.mandatory)} mandatory assertions passed.", "", "| assertion | result |", "|---|---|"]
    for name in r.mandatory:
        done = r.results.get(name)
        lines.append(f"| {name} | {'not evaluated' if done is None else 'PASS' if done[0] else 'FAIL'} |")
    if problems:
        lines += ["", "Problems:"] + [f"- {p}" for p in problems]
    if acceptance.facts:
        lines += ["", "Observations (reported, not claimed as guarantees):"] + [f"- {k}: {v}" for k, v in acceptance.facts.items()]
    return r.redact("\n".join(lines)) + "\n"


# ------------------------------------------------------------------ real Docker backend

class Hold:
    """A superuser psql session that keeps SHARE ROW EXCLUSIVE on one table (blocking writers, not readers or the database
    healthcheck) until released. Entering returns only after pg_locks shows the lock granted."""

    def __init__(self, backend, table):
        if table not in LOCKABLE:
            raise ValueError("table is not lockable")
        self.b, self.table, self.proc = backend, table, None

    def __enter__(self):
        b = self.b
        self.proc = b.popen(["docker", "exec", "-i", b.db, "psql", "-U", "postgres", "-d", "datapilot", "-qAt", "-v", "ON_ERROR_STOP=1"])
        b.holders.append(self)
        self.proc.stdin.write(f"BEGIN;\nLOCK TABLE {self.table} IN SHARE ROW EXCLUSIVE MODE;\n")
        self.proc.stdin.flush()
        end = b.now() + 60
        query = (f"SELECT count(*) FROM pg_locks WHERE locktype = 'relation' AND relation = '{self.table}'::regclass "
                 "AND mode = 'ShareRowExclusiveLock' AND granted")
        while b.psql(query).strip() != "1":
            if b.now() > end or self.proc.poll() is not None:
                self.release()
                raise RuntimeError("the table lock was not granted")
            b.sleep(0.5)
        return self

    def release(self):
        if self.proc is not None:
            try:
                self.proc.communicate(timeout=30)  # EOF ends the session without COMMIT: the lock goes, nothing is written
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.communicate()
            self.proc = None

    def __exit__(self, *exc):
        self.release()


class DockerBackend:
    def __init__(self, claim_path=None):
        self.run_id = secrets.token_hex(4)
        self.project = f"dp06d-{self.run_id}"
        self.owner = secrets.token_hex(16)
        self.claim_path, self.daemon = claim_path, None
        # An explicitly EMPTY environment file replaces Compose's implicit `.env` lookup in the project directory, and
        # clean_environment() removes every inherited COMPOSE_* variable: the model is configured by this script alone.
        self.work = tempfile.mkdtemp(prefix="dp06d-work-")
        self.archive_dir = tempfile.mkdtemp(prefix="dp06d-archive-")
        os.chmod(self.archive_dir, 0o755)  # readable by the image's unprivileged user
        self.env_file = str(Path(self.work) / "empty.env")
        Path(self.env_file).touch()
        self.passwords = {k: secrets.token_hex(24) for k in PASSWORDS}  # five distinct generated credentials
        self.secrets = list(self.passwords.values())
        self.env = clean_environment(os.environ, {**self.passwords, "DP06D_RUN": self.run_id, "DP06D_OWNER": self.owner,
                                                  "PIPELINE_ARCHIVE_DIR": self.archive_dir})
        self.fingerprint_before, self.owned, self.db = None, False, None
        self.holders, self.containers, self.counter = [], [], 0

    # -- process plumbing
    def sh(self, *cmd, stdin=None, input_text=None, timeout=300, check=True):
        done = subprocess.run(cmd, cwd=ROOT, env=self.env, stdin=stdin, input=input_text, capture_output=True, text=True, timeout=timeout)
        if check and done.returncode:
            raise RuntimeError(f"{' '.join(cmd[:4])} failed ({done.returncode}): {redact(done.stderr, self.secrets)[-400:]}")
        return done

    def popen(self, cmd):
        return subprocess.Popen(cmd, cwd=ROOT, env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def dc(self, *args, **kw):
        return self.sh("docker", "compose", "--env-file", self.env_file, "-p", self.project, "-f", str(ROOT / "compose.yaml"),
                       "-f", str(BASE_OVERRIDE), "-f", str(OVERRIDE), "--profile", "pipeline", *args, **kw)

    def psql(self, sql):
        return self.sh("docker", "exec", "-i", self.db, "psql", "-U", "postgres", "-d", "datapilot", "-qAt", "-v", "ON_ERROR_STOP=1",
                       "-c", sql, timeout=60).stdout

    def now(self):
        return time.monotonic()

    def sleep(self, seconds):
        time.sleep(seconds)

    def sentinel(self):
        return "SENTINEL-" + secrets.token_hex(8)

    # -- ownership and fingerprint
    def listing(self, *cmd):
        return sorted(line for line in self.sh(*cmd).stdout.splitlines() if line)

    def image_tags(self):
        rows = self.listing("docker", "image", "ls", "--no-trunc", "--format", "{{.Repository}}:{{.Tag}} {{.ID}}")
        return dict(row.split() for row in rows)

    def fingerprint(self):
        tags = self.image_tags()
        return {"containers": self.listing("docker", "ps", "-a", "--format", "{{.ID}} {{.Image}}"),
                "volumes": self.listing("docker", "volume", "ls", "-q"), "networks": self.listing("docker", "network", "ls", "-q"),
                "images": {tag: tags.get(tag) for tag in FIXED_TAGS}}

    def project_resources(self):
        resources = []
        project = self.project
        for kind, args, fmt, expected in (
                ("container", ("ps", "-a", "--no-trunc"), "{{.ID}} {{.Names}}",
                 rf"{project}-(db-1|p[1-9][0-9]*|pipeline-run-[0-9a-f]+)"),
                ("volume", ("volume", "ls"), "{{.Name}} {{.Name}}", rf"{project}_pgdata"),
                ("network", ("network", "ls", "--no-trunc"), "{{.ID}} {{.Name}}", rf"{project}_(warehouse|api)")):
            cmd = ("docker", *args, "--format", fmt)
            rows = set(self.listing(*cmd))
            labelled = set(self.listing(*cmd, "--filter", f"label={PROJECT_LABEL}={project}"))
            owned = set(self.listing(*cmd, "--filter", f"label={OWNER_LABEL}={self.owner}"))
            for entry in sorted(rows | labelled | owned):
                ident, name = entry.split()
                match = bool(re.fullmatch(expected, name))
                collision = match or (kind == "container" and name.startswith((f"{project}-", f"{project}_")))
                if collision or entry in labelled or entry in owned:
                    resources.append((kind, ident, name, match and entry in rows & labelled & owned))
        for tag in self.image_tags():
            if tag.startswith(f"{project}/"):
                labels = json.loads(self.sh("docker", "image", "inspect", "-f", "{{json .Config.Labels}}", tag).stdout) or {}
                resources.append(("image", tag, tag, tag == f"{project}/warehouse:pipeline" and labels.get(OWNER_LABEL) == self.owner))
        return resources

    def daemon_id(self):
        ident = self.sh("docker", "info", "--format", "{{.ID}}").stdout.strip()
        if not ident:
            raise RuntimeError("Docker daemon identity unavailable")
        return ident

    def claim(self):
        self.daemon = self.daemon_id()
        found = [name for _, _, name, _ in self.project_resources()]
        if found:
            raise RuntimeError(f"resources with this run's names already exist; not claimed, not touched: {found}")
        self.write_invocation_record({"run": self.run_id, "owner": self.owner, "daemon": self.daemon})
        self.owned = True

    def write_invocation_record(self, record):
        if self.claim_path:
            with self.claim_path.open("x", encoding="utf-8") as handle:
                json.dump(record, handle)

    def record_preflight_rejection(self):
        # This shares the exclusive path with the ownership record and is written only before claim/build.
        self.write_invocation_record({"outcome": "preflight_rejected"})

    def restore_claim(self, path):
        try:
            claim = json.loads(path.read_text(encoding="utf-8"))
            if claim == {"outcome": "preflight_rejected"}:
                return False
            if not isinstance(claim, dict) or set(claim) != {"run", "owner", "daemon"}:
                raise ValueError("invalid invocation record")
            run, owner, daemon = (claim[key] for key in ("run", "owner", "daemon"))
            if not (re.fullmatch(r"[0-9a-f]{8}", run) and re.fullmatch(r"[0-9a-f]{32}", owner)
                    and isinstance(daemon, str) and daemon):
                raise ValueError("invalid claim")
        except (OSError, ValueError, KeyError, TypeError):
            raise RuntimeError("invocation ownership claim missing or invalid; cleanup skipped") from None
        self.run_id, self.project, self.owner, self.daemon = run, f"dp06d-{run}", owner, daemon
        self.owned = True
        return True

    def preflight(self):
        version = self.sh("docker", "compose", "version", "--short").stdout.strip().lstrip("v")
        numbers = tuple(int(x) for x in re.findall(r"\d+", version)[:2])
        self.fingerprint_before = self.fingerprint()
        config = json.loads(self.dc("config", "--format", "json").stdout)
        return {"compose_version": numbers, "config": config, "run": self.run_id, "archive_dir": self.archive_dir,
                "owner": self.owner, "leftovers": [name for _, _, name, _ in self.project_resources()]}

    # -- lifecycle
    def build(self):
        self.dc("build", "pipeline", timeout=2400)

    def up_db(self):
        self.dc("up", "-d", "--wait", "db", timeout=300)
        self.db = self.dc("ps", "-q", "db").stdout.strip()
        if not self.db:
            raise RuntimeError("the database container was not found")

    def apply_sql(self):
        for name in SQL:
            with open(ROOT / name, "rb") as handle:  # PIPELINE_PASSWORD is taken from this process's environment, not argv
                self.sh("docker", "exec", "-i", "-e", "PIPELINE_PASSWORD", self.db, "psql", "-U", "postgres", "-d", "datapilot",
                        "-v", "ON_ERROR_STOP=1", "-q", stdin=handle)

    def sql_file(self, name):
        with open(ROOT / name, "rb") as handle:
            done = self.sh("docker", "exec", "-i", self.db, "psql", "-U", "postgres", "-d", "datapilot", "-v", "ON_ERROR_STOP=1", "-q",
                           stdin=handle, check=False)
        return done.returncode, redact(done.stderr, self.secrets).strip()[-200:]

    def archives(self):
        driver = importlib.util.spec_from_file_location("dp06d_driver", ROOT / "tests/dp06d_driver.py")
        module = importlib.util.module_from_spec(driver)
        driver.loader.exec_module(module)
        return module.build_archives(self.archive_dir)

    # -- observation
    def snapshot(self, analytics=True):
        if not analytics:
            return json.loads(self.psql(SNAPSHOT_SQL))
        script = ("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSET LOCAL statement_timeout = '15s';\n"
                  "SET LOCAL search_path = pg_catalog;\n"
                  f"SET LOCAL TIME ZONE 'UTC';\n{SNAPSHOT_SQL};\n{ANALYTICAL_SQL}\nROLLBACK;\n")
        # PostgreSQL json_agg can put newlines inside a single result.
        out = self.sh("docker", "exec", "-i", self.db, "psql", "-X", "-U", "postgres", "-d", "datapilot",
                      "-qAt", "--record-separator-zero", "-v", "ON_ERROR_STOP=1",
                      input_text=script, timeout=60).stdout.split("\0")
        if len(out) != len(ANALYTICAL_TABLES) + 2 or out[-1]:
            raise RuntimeError("snapshot output must contain one ledger result and one result per analytical table, each NUL-terminated")
        snap = json.loads(out[0])
        snap["analytics"] = dict(json.loads(record) for record in out[1:-1])
        if (set(snap["analytics"]) != set(ANALYTICAL_TABLES)
                or (snap["dataset"] is not None and (snap["dataset"]["source"] != "synthetic" or not analytics_observed(snap)))
                or any(table and table["rows"] > ANALYTICAL_LIMIT for table in snap["analytics"].values())):
            raise RuntimeError("analytical snapshot missing, non-synthetic or over the row limit")
        return snap

    def sessions(self):
        return json.loads(self.psql(SESSIONS_SQL))

    def hold(self, table):
        return Hold(self, table)

    # -- containers (all named after the project; nothing else is ever addressed)
    def launch(self, args, env=None):
        self.counter += 1
        name = f"{self.project}-p{self.counter}"
        flags = [x for k, v in (env or {}).items() for x in ("-e", f"{k}={v}")]
        self.dc("run", "-d", "--no-deps", "--name", name, *flags, "pipeline", *args, timeout=120)
        self.containers.append(name)
        return name

    def own(self, name):
        if name not in self.containers:
            raise ValueError("not a container of this run")
        return name

    def exit_code(self, name, timeout):
        try:
            return int(self.sh("docker", "wait", self.own(name), timeout=timeout).stdout.strip())
        except subprocess.TimeoutExpired:
            raise TimeoutError(f"a container did not exit within {timeout}s") from None

    def state(self, name):
        fmt = "{{.State.Status}}|{{.State.ExitCode}}|{{.State.StartedAt}}|{{.State.FinishedAt}}"
        status, code, started, finished = self.sh("docker", "inspect", "-f", fmt, self.own(name)).stdout.strip().split("|")
        return {"status": status, "exit_code": int(code), "duration": seconds_between(started, finished)}

    def logs(self, name):
        done = self.sh("docker", "logs", self.own(name), check=False)
        if done.returncode:
            raise RuntimeError(f"Docker log retrieval failed ({done.returncode})")
        return done.stdout + done.stderr

    def top(self, name):
        if self.state(name)["status"] == "exited":
            return None
        lines = self.sh("docker", "top", self.own(name), "-eo", "pid,ppid,args").stdout.splitlines()
        if len(lines) < 2 or lines[0].split()[:2] != ["PID", "PPID"]:
            raise RuntimeError("Docker top did not return a process table")
        return [{"pid": int(pid), "ppid": int(ppid), "args": args}
                for pid, ppid, args in (line.split(None, 2) for line in lines[1:])]

    def kill(self, name):
        self.sh("docker", "kill", self.own(name))
        self.sh("docker", "wait", name, timeout=60)  # the state change is asynchronous: wait for it before anything is observed

    def host_alive(self, pids):
        if not pids:
            return []
        done = self.sh("ps", "-o", "pid=,stat=", "-p", ",".join(map(str, pids)), check=False)
        if done.returncode == 1 and not (done.stdout.strip() or done.stderr.strip()):
            return []  # procps exits 1 with no output when no requested PID exists
        if done.returncode or done.stderr.strip() or not done.stdout.strip():
            raise RuntimeError(f"host process inspection failed ({done.returncode})")
        return [int(pid) for pid, status in (line.split() for line in done.stdout.splitlines()) if not status.startswith("Z")]

    def inspect(self, name):
        data = json.loads(self.sh("docker", "inspect", self.own(name)).stdout)[0]
        host, conf = data["HostConfig"], data["Config"]
        return {"pid_mode": host.get("PidMode"), "init": host.get("Init"), "privileged": host.get("Privileged"),
                "readonly": host.get("ReadonlyRootfs"), "cap_drop": host.get("CapDrop"), "cap_add": host.get("CapAdd"),
                "user": conf.get("User"), "ports": host.get("PortBindings"), "network_mode": host.get("NetworkMode"),
                "entrypoint": conf.get("Entrypoint"), "env_names": [e.split("=", 1)[0] for e in conf.get("Env") or ()],
                "mounts": [{"destination": m["Destination"], "rw": m["RW"]} for m in data.get("Mounts") or ()]}

    def procs(self, name, disk_log=False):
        keys = {"ledger": self.passwords["PIPELINE_PASSWORD"], "loader": self.passwords["LOADER_PASSWORD"], "dbt": self.passwords["DBT_PASSWORD"]}
        cmd = ["docker", "exec", "-i", self.own(name), "python", "-c", PROC_CODE]
        if disk_log:
            cmd.append("disk-log")
        done = subprocess.run(cmd, cwd=ROOT, env=self.env,
                              input=json.dumps(keys), capture_output=True, text=True, timeout=60)  # secrets on stdin, never argv
        if done.returncode:
            raise RuntimeError(f"process inspection failed ({done.returncode}): {redact(done.stderr, self.secrets)[-300:]}")
        return json.loads(done.stdout)

    def cli(self, args):
        done = self.dc("run", "--rm", "-T", "--no-deps", "pipeline", *args, check=False, timeout=120)
        return done.returncode, done.stdout

    def cleanup(self):
        left = []
        try:
            for holder in self.holders:
                holder.release()
            if self.owned:
                if self.daemon_id() != self.daemon:
                    raise RuntimeError("Docker daemon differs from invocation claim; cleanup skipped")
                found = self.project_resources()
                unproven = [name for _, _, name, owned in found if not owned]
                if unproven:
                    raise RuntimeError(f"ownership unproven; cleanup skipped: {unproven}")
                commands = {"container": ("rm", "-f"), "volume": ("volume", "rm"),
                            "network": ("network", "rm"), "image": ("image", "rm")}
                for kind, ident, _, _ in found:
                    self.sh("docker", *commands[kind], ident)
                left = [name for _, _, name, _ in self.project_resources()]
        finally:
            for path in (self.archive_dir, self.work):
                shutil.rmtree(path, ignore_errors=True)
        return left + [path for path in (self.archive_dir, self.work) if os.path.exists(path)]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--report", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--claim", type=Path)
    mode.add_argument("--cleanup-claim", type=Path)
    args = parser.parse_args(argv)
    backend = DockerBackend(args.claim)
    if args.cleanup_claim:
        try:
            if not backend.restore_claim(args.cleanup_claim):
                print("DP-06D preflight rejected the invocation before resource creation; cleanup skipped")
                return 0
            left = backend.cleanup()
            if left:
                raise RuntimeError(f"resources remain: {left}")
        except Exception as error:
            print(redact(f"DP-06D cleanup failed: {error}", backend.secrets))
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
