#!/usr/bin/env python3
"""DP-06C isolated, synthetic acceptance (Linux CI; Docker CLI + Compose >= 2.24; stdlib only).

    python3 infra/dp06c_acceptance.py

Builds the REAL API image and runs it against its own throwaway PostgreSQL under a unique Compose project, unique image
tags and unique volumes. No host port is published, Compose is pinned to an empty environment file (the repository `.env` is never loaded), no Olist data is used, and the active environment
is never referenced; its container/image/volume fingerprint must be identical before and after.

The run FAILS on: any failed assertion, any exception, any mandatory assertion that was not evaluated (so a skipped
step cannot pass silently), any unexpected application error line, and any leftover resource after cleanup.
See docs/DP06C_ACCEPTANCE.md. Scenario logic lives in `Acceptance` and talks to Docker only through a backend, so it is
verified locally against a simulated backend (tests/test_dp06c_acceptance_tooling.py) without Docker.
"""

import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OVERRIDE = ROOT / "infra/compose.dp06c-acceptance.yaml"
PROBE = ROOT / "infra/dp06c_contract_probe.py"
SQL = ("infra/silver.sql", "infra/gold.sql", "infra/quality.sql")
PASSWORDS = ("POSTGRES_PASSWORD", "LOADER_PASSWORD", "DBT_PASSWORD", "API_PASSWORD")
FIXED_TAGS = ("datapilot-warehouse:bronze", "datapilot-warehouse:silver", "datapilot-warehouse:checks")

READY_WITHIN, EVIDENCE_WITHIN, TRANSITION_WITHIN = 30, 45, 90
LOSS_WINDOW, LOSS_READYZ_WITHIN, RECOVER_READYZ_WITHIN = 45, 15, 15

MANDATORY = (
    "preflight.compose_version", "preflight.isolation", "preflight.clean_start", "build.images", "database.schema",
    "empty.livez", "empty.readyz", "empty.metrics", "empty.status",
    "driver.a", "a.ready", "a.status", "a.evidence", "a.metrics", "a.contract",
    "access.positive_control", "access.foreign_host", "access.origin", "access.forwarded", "access.query",
    "access.no_host_port",
    "driver.b", "b.versions_differ", "b.samples_cover_both", "b.no_leakage", "b.converged",
    "loss.livez_always", "loss.readyz_503", "loss.analytics_503", "loss.metrics", "loss.evidence_withheld",
    "loss.no_leakage", "recover.readyz", "recover.evidence", "recover.no_restart", "recover.contract",
    "logs.well_formed", "logs.no_secrets", "logs.no_unexpected_errors", "observability.no_internal_errors",
    "cleanup.complete", "cleanup.fingerprint_unchanged",
)
MASK = "[REDACTED]"
# Application ERROR lines that a database outage or an empty warehouse legitimately produces (class names only).
EXPECTED_ERRORS = re.compile(r"failure=\w*(OperationalError|AdminShutdown|InterfaceError|IncompleteSnapshot)\b")
LAB_ARTIFACT_ERROR = re.compile(r"request_id=([0-9a-f]{32}) failure=InvalidArtifact")
LAB_ROUTES = ("/api/v1/forecasting-lab/comparison", "/api/v1/forecasting-lab/backtest")


# ------------------------------------------------------------------ pure helpers (unit tested)

def redact(text, secrets_):
    """Mask every generated credential in `text`, including a 12+ character fragment cut off at either end of it
    (callers slice diagnostics to a bounded length)."""
    text = str(text)
    for secret in filter(None, secrets_):
        text = text.replace(secret, MASK)
        for n in range(len(secret) - 1, 11, -1):
            if text.endswith(secret[:n]):
                text = text[:-n] + MASK
                break
            if text.startswith(secret[-n:]):
                text = MASK + text[n:]
                break
    return text


def clean_environment(environ, extra):
    """The environment every Docker/Compose child sees: nothing inherited that configures Compose itself
    (COMPOSE_FILE, COMPOSE_PROJECT_NAME, COMPOSE_PROFILES, COMPOSE_ENV_FILES, ...); DOCKER_* connection settings and PATH
    are kept; the generated values always win."""
    return {**{k: v for k, v in environ.items() if not k.upper().startswith("COMPOSE_")}, **extra}


SUMMARY = re.compile(r"1 passed(, \d+ warnings?)? in [\d.]+s( \(\d+:\d+:\d+\))?")


def driver_passed(code, stdout):
    """Exit code 0, a pytest summary line on STDOUT reporting exactly one passed test, and no skipped/failed/error lines.
    Docker Compose progress and warnings go to stderr and are never parsed."""
    lines = [x.strip() for x in stdout.splitlines() if x.strip()]
    return (code == 0 and bool(lines) and SUMMARY.fullmatch(lines[-1].strip("= ")) is not None
            and not any(re.match(r"(SKIPPED|FAILED|ERROR|XFAIL|XPASS)\b", x) for x in lines))


class Registry:
    """Every mandatory assertion must be evaluated, and pass. Missing means skipped, and skipped means failed.
    Details are redacted when recorded: nothing printed or returned can contain a generated credential."""

    def __init__(self, mandatory=MANDATORY, secrets_=()):
        self.mandatory, self.results, self.secrets = tuple(mandatory), {}, tuple(secrets_)

    def redact(self, text):
        return redact(text, self.secrets)

    def check(self, name, condition, detail=""):
        detail = self.redact(detail)
        self.results[name] = (bool(condition), detail)
        print(f"[{'PASS' if condition else 'FAIL'}] {name}" + (f": {detail}" if detail and not condition else ""), flush=True)
        return bool(condition)

    def problems(self):
        failed = [f"{n}: {d}" for n, (ok, d) in self.results.items() if not ok]
        skipped = [n for n in self.mandatory if n not in self.results]
        unknown = [n for n in self.results if n not in self.mandatory]
        return [self.redact(p) for p in failed + [f"mandatory assertion not evaluated: {n}" for n in skipped]
                + [f"unregistered assertion: {n}" for n in unknown]]


def parse_metrics(text):
    """Prometheus text -> {name: [(labels, value)]}."""
    out = {}
    for line in text.splitlines():
        match = re.fullmatch(r'([A-Za-z_:][A-Za-z0-9_:]*)(?:\{([^}]*)\})? (\S+)', line)
        if line and not line.startswith("#") and match:
            labels = dict(re.findall(r'(\w+)="((?:[^"\\]|\\.)*)"', match.group(2) or ""))
            out.setdefault(match.group(1), []).append((labels, float(match.group(3))))
    return out


def metric(metrics, name, **labels):
    for found, value in metrics.get(name, ()):
        if found == labels:
            return value
    return None


def violations(sample):
    """Cross-publication leakage rules, checked on ONE response (one identity observation) plus its scrape."""
    status, metrics = sample["status"], sample["metrics"]
    version = status["publication"].get("dataset_version")
    out = []
    for section in ("quality", "pipeline"):
        shown = status[section].get("dataset_version")
        if shown is not None and shown != version:
            out.append(f"{section}.dataset_version {shown!r} is not the observed publication {version!r}")
    if status["quality"]["availability"] == "retained" and (version is None or status["quality"].get("dataset_version") != version):
        out.append("retained quality evidence without a matching publication")
    if status["pipeline"].get("last_run") and status["pipeline"].get("dataset_version") != version:
        out.append("pipeline run reported for another publication")
    if metrics.get("datapilot_pipeline_last_run_duration_seconds") and metric(metrics, "datapilot_quality_evidence_state", state="retained") != 1.0:
        out.append("pipeline duration exported while evidence is not retained for the observed publication")
    if metrics.get("datapilot_quality_checks") and metric(metrics, "datapilot_publication_observed") != 1.0:
        out.append("quality counts exported without an observed publication")
    return out


def scan_logs(text, secrets_, allowed=EXPECTED_ERRORS):
    """(malformed lines, secret hits, unexpected error lines). Uvicorn's own startup lines are tolerated."""
    malformed, hits, errors = [], [], []
    lab_unavailable = set()
    for line in filter(None, (x.rstrip() for x in text.splitlines())):
        for secret in secrets_:
            if secret in line:
                hits.append("secret value")
        for word in ("Traceback", "SELECT ", "password"):
            if word in line:
                hits.append(word.strip())
        line = redact(line, secrets_)  # before any truncation below, so a cut credential cannot survive in a diagnostic
        if line.startswith("{"):
            try:
                record = json.loads(line)
            except ValueError:
                malformed.append(line[:80])
                continue
            if "?" in str(record.get("route", "")) or record.get("message") in ("log emission failed",) \
                    or "telemetry recording failure" in record.get("message", ""):
                malformed.append(line[:80])
            message = record.get("message", "")
            request_id = record.get("request_id")
            if (record.get("logger") == "datapilot.access" and record.get("level") == "INFO"
                    and message == "request" and record.get("outcome") == "response"
                    and record.get("method") == "GET" and record.get("route") in LAB_ROUTES
                    and record.get("status") == 503 and isinstance(request_id, str)):
                lab_unavailable.add(request_id)
            if record.get("level") in ("ERROR", "CRITICAL") and not allowed.search(message):
                artifact = (LAB_ARTIFACT_ERROR.fullmatch(message)
                            if record.get("logger") == "backend.main" and record["level"] == "ERROR" else None)
                errors.append((message[:120], artifact[1] if artifact else None))
        elif not re.match(r"(INFO|WARNING|ERROR):\s", line):
            malformed.append(line[:80])
        elif line.startswith("ERROR:"):
            errors.append((line[:120], None))
    # Access logs can follow the application error in Docker's output.
    return malformed, hits, [message for message, request_id in errors if request_id not in lab_unavailable]


def isolation_problems(config, run, lab_dir):
    """Static checks of the rendered Compose model: nothing can leave the isolated project."""
    out = []
    for name, service in config["services"].items():
        if service.get("ports"):
            out.append(f"{name} publishes a host port")
        image = service.get("image")
        if image and not (image.startswith((f"dp06c-{run}/", f"dp06c-{run}-")) or image.startswith("postgres:16-alpine@sha256:")):
            out.append(f"{name} uses image {image}")
        for volume in service.get("volumes", ()):
            if volume.get("type") == "bind" and name == "api" and volume.get("source") != lab_dir:
                out.append(f"api mounts {volume.get('source')}")
    if "api" not in config["services"]:
        out.append("api service missing")
    if config.get("name") != f"dp06c-{run}":
        out.append(f"project name is {config.get('name')!r}, not dp06c-{run} (inherited or .env configuration?)")
    for kind in ("volumes", "networks"):
        out += [f"{kind[:-1]} {name} is external" for name, item in (config.get(kind) or {}).items() if (item or {}).get("external")]
    return out


# ------------------------------------------------------------------ scenario

class Acceptance:
    def __init__(self, backend, registry=None):
        self.b, self.r, self.samples = backend, registry or Registry(secrets_=backend.secrets), []

    # -- helpers
    def json(self, path, headers=None):
        status, response_headers, text = self.b.http(path, headers)
        return status, response_headers, (json.loads(text) if text.startswith(("{", "[")) else text)

    def observe(self):
        live, _, _ = self.b.http("/livez")
        ready, _, ready_body = self.b.http("/readyz")
        _, _, status = self.json("/ops/status")
        _, _, metrics = self.b.http("/metrics")
        sample = {"t": self.b.now(), "live": live, "ready": ready, "ready_body": json.loads(ready_body),
                  "status": status, "metrics": parse_metrics(metrics)}
        self.samples.append(sample)
        return sample

    def until(self, condition, timeout, collect=None):
        start = self.b.now()
        while True:
            sample = self.observe()
            if collect is not None:
                collect.append(sample)
            if condition(sample):
                return sample
            if self.b.now() - start >= timeout:
                return None
            self.b.sleep(1)

    def evidence_ok(self, version):
        return lambda s: (s["ready"] == 200 and s["status"]["publication"].get("dataset_version") == version
                          and s["status"]["quality"]["availability"] == "retained"
                          and s["status"]["quality"]["dataset_version"] == version)

    def publish(self, name):
        code, out, err = self.b.driver(name)  # stdout alone decides; Compose stderr is diagnostics only
        self.r.check(f"driver.{name.lower()}", driver_passed(code, out),
                     f"exit {code}; stdout: {self.r.redact(out)[-300:]}; stderr: {self.r.redact(err)[-200:]}")

    # -- phases
    def run(self):
        r, b = self.r, self.b
        info = b.preflight()
        r.check("preflight.compose_version", info["compose_version"] >= (2, 24), str(info["compose_version"]))
        problems = isolation_problems(info["config"], info["run"], info["lab_dir"])
        r.check("preflight.isolation", not problems, "; ".join(problems))
        r.check("preflight.clean_start", not info["leftovers"], f"pre-existing resources, left untouched: {info['leftovers']}")
        if not (r.results["preflight.compose_version"][0] and r.results["preflight.isolation"][0] and r.results["preflight.clean_start"][0]):
            raise RuntimeError("preflight failed; nothing was started and nothing will be removed")
        b.claim()  # ownership starts here: from now on, and only now, cleanup may remove what carries this run's names
        b.build()
        r.check("build.images", True)
        b.up_db()
        b.apply_sql()
        r.check("database.schema", True)
        b.start_api()
        self.empty_warehouse()
        self.publication_a()
        self.access_restrictions()
        self.transition()
        self.database_loss_and_recovery()
        self.logs()

    def empty_warehouse(self):
        r = self.r
        r.check("empty.livez", self.b.wait_api(60))
        s = self.observe()
        r.check("empty.readyz", s.get("ready") == 503 and s["ready_body"]["status"] == "not_ready"
                and s["ready_body"]["checks"] == {"database": "ok", "publication": "missing"}, str(s.get("ready_body")))
        m = s.get("metrics", {})
        r.check("empty.metrics", metric(m, "datapilot_publication_observed") == 0.0 and metric(m, "datapilot_ready") == 0.0
                and metric(m, "datapilot_database_up") == 1.0 and "datapilot_quality_checks" not in m
                and "datapilot_pipeline_last_run_duration_seconds" not in m)
        st = s.get("status", {"publication": {}, "quality": {}, "pipeline": {}, "components": {}})
        r.check("empty.status", st["publication"].get("evidence") == "unavailable" and st["quality"].get("availability") != "retained"
                and st["quality"].get("by_status") is None and st["quality"].get("dataset_version") is None
                and st["pipeline"].get("evidence") == "unavailable" and st["pipeline"].get("last_run") is None and st["components"].get("forecasting_lab") == "missing"
                and st["components"].get("copilot") == "not_activated", json.dumps(st)[:300])

    def publication_a(self):
        r = self.r
        self.publish("A")
        collected = []
        s = self.until(lambda x: x["ready"] == 200 and x["status"]["quality"]["availability"] == "retained"
                       and x["status"]["quality"]["dataset_version"] is not None, EVIDENCE_WITHIN, collected)
        r.check("a.ready", s is not None and s["ready_body"]["status"] == "ready" and s["ready_body"]["checks"] == {"database": "ok", "publication": "observed"},
                str(s and s["ready_body"]))
        s = s or collected[-1]
        st, m = s["status"], s["metrics"]
        self.version_a = st["publication"].get("dataset_version")
        run = st["pipeline"].get("last_run") or {}
        r.check("a.status", bool(self.version_a) and self.version_a.startswith("synthetic-") and st["publication"]["evidence"] == "observed"
                and st["publication"]["source"] == "synthetic" and st["components"]["forecasting_lab"] == "missing")
        r.check("a.evidence", st["quality"]["evidence"] == "historical" and st["quality"]["dataset_version"] == self.version_a
                and (st["quality"]["by_status"] or {}).get("passed", 0) >= 1 and st["pipeline"]["evidence"] == "historical"
                and st["pipeline"]["dataset_version"] == self.version_a and run.get("duration_seconds", 0) > 0, json.dumps(st["quality"])[:300])
        r.check("a.metrics", metric(m, "datapilot_quality_evidence_state", state="retained") == 1.0
                and any(v >= 1 for labels, v in m.get("datapilot_quality_checks", ()) if labels.get("status") == "passed")
                and (metric(m, "datapilot_pipeline_last_run_duration_seconds") or 0) > 0
                and (metric(m, "datapilot_publication_published_timestamp_seconds") or 0) > 0
                and metric(m, "datapilot_publication_observed") == 1.0 and metric(m, "datapilot_ready") == 1.0)
        self.identity_before = self.b.api_identity()
        self.contract("a.contract")

    def contract(self, name):
        report = self.b.contract_probe()
        self.r.check(name, report is not None and report["exit"] == 0 and not report["failures"]
                     and report["covered"] == report["documented"]
                     and report.get("operations_mode") == "disabled",
                     self.r.redact(json.dumps(report))[:400])

    def access_restrictions(self):
        r, b = self.r, self.b
        good = [b.http("/metrics", {"Host": h})[0] for h in ("127.0.0.1:8000", "localhost:8000")] + [b.http("/livez")[0]]
        r.check("access.positive_control", good == [200, 200, 200], str(good))
        r.check("access.foreign_host", b.http("/metrics", {"Host": "ops.example.com"})[0] == 404)
        r.check("access.origin", b.http("/metrics", {"Origin": "http://localhost:5173"})[0] == 404)
        forwarded = {h: b.http("/metrics", {h: "x"})[0] for h in ("Forwarded", "X-Forwarded-For", "X-Forwarded-Proto")}
        r.check("access.forwarded", set(forwarded.values()) == {404}, str(forwarded))
        r.check("access.query", b.http("/livez?x=1")[0] == 422)
        r.check("access.no_host_port", b.api_ports() in ("{}", "null", ""), b.api_ports())

    def transition(self):
        r, b = self.r, self.b
        collected, stop = [], threading.Event()

        def poll():
            while not stop.is_set():
                try:
                    self.observe_into(collected)
                except Exception as error:  # surfaced below, never swallowed
                    collected.append({"error": f"{type(error).__name__}"})
                    return
                b.sleep(1)
        poller = threading.Thread(target=poll)
        poller.start()
        try:
            self.publish("B")
            final = None
            deadline = b.now() + TRANSITION_WITHIN
            while b.now() < deadline and final is None:
                b.sleep(1)
                latest = next((s for s in reversed(collected) if "error" not in s), None)
                version = latest and latest["status"]["publication"].get("dataset_version")
                if latest and version not in (None, self.version_a) and self.evidence_ok(version)(latest):
                    final = latest
        finally:
            stop.set()
            poller.join(60)
        errors = [s["error"] for s in collected if "error" in s]
        good = [s for s in collected if "error" not in s]
        seen = {s["status"]["publication"].get("dataset_version") for s in good}
        version_b = final and final["status"]["publication"]["dataset_version"]
        r.check("b.versions_differ", bool(version_b) and version_b != self.version_a, str(seen))
        r.check("b.samples_cover_both", self.version_a in seen and version_b in seen, f"{len(good)} samples, versions {seen}")
        bad = [v for s in good for v in violations(s)]
        r.check("b.no_leakage", not bad and not errors, "; ".join((bad + errors)[:5]))
        r.check("b.converged", final is not None, f"last sample: {json.dumps(good[-1]['status']['quality'])[:200] if good else 'none'}")
        self.version_b = version_b

    def observe_into(self, collected):
        collected.append(self.observe())

    def database_loss_and_recovery(self):
        r, b = self.r, self.b
        errors_before = metric(self.samples[-1]["metrics"], "datapilot_database_errors_total") or 0.0
        started = b.now()
        b.stop_db()
        window = []
        analytics = None
        while b.now() - started < LOSS_WINDOW:
            sample = self.observe()
            window.append(sample)
            if analytics is None and sample["ready"] == 503:
                analytics = self.json("/api/v1/dataset")
            b.sleep(1)
        first_503 = next((s["t"] - started for s in window if s["ready"] == 503), None)
        r.check("loss.livez_always", all(s["live"] == 200 for s in window), str([s["live"] for s in window]))
        r.check("loss.readyz_503", first_503 is not None and first_503 <= LOSS_READYZ_WITHIN
                and all(s["ready"] == 503 for s in window if s["t"] - started > LOSS_READYZ_WITHIN + 5), f"first 503 after {first_503}")
        code, headers, body = analytics or (None, {}, {})
        r.check("loss.analytics_503", code == 503 and body.get("error", {}).get("code") == "DATA_UNAVAILABLE"
                and body["error"]["request_id"] == headers.get("x-request-id"), str(analytics)[:200])
        last = window[-1]["metrics"]
        r.check("loss.metrics", metric(last, "datapilot_database_up") == 0.0 and metric(last, "datapilot_ready") == 0.0
                and (metric(last, "datapilot_database_errors_total") or 0) > errors_before)
        settled = [s for s in window if s["t"] - started > LOSS_READYZ_WITHIN + 5]
        r.check("loss.evidence_withheld", bool(settled) and all(
            s["status"]["quality"]["availability"] != "retained" and s["status"]["quality"]["by_status"] is None
            and s["status"]["quality"]["dataset_version"] is None and s["status"]["pipeline"]["last_run"] is None
            and "datapilot_quality_checks" not in s["metrics"] and "datapilot_pipeline_last_run_duration_seconds" not in s["metrics"]
            for s in settled), f"{len(settled)} settled samples")
        r.check("loss.no_leakage", not [v for s in window for v in violations(s)])
        b.start_db()
        started = b.now()
        ready = self.until(lambda s: s["ready"] == 200, RECOVER_READYZ_WITHIN)
        r.check("recover.readyz", ready is not None and ready["ready_body"]["status"] == "ready")
        evidence = self.until(self.evidence_ok(self.version_b), EVIDENCE_WITHIN)
        r.check("recover.evidence", evidence is not None and not violations(evidence))
        r.check("recover.no_restart", b.api_identity() == self.identity_before, f"{self.identity_before} -> {b.api_identity()}")
        self.contract("recover.contract")

    def logs(self):
        text = self.b.api_logs()
        malformed, hits, unexpected = scan_logs(text, self.b.secrets)
        self.r.check("logs.well_formed", not malformed and len(text) > 0, str(malformed[:3]))
        self.r.check("logs.no_secrets", not hits, str(sorted(set(hits))))
        self.r.check("logs.no_unexpected_errors", not unexpected, str(unexpected[:3]))
        final = self.observe()["metrics"]
        self.r.check("observability.no_internal_errors", metric(final, "datapilot_observability_errors_total") == 0.0,
                     str(metric(final, "datapilot_observability_errors_total")))


def execute(backend, registry=None):
    """Runs the scenario, ALWAYS runs cleanup (which removes only what this run owns), then verifies the registry.
    Returns the list of problems (empty = pass). Every string it returns or prints is redacted."""
    acceptance = Acceptance(backend, registry)
    failure = None
    try:
        acceptance.run()
    except BaseException as error:  # noqa: BLE001 - reported, then cleanup still runs
        failure = f"{type(error).__name__}: {error}"
    try:
        leftovers = backend.cleanup()
    except Exception as error:  # noqa: BLE001
        leftovers = [f"cleanup raised {type(error).__name__}"]
    acceptance.r.check("cleanup.complete", not leftovers, str(leftovers))
    try:
        unchanged = backend.fingerprint() == backend.fingerprint_before
    except Exception:  # noqa: BLE001
        unchanged = False
    acceptance.r.check("cleanup.fingerprint_unchanged", unchanged, "active environment changed or could not be compared")
    return [acceptance.r.redact(p) for p in ([f"exception: {failure}"] if failure else []) + acceptance.r.problems()]


# ------------------------------------------------------------------ real Docker backend

class DockerBackend:
    def __init__(self):
        self.run_id = secrets.token_hex(4)
        self.project = f"dp06c-{self.run_id}"
        self.api = f"{self.project}-api"
        self.lab_dir = tempfile.mkdtemp(prefix="dp06c-lab-")
        os.chmod(self.lab_dir, 0o755)  # readable by the image's unprivileged user: an empty directory, not a permission error
        # An explicitly EMPTY environment file replaces Compose's implicit `.env` lookup in the project directory, and
        # clean_environment() removes every inherited COMPOSE_* variable: the model is configured by this script alone.
        self.work = tempfile.mkdtemp(prefix="dp06c-work-")
        self.env_file = str(Path(self.work) / "empty.env")
        Path(self.env_file).touch()
        passwords = {k: secrets.token_hex(24) for k in PASSWORDS}
        self.secrets = list(passwords.values())
        self.env = clean_environment(os.environ, {**passwords, "DP06C_RUN": self.run_id, "DP06C_LAB_DIR": self.lab_dir})
        self.fingerprint_before = None
        self.owned = False  # set by claim(); until then cleanup() removes nothing

    def sh(self, *cmd, stdin=None, timeout=300, check=True):
        done = subprocess.run(cmd, cwd=ROOT, env=self.env, stdin=stdin, capture_output=True, text=True, timeout=timeout)
        if check and done.returncode:
            raise RuntimeError(f"{' '.join(cmd[:4])} failed ({done.returncode}): {redact(done.stderr, self.secrets)[-400:]}")
        return done

    def dc(self, *args, **kw):
        return self.sh("docker", "compose", "--env-file", self.env_file, "-p", self.project, "-f", str(ROOT / "compose.yaml"),
                       "-f", str(OVERRIDE), "--profile", "api", "--profile", "tools", *args, **kw)

    def claim(self):
        """Ownership: only after preflight proved that nothing carries this run's names (checked again here, right before
        the first mutating command) may cleanup() remove anything. A name collision therefore never reaches `rm`, `down`
        or `rmi`."""
        found = self.project_resources()
        if found:
            raise RuntimeError(f"resources with this run's names already exist; not claimed, not touched: {found}")
        self.owned = True

    def now(self):
        return time.monotonic()

    def sleep(self, seconds):
        time.sleep(seconds)

    def listing(self, *cmd):
        return sorted(filter(None, self.sh(*cmd, check=False).stdout.splitlines()))

    def fingerprint(self):
        images = {}
        for tag in FIXED_TAGS:
            done = self.sh("docker", "image", "inspect", "-f", "{{.Id}}", tag, check=False)
            images[tag] = done.stdout.strip() or None
        return {"containers": self.listing("docker", "ps", "-a", "--format", "{{.ID}} {{.Image}}"),
                "volumes": self.listing("docker", "volume", "ls", "-q"), "networks": self.listing("docker", "network", "ls", "-q"),
                "images": images}

    def images(self):
        return [t for t in self.listing("docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}}")
                if t.startswith((f"dp06c-{self.run_id}/", f"dp06c-{self.run_id}-"))]

    def project_resources(self):
        flt = f"label=com.docker.compose.project={self.project}"
        return (self.listing("docker", "ps", "-a", "-q", "--filter", flt) + self.listing("docker", "ps", "-a", "-q", "--filter", f"name=^{self.api}$")
                + self.listing("docker", "volume", "ls", "-q", "--filter", flt) + self.listing("docker", "network", "ls", "-q", "--filter", flt)
                + self.images())

    def preflight(self):
        version = self.sh("docker", "compose", "version", "--short").stdout.strip().lstrip("v")
        numbers = tuple(int(x) for x in re.findall(r"\d+", version)[:2])
        self.fingerprint_before = self.fingerprint()
        config = json.loads(self.dc("config", "--format", "json").stdout)
        return {"compose_version": numbers, "config": config, "run": self.run_id, "lab_dir": self.lab_dir,
                "leftovers": self.project_resources()}

    def build(self):
        self.dc("build", "api", "checks", timeout=2400)

    def up_db(self):
        self.dc("up", "-d", "--wait", "db", timeout=300)

    def apply_sql(self):
        for name in SQL:
            with open(ROOT / name, "rb") as handle:
                self.dc("exec", "-T", "db", "psql", "-U", "postgres", "-d", "datapilot", "-v", "ON_ERROR_STOP=1", "-q", stdin=handle)

    def start_api(self):
        self.dc("run", "-d", "--name", self.api, "api")

    def wait_api(self, seconds):
        """True once /livez answers from inside the container (startup errors are expected until then)."""
        deadline = self.now() + seconds
        while self.now() < deadline:
            try:
                if self.http("/livez")[0] == 200:
                    return True
            except (RuntimeError, ValueError, subprocess.TimeoutExpired):
                pass
            self.sleep(1)
        return False

    def driver(self, name):
        done = self.dc("run", "-T", "--rm", "-e", f"DP06C_PUBLICATION={name}", "checks", "python", "-m", "pytest", "-q", "-rs",
                       "-p", "no:cacheprovider", "tests/dp06c_driver.py", timeout=1200, check=False)
        return done.returncode, done.stdout, done.stderr

    PROBE_CODE = ("import json,sys,urllib.request as u,urllib.error as e\n"
                  "q=u.Request('http://127.0.0.1:8000'+sys.argv[1],headers=json.loads(sys.argv[2]))\n"
                  "try: r=u.urlopen(q,timeout=8)\n"
                  "except e.HTTPError as x: r=x\n"
                  "print(json.dumps({'status':r.code,'headers':{k.lower():v for k,v in r.headers.items()},'body':r.read().decode()}))\n")

    def http(self, path, headers=None):
        done = self.sh("docker", "exec", "-i", self.api, "python", "-c", self.PROBE_CODE, path, json.dumps(headers or {}), timeout=30)
        answer = json.loads(done.stdout)
        return answer["status"], answer["headers"], answer["body"]

    def contract_probe(self):
        with open(PROBE, "rb") as handle:
            done = self.sh("docker", "exec", "-i", self.api, "python", "-", "--operations-mode=disabled",
                           stdin=handle, timeout=120, check=False)
        try:
            return {**json.loads(done.stdout.strip().splitlines()[-1]), "exit": done.returncode}
        except (ValueError, IndexError):
            return None

    def stop_db(self):
        self.dc("stop", "db", timeout=120)

    def start_db(self):
        self.dc("up", "-d", "--wait", "db", timeout=300)

    def api_identity(self):
        return self.sh("docker", "inspect", "-f", "{{.State.StartedAt}}|{{.RestartCount}}|{{.State.Running}}", self.api).stdout.strip()

    def api_ports(self):
        return self.sh("docker", "inspect", "-f", "{{json .HostConfig.PortBindings}}", self.api).stdout.strip()

    def api_logs(self):
        done = self.sh("docker", "logs", self.api, check=False)
        return done.stdout + done.stderr

    def cleanup(self):
        """Removes this run's resources only if claim() succeeded. Its own scratch directories always go. Returns what is
        left of what this run owned."""
        left = []
        if self.owned:
            self.sh("docker", "rm", "-f", self.api, check=False)
            self.dc("down", "-v", "--remove-orphans", timeout=300, check=False)
            for tag in self.images():
                self.sh("docker", "rmi", "-f", tag, check=False)
            left = self.project_resources()
        for path in (self.lab_dir, self.work):
            shutil.rmtree(path, ignore_errors=True)
        return left + [path for path in (self.lab_dir, self.work) if os.path.exists(path)]


def main():
    backend = DockerBackend()
    try:
        problems = execute(backend)
    except BaseException as error:  # noqa: BLE001 - never let a traceback carry a generated credential to the log
        problems = [redact(f"harness error {type(error).__name__}: {error}", backend.secrets)]
    print("\nACCEPTANCE " + ("FAILED" if problems else "PASSED"))
    for problem in problems:
        print(" -", redact(problem, backend.secrets))
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
