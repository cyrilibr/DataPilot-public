"""DP-06D Phase 1b: the orchestrator against the real ledger and fence on PostgreSQL. PENDING CI (needs the database).

Real: Ledger, LockSession, Orchestrator, advisory locks, the publication fence, the ingest child (a real process running the
frozen `ingest`) and, in the first test, the real `gold.publish` with a real dbt build. In-process stand-ins: the publisher
child in the scenario tests. It connects with the exact PGOPTIONS context the orchestrator generated, so the fence sees what a
real publisher would, while the test controls the interleaving (loss, cancel, late commit) that a real dbt build would not.

Fixtures, helpers and the published-snapshot restore come from tests/test_pipeline_postgres.py (the accepted Phase 1a suite).
"""
import json
import os
import re
import shutil
import signal
import time
from types import SimpleNamespace

import pytest

import test_silver
from test_pipeline_postgres import (_open, clean_slate, current, dbt_admin, ledger, publisher, stage, wait_released)  # noqa: F401
from warehouse import gold, pipeline
from warehouse.pipeline import (BUSY, CANCELLED, FAILED, OK, SUPERVISION_LOST, TIMED_OUT, TOO_LATE, LockSession, Ledger, Orchestrator,
                                Outcome, ProcessRunner, load_config)


@pytest.fixture(autouse=True)
def restore_signals():
    saved = {s: signal.getsignal(s) for s in (signal.SIGTERM, signal.SIGINT)}
    yield
    for signum, handler in saved.items():
        signal.signal(signum, handler)


def archive_for(make_archive, monkeypatch, tmp_path, tag):
    """The path of a synthetic archive that is NOT yet ingested (the orchestrator does that)."""
    seen = {}
    monkeypatch.setattr(test_silver, "ingest", lambda path: seen.setdefault("path", path) and {"batch_id": 0})
    test_silver.fixture(make_archive, extra_rows={"orders": [f"{tag},001,canceled,2018-01-03 12:00:00,,,,"]})
    target = tmp_path / f"{tag}.zip"
    shutil.copy(seen["path"], target)
    return target


class Publisher:
    """What the publisher child does, in-process, with the context the orchestrator generated."""

    def __init__(self, stage_args, env, monitor, orchestrator):
        self.batch_id, self.source = int(stage_args[1]), stage_args[2]
        self.options, self.monitor, self.orchestrator = env["PGOPTIONS"], monitor, orchestrator
        pairs = dict(re.findall(r"-c (\S+?)=(\S+)", self.options))
        self.context = pairs
        self.run, self.attempt = int(pairs["datapilot.pipeline_run"]), int(pairs["datapilot.pipeline_attempt"])
        self.target = f"{self.source}-{orchestrator.sha}-{orchestrator.revision()}"

    def db(self):
        return publisher(self.context)

    def stage(self, db):
        stage(db, SimpleNamespace(target=self.target, batch_id=self.batch_id, source=self.source), version=self.target)

    def commit(self):
        db = self.db()
        self.stage(db)
        db.commit()

    def late_commit(self):
        """A publisher that outlived its supervisor or run: must be refused at COMMIT and leave nothing."""
        db = self.db()
        self.stage(db)
        with pytest.raises(Exception) as caught:
            db.commit()
        db.rollback()
        return caught.value.sqlstate

    def lose_supervision(self):
        pid = self.orchestrator.locks.pid
        self.orchestrator.locks.db.close()
        wait_released(pid)  # the server drops the session locks when the backend exits
        while (reason := self.monitor()) is None:
            time.sleep(0.05)
        assert reason == "supervision_lost"


OK_PUBLISHED = Outcome("exited", 0, {"v": 1, "ok": True, "stage": "publish", "result": "published"}, True)
OK_CURRENT = Outcome("exited", 0, {"v": 1, "ok": True, "stage": "publish", "result": "already_current"}, True)
LOST = Outcome("supervision_lost", -9, None, True)


def failure(stage_name, error_class):
    return Outcome("exited", 1, {"v": 1, "ok": False, "stage": stage_name, "error_class": error_class, "exit_code": None}, True)


class Hybrid:
    """The real process runner for ingest unless `ingest` is scripted; `publish` is a callable taking a Publisher."""

    def __init__(self, config, publish, ingest=None):
        self.real, self.publish, self.ingest, self.orchestrator, self.log = ProcessRunner(config), publish, ingest, None, []

    def run(self, stage_args, env, timeout, monitor):
        self.log.append(stage_args[0])
        if stage_args[0] == "ingest":
            return self.ingest(stage_args, env, monitor) if self.ingest else self.real.run(stage_args, env, timeout, monitor)
        return self.publish(Publisher(stage_args, env, monitor, self.orchestrator))


def orchestrate(publish, archive, ingest=None, source="synthetic"):
    config = load_config(os.environ)
    locks, led = LockSession(pipeline.connect(config)), Ledger(pipeline.connect(config))
    _open.extend((locks.db, led.db))
    runner = Hybrid(config, publish, ingest)
    orchestrator = Orchestrator(config, led, locks, runner, gold.revision)
    runner.orchestrator = orchestrator
    return orchestrator, orchestrator.execute(archive, source), runner


def latest():
    return ledger().execute("SELECT run_id, state, outcome, error_class, recovered, cancel_requested_at IS NOT NULL "
                            "FROM pipeline.runs ORDER BY run_id DESC LIMIT 1").fetchone()


def attempts(run):
    return ledger().execute("SELECT stage, attempt, state, result, error_class FROM pipeline.stage_attempts WHERE run_id = %s "
                            "ORDER BY started_at, stage, attempt", (run,)).fetchall()


def publications(run):
    return ledger().execute("SELECT attempt, dataset_version FROM pipeline.publications WHERE run_id = %s", (run,)).fetchall()


def cli(*argv):
    return pipeline.main(list(argv), env={**os.environ, "PIPELINE_TEST_MODE": "1"})


def test_lock_health_rejects_a_different_key_with_the_same_count():
    locks = LockSession(ledger())
    assert locks.try_global() and locks.hold_nonce(2**40 + 1) and locks.hold_run(7) and locks.healthy()
    assert locks.db.execute("SELECT pg_advisory_unlock(%s, %s)", (pipeline.RUN_KEY, 7)).fetchone()[0]
    assert locks.db.execute("SELECT pg_try_advisory_lock(%s, %s)", (pipeline.RUN_KEY, 8)).fetchone()[0]
    assert not locks.healthy()


# ---------------------------------------------------------------------------------------------- the real thing

def test_real_stages_end_to_end_then_already_current(make_archive, monkeypatch, tmp_path, capsys):
    path = archive_for(make_archive, monkeypatch, tmp_path, "orch-real")
    assert cli("run", "--archive", str(path), "--source", "synthetic") == OK  # real ingest child, real gold.publish with dbt
    run, state, outcome, error, recovered, cancelled = latest()
    assert (state, outcome, error, recovered, cancelled) == ("succeeded", "published", None, False, False)
    assert [a[:4] for a in attempts(run)] == [("ingest", 1, "succeeded", "loaded"), ("publish", 1, "succeeded", "published")]
    version, published_at, batch = current()[0]
    assert publications(run) == [(1, version)] and version.startswith("synthetic-")

    assert cli("run", "--archive", str(path), "--source", "synthetic") == OK  # same archive, same definitions: a no-op
    second, state, outcome, *_ = latest()
    assert second > run and (state, outcome) == ("succeeded", "already_current")
    assert [a[:4] for a in attempts(second)] == [("ingest", 1, "succeeded", "already_loaded"),
                                                 ("publish", 1, "succeeded", "already_current")]
    assert publications(second) == [] and current()[0][1] == published_at  # nothing published, nothing attributed

    capsys.readouterr()
    assert cli("status", str(second)) == OK
    shown = json.loads(capsys.readouterr().out)
    assert shown["state"] == "succeeded" and shown["publication_attributed"] is False and shown["attempts"][1]["result"] == "already_current"
    assert cli("status") == OK and json.loads(capsys.readouterr().out)["run_id"] == second  # the latest by default
    assert cli("status", "999999999") == pipeline.NOT_FOUND
    assert cli("cancel", str(second)) == TOO_LATE and cli("cancel", "999999999") == pipeline.NOT_FOUND


def test_a_second_orchestrator_is_refused_while_the_global_lock_is_held(make_archive, monkeypatch, tmp_path):
    path = archive_for(make_archive, monkeypatch, tmp_path, "orch-busy")
    holder = ledger()
    assert holder.execute("SELECT pg_try_advisory_lock(%s)", (pipeline.GLOBAL_KEY,)).fetchone()[0]
    before = ledger().execute("SELECT count(*) FROM pipeline.runs").fetchone()[0]
    assert cli("run", "--archive", str(path), "--source", "synthetic") == BUSY
    assert ledger().execute("SELECT count(*) FROM pipeline.runs").fetchone()[0] == before


# ---------------------------------------------------------------------------------------------- publication outcomes

def test_publication_is_attributed_atomically_with_the_orchestrators_own_token(make_archive, monkeypatch, tmp_path):
    path = archive_for(make_archive, monkeypatch, tmp_path, "orch-pub")

    def publish(p):
        p.commit()
        return OK_PUBLISHED
    _, code, _ = orchestrate(publish, path)
    run, state, outcome, *_ = latest()
    assert code == OK and (state, outcome) == ("succeeded", "published")
    assert len(publications(run)) == 1 and current()[0][0].startswith("synthetic-")


def test_supervisor_loss_before_commit_leaves_no_publication_and_a_recoverable_run(make_archive, monkeypatch, tmp_path):
    path = archive_for(make_archive, monkeypatch, tmp_path, "orch-loss")
    late = {}

    def publish(p):
        p.lose_supervision()
        late["code"] = p.late_commit()  # the orphaned publisher tries anyway
        return LOST
    _, code, _ = orchestrate(publish, path)
    run, state, outcome, error, recovered, _ = latest()
    assert code == SUPERVISION_LOST and (state, error, recovered) == ("interrupted", "supervision_lost", True)
    assert late["code"] in ("ZPF08", "ZPF04") and publications(run) == [] and current() == []
    assert attempts(run)[-1][2:] == ("interrupted", None, "supervision_lost")
    # A publisher that arrives after the run was recovered is refused for the same reason, whatever its token says.
    assert publish_after(run) in ("ZPF04", "ZPF08")


def publish_after(run):
    batch_id, target = ledger().execute("SELECT batch_id, target_dataset_version FROM pipeline.runs WHERE run_id = %s", (run,)).fetchone()
    db = publisher({"datapilot.pipeline_run": run, "datapilot.pipeline_attempt": 1, "datapilot.pipeline_fence": "0" * 64})
    stage(db, SimpleNamespace(target=target, batch_id=batch_id, source="synthetic"))
    with pytest.raises(Exception) as caught:
        db.commit()
    return caught.value.sqlstate


def test_supervisor_loss_after_commit_is_reconciled_as_succeeded_not_interrupted(make_archive, monkeypatch, tmp_path):
    path = archive_for(make_archive, monkeypatch, tmp_path, "orch-after")

    def publish(p):
        p.commit()          # admitted and committed with its attribution ...
        p.lose_supervision()  # ... and only then the supervisor connection is lost
        return LOST
    _, code, _ = orchestrate(publish, path)
    run, state, outcome, error, recovered, _ = latest()
    assert code == OK and (state, outcome, error, recovered) == ("succeeded", "published", None, True)
    assert len(publications(run)) == 1 and attempts(run)[-1][2:4] == ("succeeded", "published")


def test_cancel_before_admission_rolls_the_publisher_back(make_archive, monkeypatch, tmp_path):
    path = archive_for(make_archive, monkeypatch, tmp_path, "orch-cancel")
    late = {}

    def publish(p):
        assert cli("cancel", str(p.run)) == OK
        while p.monitor() is None:
            time.sleep(0.05)
        late["code"] = p.late_commit()
        return Outcome("cancel", -15, None, True)
    _, code, _ = orchestrate(publish, path)
    run, state, _, error, recovered, cancelled = latest()
    assert code == CANCELLED and (state, cancelled, recovered) == ("cancelled", True, False)
    assert late["code"] in ("ZPF05", "ZPF04") and publications(run) == [] and current() == []
    assert attempts(run)[-1][2] == "cancelled"


def test_cancel_after_admission_is_too_late_and_the_run_succeeds(make_archive, monkeypatch, tmp_path, capsys):
    path = archive_for(make_archive, monkeypatch, tmp_path, "orch-late")
    seen = {}

    def publish(p):
        p.commit()
        seen["cancel"] = cli("cancel", str(p.run))
        return OK_PUBLISHED
    _, code, _ = orchestrate(publish, path)
    run, state, outcome, _, _, cancelled = latest()
    assert code == OK and seen["cancel"] == TOO_LATE and (state, outcome, cancelled) == ("succeeded", "published", False)
    assert json.loads(capsys.readouterr().out.splitlines()[-1]) == {"run_id": run, "cancel": "too_late"}


def test_already_current_publication_is_a_no_op_and_a_cancel_wins_over_it(make_archive, monkeypatch, tmp_path):
    path = archive_for(make_archive, monkeypatch, tmp_path, "orch-cur")

    def publish_first(p):
        p.commit()
        return OK_PUBLISHED
    orchestrate(publish_first, path)
    first, *_ = latest()
    published_at = current()[0][1]

    _, code, _ = orchestrate(lambda p: OK_CURRENT, path)
    run, state, outcome, *_ = latest()
    assert code == OK and (state, outcome) == ("succeeded", "already_current") and publications(run) == []

    def cancel_then_noop(p):
        assert cli("cancel", str(p.run)) == OK
        return OK_CURRENT  # the child finished its no-op after the cancel was recorded
    _, code, _ = orchestrate(cancel_then_noop, path)
    run, state, outcome, _, _, cancelled = latest()
    assert code == CANCELLED and (state, outcome, cancelled) == ("cancelled", None, True)
    assert publications(run) == [] and run > first and current()[0][1] == published_at
    assert attempts(run)[-1][2:4] == ("succeeded", "already_current")


# ---------------------------------------------------------------------------------------------- recovery

def test_a_dead_supervisors_run_is_recovered_before_the_next_run_starts(make_archive, monkeypatch, tmp_path):
    from test_pipeline_postgres import Scenario, make_batch
    batch_id, sha = make_batch(make_archive, "orch-stale")
    dead = Scenario(batch_id, sha)
    dead.ingest()
    dead.begin_publish()
    dead.sup.lose()  # the supervisor vanished mid-publish
    path = archive_for(make_archive, monkeypatch, tmp_path, "orch-next")
    _, code, _ = orchestrate(lambda p: OK_CURRENT, path, ingest=lambda *a: Outcome("exited", 1, {
        "v": 1, "ok": False, "stage": "ingest", "error_class": "ingest_rejected", "exit_code": None}, True))
    assert code == FAILED
    row = ledger().execute("SELECT state, error_class, recovered FROM pipeline.runs WHERE run_id = %s", (dead.run,)).fetchone()
    assert row == ("interrupted", "orchestrator_lost", True)
    assert attempts(dead.run)[-1][2:] == ("interrupted", None, "orchestrator_lost")


def test_recovery_reconciles_an_attributed_publication_before_calling_the_run_interrupted(make_archive):
    from test_pipeline_postgres import Scenario, make_batch
    batch_id, sha = make_batch(make_archive, "orch-attr")
    dead = Scenario(batch_id, sha)
    dead.ingest()
    dead.begin_publish()
    db = publisher(dead.context)
    stage(db, dead)
    db.commit()           # admitted and committed ...
    dead.sup.lose()       # ... but the supervisor died before it could record the success
    config = load_config(os.environ)
    led = Ledger(pipeline.connect(config))
    _open.append(led.db)
    assert led.stale_runs() == [dead.run] and led.reconcile(dead.run, "orchestrator_lost") == "succeeded"
    row = ledger().execute("SELECT state, outcome, error_class, recovered FROM pipeline.runs WHERE run_id = %s", (dead.run,)).fetchone()
    assert row == ("succeeded", "published", None, True)


# ---------------------------------------------------------------------------------------------- retries and timeouts

def test_retry_exhaustion_is_recorded_attempt_by_attempt(make_archive, monkeypatch, tmp_path):
    path = archive_for(make_archive, monkeypatch, tmp_path, "orch-retry")
    monkeypatch.setattr(pipeline, "backoff", lambda config, failures: 0)
    _, code, runner = orchestrate(lambda p: None, path, ingest=lambda *a: failure("ingest", "db_unavailable"))
    run, state, _, error, *_ = latest()
    assert code == FAILED and (state, error) == ("failed", "db_unavailable") and runner.log == ["ingest"] * 3
    assert [a[:3] for a in attempts(run)] == [("ingest", n, "failed") for n in (1, 2, 3)]

    attempt = iter([failure("publish", "lock_busy"), failure("publish", "lock_busy")])
    _, code, runner = orchestrate(lambda p: next(attempt), path)
    run, state, _, error, *_ = latest()
    assert code == FAILED and error == "lock_busy" and runner.log == ["ingest", "publish", "publish"]
    assert [a[:3] for a in attempts(run) if a[0] == "publish"] == [("publish", 1, "failed"), ("publish", 2, "failed")]


def test_a_publish_timeout_is_not_retried_and_dbt_failures_are_not_retried(make_archive, monkeypatch, tmp_path):
    path = archive_for(make_archive, monkeypatch, tmp_path, "orch-timeout")
    _, code, runner = orchestrate(lambda p: Outcome("timeout", -9, None, True), path)
    run, state, _, error, *_ = latest()
    assert code == TIMED_OUT and (state, error) == ("failed", "timeout") and runner.log == ["ingest", "publish"]
    assert attempts(run)[-1][2:] == ("timed_out", None, "timeout")
    _, code, runner = orchestrate(lambda p: failure("publish", "dbt_exit_1"), path)
    assert code == FAILED and latest()[3] == "dbt_exit_1" and runner.log == ["ingest", "publish"]


def test_an_unconfirmed_containment_fails_the_run_closed(make_archive, monkeypatch, tmp_path):
    path = archive_for(make_archive, monkeypatch, tmp_path, "orch-contain")
    _, code, runner = orchestrate(lambda p: Outcome("timeout", None, None, False), path)
    run, state, _, error, *_ = latest()
    assert code == pipeline.CONTAINMENT and (state, error) == ("failed", "containment_unconfirmed")
    assert publish_after(run) == "ZPF04"  # whatever survived can no longer publish for this run
