"""DP-06D Phase 1b, portable unit tests of the orchestrator (warehouse/pipeline.py, warehouse/pipeline_stage.py).

No database, no child process: the ledger, the lock session and the process runner are replaced by scripted fakes, so these
run anywhere. What they prove is the orchestrator's DECISIONS (retry, classification, cancellation, containment, recovery
order, credential and log hygiene). What the database accepts is tests/test_pipeline_postgres.py and
tests/test_pipeline_orchestrator_postgres.py; real process groups are tests/test_pipeline_process.py (Linux).
"""
import hashlib
import json
import re
import subprocess
from pathlib import Path
from types import SimpleNamespace

import psycopg
import pytest

from warehouse import pipeline, pipeline_stage
from warehouse.pipeline import (BUSY, CANCELLED, CONTAINMENT, FAILED, OK, SUPERVISION_LOST, TIMED_OUT, USAGE, ConfigError,
                                Decision, End, LedgerError, Orchestrator, Outcome, load_config, parse_report, stage_env)

LEDGER_PW, LOADER_PW, DBT_PW = "L" * 12 + "edger-secret-0123456789", "loader-secret-sentinel", "dbt-secret-sentinel"
REVISION = "a" * 64
ENV = {"PIPELINE_PASSWORD": LEDGER_PW, "PGPASSWORD": LOADER_PW, "DBT_PASSWORD": DBT_PW, "PATH": "/usr/bin", "HOME": "/tmp",
       "PGHOST": "db", "PGDATABASE": "datapilot", "AWS_SECRET_ACCESS_KEY": "nope",
       "DBT_ENV_SECRET_PASSWORD": "nope", "API_PASSWORD": "api-secret-sentinel"}


@pytest.fixture
def config():
    return load_config(ENV)


# ------------------------------------------------------------------------------------------------ configuration

@pytest.mark.parametrize("change, variable", [
    ({"PIPELINE_PASSWORD": "short"}, "PIPELINE_PASSWORD"),
    ({"PIPELINE_PASSWORD": "replace-with-pipeline-password-0000"}, "PIPELINE_PASSWORD"),
    ({"PIPELINE_PASSWORD": LOADER_PW + "x" * 24, "PGPASSWORD": LOADER_PW + "x" * 24}, "PIPELINE_PASSWORD"),
    ({"DBT_PASSWORD": LOADER_PW}, "PIPELINE_PASSWORD"),
    ({"PGPASSWORD": ""}, "PGPASSWORD"),
    ({"DBT_PASSWORD": ""}, "DBT_PASSWORD"),
    ({"PIPELINE_DEADLINE_S": "5"}, "PIPELINE_DEADLINE_S"),
    ({"PIPELINE_DEADLINE_S": "1e3"}, "PIPELINE_DEADLINE_S"),
    ({"PIPELINE_DEADLINE_S": "-1"}, "PIPELINE_DEADLINE_S"),
    ({"PIPELINE_INGEST_TIMEOUT_S": "99999999"}, "PIPELINE_INGEST_TIMEOUT_S"),
    ({"PIPELINE_BACKOFF_BASE_S": "40", "PIPELINE_BACKOFF_CAP_S": "30"}, "PIPELINE_BACKOFF_BASE_S"),
    ({"PIPELINE_TEST_MODE": "yes"}, "PIPELINE_TEST_MODE"),
    ({"PGHOST": "db; rm -rf /"}, "PGHOST"),
    ({"PGHOST": "db,other"}, "PGHOST"),
    ({"PGDATABASE": "host=other"}, "PGDATABASE"),
    ({"PGPORT": "5433"}, "PGPORT"),
    ({"PGOPTIONS": "-c evil=1"}, "PGOPTIONS"),
    ({"PGPASSFILE": "/x"}, "PGPASSFILE"),
    ({"PGHOSTADDR": "127.0.0.1"}, "PGHOSTADDR"),
    ({"PGSERVICE": "other"}, "PGSERVICE"),
    ({"PGSERVICEFILE": "/x"}, "PGSERVICEFILE"),
    ({"PGSSLMODE": "invalid"}, "PGSSLMODE"),
    ({"PATH": "/bin\nPGPASSWORD=x"}, "PATH"),
])
def test_invalid_configuration_names_the_variable_only(change, variable):
    with pytest.raises(ConfigError) as caught:
        load_config({**ENV, **change})
    assert caught.value.args == (variable,)
    assert all(secret not in repr(caught.value) for secret in (LEDGER_PW, LOADER_PW, DBT_PW))


def test_status_and_cancel_need_only_the_ledger_credential():
    config = load_config({"PIPELINE_PASSWORD": LEDGER_PW, "PGHOST": "db"}, full=False)
    assert config.loader_password == config.dbt_password == ""
    with pytest.raises(ConfigError):
        load_config({"PGHOST": "db"}, full=False)


def test_stage_environments_are_allowlists_with_separate_credentials(config):
    ingest = stage_env(config, "ingest")
    assert ingest == {"PATH": "/usr/bin", "HOME": "/tmp", "PGHOST": "db", "PGDATABASE": "datapilot",
                      "PGPORT": "5432", "PGSSLMODE": "prefer", "PGCONNECT_TIMEOUT": "5", "PGGSSENCMODE": "disable",
                      "PGUSER": "datapilot_loader", "PGPASSWORD": LOADER_PW}
    context = {"run": 12, "attempt": 2, "fence": "f" * 64}
    publish = stage_env(config, "publish", context)
    assert publish["PGOPTIONS"] == "-c datapilot.pipeline_run=12 -c datapilot.pipeline_attempt=2 -c datapilot.pipeline_fence=" + "f" * 64
    assert publish["PGUSER"] == "datapilot_dbt" and publish["PGPASSWORD"] == publish["DBT_PASSWORD"] == DBT_PW
    assert set(publish) == set(ingest) | {"DBT_PASSWORD", "PGOPTIONS"}
    for env in (ingest, publish):
        flat = json.dumps(env)
        assert LEDGER_PW not in flat and "api-secret" not in flat and "AWS_SECRET" not in flat and "evil" not in flat
    assert "PGOPTIONS" not in ingest and LOADER_PW not in json.dumps(publish) and DBT_PW not in json.dumps(ingest)


def test_parent_and_stage_share_the_validated_connection_settings(monkeypatch):
    config = load_config({**ENV, "PGHOST": "warehouse-db", "PGDATABASE": "warehouse", "PGSSLMODE": "verify-full"})
    monkeypatch.setattr(pipeline.psycopg, "connect", lambda **kw: kw)
    monkeypatch.setenv("PGHOST", "ignored-ambient-db")
    params = pipeline.connect(config)
    for name in ("host", "dbname", "port", "sslmode", "connect_timeout", "gssencmode"):
        suffix = {"dbname": "DATABASE", "connect_timeout": "CONNECT_TIMEOUT"}.get(name, name.upper())
        assert str(params[name]) == stage_env(config, "ingest")[f"PG{suffix}"]
    monkeypatch.setenv("PGHOSTADDR", "127.0.0.1")
    with pytest.raises(ConfigError, match="PGHOSTADDR"):
        pipeline.connect(config)


# ------------------------------------------------------------------------------------------------ untrusted child output

def line(**fields):
    return (json.dumps({"v": 1, **fields}) + "\n").encode()


GOOD_INGEST = dict(ok=True, stage="ingest", result="loaded", batch_id=3, archive_sha256="a" * 64)


@pytest.mark.parametrize("raw, stage, valid", [
    (line(**GOOD_INGEST), "ingest", True),
    (line(ok=True, stage="publish", result="already_current"), "publish", True),
    (line(ok=False, stage="publish", error_class="dbt_exit_1", exit_code=1), "publish", True),
    (line(ok=False, stage="ingest", error_class="db_unavailable", exit_code=None), "ingest", True),
    (b"", "ingest", False),
    (None, "ingest", False),
    (b"not json\n", "ingest", False),
    (b"\xff\xfe\n", "ingest", False),
    (b"[]\n", "ingest", False),
    (line(**GOOD_INGEST), "publish", False),                                    # wrong stage
    (line(**{**GOOD_INGEST, "result": "published"}), "ingest", False),            # result from the other vocabulary
    (line(**{**GOOD_INGEST, "batch_id": True}), "ingest", False),                  # bool is not an int
    (line(**{**GOOD_INGEST, "batch_id": 0}), "ingest", False),
    (line(**{**GOOD_INGEST, "batch_id": 2**63}), "ingest", False),
    (line(**{**GOOD_INGEST, "batch_id": 2**63 - 1}), "ingest", True),
    (line(**{**GOOD_INGEST, "result": []}), "ingest", False),
    (line(**{**GOOD_INGEST, "v": True}), "ingest", False),
    (line(**{**GOOD_INGEST, "extra": "ignored"}), "ingest", False),
    (line(**{**GOOD_INGEST, "archive_sha256": "A" * 64}), "ingest", False),
    (line(ok=False, stage="ingest", error_class={}, exit_code=None), "ingest", False),
    (line(ok=False, stage="ingest", error_class="internal"), "ingest", False),
    (line(ok=False, stage="ingest", error_class="internal", exit_code=True), "ingest", False),
    (line(ok=False, stage="ingest", error_class="internal", exit_code=32768), "ingest", False),
    (line(ok=False, stage="ingest", error_class="timeout", exit_code=None), "ingest", False),
    (line(ok=False, stage="ingest", error_class="dbt_exit_1", exit_code=1), "ingest", False),
    (line(ok=False, stage="publish", error_class="dbt_exit_1", exit_code=2), "publish", False),
    (line(ok=False, stage="publish", error_class="dbt_exit_other", exit_code=None), "publish", True),
    (line(ok=False, stage="ingest", error_class="made_up", exit_code=1), "ingest", False),
    (line(ok=False, stage="ingest", error_class="internal", exit_code=-1), "ingest", False),
    (line(ok=False, stage="ingest", error_class="internal", exit_code="1"), "ingest", False),
    (json.dumps({"v": 2, "ok": True}).encode(), "ingest", False),
    (line(ok="yes", stage="ingest"), "ingest", False),
    (b"x" * 5000, "ingest", False),
    (line(**GOOD_INGEST) * 2, "ingest", False),
    (b'{"v":1,"v":1,"ok":true,"stage":"publish","result":"published"}\n', "publish", False),
    (b"[" * 1500 + b"]" * 1500 + b"\n", "publish", False),
])
def test_child_report_is_validated_strictly(raw, stage, valid):
    assert (parse_report(raw, stage) is not None) is valid


# ------------------------------------------------------------------------------------------------ classification

class SqlstateError(psycopg.Error):
    def __init__(self, sqlstate):
        super().__init__("x")
        self.sqlstate = sqlstate


@pytest.mark.parametrize("stage, error, expected", [
    ("publish", subprocess.CalledProcessError(1, "dbt"), ("dbt_exit_1", 1)),
    ("publish", subprocess.CalledProcessError(2, "dbt"), ("dbt_exit_2", 2)),
    ("publish", subprocess.CalledProcessError(137, "dbt"), ("dbt_exit_other", 137)),
    ("publish", RuntimeError("Silver or Gold build already running"), ("lock_busy", None)),
    ("publish", RuntimeError("another task is already running"), ("internal", None)),
    ("publish", RuntimeError("Quality evidence retention is not installed; apply ..."), ("retention_missing", None)),
    ("publish", RuntimeError("anything else"), ("internal", None)),
    ("publish", ValueError("Expected a successful Bronze batch"), ("identity_mismatch", None)),
    ("publish", ValueError("Incomplete candidate build"), ("publish_rejected", None)),
    ("publish", OSError("secret path /x/y"), ("internal", None)),
    ("publish", psycopg.OperationalError("refused"), ("db_error", None)),
    ("publish", SqlstateError("08007"), ("db_error", None)),
    ("publish", SqlstateError("28P01"), ("db_auth", None)),
    ("publish", SqlstateError("57P03"), ("db_unavailable", None)),
    ("publish", SqlstateError("08006"), ("db_unavailable", None)),
    ("publish", SqlstateError("53300"), ("db_unavailable", None)),
    ("publish", SqlstateError("53100"), ("db_error", None)),     # disk full is not transient
    ("publish", SqlstateError("53200"), ("db_error", None)),
    ("publish", SqlstateError("57P04"), ("db_error", None)),
    ("publish", SqlstateError("ZPF09"), ("identity_mismatch", None)),
    ("publish", SqlstateError("ZPF11"), ("evidence_missing", None)),
    ("publish", SqlstateError("ZPF04"), ("fenced", None)),
    ("publish", SqlstateError("ZPF05"), ("fenced", None)),
    ("publish", SqlstateError("ZPF01"), ("internal", None)),
    ("publish", SqlstateError("23505"), ("db_error", None)),
    ("ingest", pipeline_stage.ArchiveError("Batch 4: Missing CSV files: a.csv"), ("ingest_rejected", None)),
    ("ingest", pipeline_stage.ArchiveError("Batch 4: Archive changed during ingestion"), ("input_changed", None)),
    ("ingest", pipeline_stage.ArchiveError("Batch 4: Database operation failed (SQLSTATE 08006)"), ("db_unavailable", None)),
    ("ingest", pipeline_stage.ArchiveError("untrusted (SQLSTATE 08006)"), ("ingest_rejected", None)),
    ("ingest", pipeline_stage.ArchiveError("Batch 4: Database operation failed (SQLSTATE 23505)"), ("ingest_rejected", None)),
    ("ingest", FileNotFoundError("/secret/archive.zip"), ("input_error", None)),
    ("ingest", KeyError("x"), ("internal", None)),
])
def test_stage_failures_map_to_the_fixed_vocabulary(stage, error, expected):
    assert pipeline_stage.classify(stage, error) == expected


def test_error_vocabulary_matches_the_database_domain():
    sql = Path(__file__).resolve().parent.parent.joinpath("infra", "pipeline.sql").read_text(encoding="utf-8")
    domain = re.search(r"CREATE DOMAIN pipeline\.error_class AS text CHECK \(VALUE IN \((.*?)\)\)", sql, re.S).group(1)
    assert set(re.findall(r"'([a-z_0-9]+)'", domain)) == set(pipeline_stage.ERROR_CLASSES)


def test_retry_set_is_only_connect_time_failures():
    assert pipeline.RETRYABLE == {"db_unavailable", "lock_busy"}
    assert pipeline.MAX_ATTEMPTS == {"ingest": 3, "publish": 2}


# ------------------------------------------------------------------------------------------------ interpretation

def outcome(kind="exited", rc=0, report=None, contained=True):
    return Outcome(kind, rc, report, contained)


@pytest.mark.parametrize("stage, out, state, result, error_class", [
    ("ingest", outcome(report=GOOD_INGEST), "succeeded", "loaded", None),
    ("publish", outcome(report=dict(ok=True, stage="publish", result="published")), "succeeded", "published", None),
    ("publish", outcome(rc=1, report=dict(ok=False, stage="publish", error_class="dbt_exit_1", exit_code=1)), "failed", None, "dbt_exit_1"),
    ("publish", outcome(rc=3, report=None), "failed", None, "internal"),
    ("publish", outcome(rc=3, report=dict(ok=False, error_class="db_unavailable", exit_code=None)), "failed", None, "internal"),
    ("publish", outcome(rc=0, report=None), "failed", None, "internal"),            # exit 0 without a valid report is not success
    ("publish", outcome(rc=0, report=dict(ok=False, stage="publish", error_class="fenced", exit_code=None)), "failed", None, "internal"),
    ("publish", outcome(rc=-9, report=None), "failed", None, "killed"),
    ("publish", outcome("timeout", rc=-9), "timed_out", None, "timeout"),
    ("publish", outcome("cancel", rc=-15), "cancelled", None, None),
    ("publish", outcome(rc=0, report=dict(ok=True, stage="publish", result="published"), contained=False), "failed", None, "containment_unconfirmed"),
    ("publish", outcome("timeout", rc=None, contained=False), "failed", None, "containment_unconfirmed"),
])
def test_interpret(stage, out, state, result, error_class):
    decision = pipeline.interpret(stage, out)
    assert (decision.state, decision.result, decision.error_class) == (state, result, error_class)


def test_backoff_is_bounded_and_exit_codes_are_fixed(config):
    assert [pipeline.backoff(config, n) for n in (1, 2, 3, 4, 5, 6)] == [2, 4, 8, 16, 30, 30]
    assert list(range(10)) == [OK, FAILED, USAGE, BUSY, CANCELLED, TIMED_OUT, CONTAINMENT, SUPERVISION_LOST, 8, 9]
    assert [pipeline.exit_for(*a) for a in (("succeeded",), ("cancelled",), ("interrupted",), ("failed", "timeout"),
            ("failed", "containment_unconfirmed"), ("failed", "dbt_exit_1"))] == [0, 4, 7, 5, 6, 1]


# ------------------------------------------------------------------------------------------------ scripted lifecycle

class Clock:
    def __init__(self):
        self.now = 0.0
        self.slept = []

    def time(self):
        return self.now

    def sleep(self, seconds):
        self.slept.append(seconds)
        self.now += seconds


class FakeLocks:
    pid = 4242

    def __init__(self, global_ok=True, healthy=True):
        self.global_ok, self.health, self.closed = global_ok, healthy, False

    def try_global(self):
        return self.global_ok

    def hold_nonce(self, nonce):
        self.nonce = nonce
        return True

    def hold_run(self, run):
        return True

    def healthy(self):
        return self.health

    def close(self):
        self.closed = True


class FakeLedger:
    """Mirrors the ledger's decisions without the database (attribution wins, cancel wins over already_current)."""

    def __init__(self):
        self.calls, self.stale, self.attributed, self.cancel = [], [], False, False
        self.reconciled, self.fail_on, self.ingest_zpl04 = "interrupted", None, False

    def _note(self, name, *args):
        self.calls.append((name, *args))
        if self.fail_on == name:
            raise LedgerError("08006")

    def create_run(self, source, sha, revision, target, pid, nonce):
        self._note("create_run", source, sha, target)
        return 7

    def stale_runs(self):
        return list(self.stale)

    def reconcile(self, run, error_class):
        self._note("reconcile", run, error_class)
        return self.reconciled

    def cancel_requested(self, run):
        return self.cancel

    def request_cancel(self, run):
        self._note("request_cancel", run)
        self.cancel = True
        return "recorded"

    def start_attempt(self, run, stage, attempt, digest=None):
        if self.cancel:
            return False
        self._note("start", stage, attempt, digest)
        return True

    def finish_attempt(self, run, stage, attempt, d):
        self._note("finish", stage, attempt, d.state, d.error_class)

    def finish_ingest(self, run, attempt, d):
        if self.ingest_zpl04:
            raise LedgerError("ZPL04")
        self._note("finish_ingest", attempt, d.batch_id)

    def end_publish(self, run, attempt, d):
        self._note("end_publish", attempt, d.state, d.result, d.error_class)
        if self.attributed:
            return "succeeded", None
        if d.state == "succeeded":
            return ("cancelled" if self.cancel else "succeeded"), None
        return None, d.error_class

    def finish_run(self, run, state, error_class=None):
        self._note("finish_run", state, error_class)
        return "succeeded" if self.attributed else state


class Script:
    """A runner that returns scripted outcomes (or runs a callable for side effects) and records what it was given."""

    def __init__(self, *steps):
        self.steps, self.runs = list(steps), []

    def run(self, stage_args, env, timeout, monitor):
        self.runs.append((stage_args, env, timeout))
        step = self.steps.pop(0)
        return step(monitor) if callable(step) else step


def ok_ingest(sha, status="loaded", batch=3):
    return outcome(report=dict(ok=True, stage="ingest", result=status, batch_id=batch, archive_sha256=sha))


def ok_publish(result="published"):
    return outcome(report=dict(ok=True, stage="publish", result=result))


def fail(stage, error_class, rc=1, exit_code=None):
    return outcome(rc=rc, report=dict(ok=False, stage=stage, error_class=error_class, exit_code=exit_code))


@pytest.fixture
def archive(tmp_path):
    path = tmp_path / "sentinel-archive-path.zip"
    path.write_bytes(b"synthetic archive bytes")
    return path, hashlib.sha256(b"synthetic archive bytes").hexdigest()


def run_it(config, archive, *steps, ledger=None, locks=None, source="synthetic"):
    clock, ledger, locks = Clock(), ledger or FakeLedger(), locks or FakeLocks()
    script = Script(*steps)
    orchestrator = Orchestrator(config, ledger, locks, script, lambda: REVISION, clock=clock.time, sleep=clock.sleep)
    code = orchestrator.execute(archive[0], source)
    return code, ledger, script, clock, locks


def names(ledger):
    return [c[0] for c in ledger.calls]


def test_success_publishes_with_a_fresh_fence_token_per_attempt(config, archive):
    sha = archive[1]
    ledger = FakeLedger()
    ledger.attributed = True
    code, ledger, script, clock, locks = run_it(config, archive, ok_ingest(sha), ok_publish(), ledger=ledger)
    assert code == OK and locks.closed
    assert ledger.calls[0] == ("create_run", "synthetic", sha, f"synthetic-{sha}-{REVISION}")
    assert names(ledger) == ["create_run", "start", "finish_ingest", "start", "end_publish"]  # no finish_run: the ledger closed it
    start = next(c for c in ledger.calls if c[:2] == ("start", "publish"))
    options = script.runs[1][1]["PGOPTIONS"]
    token = re.search(r"pipeline_fence=([0-9a-f]{64})", options).group(1)
    assert start[3] == hashlib.sha256(token.encode()).hexdigest() and "pipeline_run=7" in options
    assert script.runs[0][0] == ["ingest", str(archive[0])] and script.runs[1][0] == ["publish", "3", "synthetic"]
    assert "PGOPTIONS" not in script.runs[0][1]


def test_already_current_run_succeeds_without_attribution(config, archive):
    code, ledger, *_ = run_it(config, archive, ok_ingest(archive[1], "already_loaded"), ok_publish("already_current"))
    assert code == OK and ("end_publish", 1, "succeeded", "already_current", None) in ledger.calls


def test_already_current_with_a_recorded_cancel_ends_cancelled(config, archive):
    ledger = FakeLedger()

    def cancel_then_noop(monitor):
        ledger.cancel = True
        return ok_publish("already_current")
    code, ledger, *_ = run_it(config, archive, ok_ingest(archive[1]), cancel_then_noop, ledger=ledger)
    assert code == CANCELLED
    assert ledger.calls[-1] == ("end_publish", 1, "succeeded", "already_current", None)  # the ledger finalised it as cancelled


def test_transient_ingest_failures_retry_with_bounded_backoff_then_succeed(config, archive):
    code, ledger, script, clock, _ = run_it(config, archive, fail("ingest", "db_unavailable"), fail("ingest", "lock_busy"),
                                            ok_ingest(archive[1]), ok_publish("already_current"))
    assert code == OK and sum(clock.slept) == 6  # 2 s then 4 s, slept in monitored 0.5 s ticks
    assert [c[2] for c in ledger.calls if c[:2] == ("start", "ingest")] == [1, 2, 3]


def test_retry_exhaustion_fails_with_the_last_classification(config, archive):
    code, ledger, script, *_ = run_it(config, archive, *[fail("ingest", "db_unavailable")] * 3)
    assert code == FAILED and len(script.runs) == 3
    assert ledger.calls[-1] == ("finish_run", "failed", "db_unavailable")
    code, ledger, script, *_ = run_it(config, archive, ok_ingest(archive[1]), fail("publish", "lock_busy"), fail("publish", "lock_busy"))
    assert code == FAILED and [r[0][0] for r in script.runs] == ["ingest", "publish", "publish"]  # the publish cap is two
    assert ledger.calls[-1] == ("finish_run", "failed", "lock_busy")


@pytest.mark.parametrize("error_class", ["dbt_exit_1", "dbt_exit_2", "dbt_exit_other", "ingest_rejected", "publish_rejected",
                                         "fenced", "db_auth", "db_error", "internal", "input_changed", "retention_missing"])
def test_ambiguous_or_definitive_failures_are_never_retried(config, archive, error_class):
    code, ledger, script, *_ = run_it(config, archive, ok_ingest(archive[1]), fail("publish", error_class))
    assert code == FAILED and len(script.runs) == 2
    assert ledger.calls[-1] == ("finish_run", "failed", error_class)
    code, ledger, script, *_ = run_it(config, archive, fail("ingest", error_class))
    assert len(script.runs) == 1


def test_a_timeout_fails_the_run_and_is_not_retried(config, archive):
    code, ledger, script, *_ = run_it(config, archive, ok_ingest(archive[1]), outcome("timeout", rc=-9))
    assert code == TIMED_OUT and len(script.runs) == 2
    assert ("end_publish", 1, "timed_out", None, "timeout") in ledger.calls and ledger.calls[-1] == ("finish_run", "failed", "timeout")


def test_the_overall_deadline_bounds_attempts_and_timeouts(config, archive):
    clock, ledger = Clock(), FakeLedger()

    def slow(monitor):
        clock.now += 3597  # leaves less than the minimum attempt window of the 3600 s deadline
        return fail("ingest", "db_unavailable")
    script = Script(slow, ok_ingest(archive[1]))
    code = Orchestrator(config, ledger, FakeLocks(), script, lambda: REVISION, clock=clock.time, sleep=clock.sleep).execute(archive[0], "synthetic")
    assert code == FAILED and len(script.runs) == 1 and ledger.calls[-1] == ("finish_run", "failed", "db_unavailable")
    assert script.runs[0][2] == 900  # per-attempt timeout = min(stage timeout, remaining)


def test_attempt_timeout_is_clipped_to_the_remaining_deadline(config, archive):
    clock = Clock()
    clock.now = 3600 - 100
    # deadline is computed from the clock at execute(): start there, so the full stage timeout is clipped only near the end
    script = Script(ok_ingest(archive[1]), ok_publish("already_current"))
    Orchestrator(config, FakeLedger(), FakeLocks(), script, lambda: REVISION, clock=clock.time, sleep=clock.sleep).execute(archive[0], "synthetic")
    assert script.runs[0][2] == 900 and script.runs[1][2] == 1800


def test_cancel_before_an_attempt_and_during_one_end_cancelled(config, archive):
    ledger = FakeLedger()
    ledger.cancel = True
    code, ledger, script, *_ = run_it(config, archive, ledger=ledger)
    assert code == CANCELLED and script.runs == [] and ledger.calls[-1] == ("finish_run", "cancelled", None)
    code, ledger, script, *_ = run_it(config, archive, ok_ingest(archive[1]), outcome("cancel", rc=-15))
    assert code == CANCELLED and ledger.calls[-1] == ("finish_run", "cancelled", None)
    assert ("end_publish", 1, "cancelled", None, None) in ledger.calls


def test_a_publication_attributed_before_cancel_completes_the_run_as_succeeded(config, archive):
    ledger = FakeLedger()
    ledger.attributed = True
    code, ledger, *_ = run_it(config, archive, ok_ingest(archive[1]), outcome("cancel", rc=-15), ledger=ledger)
    assert code == OK and ledger.calls[-1] == ("end_publish", 1, "cancelled", None, None)  # the ledger said succeeded


def test_a_killed_publisher_after_commit_is_reconciled_not_failed(config, archive):
    ledger = FakeLedger()
    ledger.attributed = True
    code, ledger, *_ = run_it(config, archive, ok_ingest(archive[1]), outcome(rc=-9), ledger=ledger)
    assert code == OK and "finish_run" not in names(ledger)


def test_supervision_loss_reconciles_and_never_claims_success(config, archive):
    ledger = FakeLedger()
    code, ledger, script, _, locks = run_it(config, archive, ok_ingest(archive[1]), outcome("supervision_lost", rc=-9), ledger=ledger)
    assert code == SUPERVISION_LOST and ledger.calls[-1] == ("reconcile", 7, "supervision_lost") and locks.closed
    ledger.reconciled = "succeeded"  # an attribution committed before the loss
    code, ledger, *_ = run_it(config, archive, ok_ingest(archive[1]), outcome("supervision_lost", rc=-9), ledger=ledger)
    assert code == OK


def test_the_monitor_reports_loss_cancel_and_ledger_failure(config, archive):
    seen = []

    def probe(monitor):
        seen.append(monitor())
        return ok_ingest(archive[1])
    ledger, locks = FakeLedger(), FakeLocks()
    run_it(config, archive, probe, ok_publish("already_current"), ledger=ledger, locks=locks)
    assert seen == [None]
    def lose_then_probe(monitor):
        locks.health = False
        return probe(monitor)

    run_it(config, archive, lose_then_probe, ledger=ledger, locks=locks)
    assert seen[-1] == "supervision_lost"
    locks.health, ledger.cancel = True, False

    def cancel_now(monitor):
        ledger.cancel = True
        seen.append(monitor())
        return outcome("cancel", rc=-15)
    run_it(config, archive, cancel_now, ledger=ledger, locks=locks)
    assert seen[-1] == "cancel"


def test_supervision_loss_between_stages_refuses_publish(config, archive):
    locks = FakeLocks()

    class LoseAfterIngest(FakeLedger):
        def finish_ingest(self, *args):
            super().finish_ingest(*args)
            locks.health = False

    code, ledger, script, *_ = run_it(config, archive, ok_ingest(archive[1]), ledger=LoseAfterIngest(), locks=locks)
    assert code == SUPERVISION_LOST and [args[0][0] for args in script.runs] == ["ingest"]
    assert names(ledger) == ["create_run", "start", "finish_ingest", "reconcile"]


def test_supervision_loss_after_attempt_insert_refuses_launch(config, archive):
    locks = FakeLocks()

    class LoseAtInsert(FakeLedger):
        def start_attempt(self, *args):
            started = super().start_attempt(*args)
            locks.health = False
            return started

    code, ledger, script, *_ = run_it(config, archive, ledger=LoseAtInsert(), locks=locks)
    assert code == SUPERVISION_LOST and script.runs == [] and names(ledger)[-1] == "reconcile"


def test_lock_health_checks_identities_including_key_width():
    nonce = (3 << 32) + 99
    keys = [(0, pipeline.GLOBAL_KEY, 1), (3, 99, 1), (pipeline.RUN_KEY, 7, 2)]

    def execute(query, args=None):
        return keys if args is None else SimpleNamespace(fetchone=lambda: (True,))

    locks = pipeline.LockSession(SimpleNamespace(info=SimpleNamespace(backend_pid=7), execute=execute))
    assert locks.try_global() and locks.hold_nonce(nonce) and locks.hold_run(7) and locks.healthy()
    keys[2] = (pipeline.RUN_KEY, 8, 2)
    assert not locks.healthy()
    keys[2] = (pipeline.RUN_KEY, 7, 1)
    assert not locks.healthy()


@pytest.mark.parametrize("platform, pid, test_mode", [("win32", 1, True), ("linux", 17, False)])
def test_run_rejects_unsupported_runtime_before_connecting(config, monkeypatch, platform, pid, test_mode):
    from dataclasses import replace

    monkeypatch.setattr(pipeline.sys, "platform", platform)
    monkeypatch.setattr(pipeline.os, "getpid", lambda: pid)
    monkeypatch.setattr(pipeline, "connect", lambda *_: pytest.fail("must reject before connecting"))
    assert pipeline.command_run(None, replace(config, test_mode=test_mode)) == USAGE


def test_run_requires_dump_protection_even_in_test_mode(monkeypatch):
    monkeypatch.setattr(pipeline.sys, "platform", "linux")
    monkeypatch.setattr(pipeline.os, "getpid", lambda: 17)
    monkeypatch.setattr(pipeline, "protect_supervisor", lambda: False)
    monkeypatch.setattr(pipeline, "connect", lambda *_: pytest.fail("must reject before connecting"))
    assert pipeline.command_run(SimpleNamespace(source="synthetic"), load_config({**ENV, "PIPELINE_TEST_MODE": "1"})) == USAGE
    monkeypatch.setattr(pipeline, "protect_supervisor", lambda: pytest.fail("must reject non-PID-1 Olist before prctl"))
    assert pipeline.command_run(SimpleNamespace(source="olist"), load_config({**ENV, "PIPELINE_TEST_MODE": "1"})) == USAGE


def test_a_signal_records_cancellation_through_the_ledger(config, archive):
    clock, ledger = Clock(), FakeLedger()
    script = Script(lambda monitor: (setattr(orchestrator, "stop", True), outcome("cancel", rc=-15) if monitor() == "cancel" else None)[1])
    orchestrator = Orchestrator(config, ledger, FakeLocks(), script, lambda: REVISION, clock=clock.time, sleep=clock.sleep)
    assert orchestrator.execute(archive[0], "synthetic") == CANCELLED and ("request_cancel", 7) in ledger.calls


def test_unconfirmed_containment_fails_closed_and_is_never_retried(config, archive):
    code, ledger, script, *_ = run_it(config, archive, ok_ingest(archive[1]), outcome("timeout", rc=None, contained=False),
                                      outcome(report=None))
    assert code == CONTAINMENT and len(script.runs) == 2
    assert ledger.calls[-1] == ("finish_run", "failed", "containment_unconfirmed")


def test_survivors_are_reported_even_when_a_publication_was_attributed(config, archive, capsys):
    ledger = FakeLedger()
    ledger.attributed = True  # the ledger state is `succeeded`, but the publisher's group could not be confirmed gone
    code, ledger, script, *_ = run_it(config, archive, ok_ingest(archive[1]), outcome("timeout", rc=None, contained=False), ledger=ledger)
    assert code == CONTAINMENT and "finish_run" not in names(ledger)
    assert '"event":"containment_unconfirmed"' in capsys.readouterr().err


def test_containment_uncertainty_survives_ledger_failure(config, archive):
    class Unavailable(FakeLedger):
        def end_publish(self, *args):
            raise LedgerError("08006")

    code, *_ = run_it(config, archive, ok_ingest(archive[1]), outcome("error", rc=None, contained=False), ledger=Unavailable())
    assert code == CONTAINMENT


def test_identity_is_preserved_across_the_stages(config, archive):
    code, ledger, script, *_ = run_it(config, archive, ok_ingest("b" * 64), ok_publish())  # the loaded archive is not ours
    assert code == FAILED and len(script.runs) == 1 and ledger.calls[-1] == ("finish_run", "failed", "input_changed")
    ledger = FakeLedger()
    ledger.ingest_zpl04 = True
    code, ledger, script, *_ = run_it(config, archive, ok_ingest(archive[1]), ledger=ledger)
    assert code == FAILED and ("finish", "ingest", 1, "failed", "identity_mismatch") in ledger.calls and len(script.runs) == 1


def test_a_second_orchestrator_is_refused_without_a_run_record(config, archive):
    code, ledger, script, _, locks = run_it(config, archive, locks=FakeLocks(global_ok=False))
    assert code == BUSY and ledger.calls == [] and script.runs == [] and locks.closed


def test_stale_runs_are_reconciled_before_a_new_run_starts(config, archive):
    ledger = FakeLedger()
    ledger.stale = [3, 4]
    code, ledger, *_ = run_it(config, archive, fail("ingest", "dbt_exit_1"), ledger=ledger)
    assert [c for c in ledger.calls[:3]] == [("reconcile", 3, "orchestrator_lost"), ("reconcile", 4, "orchestrator_lost"),
                                             ("create_run", "synthetic", archive[1], f"synthetic-{archive[1]}-{REVISION}")]


def test_an_unreadable_archive_never_touches_locks_or_the_ledger(config, tmp_path):
    clock, ledger, locks = Clock(), FakeLedger(), FakeLocks()
    code = Orchestrator(config, ledger, locks, Script(), lambda: REVISION, clock=clock.time).execute(tmp_path / "missing.zip", "synthetic")
    assert code == USAGE and ledger.calls == []


def test_ledger_failure_and_unexpected_errors_exit_without_a_traceback(config, archive, capsys):
    ledger = FakeLedger()
    ledger.fail_on = "start"
    code, *_ = run_it(config, archive, ledger=ledger)
    assert code == SUPERVISION_LOST

    class Boom(FakeLedger):
        def start_attempt(self, *a, **k):
            raise KeyError(f"secret {LEDGER_PW} {archive[0]}")
    code, boom, *_ = run_it(config, archive, ledger=Boom())
    assert code == FAILED and boom.calls[-1] == ("finish_run", "failed", "internal")
    captured = capsys.readouterr()
    assert "Traceback" not in captured.err and LEDGER_PW not in captured.err


def test_events_never_contain_credentials_paths_or_exception_text(config, archive, capsys):
    run_it(config, archive, ok_ingest(archive[1]), fail("publish", "dbt_exit_1", exit_code=1))
    err = capsys.readouterr().err
    assert err and all(json.loads(row)["event"] for row in err.splitlines())
    for secret in (LEDGER_PW, LOADER_PW, DBT_PW, "sentinel-archive-path", str(archive[0]), "synthetic archive bytes"):
        assert secret not in err


def test_the_cli_validates_arguments_and_configuration(tmp_path, capsys):
    secret_path = "/secret/archive-path.zip"
    for argv in ([], ["run"], ["run", "--archive", secret_path], ["run", "--archive", secret_path, "--source", "bogus"],
                 ["status", "x"], ["cancel"], ["frobnicate"]):
        with pytest.raises(SystemExit) as caught:
            pipeline.main(argv, env=ENV)
        assert caught.value.code == USAGE
    assert pipeline.main(["status", "0"], env=ENV) == USAGE
    assert pipeline.main(["run", "--archive", secret_path, "--source", "olist"], env={**ENV, "PIPELINE_PASSWORD": "short"}) == USAGE
    err = capsys.readouterr().err
    assert secret_path not in err and "short" not in err.replace("PIPELINE_PASSWORD", "")
