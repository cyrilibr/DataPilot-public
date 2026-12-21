"""DP-06D Phase 1b: durable Bronze -> Gold orchestration on the Phase 1a ledger and publication fence.

    python -m warehouse.pipeline run --archive PATH --source {olist|synthetic}
    python -m warehouse.pipeline status [RUN_ID]
    python -m warehouse.pipeline cancel RUN_ID

The database contract (infra/pipeline.sql, docs/DP06D.md) is authoritative: this module only drives it. It runs the frozen
`ingest` and `gold.publish` in supervised child processes (warehouse.pipeline_stage), records every stage attempt, and never
decides an outcome the ledger would not accept. Output is fixed vocabulary only: no credential, archive path, SQL or raw
exception text is ever printed.
"""
import argparse
import hashlib
import json
import os
import re
import secrets
import signal
import subprocess
import sys
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import psycopg

from warehouse.olist import archive_sha256
from warehouse.pipeline_stage import REPORT_ERRORS, RESULTS

# Fixed process exit codes.
OK, FAILED, USAGE, BUSY, CANCELLED, TIMED_OUT, CONTAINMENT, SUPERVISION_LOST, NOT_FOUND, TOO_LATE = range(10)

GLOBAL_KEY, RUN_KEY = 71003, 71004          # advisory locks: one orchestrator at a time; (RUN_KEY, run_id) per run
MAX_ATTEMPTS = {"ingest": 3, "publish": 2}  # the ledger enforces the same caps
RETRYABLE = frozenset({"db_unavailable", "lock_busy"})  # connection-level and busy-lock only; dbt exit codes and anything ambiguous never retry
MIN_ATTEMPT_S = 5.0
TICK_S = 0.5
MAX_REPORT_BYTES = 4096
PASSTHROUGH = ("PATH", "LANG", "LC_ALL", "TZ", "HOME", "PYTHONUNBUFFERED", "PYTHONDONTWRITEBYTECODE",
               "DBT_PROFILES_DIR", "DBT_PROJECT_DIR", "DBT_TARGET_PATH", "DBT_LOG_PATH",
               "DBT_SEND_ANONYMOUS_USAGE_STATS")
PG_ALLOWED = {"PGHOST", "PGPORT", "PGDATABASE", "PGSSLMODE", "PGUSER", "PGPASSWORD"}
SAFE_VALUE = re.compile(r"^[A-Za-z0-9_./:@+=,-]{1,256}$")
SETTINGS = {  # variable: (attribute, default, minimum, maximum), seconds
    "PIPELINE_INGEST_TIMEOUT_S": ("ingest_timeout", 900, 10, 7200),
    "PIPELINE_PUBLISH_TIMEOUT_S": ("publish_timeout", 1800, 10, 14400),
    "PIPELINE_DEADLINE_S": ("deadline", 3600, 30, 21600),
    "PIPELINE_BACKOFF_BASE_S": ("backoff_base", 2, 0, 60),
    "PIPELINE_BACKOFF_CAP_S": ("backoff_cap", 30, 0, 300),
    "PIPELINE_TERM_GRACE_S": ("grace", 10, 1, 120),
}


def emit(event, **fields):
    """One JSON line on stderr. Values are integers or members of the fixed vocabularies; nothing else is ever passed."""
    print(json.dumps({"event": event, **fields}, sort_keys=True, separators=(",", ":")), file=sys.stderr, flush=True)


class ConfigError(Exception):
    """Carries only the NAME of the invalid variable, never its value."""


@dataclass(frozen=True)
class Config:
    ledger_password: str
    loader_password: str = ""
    dbt_password: str = ""
    passthrough: tuple = ()
    ingest_timeout: float = 900
    publish_timeout: float = 1800
    deadline: float = 3600
    backoff_base: float = 2
    backoff_cap: float = 30
    grace: float = 10
    test_mode: bool = False
    host: str = ""
    database: str = "datapilot"
    sslmode: str = "prefer"


def reject_ambient_libpq(env):
    for name in env:
        if name.startswith("PG") and name not in PG_ALLOWED:
            raise ConfigError(name)


def load_config(env, full=True):
    ledger = env.get("PIPELINE_PASSWORD", "")
    if len(ledger) < 24 or ledger.startswith("replace-with-"):
        raise ConfigError("PIPELINE_PASSWORD")
    reject_ambient_libpq(env)
    host, database = env.get("PGHOST", ""), env.get("PGDATABASE", "datapilot")
    sslmode = env.get("PGSSLMODE", "prefer")
    if not re.fullmatch(r"[A-Za-z0-9_.:-]{1,253}", host):
        raise ConfigError("PGHOST")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,63}", database):
        raise ConfigError("PGDATABASE")
    if env.get("PGPORT", "5432") != "5432":  # The frozen dbt profile uses this port.
        raise ConfigError("PGPORT")
    if sslmode not in {"disable", "allow", "prefer", "require", "verify-ca", "verify-full"}:
        raise ConfigError("PGSSLMODE")
    values = {"host": host, "database": database, "sslmode": sslmode}
    if full:
        # The loader credential is the one libpq already uses for the existing ingest CLI: PGPASSWORD.
        for name, key in (("PGPASSWORD", "loader_password"), ("DBT_PASSWORD", "dbt_password")):
            if not env.get(name):
                raise ConfigError(name)
            values[key] = env[name]
        if len({ledger, values["loader_password"], values["dbt_password"]}) != 3:
            raise ConfigError("PIPELINE_PASSWORD")  # the three credentials must be separate
        for name, (attribute, default, low, high) in SETTINGS.items():
            raw = env.get(name, str(default))
            if not re.fullmatch(r"[0-9]{1,6}", raw) or not low <= int(raw) <= high:
                raise ConfigError(name)
            values[attribute] = int(raw)
        if values["backoff_base"] > values["backoff_cap"]:
            raise ConfigError("PIPELINE_BACKOFF_BASE_S")
        if env.get("PIPELINE_TEST_MODE", "0") not in ("0", "1"):
            raise ConfigError("PIPELINE_TEST_MODE")
        values["test_mode"] = env.get("PIPELINE_TEST_MODE", "0") == "1"
    kept = []
    for name in PASSTHROUGH:
        if name in env:
            if not SAFE_VALUE.fullmatch(env[name]):
                raise ConfigError(name)
            kept.append((name, env[name]))
    return Config(ledger_password=ledger, passthrough=tuple(kept), **values)


def stage_env(config, stage, context=None):
    """The COMPLETE environment of a stage child: an allowlist, never a copy. Ingest gets the loader credential, publish the
    dbt credential and the publication context; neither ever sees the ledger credential or the other stage's."""
    env = dict(config.passthrough)
    env.update(PGHOST=config.host, PGPORT="5432", PGDATABASE=config.database, PGSSLMODE=config.sslmode,
               PGCONNECT_TIMEOUT="5", PGGSSENCMODE="disable")
    if stage == "ingest":
        env.update(PGUSER="datapilot_loader", PGPASSWORD=config.loader_password)
    else:
        # PGPASSWORD must exist because the frozen locked_batch reads it as an eagerly evaluated default.
        env.update(PGUSER="datapilot_dbt", PGPASSWORD=config.dbt_password, DBT_PASSWORD=config.dbt_password,
                   PGOPTIONS=" ".join(f"-c datapilot.pipeline_{k}={v}" for k, v in context.items()))
    return env


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("duplicate report field")
    return fields


def parse_report(raw, stage):
    """The child's single JSON line, or None. Untrusted: strict types, closed vocabulary, bounded size."""
    if not isinstance(raw, (bytes, bytearray)) or not isinstance(stage, str) or stage not in RESULTS:
        return None
    if len(raw) > MAX_REPORT_BYTES or raw.count(b"\n") != 1 or not raw.endswith(b"\n") or b"\r" in raw:
        return None
    try:
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)
    except (ValueError, RecursionError):
        return None
    if (not isinstance(data, dict) or type(data.get("v")) is not int or data["v"] != 1
            or data.get("stage") != stage or type(data.get("ok")) is not bool):
        return None
    common = {"v", "stage", "ok"}
    if data["ok"]:
        expected = common | {"result"}
        if stage == "ingest":
            expected |= {"batch_id", "archive_sha256"}
        if data.keys() != expected or not isinstance(data["result"], str) or data["result"] not in RESULTS[stage]:
            return None
        if stage == "ingest":
            batch, sha = data.get("batch_id"), data.get("archive_sha256")
            if type(batch) is not int or not 1 <= batch <= 2**63 - 1 or not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{64}", sha):
                return None
        return data
    if data.keys() != common | {"error_class", "exit_code"}:
        return None
    code, error = data["exit_code"], data["error_class"]
    if not isinstance(error, str) or error not in REPORT_ERRORS[stage]:
        return None
    if code is not None and (type(code) is not int or not 0 <= code < 32768):
        return None
    if error in ("dbt_exit_1", "dbt_exit_2"):
        if code != int(error[-1]):
            return None
    elif (error == "dbt_exit_other" and code in (1, 2)) or (error != "dbt_exit_other" and code is not None):
        return None
    return data


@dataclass
class Outcome:
    kind: str                   # exited | timeout | cancel | supervision_lost | error
    returncode: int | None
    report: dict | None
    contained: bool


@dataclass
class Decision:
    state: str                  # succeeded | failed | timed_out | cancelled
    result: str | None = None
    error_class: str | None = None
    exit_code: int | None = None
    batch_id: int | None = None
    sha: str | None = None
    clean: bool = True


def interpret(stage, outcome):
    """Pure mapping from what happened to a stage attempt to its ledger outcome."""
    if not outcome.contained:
        return Decision("failed", error_class="containment_unconfirmed", clean=False)
    if outcome.kind == "timeout":
        return Decision("timed_out", error_class="timeout", clean=False)
    if outcome.kind == "cancel":
        return Decision("cancelled", clean=False)
    report, rc = outcome.report, outcome.returncode
    if rc == 0 and report and report["ok"]:
        return Decision("succeeded", result=report["result"], batch_id=report.get("batch_id"), sha=report.get("archive_sha256"))
    if rc is not None and rc < 0:
        return Decision("failed", error_class="killed", clean=False)
    if rc == 1 and report and not report["ok"]:
        return Decision("failed", error_class=report["error_class"], exit_code=report["exit_code"])
    return Decision("failed", error_class="internal", exit_code=rc if rc and 0 < rc < 32768 else None)


def backoff(config, failures):
    return min(config.backoff_cap, config.backoff_base * 2 ** (failures - 1))


def exit_for(state, error_class=None):
    if state == "succeeded":
        return OK
    if state == "cancelled":
        return CANCELLED
    if state == "interrupted":
        return SUPERVISION_LOST
    return {"timeout": TIMED_OUT, "containment_unconfirmed": CONTAINMENT}.get(error_class, FAILED)


# ------------------------------------------------------------------------------------------------ process supervision

def _alive(pgid):
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _signal_group(pgid, signum):
    try:
        os.killpg(pgid, signum)
    except ProcessLookupError:
        pass


def _reap(pgid):
    """Reap exited members of the stage's group: adopted orphans when this process is PID 1 or a subreaper."""
    for _ in range(64):
        try:
            if os.waitpid(-pgid, os.WNOHANG)[0] == 0:
                return
        except ChildProcessError:
            return


def become_subreaper():
    """Linux best effort: adopt orphaned stage descendants so containment can be confirmed and zombies reaped."""
    if sys.platform.startswith("linux"):
        try:
            import ctypes
            ctypes.CDLL(None).prctl(36, 1)  # PR_SET_CHILD_SUBREAPER
        except (OSError, AttributeError):
            pass


def protect_supervisor():
    import ctypes
    return ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) == 0  # PR_SET_DUMPABLE


class ProcessRunner:
    """One stage child in its own session and process group. The group is the unit of containment: whatever happens, this
    returns only after the whole group is confirmed gone (contained=True) or the bound expired (contained=False)."""

    def __init__(self, config, sleep=time.sleep, clock=time.monotonic, confirm_s=10.0, module="warehouse.pipeline_stage"):
        self.config, self.sleep, self.clock, self.confirm_s, self.module = config, sleep, clock, confirm_s, module

    def _empty(self, proc, pgid, seconds):
        end = self.clock() + seconds
        while True:
            proc.poll()
            _reap(pgid)
            if not _alive(pgid):
                return True
            if self.clock() >= end:
                return False
            self.sleep(0.05)

    def _contain(self, proc, pgid, graceful):
        if graceful:
            _signal_group(pgid, signal.SIGTERM)
            if self._empty(proc, pgid, self.config.grace):
                return True
        _signal_group(pgid, signal.SIGKILL)
        return self._empty(proc, pgid, self.confirm_s)

    def run(self, stage_args, env, timeout, monitor):
        read = write = proc = pgid = None
        raw = bytearray()
        try:
            read, write = os.pipe()
            os.set_blocking(read, False)
            proc = subprocess.Popen(
                [sys.executable, "-m", self.module, *stage_args, "--result-fd", str(write),
                 "--supervisor", str(os.getpid())],
                env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                pass_fds=(write,), start_new_session=True, close_fds=True)
            pgid = proc.pid
            os.close(write)
            write = None
            end, reason = self.clock() + timeout, None

            def drain():
                # Bound each poll and retain only enough bytes to prove overflow.
                remaining = MAX_REPORT_BYTES + 1 - len(raw)
                try:
                    raw.extend(os.read(read, 16384)[:remaining])
                except BlockingIOError:
                    pass

            while proc.poll() is None:
                drain()
                if self.clock() >= end:
                    reason = "timeout"
                elif (reason := monitor()) is None:
                    self.sleep(min(TICK_S, max(0, end - self.clock())))
                    continue
                break
            drain()
            contained = self._contain(proc, pgid, graceful=reason is not None and reason != "supervision_lost")
            drain()
            return Outcome(reason or "exited", proc.returncode, parse_report(raw, stage_args[0]) if not reason else None, contained)
        except BaseException as error:
            contained = proc is None
            if proc is not None:
                try:
                    contained = self._contain(proc, proc.pid, graceful=False)
                except BaseException:
                    pass
            if contained and not isinstance(error, Exception):
                raise
            return Outcome("error", None, None, contained)
        finally:
            for fd in (write, read):
                if fd is not None:
                    try:
                        os.close(fd)
                    except OSError:
                        pass  # A descriptor error cannot override the group containment result.


# ------------------------------------------------------------------------------------------------ database side

class LedgerError(Exception):
    def __init__(self, sqlstate):
        super().__init__("ledger")
        self.sqlstate = sqlstate


@contextmanager
def _ledger_errors():
    try:
        yield
    except psycopg.Error as error:
        raise LedgerError(error.sqlstate or "08000") from None


def connect(config, **extra):
    """The ledger role. Explicit user and password: the process environment carries the loader's PGUSER/PGPASSWORD."""
    reject_ambient_libpq(os.environ)
    return psycopg.connect(host=config.host, port=5432, dbname=config.database, sslmode=config.sslmode, gssencmode="disable",
                           user="datapilot_pipeline", password=config.ledger_password, connect_timeout=5, autocommit=True,
                           application_name="datapilot-pipeline",
                           options="-c statement_timeout=2000 -c idle_in_transaction_session_timeout=60000",
                           keepalives=1, keepalives_idle=5, keepalives_interval=3, keepalives_count=3,
                           tcp_user_timeout=10000, **extra)


class LockSession:
    """The supervisor identity: ONE backend holding the global lock, the per-run lock and the nonce lock. Its pid and nonce
    are what the ledger records and the fence checks (docs/DP06D.md: binding, not authentication)."""

    def __init__(self, db):
        self.db, self.expected = db, set()
        self.pid = db.info.backend_pid

    def _take(self, key, second=None):
        if second is None:
            query, args = "SELECT pg_try_advisory_lock(%s::bigint)", (key,)
            identity = (key >> 32, key & 0xFFFFFFFF, 1)
        else:
            query, args = "SELECT pg_try_advisory_lock(%s::integer, %s::integer)", (key, second)
            identity = (key, second, 2)
        with _ledger_errors():
            if not self.db.execute(query, args).fetchone()[0]:
                return False
        self.expected.add(identity)
        return True

    def try_global(self):
        return self._take(GLOBAL_KEY)

    def hold_nonce(self, nonce):
        return self._take(nonce)

    def hold_run(self, run):
        return self._take(RUN_KEY, run)

    def healthy(self):
        """Alive AND still holding every key (pg_locks is live, so this is an observation, never a guarantee)."""
        try:
            keys = self.db.execute("SELECT classid, objid, objsubid FROM pg_catalog.pg_locks "
                                   "WHERE pid = pg_catalog.pg_backend_pid() AND locktype = 'advisory' AND granted "
                                   "AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())")
            return set(keys) == self.expected
        except psycopg.Error:
            return False

    def close(self):
        try:
            self.db.close()
        except psycopg.Error:
            pass


class Ledger:
    """Every write follows the documented order: lock the run row FIRST (waiting behind any admitted publication, READ
    COMMITTED), then read publications, then write. The database guards refuse anything else."""

    def __init__(self, db):
        self.db = db

    def _lock(self, run):
        self.db.execute("SET LOCAL lock_timeout = '25s'")
        self.db.execute("SET LOCAL statement_timeout = '28s'")
        return self.db.execute("SELECT state, cancel_requested_at IS NOT NULL FROM pipeline.runs WHERE run_id = %s FOR UPDATE",
                               (run,)).fetchone()

    def _attributed(self, run):
        return self.db.execute("SELECT attempt FROM pipeline.publications WHERE run_id = %s", (run,)).fetchone() is not None

    def _succeed_published(self, run, recovered):
        self.db.execute("UPDATE pipeline.stage_attempts SET state = 'succeeded', result = 'published' "
                        "WHERE run_id = %s AND stage = 'publish' AND state = 'running'", (run,))
        self.db.execute("UPDATE pipeline.runs SET state = 'succeeded', outcome = 'published', recovered = %s WHERE run_id = %s",
                        (recovered, run))

    def create_run(self, source, sha, revision, target, pid, nonce):
        with _ledger_errors(), self.db.transaction():
            return self.db.execute(
                "INSERT INTO pipeline.runs (pipeline, source, archive_sha256, definitions_revision, target_dataset_version, "
                "supervisor_pid, supervisor_nonce) VALUES ('warehouse_refresh', %s, %s, %s, %s, %s, %s) RETURNING run_id",
                (source, sha, revision, target, pid, nonce)).fetchone()[0]

    def cancel_requested(self, run):
        with _ledger_errors():
            return self.db.execute("SELECT cancel_requested_at IS NOT NULL FROM pipeline.runs WHERE run_id = %s",
                                   (run,)).fetchone()[0]

    def start_attempt(self, run, stage, attempt, digest=None):
        with _ledger_errors(), self.db.transaction():
            state, cancel = self._lock(run)
            if state != "running" or cancel:
                return False
            self.db.execute("INSERT INTO pipeline.stage_attempts (run_id, stage, attempt, fence_digest) VALUES (%s, %s, %s, %s)",
                            (run, stage, attempt, digest))
            return True

    def finish_attempt(self, run, stage, attempt, decision):
        with _ledger_errors(), self.db.transaction():
            self._lock(run)
            self._update_attempt(run, stage, attempt, decision)

    def _update_attempt(self, run, stage, attempt, d):
        self.db.execute("UPDATE pipeline.stage_attempts SET state = %s, result = %s, error_class = %s, exit_code = %s "
                        "WHERE run_id = %s AND stage = %s AND attempt = %s",
                        (d.state, d.result, d.error_class, d.exit_code, run, stage, attempt))

    def finish_ingest(self, run, attempt, decision):
        with _ledger_errors(), self.db.transaction():
            self._lock(run)
            self._update_attempt(run, "ingest", attempt, decision)
            self.db.execute("UPDATE pipeline.runs SET batch_id = %s WHERE run_id = %s", (decision.batch_id, run))

    def end_publish(self, run, attempt, d):
        """Close a publish attempt. Reconciles the atomic attribution BEFORE any other outcome. Returns
        (final_run_state or None, error_class for the failure path)."""
        with _ledger_errors(), self.db.transaction():
            _, cancel = self._lock(run)
            if self._attributed(run):  # a committed publication wins over whatever the child or the supervisor believes
                self._succeed_published(run, recovered=not (d.state == "succeeded" and d.result == "published"))
                return "succeeded", None
            if d.state == "succeeded" and d.result == "published":  # claimed, but no atomic record: not provable, so a failure
                d = Decision("failed", error_class="identity_mismatch")
            self._update_attempt(run, "publish", attempt, d)
            if d.state != "succeeded":
                return None, d.error_class
            if cancel:  # nothing was published: a recorded cancellation wins over already_current (ZPL08)
                self.db.execute("UPDATE pipeline.runs SET state = 'cancelled' WHERE run_id = %s", (run,))
                return "cancelled", None
            self.db.execute("UPDATE pipeline.runs SET state = 'succeeded', outcome = 'already_current' WHERE run_id = %s", (run,))
            return "succeeded", None

    def finish_run(self, run, state, error_class=None):
        """Terminal outcome. A publication attributed in the meantime always wins."""
        with _ledger_errors(), self.db.transaction():
            current, cancel = self._lock(run)
            if current != "running":
                return current
            if self._attributed(run):
                self._succeed_published(run, recovered=True)
                return "succeeded"
            if state == "cancelled" and not cancel:
                self.db.execute("UPDATE pipeline.runs SET cancel_requested_at = clock_timestamp() WHERE run_id = %s", (run,))
            self.db.execute("UPDATE pipeline.runs SET state = %s, error_class = %s WHERE run_id = %s", (state, error_class, run))
            return state

    def reconcile(self, run, error_class):
        """Recovery of a run whose supervisor is gone: publication attribution first, otherwise interrupted. The database
        refuses `interrupted` while the recorded supervisor still holds the run (ZPL10/ZPL18)."""
        with _ledger_errors(), self.db.transaction():
            state, _ = self._lock(run)
            if state != "running":
                return state
            if self._attributed(run):
                self._succeed_published(run, recovered=True)
                return "succeeded"
            self.db.execute("UPDATE pipeline.stage_attempts SET state = 'interrupted', error_class = %s "
                            "WHERE run_id = %s AND state = 'running'", (error_class, run))
            self.db.execute("UPDATE pipeline.runs SET state = 'interrupted', error_class = %s, recovered = true WHERE run_id = %s",
                            (error_class, run))
            return "interrupted"

    def stale_runs(self):
        with _ledger_errors():
            return [row[0] for row in self.db.execute("SELECT run_id FROM pipeline.runs WHERE state = 'running' ORDER BY run_id")]

    def request_cancel(self, run):
        try:
            with self.db.transaction():
                row = self._lock(run)
                if row is None:
                    return "not_found"
                if row[0] != "running":
                    return "not_running"
                if row[1]:
                    return "already_requested"
                self.db.execute("UPDATE pipeline.runs SET cancel_requested_at = clock_timestamp() WHERE run_id = %s", (run,))
                return "recorded"
        except psycopg.Error as error:
            if error.sqlstate == "ZPL05":  # a publication was attributed first: too late, by design
                return "too_late"
            raise LedgerError(error.sqlstate or "08000") from None

    def status(self, run=None):
        with _ledger_errors():
            where, args = ("WHERE run_id = %s", (run,)) if run else ("ORDER BY run_id DESC LIMIT 1", ())
            row = self.db.execute(
                "SELECT run_id, source, state, outcome, error_class, recovered, batch_id, cancel_requested_at IS NOT NULL, "
                "target_dataset_version, EXISTS (SELECT 1 FROM pipeline.publications p WHERE p.run_id = r.run_id), "
                "started_at, finished_at FROM pipeline.runs r " + where, args).fetchone()
            if row is None:
                return None
            attempts = self.db.execute("SELECT stage, attempt, state, result, error_class, exit_code FROM pipeline.stage_attempts "
                                       "WHERE run_id = %s ORDER BY started_at, stage, attempt", (row[0],)).fetchall()
        keys = ("run_id", "source", "state", "outcome", "error_class", "recovered", "batch_id", "cancel_requested", "target",
                "publication_attributed", "started_at", "finished_at")
        out = dict(zip(keys, row))
        for key in ("started_at", "finished_at"):
            out[key] = out[key].isoformat() if out[key] else None
        out["attempts"] = [dict(zip(("stage", "attempt", "state", "result", "error_class", "exit_code"), a)) for a in attempts]
        return out


# ------------------------------------------------------------------------------------------------ the orchestrator

@dataclass
class End:
    kind: str                   # ok | failed | cancelled | lost | done
    error_class: str | None = None
    payload: object = None


class Orchestrator:
    def __init__(self, config, ledger, locks, runner, revision, clock=time.monotonic, sleep=time.sleep):
        self.config, self.ledger, self.locks, self.runner = config, ledger, locks, runner
        self.revision, self.clock, self.sleep = revision, clock, sleep
        self.stop = False  # set by SIGTERM/SIGINT
        self.sha = None
        self.uncontained = False  # some stage group could not be confirmed gone: never report a clean exit

    # -- monitoring ---------------------------------------------------------------------------------------------------
    def _monitor(self, run):
        def check():
            if not self.locks.healthy():
                return "supervision_lost"
            try:
                if self.stop and self.ledger.request_cancel(run) == "too_late":
                    self.stop = False  # a publication was attributed first: the run completes instead of cancelling
                return "cancel" if self.ledger.cancel_requested(run) else None
            except LedgerError:
                return "supervision_lost"
        return check

    def _pause(self, run, seconds):
        check, end = self._monitor(run), self.clock() + seconds
        while self.clock() < end:
            if (reason := check()) is not None:
                return reason
            self.sleep(min(TICK_S, max(0.0, end - self.clock())))
        return None

    # -- stages -------------------------------------------------------------------------------------------------------
    def _stage(self, run, stage, stage_args, timeout, deadline, source=None):
        last = None
        monitor = self._monitor(run)
        for attempt in range(1, MAX_ATTEMPTS[stage] + 1):
            if not self.locks.healthy():
                return End("lost")
            remaining = deadline - self.clock()
            if remaining < MIN_ATTEMPT_S:
                return End("failed", last or "timeout")
            token = context = digest = None
            if stage == "publish":
                token = secrets.token_hex(32)
                digest = hashlib.sha256(token.encode()).hexdigest()
                context = {"run": run, "attempt": attempt, "fence": token}
            if not self.ledger.start_attempt(run, stage, attempt, digest):
                return End("cancelled")
            if not self.locks.healthy():
                return End("lost")
            emit("stage_started", run=run, stage=stage, attempt=attempt)
            remaining = deadline - self.clock()
            outcome = (self.runner.run(stage_args, stage_env(self.config, stage, context), min(timeout, remaining), monitor)
                       if remaining >= MIN_ATTEMPT_S else Outcome("timeout", None, None, True))
            if not outcome.contained:
                self.uncontained = True
                emit("containment_unconfirmed", run=run, stage=stage, attempt=attempt)
            if outcome.kind == "supervision_lost" or not self.locks.healthy():
                return End("lost")
            decision = interpret(stage, outcome)
            end = self._record(run, stage, attempt, decision)
            emit("stage_ended", run=run, stage=stage, attempt=attempt, state=decision.state, error_class=decision.error_class)
            if end.kind != "failed":
                return end
            last = end.error_class
            if last not in RETRYABLE or attempt == MAX_ATTEMPTS[stage]:
                return end
            wait = backoff(self.config, attempt)
            if wait >= deadline - self.clock():
                return end
            emit("retry", run=run, stage=stage, attempt=attempt, error_class=last)
            reason = self._pause(run, wait)
            if reason:
                return End("lost" if reason == "supervision_lost" else "cancelled")
        return End("failed", last)

    def _record(self, run, stage, attempt, d):
        if stage == "publish":
            try:
                final, error_class = self.ledger.end_publish(run, attempt, d)
            except LedgerError as error:
                if error.sqlstate not in ("ZPL16", "ZPL08"):  # the target stopped being current: not provable, so failed
                    raise
                d = Decision("failed", error_class="identity_mismatch")
                final, error_class = self.ledger.end_publish(run, attempt, d)
            if final:
                return End("done", payload=final)
            return End("cancelled") if d.state == "cancelled" else End("failed", error_class)
        if d.state == "succeeded":
            if d.sha != self.sha:
                d = Decision("failed", error_class="input_changed")
            else:
                try:
                    self.ledger.finish_ingest(run, attempt, d)
                    return End("ok", payload=d.batch_id)
                except LedgerError as error:
                    if error.sqlstate != "ZPL04":
                        raise
                    d = Decision("failed", error_class="identity_mismatch")
        self.ledger.finish_attempt(run, stage, attempt, d)
        return End("cancelled") if d.state == "cancelled" else End("failed", d.error_class)

    # -- the run ------------------------------------------------------------------------------------------------------
    def recover_stale(self):
        """Holding the global lock means no live orchestrator exists, so every `running` row is a dead supervisor's."""
        done = []
        for run in self.ledger.stale_runs():
            state = self.ledger.reconcile(run, "orchestrator_lost")
            emit("recovered", run=run, state=state)
            done.append(run)
        return done

    def execute(self, archive, source):
        try:
            with Path(archive).open("rb") as stream:
                self.sha = archive_sha256(stream)
            revision = self.revision()
        except (OSError, ImportError):
            emit("input_error")
            return USAGE
        target = f"{source}-{self.sha}-{revision}"
        deadline = self.clock() + self.config.deadline
        run = None
        try:
            if not self.locks.try_global():
                emit("busy")
                return BUSY
            if not self.locks.healthy():
                return SUPERVISION_LOST
            self.recover_stale()
            nonce = secrets.randbits(62) | 1
            if not self.locks.hold_nonce(nonce):
                return FAILED
            run = self.ledger.create_run(source, self.sha, revision, target, self.locks.pid, nonce)
            if not self.locks.hold_run(run):
                return self._close(run, End("lost"))
            emit("run_started", run=run, source=source)
            end = self._stage(run, "ingest", ["ingest", str(archive)], self.config.ingest_timeout, deadline)
            if end.kind == "ok":
                end = self._stage(run, "publish", ["publish", str(end.payload), source], self.config.publish_timeout,
                                  deadline)
            return self._close(run, end)
        except LedgerError as error:
            emit("ledger_error", run=run or 0, sqlstate=error.sqlstate if re.fullmatch(r"[0-9A-Z]{5}", error.sqlstate) else "XX000")
            if error.sqlstate == "23505" and run is None:
                return BUSY
            return CONTAINMENT if self.uncontained else SUPERVISION_LOST
        except Exception:  # a bug: report by class only (no traceback text), settle the run if the ledger still answers
            emit("internal_error", run=run or 0)
            try:
                if run:
                    self.ledger.finish_run(run, "failed", "internal")
            except Exception:
                pass
            return CONTAINMENT if self.uncontained else FAILED
        finally:
            self.locks.close()

    def _close(self, run, end):
        if end.kind == "lost":
            self.locks.close()  # Release any remaining keys before taking the recovery row lock.
            state = self.ledger.reconcile(run, "supervision_lost")
            result = exit_for(state, "supervision_lost")
        else:
            state = end.payload if end.kind == "done" else self.ledger.finish_run(
                run, "cancelled" if end.kind == "cancelled" else "failed", end.error_class)
            result = exit_for(state, end.error_class)
        if self.uncontained:
            result = CONTAINMENT
        emit("run_finished", run=run, state=state, exit=result)
        return result


def default_revision():
    from warehouse import gold
    return gold.revision()


# ------------------------------------------------------------------------------------------------ CLI

class Parser(argparse.ArgumentParser):
    def error(self, message):  # never echo user-supplied values (paths) back
        print("invalid arguments (see --help)", file=sys.stderr)
        sys.exit(USAGE)


def parser():
    p = Parser(prog="warehouse.pipeline", description="Durable Bronze -> Gold orchestration (DP-06D).")
    sub = p.add_subparsers(dest="command", required=True, parser_class=Parser)
    run = sub.add_parser("run")
    run.add_argument("--archive", type=Path, required=True)
    run.add_argument("--source", choices=("olist", "synthetic"), required=True)
    status = sub.add_parser("status")
    status.add_argument("run_id", type=int, nargs="?")
    cancel = sub.add_parser("cancel")
    cancel.add_argument("run_id", type=int)
    return p


def main(argv=None, env=None):
    args = parser().parse_args(argv)
    env = os.environ if env is None else env
    if getattr(args, "run_id", None) is not None and args.run_id < 1:
        return USAGE
    try:
        config = load_config(env, full=args.command == "run")
    except ConfigError as error:
        emit("config_error", variable=str(error.args[0]))
        return USAGE
    if args.command == "run":
        return command_run(args, config)
    try:
        with connect(config) as db:
            ledger = Ledger(db)
            if args.command == "status":
                out = ledger.status(args.run_id)
                if out is None:
                    return NOT_FOUND
                print(json.dumps(out, sort_keys=True))
                return OK
            result = ledger.request_cancel(args.run_id)
    except (psycopg.Error, LedgerError):
        emit("ledger_unavailable")
        return SUPERVISION_LOST
    except ConfigError as error:
        emit("config_error", variable=str(error.args[0]))
        return USAGE
    print(json.dumps({"run_id": args.run_id, "cancel": result}))
    return {"recorded": OK, "already_requested": OK, "not_found": NOT_FOUND}.get(result, TOO_LATE)


def command_run(args, config):
    if sys.platform != "linux" or (os.getpid() != 1 and not (config.test_mode and args.source == "synthetic")):
        emit("unsupported_runtime")
        return USAGE
    try:
        protected = protect_supervisor()
    except (OSError, AttributeError):
        protected = False
    if not protected:
        emit("supervisor_protection_unavailable")
        return USAGE
    try:
        locks = LockSession(connect(config))
        try:
            ledger = Ledger(connect(config))
        except BaseException:
            locks.close()
            raise
    except psycopg.Error:
        emit("ledger_unavailable")
        return SUPERVISION_LOST
    except ConfigError as error:
        emit("config_error", variable=str(error.args[0]))
        return USAGE
    become_subreaper()
    orchestrator = Orchestrator(config, ledger, locks, ProcessRunner(config), default_revision)
    for signum in (signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, lambda *_: setattr(orchestrator, "stop", True))
    try:
        result = orchestrator.execute(args.archive, args.source)
    finally:
        ledger.db.close()
    return result


if __name__ == "__main__":
    sys.exit(main())
