"""DP-06D Phase 1a: the pipeline ledger and the publication fence (infra/pipeline.sql) on a real PostgreSQL.

Runs in the CI `checks` service after infra/bronze.sql, silver.sql, gold.sql, quality.sql and pipeline.sql are applied
(PIPELINE_PASSWORD is passed to the container; without it every test here fails, never skips). It was written without a
local database (resource policy), so its first CI run is the acceptance of the SQL it exercises. docs/DP06D.md has the
semantics each test pins.

Isolation: the append-only ledger keeps finished runs. The autouse fixture settles leftover runs and restores the complete
published snapshot in one transaction. Direct tests insert minimal metadata and evidence through the fence. The first test
runs the real publisher (`gold.publish`, a real dbt build), which also replaces the analytical tables.
"""
import functools
import hashlib
import os
import secrets
import threading
import time

import psycopg
import pytest
from psycopg import sql

from test_silver import fixture
from warehouse import gold

RUN_KEY = 71004
_open = []


@functools.cache
def revision():
    return gold.revision()


def _connect(user, password, **kw):
    db = psycopg.connect(user=user, password=os.environ[password], **kw)
    _open.append(db)
    return db


def ledger(autocommit=True):
    return _connect("datapilot_pipeline", "PIPELINE_PASSWORD", autocommit=autocommit)


def dbt_admin():
    return _connect("datapilot_dbt", "DBT_PASSWORD", autocommit=True)


def loader_db():
    return _connect("datapilot_loader", "PGPASSWORD", autocommit=True)


def api_db():
    return _connect("datapilot_api", "API_PASSWORD", autocommit=True)


def publisher(context=None):
    """A publisher session (non-autocommit: the fence fires at COMMIT). `context` is the orchestration context that
    PGOPTIONS carries into the frozen publisher in production."""
    options = " ".join(f"-c {k}={v}" for k, v in (context or {}).items())
    return _connect("datapilot_dbt", "DBT_PASSWORD", **({"options": options} if options else {}))


def token_digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


def wait_until(predicate, what, timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}")


def wait_blocked(pid):
    probe = ledger()
    wait_until(lambda: probe.execute("SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = %s AND NOT granted)",
                                     (pid,)).fetchone()[0], f"backend {pid} to block on a lock")


def wait_released(pid):
    probe = ledger()
    wait_until(lambda: not probe.execute("SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = %s AND locktype = 'advisory')",
                                         (pid,)).fetchone()[0], f"backend {pid} to release its advisory locks")


def in_thread(work):
    box = {}

    def target():
        try:
            box["value"] = work()
        except BaseException as error:  # reported to the test thread
            box["error"] = error

    thread = threading.Thread(target=target)
    thread.start()
    return thread, box


def rejected(code, db, work):
    """`work` must fail with exactly this SQLSTATE and leave no trace."""
    with pytest.raises(psycopg.Error) as caught:
        with db.transaction():
            work()
    assert caught.value.sqlstate == code, (code, caught.value.sqlstate, str(caught.value).splitlines()[0])


class Supervisor:
    """The orchestrator's lock session (the real one arrives in Phase 1b): ONE backend holding both advisory keys."""

    def __init__(self):
        self.db = ledger()
        self.pid = self.db.info.backend_pid
        self.nonce = secrets.randbits(62) | 1

    def hold(self, run, nonce=True):
        assert self.db.execute("SELECT pg_try_advisory_lock(%s, %s)", (RUN_KEY, run)).fetchone()[0]
        if nonce:
            assert self.db.execute("SELECT pg_try_advisory_lock(%s)", (self.nonce,)).fetchone()[0]

    def lose(self):
        """Connection loss: the server releases the session locks when the backend exits."""
        self.db.close()
        wait_released(self.pid)


class Scenario:
    """One run and the writer protocol around it (Phase 1b implements the same statements in the orchestrator)."""

    def __init__(self, batch_id, sha, source="synthetic", hold=True):
        self.db = ledger()
        self.sup = Supervisor()
        self.batch_id, self.sha, self.source = batch_id, sha, source
        self.target = f"{source}-{sha}-{revision()}"
        self.attempt, self.token = None, None
        with self.db.transaction():
            self.run = self.db.execute(
                "INSERT INTO pipeline.runs (pipeline, source, archive_sha256, definitions_revision, target_dataset_version, "
                "supervisor_pid, supervisor_nonce) VALUES ('warehouse_refresh', %s, %s, %s, %s, %s, %s) RETURNING run_id",
                (source, sha, revision(), self.target, self.sup.pid, self.sup.nonce)).fetchone()[0]
        if hold:
            self.sup.hold(self.run)

    def lock(self):
        self.db.execute("SELECT 1 FROM pipeline.runs WHERE run_id = %s FOR UPDATE", (self.run,))

    def add_attempt(self, stage, attempt, digest=None):
        with self.db.transaction():
            self.lock()
            self.db.execute("INSERT INTO pipeline.stage_attempts (run_id, stage, attempt, fence_digest) VALUES (%s, %s, %s, %s)",
                            (self.run, stage, attempt, digest))

    def finish(self, stage, attempt, state, result=None, error_class=None):
        with self.db.transaction():
            self.lock()
            self.db.execute("UPDATE pipeline.stage_attempts SET state = %s, result = %s, error_class = %s "
                            "WHERE run_id = %s AND stage = %s AND attempt = %s",
                            (state, result, error_class, self.run, stage, attempt))

    def finish_run(self, state, outcome=None, error_class=None, recovered=False):
        with self.db.transaction():
            self.lock()
            self.db.execute("UPDATE pipeline.runs SET state = %s, outcome = %s, error_class = %s, recovered = %s WHERE run_id = %s",
                            (state, outcome, error_class, recovered, self.run))

    def ingest(self, result="loaded"):
        with self.db.transaction():
            self.add_attempt("ingest", 1)
            self.finish("ingest", 1, "succeeded", result=result)
            self.db.execute("UPDATE pipeline.runs SET batch_id = %s WHERE run_id = %s", (self.batch_id, self.run))

    def begin_publish(self, attempt=1):
        self.attempt, self.token = attempt, secrets.token_hex(32)
        self.add_attempt("publish", attempt, token_digest(self.token))
        return self.token

    @property
    def context(self):
        return {"datapilot.pipeline_run": self.run, "datapilot.pipeline_attempt": self.attempt,
                "datapilot.pipeline_fence": self.token}

    def cancel(self):
        with self.db.transaction():
            self.lock()
            self.db.execute("UPDATE pipeline.runs SET cancel_requested_at = clock_timestamp() WHERE run_id = %s", (self.run,))

    def state(self):
        return self.db.execute("SELECT state, outcome, error_class, recovered, cancel_requested_at IS NOT NULL "
                               "FROM pipeline.runs WHERE run_id = %s", (self.run,)).fetchone()

    def publications(self):
        return self.db.execute("SELECT attempt, dataset_version, published_at, batch_id, evidence_digest "
                               "FROM pipeline.publications WHERE run_id = %s", (self.run,)).fetchall()

    def complete(self):
        """The success epilogue after an attributed publication."""
        self.finish("publish", self.attempt, "succeeded", result="published")
        self.finish_run("succeeded", outcome="published")


def stage(db, scenario, version=None, batch_id=None):
    """Stage a minimal publication in the publisher's transaction (what replace_snapshot and retain_quality produce for the
    fence: one dataset row and its evidence row)."""
    version = version or scenario.target
    batch_id = scenario.batch_id if batch_id is None else batch_id
    db.execute("DELETE FROM published.dataset")
    db.execute("INSERT INTO published.dataset (batch_id, dataset_version, source, coverage_start, coverage_end) "
               "VALUES (%s, %s, %s, '2018-01-01', '2018-01-02')", (batch_id, version, scenario.source))
    db.execute("INSERT INTO published.quality_evidence (dataset_version, schema_version, inventory_digest, evidence_digest, "
               "record) VALUES (%s, 'dp06b-1', %s, %s, '{}')", (version, secrets.token_hex(32), secrets.token_hex(32)))


def current():
    return dbt_admin().execute("SELECT dataset_version, published_at, batch_id FROM published.dataset").fetchall()


def attributed_now():
    """True iff the CURRENT publication is the one a run's atomic record describes."""
    return ledger().execute("SELECT EXISTS (SELECT 1 FROM pipeline.publications p JOIN published.dataset d "
                            "ON d.dataset_version = p.dataset_version AND d.published_at = p.published_at)").fetchone()[0]


def orchestrated(batch_id, sha, source="synthetic"):
    """A complete attributed publication through the real fence."""
    scenario = Scenario(batch_id, sha, source)
    scenario.ingest()
    scenario.begin_publish()
    db = publisher(scenario.context)
    stage(db, scenario)
    db.commit()
    scenario.complete()
    return scenario


def reconcile(db, run):
    """The documented recovery step. The caller holds the run row lock (SELECT .. FOR UPDATE) in this transaction, so an
    admitted publication has already committed or rolled back and the read below sees its atomic record."""
    if db.execute("SELECT attempt FROM pipeline.publications WHERE run_id = %s", (run,)).fetchone():
        db.execute("UPDATE pipeline.stage_attempts SET state = 'succeeded', result = 'published' "
                   "WHERE run_id = %s AND stage = 'publish' AND state = 'running'", (run,))
        db.execute("UPDATE pipeline.runs SET state = 'succeeded', outcome = 'published', recovered = true WHERE run_id = %s", (run,))
        return "reconciled"
    db.execute("UPDATE pipeline.stage_attempts SET state = 'interrupted', error_class = 'orchestrator_lost' "
               "WHERE run_id = %s AND state = 'running'", (run,))
    db.execute("UPDATE pipeline.runs SET state = 'interrupted', error_class = 'orchestrator_lost', recovered = true "
               "WHERE run_id = %s", (run,))
    return "interrupted"


def recover(scenario, connection=None):
    db = connection or scenario.db
    with db.transaction():
        db.execute("SET LOCAL lock_timeout = '25s'")
        db.execute("SET LOCAL statement_timeout = '28s'")
        db.execute("SELECT 1 FROM pipeline.runs WHERE run_id = %s FOR UPDATE", (scenario.run,))
        return reconcile(db, scenario.run)


def make_batch(make_archive, tag):
    batch_id = fixture(make_archive, extra_rows={"orders": [f"{tag},001,canceled,2018-01-03 12:00:00,,,,"]})
    sha = ledger().execute("SELECT archive_sha256 FROM bronze.batches WHERE batch_id = %s", (batch_id,)).fetchone()[0]
    return batch_id, sha


def settle():
    """Leave no running run behind a failed test (the unique index would fail every later test)."""
    db = ledger(autocommit=False)
    db.execute("SET LOCAL lock_timeout = '10s'")
    for (run,) in db.execute("SELECT run_id FROM pipeline.runs WHERE state = 'running' FOR UPDATE").fetchall():
        if db.execute("SELECT 1 FROM pipeline.publications WHERE run_id = %s", (run,)).fetchone():
            db.execute("UPDATE pipeline.stage_attempts SET state = 'succeeded', result = 'published' "
                       "WHERE run_id = %s AND stage = 'publish' AND state = 'running'", (run,))
            db.execute("UPDATE pipeline.runs SET state = 'succeeded', outcome = 'published', recovered = true WHERE run_id = %s", (run,))
            continue
        db.execute("UPDATE pipeline.stage_attempts SET state = 'failed', error_class = 'internal' "
                   "WHERE run_id = %s AND state = 'running'", (run,))
        db.execute("UPDATE pipeline.runs SET state = 'failed', error_class = 'internal' WHERE run_id = %s", (run,))
    db.commit()
    db.close()


def publication_rows(db, name):
    if db.execute("SELECT to_regclass(%s)", (f"published.{name}",)).fetchone()[0] is None:
        return None
    table = sql.Identifier("published", name)
    with db.cursor().copy(sql.SQL("COPY {} TO STDOUT").format(table)) as copy:
        return b"".join(copy)


@pytest.fixture(autouse=True)
def clean_slate():
    settle()
    with dbt_admin() as admin:
        _open.remove(admin)  # Keep this connection available for teardown.
        with admin.transaction():
            saved = {name: publication_rows(admin, name) for name in (*gold.MODELS, "dataset", "quality_evidence")}
            admin.execute("DELETE FROM published.dataset")  # the evidence row cascades
        try:
            yield
        finally:
            for db in _open:
                db.close()
            _open.clear()
            with admin.transaction():
                admin.execute("DELETE FROM published.dataset")
                for name, rows in saved.items():
                    table = sql.Identifier("published", name)
                    if rows is None:
                        admin.execute(sql.SQL("DROP TABLE IF EXISTS {}").format(table))
                    else:
                        if name in gold.MODELS:
                            admin.execute(sql.SQL("DELETE FROM {}").format(table))
                        if rows:
                            with admin.cursor().copy(sql.SQL("COPY {} FROM STDIN").format(table)) as copy:
                                copy.write(rows)
            # Check every relation after commit, including the tables the real publisher replaces or creates.
            for name, rows in saved.items():
                restored = publication_rows(admin, name)
                if rows is None:
                    assert restored is None, name
                else:
                    # Text COPY escapes embedded newlines. Sort row bytes to ignore physical order.
                    assert restored is not None and sorted(restored.split(b"\n")) == sorted(rows.split(b"\n")), name
            settle()


# ---------------------------------------------------------------------------------------------- T1 the real publisher

def test_real_publisher_is_attributed_atomically_and_already_current_is_a_no_op(make_archive, monkeypatch):
    batch_id, sha = make_batch(make_archive, "pl-real")
    scenario = Scenario(batch_id, sha)
    scenario.ingest()
    scenario.begin_publish()
    # The production channel: libpq applies PGOPTIONS to the frozen publisher's own connection (locked_batch passes no options).
    monkeypatch.setenv("PGOPTIONS", " ".join(f"-c {k}={v}" for k, v in scenario.context.items()))
    assert gold.publish(batch_id, "synthetic") == "published"
    monkeypatch.delenv("PGOPTIONS")
    version, published_at, batch = current()[0]
    assert version == scenario.target and batch == batch_id
    attempt, pub_version, pub_at, pub_batch, digest = scenario.publications()[0]
    assert (attempt, pub_version, pub_at, pub_batch) == (1, scenario.target, published_at, batch_id)
    assert digest == api_db().execute("SELECT evidence_digest FROM gold.v_quality_evidence WHERE dataset_version = %s",
                                      (scenario.target,)).fetchone()[0]
    assert attributed_now()
    scenario.complete()
    assert scenario.state() == ("succeeded", "published", None, False, False)

    # The same intent again: the frozen publisher returns before any insert, so the fence never fires and nothing is attributed.
    again = Scenario(batch_id, sha)
    again.ingest(result="already_loaded")
    again.begin_publish()
    monkeypatch.setenv("PGOPTIONS", " ".join(f"-c {k}={v}" for k, v in again.context.items()))
    assert gold.publish(batch_id, "synthetic") == "already_published"
    monkeypatch.delenv("PGOPTIONS")
    assert again.publications() == []
    rejected("ZPL16", again.db, lambda: again.finish("publish", 1, "succeeded", result="published"))
    again.finish("publish", 1, "succeeded", result="already_current")
    again.finish_run("succeeded", outcome="already_current")
    assert current()[0][1] == published_at  # unchanged


# ---------------------------------------------------------------------------------------------- T2 manual republish

def test_manual_republish_of_an_older_version_is_unattributed(make_archive):
    a_batch, a_sha = make_batch(make_archive, "pl-a")
    b_batch, b_sha = make_batch(make_archive, "pl-b")
    a = orchestrated(a_batch, a_sha)
    b = orchestrated(b_batch, b_sha)
    assert current()[0][0] == b.target and attributed_now()
    first_a = a.publications()[0][2]

    manual = publisher()  # no orchestration context: an ordinary manual publication
    stage(manual, a)
    manual.commit()
    version, published_at, _ = current()[0]
    assert version == a.target and published_at != first_a  # a new publication of the same version
    assert not attributed_now()                                # ... which no run produced
    assert len(a.publications()) == 1 and len(b.publications()) == 1
    assert a.publications()[0][2] == first_a                   # run A keeps the record of ITS publication
    assert a.state()[:2] == ("succeeded", "published") and b.state()[:2] == ("succeeded", "published")


# ---------------------------------------------------------------------------------------------- T3 / #6 already current

def test_already_current_run_is_never_attributed(make_archive):
    batch_id, sha = make_batch(make_archive, "pl-cur")
    first = orchestrated(batch_id, sha)
    other_batch, other_sha = make_batch(make_archive, "pl-cur-other")

    second = Scenario(batch_id, sha)
    second.ingest(result="already_loaded")
    second.begin_publish()
    rejected("ZPL16", second.db, lambda: second.finish("publish", 1, "succeeded", result="published"))
    second.finish("publish", 1, "succeeded", result="already_current")
    rejected("ZPL08", second.db, lambda: second.finish_run("succeeded", outcome="published"))
    second.finish_run("succeeded", outcome="already_current")
    assert second.publications() == [] and len(first.publications()) == 1

    third = Scenario(other_batch, other_sha)  # its target is NOT the current publication
    third.ingest()
    third.begin_publish()
    rejected("ZPL16", third.db, lambda: third.finish("publish", 1, "succeeded", result="already_current"))


def test_cancellation_when_the_target_already_exists(make_archive):
    batch_id, sha = make_batch(make_archive, "pl-cancel-cur")
    first = orchestrated(batch_id, sha)
    before = current()

    # C1: cancelled before the publish attempt: no attempt may start and the run ends cancelled.
    early = Scenario(batch_id, sha)
    early.ingest(result="already_loaded")
    early.cancel()
    rejected("ZPL11", early.db, lambda: early.begin_publish())
    early.finish_run("cancelled")
    assert early.publications() == [] and early.state()[0] == "cancelled"

    # C2: cancelled while the (no-op) publish attempt runs and it still reports already_current: the cancellation wins,
    # because nothing was published; the run cannot be recorded as an already_current success.
    late = Scenario(batch_id, sha)
    late.ingest(result="already_loaded")
    late.begin_publish()
    late.cancel()
    late.finish("publish", 1, "succeeded", result="already_current")
    rejected("ZPL08", late.db, lambda: late.finish_run("succeeded", outcome="already_current"))
    rejected("ZPL08", late.db, lambda: late.finish_run("succeeded", outcome="published"))
    late.finish_run("cancelled")
    assert late.publications() == [] and late.state()[0] == "cancelled"

    # C3: no cancellation: an already_current success (also covered in the real-publisher test).
    plain = Scenario(batch_id, sha)
    plain.ingest(result="already_loaded")
    plain.begin_publish()
    plain.finish("publish", 1, "succeeded", result="already_current")
    plain.finish_run("succeeded", outcome="already_current")
    assert current() == before and len(first.publications()) == 1 and plain.publications() == []


# ---------------------------------------------------------------------------------------------- T4 supervisor identity

def test_fence_rejects_absent_partial_and_impostor_supervisors(make_archive):
    batch_id, sha = make_batch(make_archive, "pl-sup")

    lost = Scenario(batch_id, sha)  # (a) the supervisor connection is gone before the commit
    lost.ingest()
    lost.begin_publish()
    db = publisher(lost.context)
    stage(db, lost)
    lost.sup.lose()
    with pytest.raises(psycopg.Error) as caught:
        db.commit()
    assert caught.value.sqlstate == "ZPF08"
    assert current() == [] and lost.publications() == []
    recover(lost)
    assert lost.state()[0] == "interrupted"

    impostor = Scenario(batch_id, sha)  # (b) another backend holds the same keys: the recorded pid is what counts
    impostor.ingest()
    impostor.begin_publish()
    impostor.sup.lose()
    other = Supervisor()
    other.nonce = impostor.sup.nonce  # even knowing the nonce, it is not the recorded backend
    other.hold(impostor.run)
    db = publisher(impostor.context)
    stage(db, impostor)
    with pytest.raises(psycopg.Error) as caught:
        db.commit()
    assert caught.value.sqlstate == "ZPF08"
    assert current() == []
    recover(impostor)  # not supervised by the recorded backend, so recovery may interrupt it
    assert impostor.state()[0] == "interrupted"

    partial = Scenario(batch_id, sha, hold=False)  # (c) the right backend holds the run key but not the nonce key
    partial.sup.hold(partial.run, nonce=False)
    partial.ingest()
    partial.begin_publish()
    db = publisher(partial.context)
    stage(db, partial)
    with pytest.raises(psycopg.Error) as caught:
        db.commit()
    assert caught.value.sqlstate == "ZPF08"
    recover(partial)
    assert partial.state()[0] == "interrupted"


def test_supervisor_absence_is_fenced_even_after_recovery_and_stale_contexts(make_archive):
    batch_id, sha = make_batch(make_archive, "pl-late")
    scenario = Scenario(batch_id, sha)
    scenario.ingest()
    scenario.begin_publish()
    late = publisher(scenario.context)
    stage(late, scenario)
    scenario.sup.lose()
    recover(scenario)
    with pytest.raises(psycopg.Error) as caught:  # T5: a late orphan after the run was interrupted
        late.commit()
    assert caught.value.sqlstate == "ZPF04"
    assert current() == [] and scenario.publications() == []

    again = Scenario(batch_id, sha)  # T6: stale attempt, wrong token
    again.ingest()
    token1 = again.begin_publish(1)
    again.finish("publish", 1, "failed", error_class="db_unavailable")
    token2 = again.begin_publish(2)
    for context, code in (({**again.context, "datapilot.pipeline_attempt": 1, "datapilot.pipeline_fence": token1}, "ZPF06"),
                          ({**again.context, "datapilot.pipeline_fence": token1}, "ZPF07"),
                          ({**again.context, "datapilot.pipeline_run": 999999999}, "ZPF03")):
        db = publisher(context)
        stage(db, again)
        with pytest.raises(psycopg.Error) as caught:
            db.commit()
        assert caught.value.sqlstate == code, (code, caught.value.sqlstate)
    assert current() == []
    db = publisher({**again.context, "datapilot.pipeline_fence": token2})
    stage(db, again)
    db.commit()  # the matching context for the current attempt is admitted
    again.complete()


def test_fence_commit_time_checks(make_archive):
    batch_id, sha = make_batch(make_archive, "pl-checks")
    other_batch, _ = make_batch(make_archive, "pl-checks-2")
    scenario = Scenario(batch_id, sha)
    scenario.ingest()
    scenario.begin_publish()

    def refused(code, prepare):
        db = publisher(scenario.context)
        prepare(db)
        with pytest.raises(psycopg.Error) as caught:
            db.commit()
        assert caught.value.sqlstate == code, (code, caught.value.sqlstate)
        assert current() == [] and scenario.publications() == []

    def dataset_only(db):
        db.execute("DELETE FROM published.dataset")
        db.execute("INSERT INTO published.dataset (batch_id, dataset_version, source, coverage_start, coverage_end) "
                   "VALUES (%s, %s, %s, '2018-01-01', '2018-01-02')", (scenario.batch_id, scenario.target, scenario.source))

    def gone_at_commit(db):
        stage(db, scenario)
        db.execute("DELETE FROM published.dataset")  # inserted, then replaced before COMMIT

    def repeatable_read(db):
        db.isolation_level = psycopg.IsolationLevel.REPEATABLE_READ
        stage(db, scenario)

    other_version = scenario.target[:-1] + ("0" if scenario.target[-1] != "0" else "1")
    refused("ZPF09", lambda db: stage(db, scenario, version=other_version))        # not this run's intent
    refused("ZPF09", lambda db: stage(db, scenario, batch_id=other_batch))         # not this run's batch
    refused("ZPF11", dataset_only)                                                 # no retained quality evidence
    refused("ZPF10", gone_at_commit)                                               # not the current publication at commit
    refused("ZPF02", repeatable_read)                                              # the serialization argument needs READ COMMITTED
    rejected("ZPL01", scenario.db, lambda: (  # the ledger guards refuse the same
        scenario.db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"),
        scenario.db.execute("UPDATE pipeline.runs SET recovered = false WHERE run_id = %s", (scenario.run,))))

    db = publisher(scenario.context)
    stage(db, scenario)
    db.commit()
    assert len(scenario.publications()) == 1
    again = publisher(scenario.context)  # one publication per run: a retry that already published cannot publish twice
    stage(again, scenario)
    with pytest.raises(psycopg.Error) as caught:
        again.commit()
    assert caught.value.sqlstate == "ZPF12"
    assert len(scenario.publications()) == 1 and current()[0][0] == scenario.target
    scenario.complete()


# ---------------------------------------------------------------------------------------------- #3 malformed and manual

@pytest.mark.parametrize("context", [
    {"datapilot.pipeline_run": "1"},
    {"datapilot.pipeline_run": "1", "datapilot.pipeline_attempt": "1"},
    {"datapilot.pipeline_fence": "a" * 64},
    {"datapilot.pipeline_run": "x1", "datapilot.pipeline_attempt": "1", "datapilot.pipeline_fence": "a" * 64},
    {"datapilot.pipeline_run": "01", "datapilot.pipeline_attempt": "1", "datapilot.pipeline_fence": "a" * 64},
    {"datapilot.pipeline_run": "0", "datapilot.pipeline_attempt": "1", "datapilot.pipeline_fence": "a" * 64},
    {"datapilot.pipeline_run": "2147483648", "datapilot.pipeline_attempt": "1", "datapilot.pipeline_fence": "a" * 64},
    {"datapilot.pipeline_run": "9" * 30, "datapilot.pipeline_attempt": "1", "datapilot.pipeline_fence": "a" * 64},
    {"datapilot.pipeline_run": "1", "datapilot.pipeline_attempt": "4", "datapilot.pipeline_fence": "a" * 64},
    {"datapilot.pipeline_run": "1", "datapilot.pipeline_attempt": "1", "datapilot.pipeline_fence": "A" * 64},
    {"datapilot.pipeline_run": "1", "datapilot.pipeline_attempt": "1", "datapilot.pipeline_fence": "a" * 63},
])
def test_malformed_or_partial_context_is_rejected(make_archive, context):
    batch_id, sha = make_batch(make_archive, "pl-malformed")
    scenario = Scenario(batch_id, sha)
    scenario.ingest()
    db = publisher(context)
    stage(db, scenario)
    with pytest.raises(psycopg.Error) as caught:
        db.commit()
    assert caught.value.sqlstate == "ZPF01"
    assert current() == []


def test_fence_accepts_maximum_integer_run_id_as_valid_context(make_archive):
    batch_id, sha = make_batch(make_archive, "pl-max-run")
    scenario = Scenario(batch_id, sha)
    db = publisher({"datapilot.pipeline_run": "2147483647", "datapilot.pipeline_attempt": "1",
                    "datapilot.pipeline_fence": "a" * 64})
    stage(db, scenario)
    with pytest.raises(psycopg.Error) as caught:
        db.commit()
    assert caught.value.sqlstate == "ZPF03"  # valid ID, absent from the isolated ledger
    assert current() == []
    scenario.finish_run("failed", error_class="input_error")


def test_ordinary_manual_connections_are_unaffected(make_archive):
    batch_id, sha = make_batch(make_archive, "pl-manual")
    scenario = Scenario(batch_id, sha)  # a live run exists, yet a connection without context is not its business
    scenario.ingest()
    for prepare in (lambda db: None,
                    lambda db: [db.execute(f"SET {k} = ''") for k in ("datapilot.pipeline_run", "datapilot.pipeline_attempt",
                                                                       "datapilot.pipeline_fence")]):
        db = publisher()
        prepare(db)
        stage(db, scenario)
        db.commit()  # no exception, no attribution
        assert current()[0][0] == scenario.target and scenario.publications() == []
    scenario.finish_run("failed", error_class="internal")


# ---------------------------------------------------------------------------------------------- P0: serialization

def test_supervisor_lost_after_admission_before_commit_is_attributed_and_reconciled(make_archive):
    """The fence ADMITS while the supervisor is alive; the supervisor then disconnects before the publisher commits.
    The database cannot revoke an admitted publication, so it commits WITH its atomic record; recovery, serialized behind the
    publisher's row lock, must find that record and reconcile instead of recording an interruption."""
    batch_id, sha = make_batch(make_archive, "pl-adm")
    scenario = Scenario(batch_id, sha)
    scenario.ingest()
    scenario.begin_publish()
    db = publisher(scenario.context)
    stage(db, scenario)
    db.execute("SET CONSTRAINTS ALL IMMEDIATE")  # run the fence now: admitted, run row locked until this transaction ends
    scenario.sup.lose()
    rec = ledger()
    thread, box = in_thread(lambda: recover(scenario, rec))
    wait_blocked(rec.info.backend_pid)
    assert thread.is_alive()  # recovery is waiting for the admitted publication, not racing it
    db.commit()
    thread.join(30)
    assert box.get("value") == "reconciled", box
    assert scenario.state() == ("succeeded", "published", None, True, False)
    assert len(scenario.publications()) == 1 and current()[0][0] == scenario.target and attributed_now()


def test_recovery_first_then_late_commit_rolls_back(make_archive):
    """The other order: recovery holds the run row first; the publisher's fence waits, then sees the interrupted run."""
    batch_id, sha = make_batch(make_archive, "pl-rec1")
    scenario = Scenario(batch_id, sha)
    scenario.ingest()
    scenario.begin_publish()
    db = publisher(scenario.context)
    stage(db, scenario)
    scenario.sup.lose()
    rec = ledger(autocommit=False)
    rec.execute("SELECT 1 FROM pipeline.runs WHERE run_id = %s FOR UPDATE", (scenario.run,))
    assert reconcile(rec, scenario.run) == "interrupted"  # not committed yet
    thread, box = in_thread(db.commit)
    wait_blocked(db.info.backend_pid)
    rec.commit()
    thread.join(30)
    assert box["error"].sqlstate == "ZPF04", box
    assert current() == [] and scenario.publications() == [] and scenario.state()[0] == "interrupted"


def test_attributed_run_can_only_end_succeeded(make_archive):
    batch_id, sha = make_batch(make_archive, "pl-attr")
    scenario = Scenario(batch_id, sha)
    scenario.ingest()
    scenario.begin_publish()
    db = publisher(scenario.context)
    stage(db, scenario)
    db.commit()
    scenario.sup.lose()
    for state, error_class in (("failed", "killed"), ("interrupted", "orchestrator_lost"), ("timed_out", "timeout"),
                               ("cancelled", None)):
        rejected("ZPL17", scenario.db, lambda: scenario.finish("publish", 1, state, error_class=error_class))
    rejected("ZPL07", scenario.db, lambda: scenario.finish_run("interrupted", error_class="orchestrator_lost", recovered=True))
    scenario.finish("publish", 1, "succeeded", result="published")  # the only terminal state reachable for the attempt
    for state, error_class in (("failed", "internal"), ("interrupted", "orchestrator_lost"), ("cancelled", None)):
        rejected("ZPL09", scenario.db, lambda: scenario.finish_run(state, error_class=error_class))
    rejected("ZPL05", scenario.db, lambda: scenario.cancel())  # a cancellation after attribution is refused
    scenario.finish_run("succeeded", outcome="published", recovered=True)
    assert scenario.state() == ("succeeded", "published", None, True, False)


def test_cancel_before_the_fence_rolls_the_publication_back(make_archive):
    batch_id, sha = make_batch(make_archive, "pl-cx1")
    scenario = Scenario(batch_id, sha)
    scenario.ingest()
    scenario.begin_publish()
    db = publisher(scenario.context)
    stage(db, scenario)
    scenario.cancel()
    with pytest.raises(psycopg.Error) as caught:
        db.commit()
    assert caught.value.sqlstate == "ZPF05"
    assert current() == [] and scenario.publications() == []
    scenario.finish("publish", 1, "cancelled")
    rejected("ZPL11", scenario.db, lambda: scenario.begin_publish(2))
    scenario.finish_run("cancelled")
    assert scenario.state()[0] == "cancelled"


def test_cancel_after_admission_waits_and_is_refused_as_too_late(make_archive):
    batch_id, sha = make_batch(make_archive, "pl-cx2")
    scenario = Scenario(batch_id, sha)
    scenario.ingest()
    scenario.begin_publish()
    db = publisher(scenario.context)
    stage(db, scenario)
    db.execute("SET CONSTRAINTS ALL IMMEDIATE")  # admitted: the run row is locked until the commit
    cx = ledger()

    def cancel():
        with cx.transaction():
            cx.execute("SET LOCAL lock_timeout = '25s'")
            cx.execute("SET LOCAL statement_timeout = '28s'")
            cx.execute("SELECT 1 FROM pipeline.runs WHERE run_id = %s FOR UPDATE", (scenario.run,))
            if cx.execute("SELECT 1 FROM pipeline.publications WHERE run_id = %s", (scenario.run,)).fetchone():
                return "too_late"
            cx.execute("UPDATE pipeline.runs SET cancel_requested_at = clock_timestamp() WHERE run_id = %s", (scenario.run,))
            return "requested"

    thread, box = in_thread(cancel)
    wait_blocked(cx.info.backend_pid)
    assert thread.is_alive()
    db.commit()
    thread.join(30)
    assert box.get("value") == "too_late", box
    scenario.complete()
    assert scenario.state() == ("succeeded", "published", None, False, False)  # the refused request left no mark


# ---------------------------------------------------------------------------------------------- #4 ledger invariants

def test_ledger_state_machine_rejections(make_archive):
    batch_id, sha = make_batch(make_archive, "pl-sm")
    other_batch, _ = make_batch(make_archive, "pl-sm-2")

    fresh = Scenario(batch_id, sha)  # before ingest
    rejected("ZPL04", fresh.db, lambda: fresh.db.execute("UPDATE pipeline.runs SET batch_id = %s WHERE run_id = %s", (batch_id, fresh.run)))
    rejected("ZPL14", fresh.db, lambda: fresh.begin_publish())
    rejected("ZPL12", fresh.db, lambda: fresh.add_attempt("ingest", 2))
    fresh.add_attempt("ingest", 1)
    rejected("23505", fresh.db, lambda: fresh.add_attempt("ingest", 2))  # one running attempt at a time
    rejected("23514", fresh.db, lambda: fresh.finish("ingest", 1, "succeeded", result="published"))  # result vs stage
    rejected("23514", fresh.db, lambda: fresh.finish("ingest", 1, "failed"))  # failed needs an error class
    rejected("23514", fresh.db, lambda: fresh.finish("ingest", 1, "failed", error_class="bogus"))
    rejected("ZPL07", fresh.db, lambda: fresh.finish_run("failed", error_class="internal"))  # attempt still running
    fresh.finish("ingest", 1, "failed", error_class="db_unavailable")
    fresh.add_attempt("ingest", 2)
    fresh.finish("ingest", 2, "succeeded", result="loaded")
    rejected("ZPL13", fresh.db, lambda: fresh.add_attempt("ingest", 3))  # no new attempt after the stage succeeded
    rejected("ZPL04", fresh.db, lambda: fresh.db.execute("UPDATE pipeline.runs SET batch_id = %s WHERE run_id = %s", (other_batch, fresh.run)))
    fresh.db.execute("UPDATE pipeline.runs SET batch_id = %s WHERE run_id = %s", (batch_id, fresh.run))
    rejected("ZPL04", fresh.db, lambda: fresh.db.execute("UPDATE pipeline.runs SET batch_id = %s WHERE run_id = %s", (batch_id + 1, fresh.run)))

    fresh.begin_publish(1)  # publish needs the supervisor to be gone before anything may be called interrupted
    rejected("ZPL18", fresh.db, lambda: fresh.finish("publish", 1, "interrupted", error_class="orchestrator_lost"))
    rejected("ZPL20", fresh.db, lambda: fresh.finish("publish", 1, "cancelled"))
    fresh.finish("publish", 1, "timed_out", error_class="timeout")
    rejected("ZPL10", fresh.db, lambda: fresh.finish_run("interrupted", error_class="orchestrator_lost", recovered=True))
    rejected("ZPL06", fresh.db, lambda: fresh.finish_run("failed", error_class="internal", recovered=True))
    rejected("ZPL08", fresh.db, lambda: fresh.finish_run("succeeded", outcome="published"))
    rejected("ZPL08", fresh.db, lambda: fresh.db.execute("UPDATE pipeline.runs SET state = 'succeeded' WHERE run_id = %s", (fresh.run,)))
    fresh.begin_publish(2)
    fresh.finish("publish", 2, "failed", error_class="dbt_exit_1")
    rejected("23514", fresh.db, lambda: fresh.db.execute(  # beyond the 2-attempt publish cap
        "INSERT INTO pipeline.stage_attempts (run_id, stage, attempt, fence_digest) VALUES (%s, 'publish', 3, %s)",
        (fresh.run, token_digest("x"))))
    fresh.finish_run("failed", error_class="dbt_exit_1")

    # terminal immutability
    rejected("ZPL03", fresh.db, lambda: fresh.db.execute("UPDATE pipeline.runs SET error_class = 'internal' WHERE run_id = %s", (fresh.run,)))
    rejected("ZPL03", fresh.db, lambda: fresh.db.execute("UPDATE pipeline.stage_attempts SET error_class = 'internal' WHERE run_id = %s AND stage = 'publish' AND attempt = 2", (fresh.run,)))
    rejected("ZPL11", fresh.db, lambda: fresh.add_attempt("publish", 3))
    assert fresh.state()[0] == "failed"


def test_attempt_caps_are_enforced_by_the_database(make_archive):
    batch_id, sha = make_batch(make_archive, "pl-cap")
    scenario = Scenario(batch_id, sha)
    for number in (1, 2, 3):
        scenario.add_attempt("ingest", number)
        scenario.finish("ingest", number, "failed", error_class="db_unavailable")
    rejected("23514", scenario.db, lambda: scenario.add_attempt("ingest", 4))  # at most 3 ingest attempts
    rejected("ZPL12", scenario.db, lambda: scenario.add_attempt("ingest", 5))  # and numbers stay sequential
    scenario.finish_run("failed", error_class="db_unavailable")


def test_one_running_run_and_cancellation_transitions(make_archive):
    batch_id, sha = make_batch(make_archive, "pl-one")
    first = Scenario(batch_id, sha)
    with pytest.raises(psycopg.errors.UniqueViolation):  # a second running run cannot exist
        Scenario(batch_id, sha)
    first.cancel()
    rejected("ZPL05", first.db, lambda: first.cancel())  # set once
    rejected("ZPL05", first.db, lambda: first.db.execute("UPDATE pipeline.runs SET cancel_requested_at = NULL WHERE run_id = %s", (first.run,)))
    rejected("23514", first.db, lambda: first.finish_run("failed"))  # no error class
    first.finish_run("cancelled")
    second = Scenario(batch_id, sha)  # the slot is free again
    rejected("23514", second.db, lambda: second.finish_run("cancelled"))  # cancelled needs a recorded request
    second.finish_run("failed", error_class="input_error")


def test_identity_and_privileges_are_enforced_for_the_writer_role(make_archive):
    batch_id, sha = make_batch(make_archive, "pl-priv")
    scenario = Scenario(batch_id, sha)
    scenario.ingest()
    scenario.begin_publish()
    for column in ("pipeline", "source", "archive_sha256", "definitions_revision", "target_dataset_version",
                   "supervisor_pid", "supervisor_nonce", "started_at", "finished_at"):  # run_id: GENERATED ALWAYS, other error
        rejected("42501", scenario.db, lambda: scenario.db.execute(f"UPDATE pipeline.runs SET {column} = {column} WHERE run_id = %s", (scenario.run,)))
    for column in ("run_id", "stage", "attempt", "fence_digest", "started_at", "finished_at"):
        rejected("42501", scenario.db, lambda: scenario.db.execute(f"UPDATE pipeline.stage_attempts SET {column} = {column} WHERE run_id = %s", (scenario.run,)))
    for statement in ("DELETE FROM pipeline.runs", "DELETE FROM pipeline.stage_attempts", "DELETE FROM pipeline.publications",
                      "TRUNCATE pipeline.publications", "UPDATE pipeline.publications SET batch_id = batch_id",
                      "INSERT INTO pipeline.publications (run_id, attempt, dataset_version, published_at, batch_id, evidence_digest, xact_id) "
                      "SELECT 1, 1, 'x', now(), 1, repeat('a', 64), pg_current_xact_id()"):
        rejected("42501", scenario.db, lambda: scenario.db.execute(statement))
    rejected("42501", scenario.db, lambda: scenario.db.execute("SELECT pipeline.supervised(1)"))
    rejected("42501", scenario.db, lambda: scenario.db.execute(
        "INSERT INTO pipeline.runs (pipeline, source, archive_sha256, definitions_revision, target_dataset_version, supervisor_pid, "
        "supervisor_nonce, state) VALUES ('warehouse_refresh', 'synthetic', repeat('a', 64), repeat('b', 64), 'x', 1, 1, 'succeeded')"))
    scenario.finish("publish", 1, "failed", error_class="internal")
    scenario.finish_run("failed", error_class="internal")


def test_other_roles_cannot_touch_the_ledger():
    for db in (dbt_admin(), loader_db(), api_db()):
        for statement in ("SELECT 1 FROM pipeline.runs", "SELECT 1 FROM pipeline.stage_attempts",
                          "SELECT 1 FROM pipeline.publications", "SELECT pipeline.supervised(1)",
                          "INSERT INTO pipeline.runs (pipeline) VALUES ('warehouse_refresh')"):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                db.execute(statement)


def test_publisher_role_cannot_disable_the_fence_in_the_repository_bootstrap():
    """Documented trust boundary: in the repository bootstrap infra/gold.sql is applied by the superuser, so the publisher
    role neither owns published.dataset nor holds TRIGGER on it. (A superuser or the table owner still can.)"""
    admin = dbt_admin()
    owner = admin.execute("SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'published.dataset'::regclass").fetchone()[0]
    assert owner != "datapilot_dbt"
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        admin.execute("ALTER TABLE published.dataset DISABLE TRIGGER pipeline_publication_fence")
    assert admin.execute("SELECT tgenabled FROM pg_trigger WHERE tgname = 'pipeline_publication_fence'").fetchone()[0] == "O"
