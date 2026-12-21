"""DP-06C acceptance tooling self-check. stdlib only, no Docker, no database, no network:

    python3 -m unittest -q tests/dp06c_tooling_check.py        (or: python -m pytest tests/dp06c_tooling_check.py)

The file name keeps it out of default pytest collection: `infra/` is not part of the `checks` image, and these checks gate
the acceptance job itself (its first step). They run the REAL scenario code (`Acceptance`) against a simulated backend
that follows the documented semantics of the operational endpoints, and then break the simulation on purpose to prove
that the acceptance fails, rather than passes, when something is wrong, skipped or left behind.
"""

import ast
import importlib.util
import json
import os
import re
import shutil
import subprocess
import threading
import time
import unittest
from types import SimpleNamespace
from fnmatch import fnmatch
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("dp06c_acceptance", ROOT / "infra/dp06c_acceptance.py")
acc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acc)

VA = "synthetic-" + "a" * 64 + "-" + "1" * 64
VB = "synthetic-" + "b" * 64 + "-" + "1" * 64
LOCAL = ("localhost", "127.0.0.1", "[::1]")
STATUSES = ("passed", "failed", "errored", "skipped", "not_executed", "unavailable")
ENVELOPE = {"error": {"code": "DATA_UNAVAILABLE", "message": "Analytics are temporarily unavailable.", "request_id": "f" * 32}}


class FakeBackend:
    """A deterministic stand-in for DockerBackend. Time is virtual; the light identity probe lags 6 s and the evidence
    probe up to 30 s, like the real caches. `flaws` switches in deliberate defects."""

    secrets = ["s3cret-" + "0123456789abcdef" * 2]

    def __init__(self, flaws=()):
        self.flaws, self.t, self.lock = set(flaws), 0.0, threading.Lock()
        self.calls, self.published, self.evidence, self.lag = [], None, None, 0
        self.down_at = self.up_at = None
        self.cleanup_calls, self.claimed, self.destroyed = 0, False, False
        self.fingerprint_before = {"containers": ["x y"]}
        self.identity = "2026|0|true"

    # -- clock
    def now(self):
        return self.t

    def sleep(self, seconds):
        with self.lock:
            self.t += seconds
        time.sleep(0.001)

    # -- lifecycle
    def preflight(self):
        config = {"name": "evil" if "wrong_project" in self.flaws else "dp06c-ab12",
                  "services": {"api": {"volumes": [{"type": "bind", "source": "/lab"}]}, "db": {"image": "postgres:16-alpine@sha256:abc"},
                               "checks": {"image": "dp06c-ab12/warehouse:checks"}},
                  "volumes": {"pgdata": {"external": True} if "external_volume" in self.flaws else {}}}
        if "published_port" in self.flaws:
            config["services"]["api"]["ports"] = [{"published": "8000"}]
        return {"compose_version": (2, 27), "config": config, "run": "ab12", "lab_dir": "/lab",
                "leftovers": ["old-container"] if "dirty_start" in self.flaws else []}

    def claim(self):
        if "claim_collision" in self.flaws:
            raise RuntimeError("resources with this run's names already exist")
        self.claimed = True

    def build(self):
        self.calls.append("build")
        if "secret_exception" in self.flaws:
            raise RuntimeError(f"build failed: PGPASSWORD={self.secrets[0]}")
    def up_db(self): self.calls.append("up_db")
    def apply_sql(self): self.calls.append("sql")
    def start_api(self): self.calls.append("api")
    def wait_api(self, seconds): return True

    def driver(self, name):
        self.calls.append(f"driver {name}")
        variants = {"skipped_driver": (0, "1 skipped in 0.01s", ""), "driver_exit": (1, "1 passed in 0.5s", ""),
                    "two_tests": (0, "2 passed in 0.5s", ""), "driver_failed_line": (0, "FAILED tests/x\n1 passed in 0.5s", ""),
                    "driver_stdout_tail": (0, "1 passed in 0.5s\nsomething else", ""),
                    "leaky_driver": (1, "boom " + self.secrets[0], "token " + self.secrets[0])}
        for flaw, answer in variants.items():
            if flaw in self.flaws:
                return answer
        if "stderr_noise" in self.flaws:  # Compose progress and warnings on stderr must not matter
            self.published = VA if name == "A" else VB
            self.lag, self.evidence = 6, (VA if name == "A" else self.evidence)
            return 0, ".\n1 passed, 1 warning in 41.2s\n", " Container dp06c-ab12-db-1 Running\nWARN[0000] a warning\n"
        self.published = VA if name == "A" else VB
        self.lag = 6  # status responses that still lack evidence for the new publication
        if name == "A":
            self.evidence = VA
        return 0, "1 passed in 41.2s", ""

    def contract_probe(self):
        paths = ["/api/v1/dataset", "/api/v1/summary"]
        if "bad_contract" in self.flaws:
            return {"exit": 1, "documented": paths, "covered": paths, "operations_mode": "disabled",
                    "failures": ["/api/v1/summary: schema violation"]}
        report = {"exit": 3 if "probe_exit" in self.flaws else 0, "documented": paths,
                  "covered": paths[:1] if "uncovered_path" in self.flaws else paths, "failures": []}
        if "ops_mode_missing" not in self.flaws:
            report["operations_mode"] = "enabled" if "ops_enabled" in self.flaws else "disabled"
        return report

    def stop_db(self):
        self.calls.append("stop_db")
        if "stop_fails" in self.flaws:
            raise RuntimeError("docker compose stop failed")
        self.down_at, self.up_at = self.t, None

    def start_db(self):
        self.calls.append("start_db")
        self.up_at, self.down_at = self.t, None

    def api_identity(self):
        return self.identity if "restarted" not in self.flaws or not self.up_at else "2027|1|true"

    def api_ports(self): return "{}"

    def api_logs(self):
        lines = ['INFO:     Started server process [1]',
                 json.dumps({"level": "INFO", "logger": "datapilot.access", "message": "request", "route": "/api/v1/dataset", "status": 200}),
                 json.dumps({"level": "ERROR", "logger": "backend.observability", "message": "readiness probe failure=OperationalError"})]
        if "secret_logged" in self.flaws:
            lines.append(json.dumps({"level": "INFO", "message": "dsn password=" + self.secrets[0]}))
        if "secret_cut_by_truncation" in self.flaws:  # malformed line whose credential straddles the 80-character diagnostic cut
            lines.append("x" * 60 + self.secrets[0])
        if "unexpected_error" in self.flaws:
            lines.append(json.dumps({"level": "ERROR", "message": "request_id=1 failure=KeyError"}))
        if "plain_line" in self.flaws:
            lines.append("garbage that is neither json nor uvicorn")
        return "\n".join(lines)

    def cleanup(self):
        self.cleanup_calls += 1
        self.destroyed = self.destroyed or self.claimed  # only an owned run may remove anything
        return ["dp06c-ab12_pgdata"] if "leftover" in self.flaws and self.claimed else []

    def fingerprint(self):
        return {"containers": ["x y", "extra"]} if "touched_active" in self.flaws else {"containers": ["x y"]}

    # -- the API, as the real one behaves
    def light_state(self):
        """(database ok, publication) as the identity probe reports it now: it notices an outage and a recovery within 6 s / 5 s."""
        if self.down_at is not None and self.t - self.down_at >= 6:
            return False, None
        if self.up_at is not None and self.t - self.up_at < 5:
            return False, None
        return True, self.published

    def evidence_state(self, version):
        """(availability, evidence version shown) following the identity-matching rule."""
        if self.down_at is not None and self.t - self.down_at >= 6:
            return ("publication_unobserved" if self.t - self.down_at < 36 else "unobserved"), None
        if self.up_at is not None and ("never_recovers" in self.flaws or self.t - self.up_at < 20):
            return "unobserved", None
        if self.evidence is None:
            return "unobserved", None
        if self.evidence != version:
            if "leak" in self.flaws:
                return "retained", self.evidence  # evidence of the previous publication reported as current
            self.lag -= 1
            if self.lag > 0:
                return "publication_changed", None
            self.evidence = version
        return "retained", self.evidence

    def http(self, path, headers=None):
        headers = {k.lower(): v for k, v in (headers or {}).items()}
        route, _, query = path.partition("?")
        if route in ("/livez", "/readyz", "/metrics", "/ops/status"):
            host = headers.get("host", "localhost:8000").split(":")[0].lower()
            if host not in LOCAL or "origin" in headers or "forwarded" in headers or any(h.startswith("x-forwarded-") for h in headers):
                return 404, {}, json.dumps({"error": {"code": "NOT_FOUND"}})
            if query:
                return 422, {}, json.dumps({"error": {"code": "VALIDATION_ERROR"}})
        ok, version = self.light_state()
        if route == "/livez":
            return (500 if "livez_down" in self.flaws and self.down_at is not None else 200), {}, json.dumps({"status": "alive"})
        if route == "/api/v1/dataset":
            if not ok and "analytics_ok_when_down" not in self.flaws:
                return 503, {"x-request-id": "f" * 32}, json.dumps(ENVELOPE)
            return 200, {"x-request-id": "e" * 32}, json.dumps({"dataset_version": version})
        publication = "observed" if version else ("missing" if ok else "unknown")
        ready = ok and version is not None
        if "never_not_ready" in self.flaws:
            ready = True
        if route == "/readyz":
            body = {"status": "ready" if ready else "not_ready", "checks": {"database": "ok" if ok else "failed", "publication": publication}, "optional": {}}
            return (200 if ready else 503), {}, json.dumps(body)
        availability, shown = self.evidence_state(version)
        retained = availability == "retained"
        if route == "/metrics":
            lines = [f"datapilot_ready {int(ready)}", f"datapilot_database_up {int(ok)}", f"datapilot_publication_observed {int(version is not None)}",
                     f"datapilot_database_errors_total {5 if self.down_at is not None or self.up_at is not None else 0}",
                     "datapilot_observability_errors_total " + ("2" if "internal_errors" in self.flaws else "0")]
            lines += [f'datapilot_quality_evidence_state{{state="{s}"}} {int(s == availability)}' for s in ("retained", availability)]
            if version:
                lines.append("datapilot_publication_published_timestamp_seconds 1.7e9")
            if shown is not None:
                lines += [f'datapilot_quality_checks{{status="{s}"}} {3 if s == "passed" else 0}' for s in STATUSES]
            if retained:
                lines.append("datapilot_pipeline_last_run_duration_seconds 41.5")
            return 200, {}, "\n".join(lines) + "\n"
        run = {"duration_seconds": 41.5} if retained else None
        return 200, {}, json.dumps({
            "readiness": {"status": "ready" if ready else "not_ready"},
            "publication": {"evidence": "observed", "dataset_version": version, "source": "synthetic"} if version else {"evidence": "unavailable"},
            "quality": {"evidence": "historical" if retained else "unavailable", "availability": availability, "dataset_version": shown,
                        "by_status": {"passed": 3, "failed": 0} if shown else None},
            "pipeline": {"evidence": "historical" if retained else "unavailable", "dataset_version": shown if retained else None, "last_run": run},
            "components": {"forecasting_lab": "missing", "copilot": "not_activated"}})


class Helpers(unittest.TestCase):
    def test_metrics_parsing_and_lookup(self):
        m = acc.parse_metrics('# HELP a x\n# TYPE a gauge\na 1\nb{k="v",l="w\\"q"} 2.5\nb{k="z"} 3\n')
        self.assertEqual(acc.metric(m, "a"), 1.0)
        self.assertEqual(acc.metric(m, "b", k="z"), 3.0)
        self.assertIsNone(acc.metric(m, "b", k="nope"))
        self.assertNotIn("# HELP", " ".join(m))

    def test_log_scan(self):
        ok = 'INFO:     up\n{"level":"INFO","route":"/x","message":"request"}\n{"level":"ERROR","message":"readiness probe failure=OperationalError"}\n'
        self.assertEqual(acc.scan_logs(ok, ["pw"]), ([], [], []))
        self.assertEqual(len(acc.scan_logs('{"route":"/x?a=1","message":"m"}\nnot json\n{broken\n', [])[0]), 3)
        self.assertEqual(acc.scan_logs("INFO:     Traceback (most recent)\nuse pw here\n", ["pw"])[1], ["Traceback", "secret value"])
        unexpected = acc.scan_logs('{"level":"ERROR","message":"failure=KeyError"}\nERROR:    boom\n', [])[2]
        self.assertEqual(len(unexpected), 2)

    def test_log_scan_accepts_matched_lab_artifact_errors(self):
        for endpoint in ("comparison", "backtest"):
            with self.subTest(endpoint=endpoint):
                request_id = "a" * 32
                error = {"level": "ERROR", "logger": "backend.main",
                         "message": f"request_id={request_id} failure=InvalidArtifact"}
                access = {"level": "INFO", "logger": "datapilot.access", "message": "request", "outcome": "response",
                          "request_id": request_id, "method": "GET", "status": 503,
                          "route": f"/api/v1/forecasting-lab/{endpoint}"}
                logs = "\n".join(map(json.dumps, (error, access)))
                self.assertEqual(acc.scan_logs(logs, []), ([], [], []))
                self.assertEqual(acc.scan_logs(logs, [request_id])[1], ["secret value", "secret value"])

    def test_log_scan_rejects_unmatched_or_unrelated_lab_errors(self):
        request_id = "a" * 32
        error = {"level": "ERROR", "logger": "backend.main",
                 "message": f"request_id={request_id} failure=InvalidArtifact"}
        access = {"level": "INFO", "logger": "datapilot.access", "message": "request", "outcome": "response",
                  "request_id": request_id, "method": "GET", "status": 503,
                  "route": "/api/v1/forecasting-lab/comparison"}
        cases = (
            (error, None),
            (error, {**access, "request_id": "b" * 32}),
            (error, {**access, "request_id": None}),
            (error, {**access, "route": "/api/v1/dataset"}),
            (error, {**access, "status": 500}),
            (error, {**access, "method": "POST"}),
            (error, {**access, "logger": "backend.main"}),
            (error, {**access, "outcome": "failed"}),
            ({**error, "logger": "backend.observability"}, access),
            ({**error, "level": "CRITICAL"}, access),
            ({**error, "message": "failure=InvalidArtifact"}, access),
            ({**error, "message": f"request_id={request_id} failure=KeyError"}, access),
        )
        for record, response in cases:
            with self.subTest(record=record, response=response):
                logs = "\n".join(map(json.dumps, filter(None, (record, response))))
                self.assertEqual(acc.scan_logs(logs, []), ([], [], [record["message"]]))

    def test_isolation_rules(self):
        good = {"name": "dp06c-ab", "services": {"api": {"volumes": [{"type": "bind", "source": "/lab"}]}, "db": {"image": "postgres:16-alpine@sha256:1"},
                             "s": {"image": "dp06c-ab-api"}}}
        self.assertEqual(acc.isolation_problems(good, "ab", "/lab"), [])
        bad = {"name": "dp06c-ab", "services": {"api": {"ports": [1], "volumes": [{"type": "bind", "source": "./artifacts/forecasting-lab"}]},
                            "x": {"image": "datapilot-warehouse:silver"}}}
        self.assertEqual(len(acc.isolation_problems(bad, "ab", "/lab")), 3)

    def test_registry_treats_unevaluated_and_unregistered_as_failures(self):
        r = acc.Registry(("a", "b"))
        r.check("a", True)
        self.assertIn("mandatory assertion not evaluated: b", r.problems())
        r.check("b", False, "why")
        r.check("zzz", True)
        self.assertEqual(sorted(p.split(":")[0] for p in r.problems()), ["b", "unregistered assertion"])

    def test_leakage_rules(self):
        def sample(**over):
            s = {"status": {"publication": {"dataset_version": "B"}, "quality": {"availability": "retained", "dataset_version": "B"},
                            "pipeline": {"dataset_version": "B", "last_run": {"duration_seconds": 1}}},
                 "metrics": acc.parse_metrics('datapilot_quality_evidence_state{state="retained"} 1\ndatapilot_pipeline_last_run_duration_seconds 1\n')}
            s["status"]["quality"].update(over.get("quality", {}))
            s["status"]["pipeline"].update(over.get("pipeline", {}))
            return s
        self.assertEqual(acc.violations(sample()), [])
        self.assertTrue(acc.violations(sample(quality={"dataset_version": "A"})))
        self.assertTrue(acc.violations(sample(pipeline={"dataset_version": "A"})))
        stale = sample(quality={"availability": "publication_changed", "dataset_version": None})
        stale["metrics"] = acc.parse_metrics('datapilot_quality_evidence_state{state="publication_changed"} 1\n'
                                             'datapilot_quality_evidence_state{state="retained"} 0\n'
                                             'datapilot_pipeline_last_run_duration_seconds 1\n')
        self.assertTrue(acc.violations(stale))  # pipeline duration still exported while evidence is not retained: caught via metrics
        stale["metrics"] = {}
        stale["status"]["pipeline"]["last_run"] = None
        self.assertEqual(acc.violations(stale), [])

    def test_redaction_masks_whole_credentials_and_fragments_cut_by_truncation(self):
        secret = "s3cret-" + "0123456789abcdef" * 2
        self.assertEqual(acc.redact(f"a {secret} b", [secret]), f"a {acc.MASK} b")
        self.assertNotIn(secret[:20], acc.redact("tail " + secret[:25], [secret]))
        self.assertNotIn(secret[-20:], acc.redact(secret[-25:] + " head", [secret]))
        self.assertEqual(acc.redact("nothing here", [secret]), "nothing here")

    def test_registry_never_prints_or_returns_a_credential(self):
        secret = "k" * 40
        registry = acc.Registry(("x",), [secret])
        import contextlib
        import io
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            registry.check("x", False, f"detail {secret} and {secret[:30]}")
        self.assertNotIn(secret[:20], out.getvalue())
        self.assertNotIn(secret[:20], "".join(registry.problems()))

    def test_driver_result_is_decided_by_exit_code_and_a_single_stdout_summary(self):
        ok = acc.driver_passed
        self.assertTrue(ok(0, ".\n1 passed in 3.20s\n"))
        self.assertTrue(ok(0, "1 passed, 2 warnings in 3.20s"))
        self.assertTrue(ok(0, "== 1 passed in 3.2s (0:00:03) =="))
        for code, out in ((1, "1 passed in 3s"), (0, "1 skipped in 3s"), (0, "2 passed in 3s"), (0, "1 failed in 3s"), (0, "1 passed, 1 skipped in 3s"),
                          (0, "no tests ran in 0.1s"), (0, ""), (0, "SKIPPED [1] x: y\n1 passed in 3s"), (0, "1 passed in 3s\nContainer Running"),
                          (0, "1 error in 3s")):
            self.assertFalse(ok(code, out), (code, out))

    def test_clean_environment_drops_compose_configuration_and_keeps_docker_connection(self):
        env = acc.clean_environment({"COMPOSE_FILE": "x", "compose_profiles": "y", "COMPOSE_ENV_FILES": "z", "DOCKER_HOST": "tcp://h", "PATH": "/bin",
                                     "POSTGRES_PASSWORD": "inherited"}, {"POSTGRES_PASSWORD": "generated"})
        self.assertEqual(env, {"DOCKER_HOST": "tcp://h", "PATH": "/bin", "POSTGRES_PASSWORD": "generated"})

    def test_isolation_rejects_a_foreign_project_name_and_external_resources(self):
        base = {"name": "dp06c-ab", "services": {"api": {}}, "volumes": {"pgdata": {}}}
        self.assertEqual(acc.isolation_problems(base, "ab", "/lab"), [])
        self.assertEqual(len(acc.isolation_problems({**base, "name": "datapilot"}, "ab", "/lab")), 1)
        self.assertEqual(len(acc.isolation_problems({**base, "volumes": {"pgdata": {"external": True}}}, "ab", "/lab")), 1)


class Scenario(unittest.TestCase):
    def execute(self, *flaws, patch=None):
        backend = FakeBackend(flaws)
        original = (acc.READY_WITHIN, acc.TRANSITION_WITHIN)
        problems = acc.execute(backend)
        self.assertGreaterEqual(backend.cleanup_calls, 1, "cleanup must run on every path")
        return backend, problems

    def test_a_correct_system_passes_and_evaluates_every_mandatory_assertion(self):
        backend, problems = self.execute()
        self.assertEqual(problems, [])
        self.assertEqual(backend.calls[:5], ["build", "up_db", "sql", "api", "driver A"])
        self.assertIn("stop_db", backend.calls)
        self.assertLess(backend.calls.index("driver B"), backend.calls.index("stop_db"))
        self.assertLess(backend.calls.index("stop_db"), backend.calls.index("start_db"))

    def expect(self, flaw, *names):
        _, problems = self.execute(flaw)
        text = "\n".join(problems)
        self.assertTrue(problems, f"{flaw} must fail the acceptance")
        for name in names:
            self.assertIn(name, text, f"{flaw}: expected {name} in {problems}")

    def test_cross_publication_evidence_fails(self): self.expect("leak", "b.no_leakage")
    def test_skipped_driver_fails(self): self.expect("skipped_driver", "driver.a")
    def test_contract_failure_fails(self): self.expect("bad_contract", "a.contract")
    def test_uncovered_contract_path_fails(self): self.expect("uncovered_path", "a.contract")
    def test_liveness_loss_fails(self): self.expect("livez_down", "loss.livez_always")
    def test_readiness_that_never_degrades_fails(self): self.expect("never_not_ready", "loss.readyz_503")
    def test_analytics_that_ignore_the_outage_fail(self): self.expect("analytics_ok_when_down", "loss.analytics_503")
    def test_recovery_that_restarts_the_api_fails(self): self.expect("restarted", "recover.no_restart")
    def test_evidence_that_never_returns_fails(self): self.expect("never_recovers", "recover.evidence")
    def test_published_host_port_fails_preflight(self): self.expect("published_port", "preflight.isolation")
    def test_dirty_start_fails_preflight(self): self.expect("dirty_start", "preflight.clean_start")
    def test_secret_in_logs_fails(self): self.expect("secret_logged", "logs.no_secrets")
    def test_unexpected_error_line_fails(self): self.expect("unexpected_error", "logs.no_unexpected_errors")
    def test_unstructured_log_line_fails(self): self.expect("plain_line", "logs.well_formed")
    def test_internal_telemetry_errors_fail(self): self.expect("internal_errors", "observability.no_internal_errors")
    def test_leftover_resource_fails(self): self.expect("leftover", "cleanup.complete")
    def test_touching_the_active_environment_fails(self): self.expect("touched_active", "cleanup.fingerprint_unchanged")

    def test_compose_stderr_noise_does_not_affect_the_driver_verdict(self):
        backend, problems = self.execute("stderr_noise")
        self.assertEqual(problems, [])

    def test_driver_exit_code_extra_tests_and_stdout_pollution_fail(self):
        for flaw in ("driver_exit", "two_tests", "driver_failed_line", "driver_stdout_tail"):
            self.expect(flaw, "driver.a")

    def test_contract_probe_exit_status_is_required_even_with_a_clean_report(self): self.expect("probe_exit", "a.contract")

    def test_enabled_or_missing_operations_mode_fails_contract_acceptance(self):
        self.expect("ops_enabled", "a.contract")
        self.expect("ops_mode_missing", "a.contract")

    def test_wrong_project_name_and_external_volume_fail_preflight(self):
        self.expect("wrong_project", "preflight.isolation")
        self.expect("external_volume", "preflight.isolation")

    def test_credentials_never_appear_in_any_returned_diagnostic(self):
        secret = FakeBackend.secrets[0]
        for flaw in ("leaky_driver", "secret_exception", "secret_logged", "secret_cut_by_truncation"):
            _, problems = self.execute(flaw)
            self.assertTrue(problems, flaw)
            for fragment in (secret, secret[:20], secret[-20:]):
                self.assertNotIn(fragment, "\n".join(problems), flaw)
        _, problems = self.execute("secret_exception")
        self.assertTrue(any(p.startswith("exception: RuntimeError") and acc.MASK in p for p in problems), problems)

    def test_a_dirty_start_or_failed_preflight_never_claims_or_destroys(self):
        for flaw in ("dirty_start", "published_port", "wrong_project"):
            backend, problems = self.execute(flaw)
            self.assertTrue(problems)
            self.assertFalse(backend.claimed, flaw)
            self.assertFalse(backend.destroyed, flaw)
            self.assertEqual(backend.calls, [], f"{flaw}: nothing may be built or started")

    def test_a_claim_collision_after_preflight_stops_before_any_mutation(self):
        backend, problems = self.execute("claim_collision")
        self.assertTrue(any("exception: RuntimeError" in p for p in problems))
        self.assertFalse(backend.destroyed)
        self.assertEqual(backend.calls, [])

    def test_a_clean_owned_run_is_the_only_kind_that_cleans_up(self):
        backend, problems = self.execute()
        self.assertEqual((problems, backend.claimed, backend.destroyed), ([], True, True))

    def test_an_exception_mid_scenario_fails_reports_it_and_still_cleans_up(self):
        backend, problems = self.execute("stop_fails")
        self.assertTrue(any(p.startswith("exception: RuntimeError") for p in problems))
        self.assertTrue(any("loss.readyz_503" in p or "not evaluated" in p for p in problems))  # nothing after the crash is credited

    def test_a_skipped_phase_cannot_pass(self):
        original = acc.Acceptance.access_restrictions
        acc.Acceptance.access_restrictions = lambda self: None
        try:
            _, problems = self.execute()
        finally:
            acc.Acceptance.access_restrictions = original
        self.assertTrue(any("mandatory assertion not evaluated: access.foreign_host" in p for p in problems))


MUTATING = {"rm", "rmi", "down", "up", "build", "run", "stop", "start", "exec", "kill", "prune", "create", "pull"}


class Recorder(acc.DockerBackend):
    """The REAL DockerBackend (commands, environment, ownership) with every `docker` call replaced by a scripted answer."""

    def __init__(self, existing=False, published_port=False):
        super().__init__()
        self.commands, self.existing = [], existing
        self.config = {"name": self.project, "services": {"api": {"volumes": [{"type": "bind", "source": self.lab_dir}]},
                                                          "db": {"image": "postgres:16-alpine@sha256:abc"}}, "volumes": {}, "networks": {}}
        if published_port:
            self.config["services"]["api"]["ports"] = [{"published": "8000"}]

    def sh(self, *cmd, **kw):
        self.commands.append(cmd)
        out = ""
        if cmd[:3] == ("docker", "compose", "version"):
            out = "2.27.0\n"
        elif "config" in cmd:
            out = json.dumps(self.config)
        elif cmd[:3] == ("docker", "image", "inspect"):
            out = "sha256:active\n"
        elif cmd[:4] == ("docker", "ps", "-a", "--format"):
            out = "active-container datapilot-warehouse:silver\n"
        elif self.existing and "--filter" in cmd:
            out = "pre-existing-id\n"
        return SimpleNamespace(stdout=out, stderr="", returncode=0)

    def mutations(self):
        return [c for c in self.commands if MUTATING & set(c)]


class Docker(unittest.TestCase):
    def backend(self, **kw):
        backend = Recorder(**kw)
        self.addCleanup(shutil.rmtree, backend.lab_dir, True)
        self.addCleanup(shutil.rmtree, backend.work, True)
        return backend

    def test_every_compose_call_uses_the_explicit_empty_env_file_and_the_unique_project(self):
        backend = self.backend()
        backend.dc("ps")
        command = backend.commands[-1]
        self.assertEqual(command[:5], ("docker", "compose", "--env-file", backend.env_file, "-p"))
        self.assertEqual(command[5], backend.project)
        self.assertTrue(os.path.isfile(backend.env_file) and os.path.getsize(backend.env_file) == 0)
        self.assertFalse(os.path.abspath(backend.env_file).startswith(str(acc.ROOT)), "the empty file must not live in the repository")

    def test_inherited_compose_configuration_and_passwords_never_reach_children(self):
        saved = dict(os.environ)
        self.addCleanup(lambda: (os.environ.clear(), os.environ.update(saved)))
        os.environ.update({"COMPOSE_FILE": "/elsewhere.yaml", "COMPOSE_PROJECT_NAME": "datapilot", "COMPOSE_ENV_FILES": "/x.env",
                           "COMPOSE_PROFILES": "tools", "DOCKER_HOST": "tcp://ci:2375", "POSTGRES_PASSWORD": "inherited"})
        backend = self.backend()
        self.assertFalse([k for k in backend.env if k.upper().startswith("COMPOSE_")])
        self.assertEqual(backend.env["DOCKER_HOST"], "tcp://ci:2375")
        self.assertNotEqual(backend.env["POSTGRES_PASSWORD"], "inherited")
        self.assertEqual(sorted(backend.secrets), sorted(backend.env[k] for k in acc.PASSWORDS))
        self.assertEqual({backend.env["DP06C_RUN"], backend.env["DP06C_LAB_DIR"]}, {backend.run_id, backend.lab_dir})

    def test_a_name_collision_is_reported_and_nothing_is_removed(self):
        backend = self.backend(existing=True)
        problems = acc.execute(backend)
        self.assertTrue(any("preflight.clean_start" in p for p in problems), problems)
        self.assertFalse(backend.owned)
        self.assertEqual(backend.mutations(), [], backend.mutations())

    def test_a_failed_isolation_preflight_removes_nothing(self):
        backend = self.backend(published_port=True)
        problems = acc.execute(backend)
        self.assertTrue(any("preflight.isolation" in p for p in problems), problems)
        self.assertEqual(backend.mutations(), [])

    def test_claim_refuses_when_something_appeared_after_preflight(self):
        backend = self.backend()
        backend.preflight()
        backend.existing = True
        with self.assertRaises(RuntimeError):
            backend.claim()
        backend.cleanup()
        self.assertEqual(backend.mutations(), [])

    def test_an_owned_run_removes_only_its_own_container_project_and_images(self):
        backend = self.backend()
        backend.claim()
        backend.cleanup()
        removed = [c for c in backend.mutations()]
        self.assertIn(("docker", "rm", "-f", backend.api), removed)
        compose = [c for c in removed if c[:2] == ("docker", "compose")]
        self.assertEqual(len(compose), 1)
        self.assertEqual(compose[0][2:5], ("--env-file", backend.env_file, "-p"))
        self.assertEqual(compose[0][5], backend.project)
        self.assertTrue(set(compose[0]) >= {"down", "-v", "--remove-orphans"})
        self.assertFalse(os.path.exists(backend.lab_dir) or os.path.exists(backend.work))

    def test_subprocess_failures_are_redacted(self):
        backend = acc.DockerBackend()
        self.addCleanup(shutil.rmtree, backend.lab_dir, True)
        self.addCleanup(shutil.rmtree, backend.work, True)
        secret = backend.secrets[0]
        original = acc.subprocess.run
        acc.subprocess.run = lambda *a, **k: subprocess.CompletedProcess(a, 1, "", "FATAL: password authentication failed " + "x" * 100 + secret)
        self.addCleanup(setattr, acc.subprocess, "run", original)
        with self.assertRaises(RuntimeError) as caught:
            backend.sh("docker", "compose", "up")
        self.assertNotIn(secret, str(caught.exception))
        self.assertNotIn(secret[:20], str(caught.exception))

    def test_a_probe_without_a_json_report_is_a_failure_not_a_pass(self):
        backend = self.backend()
        seen_cmd = []
        backend.sh = lambda *a, **k: seen_cmd.append(a) or SimpleNamespace(stdout="not json", stderr="", returncode=0)
        self.assertIsNone(backend.contract_probe())
        self.assertIn("--operations-mode=disabled", seen_cmd[-1])
        backend.sh = lambda *a, **k: SimpleNamespace(stdout='{"failures": [], "covered": [], "documented": []}', stderr="", returncode=2)
        self.assertEqual(backend.contract_probe()["exit"], 2)


class Static(unittest.TestCase):
    def test_every_script_parses(self):
        for name in ("infra/dp06c_acceptance.py", "infra/dp06c_contract_probe.py", "tests/dp06c_driver.py", "tests/dp06c_tooling_check.py"):
            ast.parse((ROOT / name).read_text(encoding="utf-8"), name)

    def test_driver_stays_out_of_default_collection_and_uses_the_real_publisher_with_synthetic_source(self):
        self.assertFalse(fnmatch("dp06c_driver.py", "test_*.py") or fnmatch("dp06c_tooling_check.py", "test_*.py"))
        source = (ROOT / "tests/dp06c_driver.py").read_text(encoding="utf-8")
        self.assertIn("from warehouse.gold import publish", source)
        self.assertIn("from test_silver import fixture", source)
        self.assertIn('"synthetic"', source)
        self.assertNotIn('"olist"', source)
        self.assertIn('os.environ["DP06C_PUBLICATION"]', source)  # unset means KeyError (fail), never skip

    def test_override_retags_every_fixed_image_clears_the_port_and_isolates_the_lab_mount(self):
        compose = (ROOT / "compose.yaml").read_text(encoding="utf-8")
        override = (ROOT / "infra/compose.dp06c-acceptance.yaml").read_text(encoding="utf-8")
        fixed = set(re.findall(r"^\s*image:\s*(\S+)", compose, re.M))
        self.assertEqual(fixed, {"datapilot-warehouse:bronze", "datapilot-warehouse:silver", "datapilot-warehouse:checks",
                                 "postgres:16-alpine@sha256:1a66d744c1b459e13b05a8fca341da84cb63383e99ce262210efee5a319d4551"},
                         "compose.yaml gained or lost a fixed image: update the acceptance override")
        retagged = re.findall(r"^\s+image:\s*(.+)$", override, re.M)
        self.assertEqual(sorted(retagged), sorted(f"dp06c-${{DP06C_RUN:?Set a unique run id}}/warehouse:{t}" for t in ("bronze", "silver", "checks")))
        self.assertIn("ports: !reset []", override)
        self.assertIn("source: ${DP06C_LAB_DIR:?", override)
        self.assertIn("target: /app/artifacts/forecasting-lab", override)
        self.assertNotIn("8000", override)

    def test_orchestrator_never_leaves_its_own_project_or_runs_broad_docker_commands(self):
        text = (ROOT / "infra/dp06c_acceptance.py").read_text(encoding="utf-8")
        tree = ast.parse(text)
        skip = {id(tree.body[0].value)}  # module docstring
        skip |= {id(n.value) for n in ast.walk(tree) if isinstance(n, ast.Assign) and getattr(n.targets[0], "id", "") == "FIXED_TAGS"}
        literals = [n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str) and id(n) not in skip
                    and not any(n is c for p in ast.walk(tree) if id(p) in skip for c in ast.walk(p))]
        for forbidden in ("prune", "system", "--all", "kill", "datapilot-warehouse", "8000:8000"):
            self.assertEqual([x for x in literals if forbidden in x], [], forbidden)
        self.assertNotIn(".env", literals, "the repository .env must never be named, let alone loaded")
        self.assertEqual([x for x in literals if x == "--env-file"], ["--env-file"])  # isolation REQUIRES the explicit empty file
        self.assertEqual(len(re.findall(r'"docker", "compose"', text)), 2)  # `compose version` and the project-scoped `dc`
        self.assertIn('"--env-file", self.env_file, "-p", self.project', text)
        # destructive commands only ever name the run's own container or its own images
        for line in re.findall(r'self\.sh\("docker", "(?:rm|rmi|stop)"[^\n]*', text):
            self.assertTrue("self.api" in line or "tag" in line, line)

    def test_workflow_is_restricted_read_only_pinned_and_separate_from_bronze(self):
        text = (ROOT / ".github/workflows/dp06c-acceptance.yml").read_text(encoding="utf-8")
        bronze = (ROOT / ".github/workflows/bronze.yml").read_text(encoding="utf-8")
        pin = re.search(r"uses: (actions/checkout@\w+ # v[\d.]+)", bronze).group(1)
        self.assertIn(f"uses: {pin}", text)
        self.assertRegex(text, r"(?m)^on:\n  push:\n    branches: \[validation/dp06c\]\n  workflow_dispatch:\n\npermissions:\n  contents: read\n")
        self.assertNotIn("pull_request", text)
        self.assertRegex(text, r"timeout-minutes: \d+")
        self.assertEqual(re.findall(r"run: (.+)", text), ["python3 -m unittest -q tests/dp06c_tooling_check.py", "python3 infra/dp06c_acceptance.py"])
        for forbidden in ("secrets.", "permissions: write", "docker login", "pull_request_target"):
            self.assertNotIn(forbidden, text)

    def test_compose_interpolates_only_variables_the_harness_generates(self):
        used = set(re.findall(r"\$\{([A-Za-z_][A-Za-z0-9_]*)", (ROOT / "compose.yaml").read_text(encoding="utf-8")))
        override = set(re.findall(r"\$\{([A-Za-z_][A-Za-z0-9_]*)", (ROOT / "infra/compose.dp06c-acceptance.yaml").read_text(encoding="utf-8")))
        self.assertEqual(used, set(acc.PASSWORDS), "compose.yaml uses a variable the harness does not set: inherited values could leak in")
        self.assertEqual(override, {"DP06C_RUN", "DP06C_LAB_DIR"})

    def test_every_mandatory_assertion_is_reachable_in_the_source(self):
        source = (ROOT / "infra/dp06c_acceptance.py").read_text(encoding="utf-8")
        for name in acc.MANDATORY:
            self.assertTrue(f'"{name}"' in source.split("MANDATORY = (")[1].split(")\n# Application")[0], name)
            stem = name.split(".")[0] + "." + name.split(".")[1] if False else name
            self.assertTrue(source.count(name) >= 2 or name.startswith(("driver.", "cleanup.")), f"{name} is declared but never evaluated")

    def test_checks_image_packages_operations_test_inputs_without_touching_production_stages(self):
        dockerfile = (ROOT / "infra/warehouse.Dockerfile").read_text(encoding="utf-8")
        context = (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
        checks = dockerfile.split("FROM silver AS checks")[1].split("FROM checks AS catalog-snapshot")[0]
        outside_checks = dockerfile.replace(checks, "")
        infra_copies = {source for line in checks.splitlines() if line.startswith("COPY ") and line.endswith(" ./infra/")
                        for source in line.split()[1:-1]}
        root_copies = {source for line in checks.splitlines() if line.startswith("COPY ") and line.endswith(" ./")
                       for source in line.split()[1:-1]}
        self.assertIn("!compose.yaml", context)
        self.assertIn("compose.yaml", root_copies)
        for path in ("infra/compose.operations.yaml", "infra/dp06c_contract_probe.py"):
            self.assertIn(f"!{path}", context, path)
            self.assertIn(path, infra_copies, path)
        for path in ("compose.yaml", "infra/compose.operations.yaml", "infra/dp06c_contract_probe.py"):
            self.assertEqual(dockerfile.count(path), 1, path)
            self.assertNotIn(path, outside_checks, path)
        for broad in ("!infra/*", "!infra/**", "!docs/*", "!docs/**"):
            self.assertNotIn(broad, context, broad)


class ContractProbe(unittest.TestCase):
    """Focused stdlib-only checks for infra/dp06c_contract_probe.py (DP-06E operations compatibility)."""

    ALL_GET_PATHS = (
        "/api/v1/dataset", "/api/v1/summary", "/api/v1/timeseries", "/api/v1/categories",
        "/api/v1/catalog", "/api/v1/catalog/objects", "/api/v1/catalog/objects/{object_id}", "/api/v1/catalog/lineage",
        "/api/v1/quality", "/api/v1/quality/checks", "/api/v1/quality/checks/{check_id}", "/api/v1/quality/evidence",
        "/api/v1/forecasting-lab/comparison", "/api/v1/forecasting-lab/backtest",
        "/api/v1/operations/health", "/api/v1/operations/pipeline",
    )

    def load_probe(self):
        import sys
        import types

        saved = {name: sys.modules.get(name) for name in ("yaml", "jsonschema")}
        if "yaml" not in sys.modules:
            fake_yaml = types.ModuleType("yaml")
            fake_yaml.safe_load = lambda stream: json.loads(stream.read())
            sys.modules["yaml"] = fake_yaml
        if "jsonschema" not in sys.modules:
            fake_js = types.ModuleType("jsonschema")

            class _Validator:
                def __init__(self, schema, format_checker=None):
                    self.schema = schema

                def iter_errors(self, instance):
                    if not isinstance(instance, dict):
                        yield SimpleNamespace(absolute_path=["root"])

            fake_js.Draft202012Validator = _Validator
            fake_js.FormatChecker = lambda: None
            sys.modules["jsonschema"] = fake_js
        try:
            probe_spec = importlib.util.spec_from_file_location("dp06c_contract_probe_test", ROOT / "infra/dp06c_contract_probe.py")
            module = importlib.util.module_from_spec(probe_spec)
            probe_spec.loader.exec_module(module)
            return module
        finally:
            for name, original in saved.items():
                if original is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = original

    def fake_contract(self, extra_paths=()):
        resp = {"content": {"application/json": {"schema": {"type": "object"}}}}
        paths = {}
        for path in (*self.ALL_GET_PATHS, *extra_paths):
            paths[path] = {"get": {"responses": {"200": resp, "404": resp, "503": resp}}}
        return {"openapi": "3.1.0", "paths": paths, "components": {"schemas": {}}}

    def run_probe(self, contract, server_enabled=False, probe_enabled=False, overrides=None):
        import io
        from unittest.mock import patch

        probe = self.load_probe()
        overrides = overrides or {}
        seen = []
        base_headers = {"x-request-id": "a" * 32, "cache-control": "no-store"}

        def fetcher(path, params=None, headers=None):
            headers = headers or {}
            seen.append((path, params, dict(headers)))
            if path in overrides:
                return overrides[path](path, params, headers)
            if path == "/openapi.json":
                return 200, base_headers, json.dumps(contract)
            if path == "/api/v1/dataset":
                return 200, base_headers, json.dumps({"default_range": {"start_date": "2018-01-01", "end_date": "2018-01-10"}})
            if path == "/api/v1/catalog/objects":
                return 200, base_headers, json.dumps({"items": [{"id": "gold.dataset"}]})
            if path == "/api/v1/quality/checks":
                return 200, base_headers, json.dumps({"items": [{"id": "dq.dbt.check_1"}]})
            if path in ("/api/v1/forecasting-lab/comparison", "/api/v1/forecasting-lab/backtest"):
                return 503, base_headers, json.dumps({"error": {"code": "DATA_UNAVAILABLE", "message": "Unavailable", "request_id": "a" * 32}})
            if path in probe.OPERATIONS_PATHS:
                origin = headers.get("Origin")
                if server_enabled and origin == probe.OPERATIONS_ORIGIN:
                    cors = {**base_headers, "access-control-allow-origin": origin, "access-control-expose-headers": "X-Request-ID"}
                    return 200, cors, json.dumps({"ok": True})
                return 404, base_headers, json.dumps({"error": {"code": "NOT_FOUND", "message": "No such route.", "request_id": "a" * 32}})
            return 200, base_headers, json.dumps({"ok": True})

        with patch("builtins.open", lambda *a, **k: io.StringIO(json.dumps(contract))):
            report = probe.run(contract_path="virtual.yaml", operations_enabled=probe_enabled, fetcher=fetcher)
        return report, seen, probe

    def test_default_disabled_operations_routes_require_404_and_full_coverage(self):
        report, seen, probe = self.run_probe(self.fake_contract(), server_enabled=False, probe_enabled=False)
        self.assertEqual(report["failures"], [])
        self.assertEqual(report["operations_mode"], "disabled")
        self.assertEqual(report["covered"], report["documented"])
        self.assertEqual(len(report["covered"]), len(self.ALL_GET_PATHS))
        for path in probe.OPERATIONS_PATHS:
            self.assertIn((path, None, {"Origin": probe.OPERATIONS_ORIGIN}), seen)

    def test_default_disabled_mode_fails_if_operations_route_answers_200(self):
        report, _, _ = self.run_probe(self.fake_contract(), server_enabled=True, probe_enabled=False)
        self.assertEqual(len(report["failures"]), 2)
        for path in ("/api/v1/operations/health", "/api/v1/operations/pipeline"):
            self.assertIn(f"{path}: status 200, expected 404", report["failures"])

    def test_enabled_operations_routes_require_200_with_trusted_origin_and_404_without_it(self):
        report, seen, probe = self.run_probe(self.fake_contract(), server_enabled=True, probe_enabled=True)
        self.assertEqual(report["failures"], [])
        self.assertEqual(report["operations_mode"], "enabled")
        self.assertEqual(report["covered"], report["documented"])
        for path in probe.OPERATIONS_PATHS:
            self.assertIn((path, None, {"Origin": probe.OPERATIONS_ORIGIN}), seen)
            self.assertIn((path, None, {}), seen)

    def test_enabled_mode_fails_when_disabled_missing_cors_or_missing_origin_admitted(self):
        disabled_report, _, _ = self.run_probe(self.fake_contract(), server_enabled=False, probe_enabled=True)
        for path in ("/api/v1/operations/health", "/api/v1/operations/pipeline"):
            self.assertIn(f"{path}: status 404, expected 200", disabled_report["failures"])

        base_headers = {"x-request-id": "a" * 32, "cache-control": "no-store"}
        no_cors_report, _, _ = self.run_probe(
            self.fake_contract(), server_enabled=True, probe_enabled=True,
            overrides={"/api/v1/operations/health": lambda p, q, h: (200, base_headers, json.dumps({"ok": True})) if h.get("Origin") else (404, base_headers, json.dumps({"error": {"code": "NOT_FOUND"}}))},
        )
        self.assertIn("/api/v1/operations/health: missing or mismatched Access-Control-Allow-Origin", no_cors_report["failures"])

        open_origin_report, _, _ = self.run_probe(
            self.fake_contract(), server_enabled=True, probe_enabled=True,
            overrides={"/api/v1/operations/pipeline": lambda p, q, h: (200, {**base_headers, "access-control-allow-origin": "http://localhost:5173", "access-control-expose-headers": "X-Request-ID"}, json.dumps({"ok": True}))},
        )
        self.assertIn("/api/v1/operations/pipeline: missing Origin returned 200, expected 404", open_origin_report["failures"])

    def test_uncovered_documented_get_path_still_fails(self):
        report, _, _ = self.run_probe(self.fake_contract(extra_paths=("/api/v1/operations/extra",)), server_enabled=False, probe_enabled=False)
        self.assertTrue(any("documented GET paths not exercised: ['/api/v1/operations/extra']" in f for f in report["failures"]), report["failures"])

    def test_cli_operations_mode_overrides_environment_and_rejects_unknown_flags(self):
        probe = self.load_probe()
        self.assertIsNone(probe.parse_operations_mode([]))
        self.assertFalse(probe.parse_operations_mode(["--operations-mode=disabled"]))
        self.assertTrue(probe.parse_operations_mode(["--operations-mode=enabled"]))
        with self.assertRaises(SystemExit):
            probe.parse_operations_mode(["--operations-mode=bogus"])


if __name__ == "__main__":
    unittest.main()
