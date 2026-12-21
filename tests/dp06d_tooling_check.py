"""DP-06D acceptance tooling self-check. stdlib only, no Docker, no database, no network:

    python3 -m unittest -q tests/dp06d_tooling_check.py        (or: python -m pytest tests/dp06d_tooling_check.py)

The file name keeps it out of default pytest collection (it gates the acceptance job, whose first step runs it). It runs the
REAL scenario code (`Acceptance`) against a simulated backend that follows the documented orchestrator and ledger semantics,
and then breaks the simulation on purpose to prove that the acceptance FAILS, rather than passes, when a guarantee is
violated, a scenario is skipped, or something is left behind. It cannot prove that the real services behave like the
simulation: that is what the first Docker run is for.
"""

import copy
import hashlib
import importlib.util
import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


acc = load("dp06d_acceptance", "infra/dp06d_acceptance.py")
drv = load("dp06d_driver", "tests/dp06d_driver.py")

REV = "9" * 64
ARCHIVES = {"a": "1" * 64, "b": "2" * 64, "u": "3" * 64, "v": "4" * 64}
SECRETS = ["ledger-" + "a" * 40, "loader-" + "b" * 40, "dbt-" + "c" * 40]
OWNER = "f" * 32


def text(path):
    return (ROOT / path).read_text(encoding="utf-8")


def uncommented(path):
    return "\n".join(line.split("#", 1)[0] for line in text(path).splitlines())


# ------------------------------------------------------------------ a simulated backend

class FakeBackend:
    """Orchestrator + ledger + Docker, simulated. Time is virtual. `flaws` switch in deliberate defects."""

    secrets = SECRETS
    project = "dp06d-test"

    def __init__(self, flaws=()):
        self.flaws, self.t = set(flaws), 0.0
        self.runs, self.attempts, self.pubs, self.dataset, self.evidence = [], [], [], None, None
        self.analytics = dict.fromkeys(acc.ANALYTICAL_TABLES)
        self.locks, self.containers, self.ingested, self.n, self.digest = set(), {}, set(), 0, 0
        self.calls, self.owned, self.fingerprint_before = [], False, {"containers": ["x y"]}
        self.config = copy.deepcopy(GOOD_CONFIG)
        if "bad_isolation" in self.flaws:
            self.config["services"]["db"]["ports"] = ["5432:5432"]

    # -- clock
    def now(self):
        return self.t

    def sleep(self, seconds):
        self.t += seconds
        for c in self.containers.values():
            if c["status"] == "running" and c.get("building") and self.t - c["building"] >= 20:
                self.publish(c)

    def sentinel(self):
        return "SENTINEL-feedface"

    # -- lifecycle
    def preflight(self):
        self.fingerprint_before = {"containers": ["x y"]}
        return {"compose_version": (2, 29), "config": self.config, "run": "test", "archive_dir": "/scratch/archive",
                "owner": OWNER, "leftovers": []}

    def claim(self):
        self.owned = True
        self.calls.append("claim")

    def record_preflight_rejection(self):
        self.calls.append("record_preflight_rejection")

    def build(self):
        self.calls.append("build")

    def up_db(self):
        self.calls.append("up_db")

    def apply_sql(self):
        self.calls.append("apply_sql")

    def archives(self):
        return dict(ARCHIVES)

    def sql_file(self, name):
        return (1, "boundary violated") if "boundary_fail" in self.flaws and "pipeline_boundary" in name else (0, "")

    def cleanup(self):
        self.calls.append("cleanup")
        return ["volume dp06d-test_pgdata"] if "leftover" in self.flaws else []

    def fingerprint(self):
        return {"containers": ["x y", "new"]} if "env_changed" in self.flaws else {"containers": ["x y"]}

    # -- observation
    def snapshot(self, analytics=True):
        return copy.deepcopy({"runs": self.runs, "attempts": self.attempts, "publications": self.pubs,
                              "dataset": self.dataset, "evidence": self.evidence, "analytics": self.analytics})

    def sessions(self):
        out = [{"usename": "datapilot_loader", "application_name": "psql", "wait_event_type": None}]  # the healthcheck
        for c in self.containers.values():
            live = c["status"] == "running" and c["phase"] != "new"
            if live:
                out.append({"usename": "datapilot_pipeline", "application_name": "datapilot-pipeline", "wait_event_type": None})
            if c.get("blocked") == "ingest" and live:
                out.append({"usename": "datapilot_loader", "application_name": "", "wait_event_type": "Lock"})
            if c.get("lingering") or (c.get("blocked") == "publish" and (live or "published.dim_date" in self.locks)):
                out.append({"usename": "datapilot_dbt", "application_name": "", "wait_event_type": "Lock"})
        return out

    def hold(self, table):
        outer = self

        class Held:
            def __enter__(self):
                outer.locks.add(table)
                return self

            def __exit__(self, *exc):
                outer.locks.discard(table)
                for c in list(outer.containers.values()):
                    outer.progress(c)

        return Held()

    # -- the orchestrator
    def launch(self, args, env=None):
        self.n += 1
        name = f"c{self.n}"
        self.containers[name] = {"args": args, "env": env or {}, "status": "running", "exit": None, "phase": "new", "run": None,
                                 "log": [], "started": self.t, "ended": None, "blocked": None}
        self.progress(self.containers[name])
        return name

    def event(self, c, event, **fields):
        c["log"].append(json.dumps({"event": event, **fields}, sort_keys=True, separators=(",", ":")))

    def end(self, c, code):
        c["lingering"] = "lingering_session" in self.flaws and c["blocked"] == "publish"
        c["status"], c["exit"], c["ended"], c["blocked"], c["building"] = "exited", code, self.t, None, None

    def attempt(self, run, stage, state, result=None, error=None):
        self.attempts = [a for a in self.attempts if not (a["run_id"] == run["run_id"] and a["stage"] == stage)]
        self.attempts.append({"run_id": run["run_id"], "stage": stage, "attempt": 1, "state": state, "result": result, "error_class": error})

    def finish_run(self, run, state, outcome=None, error=None, recovered=False):
        run.update(state=state, outcome=outcome, error_class=error, recovered=recovered, finished=True)

    def version(self, name):
        return f"synthetic-{ARCHIVES[name]}-{REV}"

    def recover(self, run):
        pub = next((p for p in self.pubs if p["run_id"] == run["run_id"]), None)
        if "no_recover" in self.flaws:
            return
        for a in self.attempts:
            if a["run_id"] == run["run_id"] and a["state"] == "running":
                a.update(state="succeeded", result="published") if pub else a.update(state="interrupted", error_class="orchestrator_lost")
        if pub and "commit_wins_unreconciled" not in self.flaws:
            self.finish_run(run, "succeeded", "published", recovered=True)
        elif "false_attribution" in self.flaws:
            self.finish_run(run, "succeeded", "published", recovered=True)
        else:
            self.finish_run(run, "interrupted", error="orchestrator_lost", recovered=True)

    def progress(self, c):
        if c["status"] != "running":
            return
        if c["phase"] == "new":
            archive = c["args"][2].rsplit("/", 1)[-1]
            if "PIPELINE_DEADLINE_S" in c["env"]:
                self.event(c, "config_error", variable="PIPELINE_DEADLINE_S" + (c["env"]["PIPELINE_DEADLINE_S"] if "echo_sentinel" in self.flaws else ""))
                return self.end(c, 2)
            if archive[:-4] not in ARCHIVES:
                self.event(c, "input_error")
                return self.end(c, 2)
            c["name"] = archive[:-4]
            if any(o is not c and o["status"] == "running" and o["phase"] != "new" for o in self.containers.values()):
                self.event(c, "busy")
                if "ledger_row_on_busy" in self.flaws:
                    self.runs.append(self.new_run(c))
                return self.end(c, 0 if "busy_exit_wrong" in self.flaws else 3)
            for run in [r for r in self.runs if r["state"] == "running"]:
                self.recover(run)
                self.event(c, "recovered", run=run["run_id"], state=run["state"])
            run = self.new_run(c)
            self.runs.append(run)
            c["run"], c["phase"] = run, "ingest"
            self.event(c, "run_started", run=run["run_id"], source="synthetic")
        run, name = c["run"], c["name"]
        if c["phase"] == "ingest":
            if "bronze.batches" in self.locks and name not in self.ingested:
                self.attempt(run, "ingest", "running")
                c["blocked"] = "ingest"
                return
            c["blocked"] = None
            self.attempt(run, "ingest", "succeeded", "already_loaded" if name in self.ingested else "loaded")
            self.ingested.add(name)
            run["batch_id"] = 1 + sorted(self.ingested).index(name)
            c["phase"] = "publish"
        if c["phase"] == "publish":
            if self.dataset and self.dataset["dataset_version"] == self.version(name) and "repeat_publishes" not in self.flaws:
                self.attempt(run, "publish", "succeeded", "already_current")
                self.finish_run(run, "succeeded", "already_current")
                if "publication_timestamp_rewritten" in self.flaws:
                    self.pubs[-1]["published_at"] = "rewritten"
                if "dataset_timestamp_rewritten" in self.flaws:
                    self.dataset["published_at"] = "rewritten"
                if "evidence_timestamp_rewritten" in self.flaws:
                    self.evidence["recorded_at"] = "rewritten"
                if "evidence_content_rewritten" in self.flaws:
                    self.evidence["record_sha256"] = "f" * 64
                if "analytical_rows_rewritten" in self.flaws:
                    self.analytics["fct_orders"]["sha256"] = "f" * 64
                return self.end(c, 0)
            self.attempt(run, "publish", "running")
            if "published.dim_date" in self.locks and "barrier_missing" not in self.flaws:
                c["blocked"] = "publish"
            else:
                c["building"], c["phase"] = self.t or 0.001, "building"

    def new_run(self, c):
        name = c["args"][2].rsplit("/", 1)[-1][:-4]
        return {"run_id": len(self.runs) + 1 + (1 if "ledger_row_on_busy" in self.flaws and c["phase"] == "new" and any(
            r["state"] == "running" for r in self.runs) else 0), "source": "synthetic", "archive_sha256": ARCHIVES[name],
            "definitions_revision": REV, "target_dataset_version": self.version(name), "state": "running", "outcome": None,
            "error_class": None, "recovered": False, "batch_id": None, "cancel_requested": False, "finished": False}

    def publish(self, c):
        run, name = c["run"], c["name"]
        self.digest += 1
        digest = hashlib.sha256(str(self.digest if "evidence_stale" not in self.flaws or not self.pubs else 1).encode()).hexdigest()
        self.record_publication(run, digest)
        if "history_rewritten" in self.flaws and len(self.pubs) > 1:
            self.pubs[0]["evidence_digest"] = digest
        self.attempt(run, "publish", "succeeded", "published")
        self.finish_run(run, "succeeded", "published")
        c["phase"] = "done"
        self.event(c, "run_finished", run=run["run_id"], state="succeeded", exit=0)
        self.end(c, 0)

    def record_publication(self, run, digest):
        self.dataset = {"batch_id": run["batch_id"], "dataset_version": run["target_dataset_version"],
                        "source": "synthetic", "published_at": self.t}
        self.evidence = {"dataset_version": run["target_dataset_version"], "evidence_digest": digest,
                         "recorded_at": self.t, "record_sha256": digest}
        self.analytics = {table: {"rows": 1, "sha256": digest} for table in acc.ANALYTICAL_TABLES}
        self.pubs.append({"run_id": run["run_id"], "attempt": 1, "dataset_version": run["target_dataset_version"],
                          "batch_id": run["batch_id"], "evidence_digest": digest, "published_at": self.t})

    def exit_code(self, name, timeout):
        c = self.containers[name]
        if c["status"] == "running":
            run = c["run"]
            if c.get("building"):
                self.t += 20
                self.publish(c)
            elif c["blocked"] == "publish" and run["cancel_requested"]:
                self.attempt(run, "publish", "cancelled")
                self.finish_run(run, "failed" if "cancel_wrong_state" in self.flaws else "cancelled", error="timeout" if "cancel_wrong_state" in self.flaws else None)
                if "cancel_changes_publication" in self.flaws:
                    self.dataset = dict(self.dataset, dataset_version="other")
                self.end(c, 4)
            elif c["blocked"] == "publish" and "PIPELINE_PUBLISH_TIMEOUT_S" in c["env"]:
                self.attempt(run, "publish", "timed_out", error="timeout")
                self.finish_run(run, "failed", error="timeout")
                if "timeout_attributed" in self.flaws:
                    self.pubs.append({"run_id": run["run_id"], "attempt": 1, "dataset_version": "x", "batch_id": 1, "evidence_digest": "0" * 64})
                self.t += 25 + (200 if "timeout_slow" in self.flaws else 0)
                self.end(c, 1 if "timeout_wrong_exit" in self.flaws else 5)
            else:
                raise TimeoutError("a container did not exit")
        if "secret_in_logs" in self.flaws:
            c["log"].append(json.dumps({"event": "run_finished", "note": SECRETS[0]}))
        if "bad_event" in self.flaws:
            self.event(c, "internal_error", run=1)
        return c["exit"]

    def cli(self, args):
        if args[0] == "cancel":
            run = next((r for r in self.runs if r["run_id"] == int(args[1])), None)
            if run is None:
                return 8, json.dumps({"run_id": int(args[1]), "cancel": "not_found"}) + "\n"
            if run["state"] != "running":
                return 9, json.dumps({"run_id": run["run_id"], "cancel": "not_running"}) + "\n"
            run["cancel_requested"] = True
            return 0, json.dumps({"run_id": run["run_id"], "cancel": "recorded"}, separators=(", ", ": ")) + "\n"
        raise AssertionError(args)

    def state(self, name):
        c = self.containers[name]
        return {"status": c["status"], "exit_code": c["exit"] if c["exit"] is not None else 0,
                "duration": None if c["ended"] is None else c["ended"] - c["started"]}

    def logs(self, name):
        return "\n".join(self.containers[name]["log"]) + "\n"

    def top(self, name):
        c = self.containers[name]
        if c["status"] != "running":
            return None
        out = [{"pid": 1, "ppid": 0, "args": "python -m warehouse.pipeline run"}]
        if c.get("building"):
            out += [{"pid": 7, "ppid": 1, "args": "python -m warehouse.pipeline_stage publish 3 synthetic"},
                    {"pid": 9, "ppid": 7, "args": "python /usr/local/bin/dbt build --vars batch_id: 3"}]
        return out

    def kill(self, name):
        c = self.containers[name]
        if c.get("building") and self.flaws & {"commit_wins", "commit_wins_unreconciled"}:
            self.digest += 1
            self.record_publication(c["run"], f"{self.digest:064x}")
        if c.get("building"):
            c["blocked"] = None
        self.end(c, 137)
        c["blocked"] = "publish" if c["phase"] == "publish" else None  # a blocked backend lingers until its lock is released

    def host_alive(self, pids):
        return list(pids) if "survivor" in self.flaws else []

    def inspect(self, name):
        return {"pid_mode": "", "init": False, "privileged": False, "readonly": "writable_fs" not in self.flaws, "cap_drop": ["ALL"],
                "cap_add": None, "user": "65534:65534", "ports": {}, "network_mode": f"{self.project}_warehouse",
                "entrypoint": ["python", "-m", "warehouse.pipeline"],
                "env_names": ["PGHOST", "PGPASSWORD", "DBT_PASSWORD", "PIPELINE_PASSWORD"] + (["PIPELINE_TEST_MODE"] if "test_bypass" in self.flaws else []),
                "mounts": [{"destination": "/archive", "rw": False}, {"destination": "/tmp", "rw": True}]}

    def procs(self, name, disk_log=False):
        c = self.containers[name]
        stage = "ingest" if c["blocked"] == "ingest" else "publish"
        has = lambda **k: {"ledger": False, "loader": False, "dbt": False, **k}  # noqa: E731
        one = {"pid": 1, "ppid": 0, "dbt_build": False,
               "cmd": ("sh -c " if "not_pid1" in self.flaws else "") + "python -m warehouse.pipeline run --archive /archive/u.zip --source synthetic",
               "owner_uid": 65534 if "pid1_readable" in self.flaws else 0, "environ_readable": "pid1_readable" in self.flaws,
               "names": [], "has": has()}
        own = {"loader": stage == "ingest", "dbt": stage == "publish", "ledger": "ledger_leak" in self.flaws}
        out = [one, {"pid": 7, "ppid": 1, "dbt_build": False, "cmd": f"python -m warehouse.pipeline_stage {stage} 1",
                     "owner_uid": 65534, "environ_readable": True,
                     "names": ["PGPASSWORD"], "has": has(**own), "verified": ["PGPASSWORD" if stage == "ingest" else "DBT_PASSWORD"]}]
        if c.get("building") and "dbt_absent" not in self.flaws:
            out.append({"pid": 9, "ppid": 1 if "dbt_unrelated" in self.flaws else 7, "dbt_build": True,
                        "cmd": "python /usr/local/bin/dbt build", "owner_uid": 65534, "environ_readable": True,
                        "names": ["DBT_ENV_SECRET_PASSWORD"], "has": has(dbt=True),
                        "verified": [] if "dbt_missing_credential" in self.flaws else ["DBT_ENV_SECRET_PASSWORD"]})
        return {"procs": out, "dbt_log": {"complete": "dbt_log_truncated" not in self.flaws, "size": 99,
                                         "hits": {"ledger": int("dbt_log_leak" in self.flaws), "loader": 0, "dbt": 0}}}


LABELS = {acc.OWNER_LABEL: OWNER}
GOOD_CONFIG = {
    "name": "dp06d-test",
    "services": {
        "db": {"image": acc.DB_IMAGE, "labels": LABELS, "networks": {"warehouse": None},
               "volumes": [{"type": "volume", "source": "pgdata", "target": "/var/lib/postgresql/data", "volume": {}},
                           {"type": "bind", "source": str(ROOT / "infra/bronze.sql"), "target": "/docker-entrypoint-initdb.d/10-bronze.sql",
                            "read_only": True, "bind": {"create_host_path": False}}]},
        "pipeline": {"image": "dp06d-test/warehouse:pipeline", "entrypoint": ["python", "-m", "warehouse.pipeline"], "init": False,
                     "labels": LABELS, "profiles": ["pipeline"], "depends_on": {"db": {"condition": "service_healthy", "required": True}},
                     "build": {"context": str(ROOT), "dockerfile": "infra/warehouse.Dockerfile", "target": "silver", "labels": LABELS},
                     "user": "65534:65534", "read_only": True, "cap_drop": ["ALL"], "security_opt": ["no-new-privileges:true"],
                     "environment": {"PGHOST": "db", "PGPASSWORD": "l", "DBT_PASSWORD": "d", "PIPELINE_PASSWORD": "p"},
                     "networks": {"warehouse": None},
                     "volumes": [{"type": "bind", "source": "/scratch/archive", "target": "/archive", "read_only": True},
                                 {"type": "tmpfs", "target": "/tmp", "tmpfs": {"size": 268435456}}]}},
    "networks": {"warehouse": {"internal": True, "name": "dp06d-test_warehouse", "labels": LABELS},
                 "api": {"name": "dp06d-test_api"}},
    "volumes": {"pgdata": {"name": "dp06d-test_pgdata", "labels": LABELS}}}


def run_acceptance(*flaws, backend=None):
    backend = backend or FakeBackend(flaws)
    with mock.patch("builtins.print"):
        problems, acceptance = acc.execute(backend)
    return problems, acceptance, backend


# ------------------------------------------------------------------ tests

class Scenario(unittest.TestCase):
    def test_a_correct_orchestrator_passes_with_every_mandatory_assertion_evaluated(self):
        problems, acceptance, backend = run_acceptance()
        self.assertEqual([], problems)
        self.assertEqual(set(acc.MANDATORY), set(acceptance.r.results))
        self.assertTrue(all(ok for ok, _ in acceptance.r.results.values()))
        self.assertEqual(["claim", "build", "up_db", "apply_sql"], backend.calls[:4])
        self.assertEqual("cleanup", backend.calls[-1])
        self.assertIn("PASSED", acc.report(problems, acceptance))
        self.assertIn("interrupted before commit", acceptance.facts["f2 outcome"])

    def test_the_race_tolerant_crash_accepts_a_commit_that_won_and_requires_it_to_be_reconciled(self):
        problems, acceptance, _ = run_acceptance("commit_wins")
        self.assertEqual([], problems)
        self.assertIn("attributed", acceptance.facts["f2 outcome"])
        self.assertFailed("commit_wins_unreconciled", "f2.reconciled_consistently", "inv.attribution_exact")

    def assertFailed(self, flaw, *names):
        problems, acceptance, backend = run_acceptance(flaw)
        text_ = "\n".join(problems)
        self.assertTrue(problems, flaw)
        for name in names:
            self.assertTrue(name in text_ or (name in acceptance.r.results and not acceptance.r.results[name][0]),
                            f"{flaw} did not fail {name}:\n{text_[:600]}")
        self.assertEqual("cleanup", backend.calls[-1])  # cleanup always runs
        return problems

    def test_ledger_and_publication_defects_are_detected(self):
        for flaw, names in (
                ("ledger_row_on_busy", ("d.no_ledger_row",)), ("busy_exit_wrong", ("d.exit_busy",)),
                ("cancel_wrong_state", ("e.cancelled_state",)), ("cancel_changes_publication", ("e.previous_publication_intact",)),
                ("repeat_publishes", ("b.already_current", "b.no_new_attribution")), ("evidence_stale", ("c.evidence_changed",)),
                ("history_rewritten", ("c.history_intact",)), ("timeout_attributed", ("g.no_attribution", "inv.attribution_exact")),
                ("timeout_wrong_exit", ("g.exit_timeout",)), ("timeout_slow", ("g.bounded",)),
                ("no_recover", ("f1.recovered_interrupted", "inv.no_running")),
                ("false_attribution", ("f1.recovered_interrupted", "inv.attribution_exact"))):
            with self.subTest(flaw):
                self.assertFailed(flaw, *names)

    def test_containment_and_survivor_defects_are_detected(self):
        self.assertFailed("survivor", "f1.no_survivors", "f2.no_survivors")
        self.assertFailed("lingering_session", "e.contained", "f1.pre_admission_state")

    def test_publication_mutations_with_same_version_and_evidence_digest(self):
        for flaw in ("publication_timestamp_rewritten", "dataset_timestamp_rewritten", "evidence_timestamp_rewritten",
                     "evidence_content_rewritten", "analytical_rows_rewritten"):
            with self.subTest(flaw):
                self.assertFailed(flaw, "b.publication_unchanged")

    def test_dbt_credentials_require_a_real_child_of_the_publisher(self):
        for flaw in ("dbt_absent", "dbt_unrelated"):
            with self.subTest(flaw):
                problems = self.assertFailed(flaw, "h.dbt_process_observed", "f2.barrier")
                self.assertIn("mandatory assertion not evaluated: h.publish_credentials", "\n".join(problems))
        self.assertFailed("dbt_missing_credential", "h.publish_credentials")
        self.assertFailed("dbt_log_truncated", "h.dbt_disk_log_scanned")

    def test_credential_runtime_and_output_defects_are_detected(self):
        for flaw, names in (
                ("ledger_leak", ("h.ingest_credentials", "h.publish_credentials")), ("pid1_readable", ("h.supervisor_protected",)),
                ("not_pid1", ("h.pid1_orchestrator",)), ("test_bypass", ("h.container_hardening", "h.no_test_bypass")),
                ("writable_fs", ("h.container_hardening",)), ("dbt_log_leak", ("h.dbt_disk_log_scanned",)),
                ("secret_in_logs", ("logs.no_secrets",)), ("bad_event", ("logs.no_unexpected_events",)),
                ("echo_sentinel", ("h.config_error_redacted",)), ("boundary_fail", ("regression.pipeline_boundary",))):
            with self.subTest(flaw):
                self.assertFailed(flaw, *names)

    def test_isolation_cleanup_and_fingerprint_defects_are_detected(self):
        problems, acceptance, backend = run_acceptance("bad_isolation")
        self.assertIn("db publishes a host port", "\n".join(problems))
        self.assertEqual(["record_preflight_rejection", "cleanup"], backend.calls)
        self.assertFalse(acceptance.r.results["preflight.isolation"][0])
        self.assertFailed("leftover", "cleanup.complete")
        self.assertFailed("env_changed", "cleanup.fingerprint_unchanged")

    def test_a_barrier_that_is_never_reached_fails_and_never_passes_silently(self):
        problems = self.assertFailed("barrier_missing", "d.publish_barrier")
        text_ = "\n".join(problems)
        self.assertIn("mandatory assertion not evaluated: e.cancel_recorded", text_)

    def test_a_skipped_or_crashed_phase_cannot_pass(self):
        class Crashing(FakeBackend):
            def exit_code(self, name, timeout):
                if self.containers[name]["env"].get("PIPELINE_PUBLISH_TIMEOUT_S"):
                    raise RuntimeError("docker wait failed")
                return super().exit_code(name, timeout)
        problems, _, backend = run_acceptance(backend=Crashing())
        text_ = "\n".join(problems)
        self.assertIn("exception: RuntimeError: docker wait failed", text_)
        self.assertIn("mandatory assertion not evaluated: g.exit_timeout", text_)
        self.assertEqual("cleanup", backend.calls[-1])

    def test_the_hold_is_always_released_even_when_a_barrier_fails(self):
        _, _, backend = run_acceptance("barrier_missing")
        self.assertEqual(set(), backend.locks)

    def test_credentials_never_reach_the_report_or_the_problems(self):
        problems, acceptance, _ = run_acceptance("secret_in_logs", "bad_event")
        output = "\n".join(problems) + acc.report(problems, acceptance)
        for secret in SECRETS:
            self.assertNotIn(secret, output)
        self.assertIn("FAILED", acc.report(problems, acceptance))

    def test_every_mandatory_assertion_is_unique_and_there_are_no_constant_placeholders(self):
        self.assertEqual(len(acc.MANDATORY), len(set(acc.MANDATORY)))
        source = text("infra/dp06d_acceptance.py")
        constants = re.findall(r'\.check\("([^"]+)", (?:True|False)\b', source)
        self.assertEqual(["build.image", "database.schema"], constants)  # both follow a command that raised on failure


class Helpers(unittest.TestCase):
    def test_isolation_rejects_each_escape(self):
        self.assertEqual([], acc.isolation_problems(GOOD_CONFIG, "test", "/scratch/archive", OWNER))
        for mutate, expected in (
                (lambda c: c["services"]["pipeline"].update(init=True), "init"),
                (lambda c: c["services"]["pipeline"].update(user="0:0"), "user"),
                (lambda c: c["services"]["pipeline"]["environment"].update(PIPELINE_TEST_MODE="1"), "bypass"),
                (lambda c: c["services"]["pipeline"]["environment"].update(DBT_PASSWORD="l"), "distinct"),
                (lambda c: c["services"]["pipeline"].update(pid="host"), "pid"),
                (lambda c: c["services"]["pipeline"].update(privileged=True), "privileged"),
                (lambda c: c["services"]["db"].update(privileged=True), "privileged"),
                (lambda c: c["services"]["db"].update(ipc="host"), "ipc"),
                (lambda c: c["services"]["db"].update(pid="host"), "pid"),
                (lambda c: c["services"]["db"].update(network_mode="host"), "network_mode"),
                (lambda c: c["services"]["db"].update(security_opt=["seccomp:unconfined"]), "security_opt"),
                (lambda c: c["services"]["db"]["volumes"][1].update(source="/var/run/docker.sock"), "mount"),
                (lambda c: c["services"]["db"]["volumes"][0].update(source="foreign"), "mount"),
                (lambda c: c["services"]["db"].update(depends_on={"api": {"condition": "service_started"}}), "depends_on"),
                (lambda c: c["services"]["pipeline"]["build"].update(network="host"), "build"),
                (lambda c: c["services"]["pipeline"]["volumes"].pop(), "tmpfs"),
                (lambda c: c["services"]["pipeline"]["volumes"][0].update(read_only=False), "archive"),
                (lambda c: c["services"]["pipeline"]["volumes"][0].update(source="/home/runner/olist"), "archive"),
                (lambda c: c["services"]["pipeline"]["volumes"].append({"type": "bind", "source": "/var/run/docker.sock", "target": "/s"}), "archive"),
                (lambda c: c["services"]["pipeline"]["networks"].update(api=None), "network"),
                (lambda c: c["networks"]["warehouse"].update(internal=False), "network"),
                (lambda c: c["services"]["pipeline"].update(image="datapilot-warehouse:silver"), "image"),
                (lambda c: c["volumes"]["pgdata"].update(external=True), "external"),
                (lambda c: c["volumes"]["pgdata"].update(name="datapilot_pgdata"), "volume name"),
                (lambda c: c["volumes"]["pgdata"].update(driver_opts={"device": "/"}), "volume name"),
                (lambda c: c["networks"]["warehouse"].update(name="datapilot_warehouse"), "network name"),
                (lambda c: c.update(name="datapilot"), "project name"),
                (lambda c: c["services"]["pipeline"].update(ports=["8000:8000"]), "host port")):
            config = copy.deepcopy(GOOD_CONFIG)
            mutate(config)
            self.assertTrue(any(expected in p for p in acc.isolation_problems(config, "test", "/scratch/archive", OWNER)), expected)

    def test_rendered_inactive_profiles_and_normalized_mounts(self):
        config = copy.deepcopy(GOOD_CONFIG)
        config["x-warehouse"] = {"profiles": ["tools"]}
        config["services"]["db"]["volumes"][1]["bind"] = {}
        config["services"]["pipeline"]["networks"]["warehouse"] = {}
        config["services"]["api"] = {"profiles": ["api"], "ports": [{"host_ip": "127.0.0.1", "published": "8000"}]}
        config["services"]["lab-publisher"] = {"profiles": ["tools"], "volumes": [{"type": "bind", "source": "/host"}]}
        self.assertEqual([], acc.isolation_problems(config, "test", "/scratch/archive", OWNER))
        config["services"]["api"]["profiles"].append("pipeline")
        self.assertIn("expected only db and pipeline in the active profile model",
                      acc.isolation_problems(config, "test", "/scratch/archive", OWNER))

    def test_compose_5_ci_json_defaults_preserve_isolation_checks(self):
        config = copy.deepcopy(GOOD_CONFIG)
        config["services"]["db"]["entrypoint"] = None
        config["services"]["pipeline"]["volumes"][1]["tmpfs"] = {"size": "268435456"}
        del config["networks"]["api"]
        config["networks"]["warehouse"]["ipam"] = {}
        self.assertEqual([], acc.isolation_problems(config, "test", "/scratch/archive", OWNER))
        for key, patch, message in (
                ("db", {"entrypoint": []}, "db entrypoint"),
                ("db", {"entrypoint": ""}, "db entrypoint"),
                ("db", {"entrypoint": ["sh"]}, "db entrypoint"),
                ("pipeline", {"entrypoint": None}, "pipeline entrypoint"),
                ("tmpfs", {"size": "268435457"}, "mount options"),
                ("tmpfs", {"mode": 511}, "mount options"),
                ("network", {"ipam": {"config": [{"subnet": "192.0.2.0/24"}]}}, "network name or configuration"),
                ("network", {"external": True}, "network name or configuration"),
                ("network", {"driver": "host"}, "network name or configuration"),
                ("network", {"name": "foreign"}, "network name or configuration")):
            with self.subTest(key=key, patch=patch):
                broken = copy.deepcopy(config)
                targets = {**broken["services"], "tmpfs": broken["services"]["pipeline"]["volumes"][1]["tmpfs"],
                           "network": broken["networks"]["warehouse"]}
                targets[key].update(patch)
                issues = acc.isolation_problems(broken, "test", "/scratch/archive", OWNER)
                self.assertTrue(any(message in issue for issue in issues), issues)

    def test_ledger_invariants_catch_each_inconsistency(self):
        run = {"run_id": 1, "state": "succeeded", "outcome": "published", "error_class": None, "recovered": False, "finished": True,
               "cancel_requested": False, "target_dataset_version": "t", "batch_id": 1}
        pub = {"run_id": 1, "attempt": 1, "dataset_version": "t", "batch_id": 1, "evidence_digest": "d", "published_at": "t1"}
        good = {"runs": [run], "attempts": [], "publications": [pub], "dataset": {"dataset_version": "t", "batch_id": 1, "published_at": "t1"},
                "evidence": {"dataset_version": "t", "evidence_digest": "d"}}
        self.assertEqual({"terminal": [], "running": [], "attribution": [], "evidence": []}, acc.ledger_problems(good))
        for mutate, key in (
                (lambda s: s["runs"][0].update(state="running", outcome=None, finished=False), "running"),
                (lambda s: s["runs"][0].update(finished=False), "terminal"),
                (lambda s: s["publications"].clear(), "attribution"),
                (lambda s: s["runs"][0].update(state="failed", outcome=None, error_class="x"), "attribution"),
                (lambda s: s["runs"][0].update(state="cancelled", outcome=None), "terminal"),
                (lambda s: s["publications"][0].update(run_id=7), "attribution"),
                (lambda s: s["attempts"].append({"run_id": 1, "stage": "publish", "attempt": 1, "state": "running"}), "running"),
                (lambda s: s["evidence"].update(evidence_digest="other"), "evidence"),
                (lambda s: s.update(dataset=None), "evidence")):
            broken = copy.deepcopy(good)
            mutate(broken)
            self.assertTrue(acc.ledger_problems(broken)[key], key)

    def test_log_scan_flags_secrets_paths_events_and_unstructured_lines(self):
        ok = '{"event":"run_started","run":1,"source":"synthetic"}\n{"event":"busy"}\n'
        self.assertEqual(([], [], []), acc.scan_logs(ok, SECRETS))
        malformed, hits, unexpected = acc.scan_logs("hello\n" + '{"event":"x","path":"/archive/a.zip"}\n' + '{"event":"internal_error"}\n'
                                                    + f'{{"event":"busy","n":"{SECRETS[1]}"}}\n', SECRETS)
        self.assertEqual(3, len(malformed))  # not JSON, a path value, a redacted credential value
        self.assertIn("secret value", hits)
        self.assertIn("/archive", hits)
        self.assertEqual(["internal_error"], unexpected)

    def test_sessions_ignore_the_database_healthcheck_only(self):
        health = {"usename": "datapilot_loader", "application_name": "psql", "wait_event_type": None}
        self.assertEqual([], acc.survivors([health]))
        self.assertEqual(1, len(acc.survivors([health, {**health, "application_name": ""}])))
        self.assertEqual(1, len(acc.survivors([{**health, "usename": "datapilot_dbt", "application_name": "psql"}])))

    def test_container_time_parsing_and_bounds(self):
        self.assertEqual(12.5, acc.seconds_between("2026-12-16T10:00:00.000000000Z", "2026-12-16T10:00:12.500000001Z"))
        self.assertIsNone(acc.seconds_between("0001-01-01T00:00:00Z", "bad"))
        self.assertIsNone(acc.seconds_between("2026-12-16T10:00:12Z", "2026-12-16T10:00:00Z"))

    def test_dp06c_tooling_is_reused_not_copied(self):
        self.assertEqual("[REDACTED]", acc.redact("s" * 20, ["s" * 20]))
        self.assertEqual({"A": "1"}, {k: v for k, v in acc.clean_environment({"COMPOSE_FILE": "x", "A": "0"}, {"A": "1"}).items()})
        self.assertFalse(re.search(r"^def (redact|clean_environment)\b", text("infra/dp06d_acceptance.py"), re.M))


class RealBackend(unittest.TestCase):
    """The REAL DockerBackend driven through a recording command runner: the commands, not Docker."""

    def backend(self):
        backend = acc.DockerBackend()
        self.addCleanup(lambda: [__import__("shutil").rmtree(p, ignore_errors=True) for p in (backend.work, backend.archive_dir)])
        backend.commands = []
        backend.db = "dbid"
        return backend

    def record(self, backend, found=""):
        self.runner(backend, lambda cmd, kw: (0, found, ""))

    def runner(self, backend, result):
        def run(cmd, **kw):
            cmd = tuple(cmd)
            backend.commands.append(cmd)
            code, stdout, stderr = result(cmd, kw)
            return subprocess.CompletedProcess(cmd, code, stdout, stderr)
        patch = mock.patch.object(acc.subprocess, "run", side_effect=run)
        patch.start()
        self.addCleanup(patch.stop)

    def inventory(self, backend, resources=(), images=(), fail=()):
        resources, images = list(resources), dict(images)

        def result(cmd, _):
            if fail and cmd[:len(fail)] == fail:
                return 42, "", "observation failed"
            if cmd[:2] == ("docker", "info"):
                return 0, "daemon-id\n", ""
            if cmd[:3] == ("docker", "image", "ls"):
                return 0, "\n".join(f"{tag} sha256:digest" for tag in images), ""
            if cmd[:3] == ("docker", "image", "inspect"):
                return 0, json.dumps(images[cmd[-1]]), ""
            if cmd[:3] == ("docker", "image", "rm"):
                del images[cmd[-1]]
                return 0, "", ""
            kind = "container" if cmd[1] in ("ps", "rm") else cmd[1]
            if "rm" in cmd:
                resources[:] = [row for row in resources if (row[0], row[1]) != (kind, cmd[-1])]
                return 0, "", ""
            label = cmd[-1].removeprefix("label=") if "--filter" in cmd else None
            return 0, "\n".join(f"{ident} {name}" for k, ident, name, labels in resources
                               if k == kind and (label is None or label in labels)), ""
        self.runner(backend, result)

    def test_five_distinct_credentials_an_empty_env_file_and_no_inherited_compose_settings(self):
        with mock.patch.dict("os.environ", {"COMPOSE_FILE": "x", "COMPOSE_PROJECT_NAME": "active", "DOCKER_HOST": "unix:///d"}):
            backend = self.backend()
        self.assertEqual(5, len(set(backend.secrets)))
        self.assertEqual(set(acc.PASSWORDS), set(backend.passwords))
        self.assertFalse([k for k in backend.env if k.startswith("COMPOSE_")])
        self.assertEqual("unix:///d", backend.env["DOCKER_HOST"])
        self.assertEqual(0, Path(backend.env_file).stat().st_size)
        self.record(backend)
        backend.dc("ps")
        cmd = backend.commands[0]
        self.assertEqual(("docker", "compose", "--env-file", backend.env_file, "-p", backend.project), cmd[:6])
        self.assertEqual([str(ROOT / "compose.yaml"), str(acc.BASE_OVERRIDE), str(acc.OVERRIDE)],
                         [cmd[i + 1] for i, x in enumerate(cmd) if x == "-f"])
        self.assertTrue(re.fullmatch(r"dp06d-[0-9a-f]{8}", backend.project))

    def test_containers_start_detached_without_rm_without_deps_and_only_by_this_projects_names(self):
        backend = self.backend()
        self.record(backend)
        name = backend.launch(["run", "--archive", "/archive/a.zip", "--source", "synthetic"], {"PIPELINE_PUBLISH_TIMEOUT_S": "10"})
        cmd = backend.commands[0]
        self.assertTrue(name.startswith(backend.project + "-"))
        self.assertIn("-d", cmd)
        self.assertNotIn("--rm", cmd)
        self.assertIn("--no-deps", cmd)
        self.assertEqual(["-e", "PIPELINE_PUBLISH_TIMEOUT_S=10"], list(cmd[cmd.index("--name") + 2:cmd.index("pipeline", cmd.index("--name"))]))
        self.assertNotIn("PIPELINE_TEST_MODE", " ".join(cmd))
        for method in (backend.kill, backend.logs, backend.top, backend.state, backend.inspect):
            with self.assertRaises(ValueError):
                method("some-other-container")

    def test_passwords_never_appear_in_any_command_line_and_the_ledger_password_goes_by_name(self):
        backend = self.backend()
        self.record(backend, found='{"procs": [], "dbt_log": {}}')
        with mock.patch("builtins.open", mock.mock_open(read_data=b"")):
            backend.apply_sql()
        backend.launch(["run"], None)
        backend.cli(["cancel", "1"])
        self.assertTrue(any(c[:3] == ("docker", "exec", "-i") and "-e" in c and "PIPELINE_PASSWORD" in c and "=" not in c[c.index("-e") + 1]
                            for c in backend.commands))
        with mock.patch("subprocess.run", return_value=subprocess.CompletedProcess([], 0, stdout='{"procs": []}', stderr="")) as run:
            name = backend.launch(["run"], None)
            backend.procs(name)
        self.assertIn(backend.passwords["PIPELINE_PASSWORD"], run.call_args.kwargs["input"])  # secrets travel on stdin
        for secret in backend.secrets:
            self.assertFalse([c for c in backend.commands + [tuple(run.call_args.args[0])] if secret in " ".join(c)])

    def test_a_name_collision_is_never_claimed_and_never_cleaned(self):
        for kind, suffix in (("volume", "_pgdata"), ("network", "_warehouse"), ("container", "-p1")):
            with self.subTest(kind):
                backend = self.backend()
                name = backend.project + suffix
                self.inventory(backend, [(kind, name, name, ())])
                with self.assertRaisesRegex(RuntimeError, "already exist"):
                    backend.claim()
                self.assertFalse(backend.owned)
                self.assertEqual([], backend.cleanup())
                self.assertFalse(any("rm" in c for c in backend.commands))

    def test_failed_discovery_blocks_claim_and_cleanup_before_any_removal(self):
        for failure in (("docker", "ps"), ("docker", "volume", "ls"),
                        ("docker", "network", "ls"), ("docker", "image", "ls")):
            with self.subTest(failure):
                backend = self.backend()
                self.inventory(backend, fail=failure)
                with self.assertRaisesRegex(RuntimeError, "42"):
                    backend.claim()
                self.assertFalse(backend.owned)
                self.assertEqual([], backend.cleanup())
                backend.owned = True  # a prior claim existed before the daemon observation failed
                with self.assertRaisesRegex(RuntimeError, "42"):
                    backend.cleanup()
                self.assertFalse(any("rm" in c for c in backend.commands))

    def test_fallback_uses_exclusive_claim_and_removes_only_exact_invocation(self):
        backend = self.backend()
        claim = Path(backend.work) / "job.claim"
        backend.claim_path = claim
        self.inventory(backend)
        backend.claim()
        other = self.backend()
        other.claim_path = claim
        self.inventory(other)
        with self.assertRaises(FileExistsError):
            other.claim()
        self.assertFalse(other.owned)
        other.restore_claim(claim)
        self.assertEqual((backend.project, backend.owner), (other.project, other.owner))
        labels = (f"{acc.PROJECT_LABEL}={other.project}", f"{acc.OWNER_LABEL}={other.owner}")
        tag = f"{other.project}/warehouse:pipeline"
        foreign_project = "dp06d-87654321" if other.project != "dp06d-87654321" else "dp06d-12345678"
        self.inventory(other, [("container", "abc", other.project + "-p1", labels),
                               ("volume", other.project + "_pgdata", other.project + "_pgdata", labels),
                               ("network", "def", other.project + "_warehouse", labels),
                               ("container", "foreign", foreign_project + "-p1", (f"{acc.PROJECT_LABEL}={foreign_project}",))],
                       [(tag, {acc.OWNER_LABEL: other.owner}), (f"{foreign_project}/warehouse:pipeline", {})])
        self.assertEqual([], other.cleanup())
        self.assertEqual([("docker", "rm", "-f", "abc"), ("docker", "volume", "rm", other.project + "_pgdata"),
                          ("docker", "network", "rm", "def"), ("docker", "image", "rm", tag)],
                         [c for c in other.commands if "rm" in c])

    def test_confirmed_preflight_rejection_skips_fallback_without_hiding_acceptance_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            claim = Path(directory) / "job.claim"
            backend = self.backend()
            with mock.patch.object(acc, "DockerBackend", return_value=backend), mock.patch("builtins.print"), \
                    mock.patch.object(backend, "preflight", side_effect=FakeBackend(["bad_isolation"]).preflight), \
                    mock.patch.object(backend, "fingerprint", return_value=None), mock.patch.object(backend, "sh") as sh:
                backend.claim_path = claim
                self.assertEqual(1, acc.main(["--claim", str(claim)]))
                sh.assert_not_called()
            self.assertTrue(claim.is_file())
            fallback = self.backend()
            with mock.patch.object(acc, "DockerBackend", return_value=fallback), mock.patch("builtins.print") as output, \
                    mock.patch.object(fallback, "sh") as sh:
                self.assertEqual(0, acc.main(["--cleanup-claim", str(claim)]))
                output.assert_called_once_with("DP-06D preflight rejected the invocation before resource creation; cleanup skipped")
                sh.assert_not_called()
            self.assertFalse(fallback.owned)

    def test_missing_or_invalid_claim_after_build_started_fails_fallback_without_docker(self):
        with tempfile.TemporaryDirectory() as directory:
            backend = self.backend()
            claim = Path(directory) / "job.claim"
            backend.claim_path = claim
            self.inventory(backend)

            def interrupted_build():
                self.assertEqual(backend.owner, json.loads(claim.read_text(encoding="utf-8"))["owner"])
                claim.unlink()
                raise RuntimeError("interrupted build")

            with mock.patch.object(acc, "DockerBackend", return_value=backend), mock.patch("builtins.print"), \
                    mock.patch.object(backend, "preflight", side_effect=FakeBackend().preflight), \
                    mock.patch.object(backend, "build", side_effect=interrupted_build) as build:
                self.assertEqual(1, acc.main(["--claim", str(claim)]))
                build.assert_called_once()
            self.assertFalse(claim.exists())
            for record in (None, '{"outcome":"preflight_rejected"', '{"outcome":"preflight_rejected","owner":"unknown"}'):
                with self.subTest(record=record):
                    if record is not None:
                        claim.write_text(record, encoding="utf-8")
                    fallback = self.backend()
                    with mock.patch.object(acc, "DockerBackend", return_value=fallback), mock.patch("builtins.print") as output, \
                            mock.patch.object(fallback, "sh") as sh:
                        self.assertEqual(1, acc.main(["--cleanup-claim", str(claim)]))
                        self.assertIn("ownership claim missing or invalid", output.call_args.args[0])
                        sh.assert_not_called()
                    self.assertFalse(fallback.owned)

    def test_cleanup_refuses_unproven_resources_or_claim(self):
        for kind, suffix in (("volume", "_pgdata"), ("network", "_warehouse"), ("container", "-p1"), ("image", "/warehouse:pipeline")):
            with self.subTest(kind):
                backend = self.backend()
                with self.assertRaisesRegex(RuntimeError, "claim missing"):
                    backend.restore_claim(Path(backend.work) / "missing.claim")
                self.inventory(backend)
                backend.claim()
                name = backend.project + suffix
                if kind == "image":
                    self.inventory(backend, images=[(name, {})])
                else:
                    self.inventory(backend, [(kind, name, name, (f"{acc.PROJECT_LABEL}={backend.project}",))])
                with self.assertRaisesRegex(RuntimeError, "ownership unproven"):
                    backend.cleanup()
                self.assertFalse(any("rm" in c for c in backend.commands))

    def test_cleanup_refuses_a_different_daemon(self):
        backend = self.backend()
        self.inventory(backend)
        backend.claim()
        self.record(backend, "different-daemon")
        with self.assertRaisesRegex(RuntimeError, "daemon differs"):
            backend.cleanup()
        self.assertFalse(any("rm" in c for c in backend.commands))

    def test_log_and_process_command_failures_are_distinct_from_absence(self):
        backend = self.backend()
        name = f"{backend.project}-p1"
        backend.containers.append(name)
        self.record(backend)
        self.assertEqual("", backend.logs(name))
        self.runner(backend, lambda cmd, kw: (42, "", "command failed"))
        with self.assertRaisesRegex(RuntimeError, "log retrieval failed"):
            backend.logs(name)
        with self.assertRaisesRegex(RuntimeError, "process inspection failed"):
            backend.procs(name)
        with self.assertRaisesRegex(RuntimeError, "host process inspection failed"):
            backend.host_alive([123])
        self.runner(backend, lambda cmd, kw: (1, "", ""))
        self.assertEqual([], backend.host_alive([123]))
        with mock.patch.object(backend, "state", return_value={"status": "exited"}):
            self.assertIsNone(backend.top(name))
        with mock.patch.object(backend, "state", return_value={"status": "running"}):
            with self.assertRaisesRegex(RuntimeError, "docker top"):
                backend.top(name)
            self.record(backend)
            with self.assertRaisesRegex(RuntimeError, "process table"):
                backend.top(name)

    def test_snapshot_observes_all_nine_tables_and_rejects_unbounded_or_missing_data(self):
        backend = self.backend()
        snap = {"dataset": {"source": "synthetic"}}
        # PostgreSQL json_agg separates composite rows with a comma, space and physical newline.
        runs = ('"runs" : [{"run_id":1,"source":"synthetic","outcome":"published"}, \n'
                ' {"run_id":2,"source":"synthetic","outcome":"already_current"}]')
        attempts = ('"attempts" : [{"run_id":1,"stage":"ingest","result":"loaded"}, \n'
                    ' {"run_id":1,"stage":"publish","result":"published"}]')
        evidence = r'''"evidence" : {"dataset_version": "quote\" slash\\ line\n tab\t"}'''
        digest = {"sha256": "a" * 64, "rows": 1}
        tables = {name: dict(digest) for name in acc.ANALYTICAL_TABLES}

        def result(cmd, kw):
            script = kw["input"]
            for term in ("REPEATABLE READ READ ONLY", "pg_catalog", "pipeline.publications", "sha256", "record_sha256",
                         "statement_timeout", "LIMIT 10001", "COLLATE", "\\gexec", "ROLLBACK;"):
                self.assertIn(term, script)
            self.assertTrue(all(f"('{table}')" in script for table in tables))
            ledger = f'{{{runs}, {attempts}, {evidence}, "publications" : [], "dataset" : {json.dumps(snap["dataset"])}}}'
            separator = "\0" if "--record-separator-zero" in cmd else "\n"
            records = [ledger] + [json.dumps(row) for row in tables.items()]
            return 0, separator.join(records) + separator, ""

        self.runner(backend, result)
        observed = backend.snapshot()
        self.assertEqual(tables, observed["analytics"])
        self.assertEqual([1, 2], [run["run_id"] for run in observed["runs"]])
        self.assertEqual(["ingest", "publish"], [attempt["stage"] for attempt in observed["attempts"]])
        self.assertEqual('quote" slash\\ line\n tab\t', observed["evidence"]["dataset_version"])
        self.assertEqual(1, len(backend.commands))
        tables["dim_date"]["rows"] = acc.ANALYTICAL_LIMIT + 1
        with self.assertRaisesRegex(RuntimeError, "row limit"):
            backend.snapshot()
        tables["dim_date"] = None
        with self.assertRaisesRegex(RuntimeError, "analytical snapshot missing"):
            backend.snapshot()
        tables["dim_date"] = digest
        snap["dataset"]["source"] = "olist"
        with self.assertRaisesRegex(RuntimeError, "non-synthetic"):
            backend.snapshot()

    def test_snapshot_rejects_malformed_results(self):
        backend = self.backend()
        ledger = '{"runs": [], "attempts": [], "publications": [], "dataset": null, "evidence": null}'
        tables = [json.dumps([name, None]) for name in acc.ANALYTICAL_TABLES]
        complete = "\0".join([ledger, *tables, ""])
        for case, stdout, error in (
            ("missing terminator", complete[:-1], RuntimeError),
            ("missing result", "\0".join([ledger, *tables[:-1], ""]), RuntimeError),
            ("duplicate table", "\0".join([ledger, tables[-1], *tables[1:], ""]), RuntimeError),
            ("malformed ledger", "\0".join([ledger[:-1], *tables, ""]), json.JSONDecodeError),
            ("malformed digest", "\0".join([ledger, *tables[:-1], '["daily_category_sales",]', ""]), json.JSONDecodeError),
        ):
            with self.subTest(case), mock.patch.object(backend, "sh", return_value=subprocess.CompletedProcess([], 0, stdout)):
                with self.assertRaises(error):
                    backend.snapshot()

    def test_no_broad_destructive_command_exists_in_the_harness(self):
        source = text("infra/dp06d_acceptance.py")
        for forbidden in ("prune", "docker stop", "system prune", "PIPELINE_TEST_MODE=", "pkill", "killall"):
            self.assertNotIn(forbidden, source)
        self.assertEqual(1, source.count('"docker", "kill"'))  # the only kill names an owned container

    def test_hold_accepts_only_known_tables_and_never_commits(self):
        backend = self.backend()
        with self.assertRaises(ValueError):
            acc.Hold(backend, "published.dataset; DROP TABLE x")
        self.assertNotIn("COMMIT;", text("infra/dp06d_acceptance.py"))


class Static(unittest.TestCase):
    def test_pipeline_override_shape(self):
        body = uncommented("infra/compose.pipeline.yaml")
        for needle in ("entrypoint: [python, -m, warehouse.pipeline]", "init: false", 'user: "65534:65534"', "read_only: true",
                       "cap_drop: [ALL]", "no-new-privileges:true", "target: silver", "networks: [warehouse]",
                       "PGPASSWORD: ${LOADER_PASSWORD:?", "DBT_PASSWORD: ${DBT_PASSWORD:?", "PIPELINE_PASSWORD: ${PIPELINE_PASSWORD:?",
                       "read_only: true\n        bind:", "create_host_path: false"):
            self.assertIn(needle, body)
        for forbidden in ("PIPELINE_TEST_MODE", "ports:", "privileged", "network_mode", "pid:", "docker.sock", "cap_add"):
            self.assertNotIn(forbidden, body)
        self.assertNotIn("PIPELINE", uncommented("compose.yaml"))  # the base file is untouched and knows nothing of it

    def test_acceptance_override_retags_every_image_it_could_build(self):
        body = uncommented("infra/compose.dp06d-acceptance.yaml")
        base = uncommented("compose.yaml")
        for tag in re.findall(r"image: (datapilot-warehouse:\w+)", base) + ["datapilot-warehouse:pipeline"]:
            service = tag.split(":")[1]
            self.assertIn(f"image: dp06d-${{DP06D_RUN:?Set a unique run id}}/warehouse:{service}", body, tag)
        self.assertIn("datapilot-warehouse:pipeline", uncommented("infra/compose.pipeline.yaml"))
        self.assertNotIn("ports", body)

    def test_workflow_is_isolated_pinned_read_only_and_not_run_on_ordinary_pushes(self):
        flow = text(".github/workflows/dp06d-acceptance.yml")
        self.assertRegex(flow, r"on:\n  push:\n    branches: \[validation/dp06d-acceptance\]\n  workflow_dispatch:")
        self.assertNotIn("pull_request", flow)
        self.assertRegex(flow, r"permissions:\n  contents: read\n")
        self.assertEqual(1, len(re.findall(r"uses: ", flow)))
        self.assertRegex(flow, r"uses: actions/checkout@[0-9a-f]{40} # v4\.2\.2")
        self.assertIn(text(".github/workflows/bronze.yml").split("actions/checkout@")[1][:40], flow)
        self.assertRegex(flow, r"timeout-minutes: \d+")
        self.assertIn("if: always()", flow)
        for forbidden in ("upload-artifact", "pull_request_target", "ghcr", "self-hosted"):
            self.assertNotIn(forbidden, flow)
        self.assertIn("tests/dp06d_tooling_check.py", flow)
        self.assertIn("tests/dp06c_tooling_check.py", flow)
        self.assertIn("infra/dp06d_acceptance.py --report", flow)
        self.assertIn('--claim "$claim"', flow)
        self.assertIn('--cleanup-claim "$claim"', flow)
        self.assertEqual(2, flow.count('$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$GITHUB_JOB.claim'))
        self.assertNotRegex(flow, r"docker (ps|volume|network|rm)")
        self.assertIn("GITHUB_STEP_SUMMARY", flow)

    def test_workflow_registry_credentials_are_scoped_before_image_use(self):
        for filename, first_image_use in (("bronze.yml", "docker compose up"), ("dp06d-acceptance.yml", "id: acceptance")):
            with self.subTest(workflow=filename):
                flow = text(f".github/workflows/{filename}")
                before, login = flow.split("      - name: Authenticate to Docker Hub\n")
                login, after = login.split("\n      - name: ", 1)
                self.assertNotRegex(before + after, r"DOCKERHUB_|secrets\.|docker login")
                self.assertEqual(["DOCKERHUB_USERNAME", "DOCKERHUB_TOKEN"], re.findall(r"secrets\.(\w+)", login))
                self.assertIn(
                    "        env:\n"
                    "          DOCKERHUB_USERNAME: ${{ secrets.DOCKERHUB_USERNAME }}\n"
                    "          DOCKERHUB_TOKEN: ${{ secrets.DOCKERHUB_TOKEN }}\n",
                    login,
                )
                self.assertIn('docker login --username "$DOCKERHUB_USERNAME" --password-stdin', login)
                self.assertNotIn(first_image_use, before)
                self.assertIn(first_image_use, after)
                self.assertTrue(after.endswith(
                    "      - name: Log out of Docker Hub\n"
                    "        if: always() && steps.dockerhub.outputs.attempted == 'true'\n"
                    "        run: docker logout\n"
                ))

    def test_driver_rows_match_the_fixtures_they_copy_and_archives_are_reproducible(self):
        silver, dp06c = text("tests/test_silver.py"), text("tests/dp06c_driver.py")
        for lines in drv.BASE_ROWS.values():
            for line in lines:
                self.assertIn(f'"{line}"', silver)
        for lines in drv.B_ROWS.values():
            for line in lines:
                self.assertIn(f'"{line}"', dp06c)
        self.assertIn("'" + drv.REVIEW_FIELDS[4].replace("\r", "\\r").replace("\n", "\\n") + "'", text("tests/conftest.py"))
        import tempfile
        first, second = tempfile.mkdtemp(), tempfile.mkdtemp()
        one, two = drv.build_archives(first), drv.build_archives(second)
        self.assertEqual(one, two)
        self.assertEqual(4, len(set(one.values())))
        from warehouse.olist import validate_members
        from zipfile import ZipFile
        for name in one:
            with ZipFile(Path(first) / f"{name}.zip") as archive:
                validate_members(archive)
        for path in (first, second):
            __import__("shutil").rmtree(path, ignore_errors=True)

    def test_the_modules_parse_and_the_driver_stays_out_of_default_collection(self):
        import ast
        for path in ("infra/dp06d_acceptance.py", "tests/dp06d_driver.py", "tests/dp06d_tooling_check.py"):
            ast.parse(text(path))
            self.assertFalse(re.match(r"test_.*\.py$|.*_test\.py$", Path(path).name))
        self.assertTrue(text("docs/DP06D_ACCEPTANCE.md").startswith("# DP-06D"))


if __name__ == "__main__":
    unittest.main()
