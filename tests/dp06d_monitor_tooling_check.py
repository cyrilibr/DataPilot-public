"""DP-06D Phase 3 monitoring-acceptance tooling self-check. No Docker, no database, no network:

    python3 -m unittest -q tests/dp06d_monitor_tooling_check.py        (or: python -m pytest tests/dp06d_monitor_tooling_check.py)

Like tests/dp06d_tooling_check.py (whose simulated orchestrator and ledger it reuses, unchanged), it runs the REAL scenario code
(`MonitorAcceptance`) against a simulated backend, then breaks the simulation on purpose to prove that the acceptance FAILS,
rather than passes, when a guarantee is violated, a scenario is skipped or something is left behind. The simulated API builds
its answers with the REAL `backend.pipeline_monitor` (validation, `section`, `families`), so the harness is checked against the
true response shapes; only PostgreSQL and the HTTP server are simulated. It cannot prove that the real services behave like the
simulation: that is what the first Docker run is for (docs/DP06D_MONITORING_ACCEPTANCE.md). `psycopg` is stubbed only when it is
not installed: the simulation never connects to anything.
"""

import copy
import importlib.util
import json
import sys
import tempfile
import types
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


try:
    import psycopg  # noqa: F401
except ModuleNotFoundError:
    stub = types.ModuleType("psycopg")
    stub.Error = type("Error", (Exception,), {})
    stub.OperationalError = type("OperationalError", (stub.Error,), {})
    rows = types.ModuleType("psycopg.rows")
    rows.dict_row = None
    stub.rows = rows
    sys.modules.update({"psycopg": stub, "psycopg.rows": rows})

from backend import pipeline_monitor as pm  # noqa: E402

base = load("dp06d_tooling_check", "tests/dp06d_tooling_check.py")
mon = load("dp06d_monitor_acceptance", "infra/dp06d_monitor_acceptance.py")
acc, OWNER, SECRETS = mon.acc, base.OWNER, base.SECRETS
EPOCH = datetime(2026, 1, 1, tzinfo=timezone.utc)


def at(t):
    return None if t is None else EPOCH + timedelta(seconds=t)


def iso(value):
    if isinstance(value, datetime):
        return value.isoformat()
    raise TypeError(type(value))


def good_config():
    config = copy.deepcopy(base.GOOD_CONFIG)
    config["services"]["api"] = {
        "image": "dp06d-test/warehouse:api", "labels": {acc.OWNER_LABEL: OWNER}, "profiles": ["api"],
        "build": {"context": str(ROOT), "dockerfile": "infra/warehouse.Dockerfile", "target": "api", "labels": {acc.OWNER_LABEL: OWNER}},
        "environment": {"PGHOST": "db", "PGDATABASE": "datapilot", "API_PASSWORD": "a"}, "networks": {"warehouse": None, "api": None},
        "volumes": [{"type": "bind", "source": "/scratch/lab", "target": "/app/artifacts/forecasting-lab", "read_only": True}]}
    config["networks"]["api"] = {"name": "dp06d-test_api", "labels": {acc.OWNER_LABEL: OWNER}}
    return config


# ------------------------------------------------------------------ a simulated API + ledger monitor

class MonitorFake(base.FakeBackend):
    """The Phase 2 orchestrator/ledger simulation plus: the API service, the optional monitoring views and a database that can stop."""

    def __init__(self, flaws=()):
        super().__init__(flaws)
        self.config = good_config()
        if "api_port" in self.flaws:
            self.config["services"]["api"]["ports"] = ["127.0.0.1:8000:8000"]
        if "api_network_unlabelled" in self.flaws:
            del self.config["networks"]["api"]["labels"]
        self.installed, self.db_up, self.obs, self.obs_t, self.frozen_calls, self.restarts = False, True, None, None, 0, 0
        self.restarted_at = None

    # -- the stamps the Phase 2 simulation does not keep
    def new_run(self, c):
        return {**super().new_run(c), "started_t": self.t}

    def finish_run(self, run, *args, **kw):
        super().finish_run(run, *args, **kw)
        run["finished_t"] = self.t

    def attempt(self, run, stage, state, result=None, error=None):
        previous = next((a for a in self.attempts if a["run_id"] == run["run_id"] and a["stage"] == stage), None)
        super().attempt(run, stage, state, result, error)
        self.attempts[-1].update(started_t=previous["started_t"] if previous else self.t, finished_t=None if state == "running" else self.t)

    # -- API-side lifecycle
    def preflight(self):
        return {**super().preflight(), "lab_dir": "/scratch/lab"}

    def start_api(self):
        self.calls.append("start_api")

    def wait_api(self, seconds):
        return True

    def stop_db(self):
        self.db_up = False

    def start_db(self):
        self.db_up = True
        self.restarted_at = self.t
        self.restarts += "api_restart" in self.flaws

    def api_identity(self):
        return f"2026-01-01T00:00:00Z|{self.restarts}|true"

    def api_logs(self):
        return "INFO started\nERROR orchestration observation failure=OperationalError\n" + (SECRETS[0] if "api_log_secret" in self.flaws else "")

    def frozen(self):
        self.frozen_calls += 1
        return {"infra/pipeline.sql": self.frozen_calls if "frozen_changed" in self.flaws else 0}

    def sql_file(self, name):
        if name == "infra/pipeline_monitor.sql":
            self.installed = "install_fails" not in self.flaws
            return (1, "syntax error") if "install_fails" in self.flaws else (0, "")
        if "monitor_boundary_fail" in self.flaws and "pipeline_monitor_boundary" in name:
            return 1, "datapilot_api holds a privilege it must not hold"
        return super().sql_file(name)

    def psql(self, sql):
        assert sql.startswith("UPDATE published.dataset SET published_at")  # the manual republication of M8
        self.dataset["published_at"] = self.t + 0.5
        return self.dataset["dataset_version"] + "\n"

    # -- the monitoring views, as the API role would read them
    def alive(self, run):
        return any(c["run"] is run and c["status"] == "running" for c in self.containers.values())

    def rows(self):
        window = list(reversed(self.runs))[:50]
        ds = self.dataset
        out, current_run = [], None
        for run in window:
            pub = next((p for p in self.pubs if p["run_id"] == run["run_id"]), None)
            same = pub and ds and ds["dataset_version"] == pub["dataset_version"] and (
                "attribution_by_version" in self.flaws or ds["published_at"] == pub["published_at"])
            if same:
                current_run = run["run_id"]
            supervision = "not_applicable" if run["state"] != "running" else (
                "held" if self.alive(run) or "no_supervision" in self.flaws else "not_held")
            out.append({"run_id": run["run_id"], "source": run["source"], "state": run["state"], "outcome": run["outcome"],
                        "error_class": run["error_class"], "recovered": run["recovered"],
                        "cancel_requested_at": at(run["started_t"]) if run["cancel_requested"] and "cancel_hidden" not in self.flaws else None,
                        "started_at": at(run["started_t"]), "finished_at": at(run.get("finished_t", self.t)) if run["finished"] else None,
                        "supervision": supervision, "published_dataset_version": pub and pub["dataset_version"],
                        "published_at": pub and at(pub["published_at"]), "publish_attempt": pub and pub["attempt"],
                        "is_current_publication": bool(same)})
        status = {"schema_version": pm.SCHEMA, "window_max": 50, "window_runs": len(window), "window_truncated": False,
                  **{f"runs_{s}": sum(r["state"] == s for r in window) for s in pm.STATES},
                  "runs_recovered": sum(r["recovered"] for r in window),
                  "last_success_finished_at": next((at(r.get("finished_t", self.t)) for r in window if r["state"] == "succeeded"), None),
                  "current_dataset_version": ds and ds["dataset_version"], "current_published_at": ds and at(ds["published_at"]),
                  "current_run_id": current_run}
        newest = out[:10]
        attempts = [{"run_id": a["run_id"], "stage": a["stage"], "attempt": a["attempt"], "state": a["state"], "result": a["result"],
                     "error_class": a["error_class"], "started_at": at(a["started_t"]),
                     "finished_at": None if a["state"] == "running" else at(a["finished_t"] if a.get("finished_t") is not None else self.t)}
                    for a in sorted(self.attempts, key=lambda a: (-a["run_id"], a["started_t"], a["stage"], a["attempt"]))
                    if a["run_id"] in {r["run_id"] for r in newest}]
        return status, newest, attempts

    def observation(self):
        if self.obs is not None and self.t - self.obs_t < 5:
            return self.obs
        if not self.db_up and "stale_after_outage" in self.flaws and self.obs is not None:
            return self.obs
        if not self.db_up:
            view = {"state": "unavailable", "reason": "unreachable"}
        elif not self.installed:
            view = {"state": "not_installed", "reason": None}
        else:
            status, runs, attempts = self.rows()
            view = pm.build(status, runs, attempts, at(self.t))
        self.obs, self.obs_t = (view, at(self.t)), self.t
        self.obs = (view, at(self.t))
        return self.obs

    def probe(self):
        ds = self.dataset
        return {"database": "ok", "publication": "ok" if ds else "missing",
                "meta": ds and {"dataset_version": ds["dataset_version"], "published_at": at(ds["published_at"])}}

    def http(self, path, headers=None):
        response_headers = {"content-type": "application/json", "cache-control": "no-store", "x-request-id": "a" * 32}
        path, query, _ = path.partition("?")
        if headers and "guard_missing" not in self.flaws and any(key != "Host" or value == "ops.example.com"
                                                               for key, value in headers.items()):
            error = {"code": "NOT_FOUND", "message": "No such route.", "request_id": "a" * 32}
            return 404, response_headers, json.dumps({"error": error})
        if query:
            error = {"code": "VALIDATION_ERROR", "message": "No parameters.", "request_id": "a" * 32}
            return 422, response_headers, json.dumps({"error": error})
        if "monitor_writes" in self.flaws and path == "/ops/status":
            self.pubs.append({"run_id": 999, "attempt": 1, "dataset_version": "x", "batch_id": 1, "evidence_digest": "0" * 64, "published_at": self.t})
        if path == "/livez":
            return 200, response_headers, json.dumps({"status": "alive"})
        optional = {"catalog": "loaded", "quality_inventory": "loaded"}
        delayed = self.restarted_at is not None and ("m9_split_recovery" in self.flaws
                  or ("m9_transient" in self.flaws and self.t - self.restarted_at < 3))
        db_ok = self.db_up and (path != "/ops/status" or not delayed)
        ds = self.dataset if db_ok else None
        ready = {"status": "ready" if ds else "not_ready", "optional": optional, "observed_at": at(self.t),
                 "checks": {"database": "ok" if db_ok else "failed",
                            "publication": "observed" if ds else "missing" if db_ok else "unknown"}}
        if path == "/readyz":
            code = 200 if ds or (not self.db_up and "outage_ready_200" in self.flaws) else 503
            return code, response_headers, json.dumps(ready, default=iso)
        observation, observed_at = self.observation()
        probe = self.probe() if db_ok else {"database": "unavailable", "meta": None}
        section, _ = pm.section(observation, observed_at, probe)
        if "leak_string" in self.flaws:
            section["note"] += " Traceback"
        if "undeclared_key" in self.flaws and section["runs"]:
            section["runs"][0]["supervisor_pid"] = 7
        published = at(ds["published_at"]) if ds else None
        availability = "retained" if ds else "publication_unobserved"
        checks = {"passed": 1} if ds else None
        last_run = {"started_at": published - timedelta(seconds=2), "recorded_at": published, "duration_seconds": 2.0,
                    "models": {"success": 1}, "completeness": "complete"} if ds else None
        version = ds and ds["dataset_version"]
        if path == "/ops/status":
            body = {
                "generated_at": at(self.t), "orchestration": section,
                "evidence_legend": {k: k for k in ("observed", "historical", "unavailable", "process_local")},
                "readiness": {**ready, "evidence": "observed"},
                "process": {"evidence": "process_local", "started_at": EPOCH, "uptime_seconds": self.t},
                "http": {"evidence": "process_local", "requests_total": 0, "by_status_class": {}, "server_error_rate": None},
                "publication": {"evidence": "observed", "observed_at": at(self.t), "dataset_version": version, "source": "synthetic",
                                "published_at": published, "published_age_seconds": max(0, int(self.t - ds["published_at"])),
                                "coverage": {"start_date": "2018-01-01", "end_date": "2018-01-02"}, "note": "Informational."} if ds else
                               {"evidence": "unavailable", "observed_at": at(self.t), "reason": ready["checks"]["publication"]},
                "quality": {"evidence": "historical" if ds else "unavailable", "observed_at": at(self.t), "availability": availability,
                            "dataset_version": version, "declared": 1 if ds else None, "by_status": checks,
                            "coverage": {"declared": 1, "executed": 1} if ds else None, "note": "Quality evidence."},
                "pipeline": {"evidence": "historical" if ds else "unavailable", "observed_at": at(self.t), "dataset_version": version,
                             "last_run": last_run, "reason": None if ds else availability, "history": "unavailable: dbt evidence only"},
                "components": {**optional, "forecasting_lab": "missing", "copilot": "not_activated"},
            }
            if "drop_compat_key" in self.flaws:
                del body["quality"]
            if "drop_compat_nested" in self.flaws:
                del body["http"]["by_status_class"]
            if "wrong_compat_headers" in self.flaws:
                response_headers["cache-control"] = "public"
            return 200, response_headers, json.dumps(body, default=iso)
        assert path == "/metrics", path
        lines = [f"# TYPE datapilot_{name} {kind}" for name, kind in mon.LEGACY_TYPES.items()
                 if name != "quality_checks" or "drop_compat_metric" not in self.flaws]
        lines += [f"datapilot_ready {int(bool(ds))}", f"datapilot_database_up {int(db_ok)}",
                  f"datapilot_publication_observed {int(bool(ds))}",
                  f"datapilot_process_start_time_seconds {EPOCH.timestamp()}", "datapilot_database_errors_total 0",
                  "datapilot_observability_errors_total 0", 'datapilot_http_requests_total{route="/livez",method="GET",status_class="2xx"} 1',
                  'datapilot_http_request_duration_seconds_sum{route="/livez"} 0.01',
                  'datapilot_http_request_duration_seconds_count{route="/livez"} 1']
        lines += [f'datapilot_http_request_duration_seconds_bucket{{route="/livez",le="{key}"}} {int(key != "0.005")}'
                  for key in mon.BUCKETS]
        lines += [f'datapilot_quality_evidence_state{{state="{key}"}} {int(key == availability)}' for key in mon.EVIDENCE_STATES]
        if ds:
            duration = 3.0 if "wrong_compat_metric" in self.flaws else last_run["duration_seconds"]
            lines += [f"datapilot_publication_published_timestamp_seconds {published.timestamp()}",
                      'datapilot_quality_checks{status="passed"} 1', f"datapilot_pipeline_last_run_duration_seconds {duration}"]
        for name, kind, help_, samples in pm.families(section):
            lines += [f"# HELP {name} {help_}", f"# TYPE {name} {kind}"]
            for labels, value in samples:
                pairs = ",".join(f'{k}="{v}"' for k, v in labels)
                lines.append(f"{name}{{{pairs}}} {value!r}" if pairs else f"{name} {value!r}")
        if "metric_extra_label" in self.flaws:
            lines.append('datapilot_orchestration_window_runs{run_id="1"} 1')
        if "metric_unknown_name" in self.flaws:
            lines.append("datapilot_orchestration_runs_total 5")
        response_headers["content-type"] = "text/plain; version=0.0.4; charset=utf-8"
        return 200, response_headers, "\n".join(lines) + "\n"


def run_monitor(*flaws, backend=None):
    backend = backend or MonitorFake(flaws)
    with mock.patch("builtins.print"):
        problems, acceptance = mon.execute(backend)
    return problems, acceptance, backend


# ------------------------------------------------------------------ tests

class PureHelpers(unittest.TestCase):
    def test_a_good_model_has_no_isolation_problems_and_each_api_defect_is_named(self):
        self.assertEqual([], mon.isolation_problems(good_config(), "test", "/scratch/archive", OWNER, "/scratch/lab"))

        def broken(edit):
            config = good_config()
            edit(config)
            return "\n".join(mon.isolation_problems(config, "test", "/scratch/archive", OWNER, "/scratch/lab"))

        self.assertIn("api publishes a host port", broken(lambda c: c["services"]["api"].update(ports=["8000:8000"])))
        self.assertIn("unexpected image", broken(lambda c: c["services"]["api"].update(image="datapilot-warehouse:api")))
        self.assertIn("api lacks the exact invocation label", broken(lambda c: c["services"]["api"].update(labels={})))
        self.assertIn("api network lacks", broken(lambda c: c["networks"]["api"].pop("labels")))
        self.assertIn("something other than the empty scratch directory",
                      broken(lambda c: c["services"]["api"].update(volumes=[{"type": "bind", "source": "/home/x/artifacts", "read_only": True}])))
        self.assertIn("api service missing", broken(lambda c: c["services"].pop("api")))
        self.assertIn("unexpected network attachments", broken(lambda c: c["services"]["api"].update(networks={"host": None})))

    def test_key_and_string_and_metric_guards(self):
        run = {"publication": {}, "attempts": [{}]}
        good = {"state": "observed", "runs": [run], "window": {}, "totals": {}, "current_publication": {}}
        self.assertEqual([], mon.key_problems(good))
        self.assertIn("run carries undeclared keys ['batch_id']", "\n".join(mon.key_problems({**good, "runs": [{**run, "batch_id": 1}]})))
        self.assertIn("attempt carries undeclared keys ['exit_code']",
                      "\n".join(mon.key_problems({**good, "runs": [{**run, "attempts": [{"exit_code": 1}]}]})))
        self.assertIn("orchestration carries undeclared keys ['dsn']", "\n".join(mon.key_problems({**good, "dsn": "x"})))
        self.assertTrue(mon.string_problems({"note": "Traceback"}, "", []))
        self.assertTrue(mon.string_problems({}, "datapilot_orchestration_ledger_state{state=\"observed\"} 1\n# oops evidence_digest", []) == [])
        self.assertTrue(mon.string_problems({"note": SECRETS[0]}, "", SECRETS))
        self.assertEqual([], mon.metric_problems('datapilot_orchestration_ledger_state{state="empty"} 1\ndatapilot_ready 1.0\n'))
        self.assertTrue(mon.metric_problems('datapilot_orchestration_window_runs{run_id="3"} 1\n'))
        self.assertTrue(mon.metric_problems('datapilot_orchestration_window_runs{state="secret-state"} 1\n'))
        self.assertTrue(mon.metric_problems("datapilot_orchestration_new_thing 1\n"))
        self.assertTrue(mon.metric_problems("".join(f'datapilot_orchestration_window_runs{{state="running"}} {i}\n' for i in range(44))))
        self.assertTrue(mon.metric_problems('datapilot_orchestration_window_runs{state="running"} inf\n'))

    def test_the_allowlists_cover_exactly_what_the_real_section_emits(self):
        fake = MonitorFake()
        run_monitor(backend=fake)  # leaves a ledger with every kind of run
        observation, at_ = fake.observation()
        section, _ = pm.section(observation, at_, fake.probe())
        self.assertEqual(set(section), mon.ALLOWED["orchestration"])
        self.assertEqual(set(section["window"]), mon.ALLOWED["window"])
        self.assertEqual(set(section["totals"]), mon.ALLOWED["totals"])
        self.assertEqual(set(section["current_publication"]), mon.ALLOWED["current_publication"])
        self.assertEqual(set(section["runs"][0]), mon.ALLOWED["run"])
        self.assertEqual(set(next(r for r in section["runs"] if r["publication"])["publication"]), mon.ALLOWED["publication"])
        self.assertEqual(set(section["runs"][0]["attempts"][0]), mon.ALLOWED["attempt"])
        names = {name for name, *_ in pm.families(section)}
        self.assertEqual(names, set(mon.NAMES))
        self.assertTrue(set(mon.FORBIDDEN).isdisjoint(json.dumps(section, default=iso)))

    def test_every_frozen_file_exists_and_the_harness_is_registered_once(self):
        for name in mon.FROZEN:
            self.assertTrue((ROOT / name).is_file(), name)
        self.assertEqual(len(mon.MANDATORY), len(set(mon.MANDATORY)))
        self.assertTrue({"infra/pipeline.sql", "infra/dp06d_acceptance.py", "warehouse/pipeline.py"} <= set(mon.FROZEN))


class Scenario(unittest.TestCase):
    def assertFailed(self, flaw, *names):
        problems, acceptance, backend = run_monitor(flaw)
        text = "\n".join(problems)
        self.assertTrue(problems, flaw)
        for name in names:
            self.assertTrue(name in text or (name in acceptance.r.results and not acceptance.r.results[name][0]),
                            f"{flaw} did not fail {name}:\n{text[:800]}")
        self.assertEqual("cleanup", backend.calls[-1])  # cleanup always runs
        return problems

    def test_a_correct_system_passes_with_every_mandatory_assertion_evaluated(self):
        problems, acceptance, backend = run_monitor()
        self.assertEqual([], problems)
        self.assertEqual(set(mon.MANDATORY), set(acceptance.r.results))
        self.assertTrue(all(ok for ok, _ in acceptance.r.results.values()))
        self.assertEqual(["claim", "build", "up_db", "apply_sql"], backend.calls[:4])
        self.assertIn("PASSED", mon.report(problems, acceptance))
        self.assertIn("Phase 3 monitoring acceptance", mon.report(problems, acceptance))
        self.assertGreater(len(acceptance.sections), 10)

    def test_the_monitoring_views_are_not_installed_until_m2(self):
        fake = MonitorFake()
        self.assertFalse(fake.installed)
        run_monitor(backend=fake)
        self.assertTrue(fake.installed)
        self.assertNotIn("monitor", " ".join(c for c in fake.calls if c == "apply_sql"))

    def test_a_skipped_scenario_cannot_pass(self):
        with mock.patch.object(mon.MonitorAcceptance, "m6", lambda self: None):
            problems, acceptance, _ = run_monitor()
        text = "\n".join(problems)
        self.assertIn("mandatory assertion not evaluated: m6.timed_out", text)
        self.assertIn("mandatory assertion not evaluated: m6.no_attribution", text)
        self.assertIn("FAILED", mon.report(problems, acceptance))

    def test_an_unregistered_assertion_is_a_failure(self):
        acceptance_cls = mon.MonitorAcceptance
        original = acceptance_cls.m8

        def extra(self):
            original(self)
            self.r.check("m8.invented", True)

        with mock.patch.object(acceptance_cls, "m8", extra):
            problems, _, _ = run_monitor()
        self.assertIn("unregistered assertion: m8.invented", "\n".join(problems))

    def test_isolation_installation_and_environment_defects_are_detected(self):
        for flaw, names in (("api_port", ("preflight.isolation",)), ("api_network_unlabelled", ("preflight.isolation",)),
                            ("install_fails", ("m2.install", "m2.empty")), ("frozen_changed", ("frozen.unchanged",)),
                            ("leftover", ("cleanup.complete",)), ("env_changed", ("cleanup.fingerprint_unchanged",))):
            with self.subTest(flaw):
                self.assertFailed(flaw, *names)

    def test_monitor_behaviour_defects_are_detected(self):
        for flaw, names in (("stale_after_outage", ("m9.unavailable",)), ("outage_ready_200", ("m9.readyz_503",)),
                            ("no_supervision", ("m7.supervision_lost",)), ("cancel_hidden", ("m5.cancelled",)),
                            ("attribution_by_version", ("m8.unattributed", "m8.historical_not_current")),
                            ("api_restart", ("m9.recovered",)), ("m9_split_recovery", ("m9.recovered",)),
                            ("monitor_boundary_fail", ("regression.monitor_boundary",)),
                            ("monitor_writes", ("sec.read_only",))):
            with self.subTest(flaw):
                self.assertFailed(flaw, *names)

    def test_m9_waits_for_one_consistent_status_after_transient_recovery(self):
        problems, acceptance, backend = run_monitor("m9_transient")
        self.assertEqual([], problems)
        self.assertTrue(acceptance.r.results["m9.recovered"][0])
        self.assertGreaterEqual(backend.t - backend.restarted_at, 3)

    def test_exposure_defects_are_detected(self):
        for flaw, names in (("undeclared_key", ("sec.keys_and_strings",)), ("leak_string", ("sec.keys_and_strings",)),
                            ("metric_extra_label", ("sec.metrics_bounded",)), ("metric_unknown_name", ("sec.metrics_bounded",)),
                            ("drop_compat_key", ("sec.compat",)), ("drop_compat_nested", ("sec.compat",)),
                            ("drop_compat_metric", ("sec.compat",)), ("wrong_compat_metric", ("sec.compat",)),
                            ("wrong_compat_headers", ("sec.compat",)), ("guard_missing", ("sec.compat",)),
                            ("api_log_secret", ("sec.api_logs",))):
            with self.subTest(flaw):
                self.assertFailed(flaw, *names)

    def test_fallback_removes_only_the_empty_scratch_of_the_validated_claim(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(tempfile, "gettempdir", return_value=tmp), \
                mock.patch.object(mon.MonitorBackend, "daemon_id", return_value="daemon"), \
                mock.patch.object(mon.MonitorBackend, "project_resources", return_value=[]):
            claim = Path(tmp) / "invocation.claim"
            original = mon.MonitorBackend(claim)
            original.claim()
            scratch = Path(original.lab_dir)
            unrelated = Path(tmp) / "dp06d-lab-other"
            unrelated.mkdir()
            fallback = mon.MonitorBackend()
            self.assertTrue(fallback.restore_claim(claim))
            self.assertEqual(Path(fallback.lab_dir), scratch)
            (scratch / "foreign").touch()
            with self.assertRaises(OSError):
                fallback.cleanup()
            self.assertTrue((scratch / "foreign").exists())
            (scratch / "foreign").unlink()
            self.assertEqual([], fallback.cleanup())
            self.assertFalse(scratch.exists())
            self.assertTrue(unrelated.is_dir())
            original.cleanup()

    def test_phase_2_defects_still_fail_through_the_reused_scenario_code(self):
        for flaw, names in (("boundary_fail", ("regression.pipeline_boundary",)), ("secret_in_logs", ("logs.no_secrets",)),
                            ("no_recover", ("m7.recovered",)), ("timeout_attributed", ("m6.no_attribution",))):
            with self.subTest(flaw):
                self.assertFailed(flaw, *names)


class Wiring(unittest.TestCase):
    source = (ROOT / "infra/dp06d_monitor_acceptance.py").read_text(encoding="utf-8")
    override = (ROOT / "infra/compose.dp06d-monitor.yaml").read_text(encoding="utf-8")
    workflow = (ROOT / ".github/workflows/dp06d-monitor-acceptance.yml").read_text(encoding="utf-8")

    def test_the_override_adds_only_an_isolated_api(self):
        body = "\n".join(line.split("#", 1)[0] for line in self.override.splitlines())
        self.assertIn("ports: !reset []", body)
        self.assertIn("image: dp06d-${DP06D_RUN", body)
        self.assertIn("${DP06D_LAB_DIR:?", body)
        services = body.split("services:")[1].split("\nnetworks:")[0]
        self.assertEqual(["api"], [line.strip()[:-1] for line in services.splitlines() if line.startswith("  ") and not line.startswith("   ")])
        for forbidden in ("5432", "external", "PIPELINE_TEST_MODE", "privileged", "./artifacts"):
            self.assertNotIn(forbidden, body)

    def test_the_harness_runs_nothing_beyond_the_reused_cleanup_and_never_prunes(self):
        code = "\n".join(line.split("#", 1)[0] for line in self.source.splitlines())
        for forbidden in ("prune", '"down"', "system", "rm -rf", "--privileged", "shell=True"):
            self.assertNotIn(forbidden, code)
        self.assertIn("acc.DockerBackend", code)
        self.assertNotIn("dp06d_acceptance.py\").write", code)

    def test_the_workflow_runs_only_on_the_validation_branch_or_by_hand_and_cleans_up(self):
        self.assertIn("validation/dp06d-monitor", self.workflow)
        self.assertIn("workflow_dispatch", self.workflow)
        self.assertNotIn("pull_request", self.workflow)
        self.assertIn("python3 infra/dp06d_monitor_acceptance.py", self.workflow)
        self.assertIn("--cleanup-claim", self.workflow)
        self.assertIn("tests/dp06d_monitor_tooling_check.py", self.workflow)
        self.assertIn("contents: read", self.workflow)


if __name__ == "__main__":
    unittest.main()
