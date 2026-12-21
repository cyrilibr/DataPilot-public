"""DP-06D Phase 3: read-only monitoring of the durable pipeline ledger (docs/DP06D_MONITORING.md).

The API role reads ONLY three narrow `gold.v_pipeline_*` views (infra/pipeline_monitor.sql); it has no privilege on schema
`pipeline`, its tables or its functions. This module reads them in one REPEATABLE READ READ ONLY snapshot, validates every
value against closed vocabularies and turns the result into (a) the `orchestration` section of /ops/status and (b) a fixed
set of Prometheus gauge families. Nothing here writes, executes a control, or influences readiness.

Everything is bounded by a recent window (the 50 newest runs); no lifetime figure is ever computed or implied. Stdlib and
psycopg only; no new dependency.
"""

import logging
import os
from datetime import datetime

import psycopg
from psycopg.rows import dict_row

logger = logging.getLogger(__name__)

SCHEMA = "dp06d-m1"  # literal carried by gold.v_pipeline_status; any other value is `incompatible`
WINDOW = 50  # newest runs the database views expose (a hard cap inside the views)
RUNS = 10  # newest runs one response carries
MAX_ATTEMPTS = 5  # the ledger allows 3 ingest + 2 publish attempts per run
GRACE_SECONDS = 30.0  # a starting orchestrator inserts its run row before it takes its locks; not_held is only conclusive after this

STATES = ("running", "succeeded", "failed", "cancelled", "interrupted")
ATTEMPT_STATES = ("running", "succeeded", "failed", "timed_out", "cancelled", "interrupted")
STAGES = ("ingest", "publish")
SOURCES = ("olist", "synthetic")
OUTCOMES = ("published", "already_current")
RESULTS = ("loaded", "already_loaded", "published", "already_current")
SUPERVISION = ("held", "not_held", "unknown", "not_applicable")
LEDGER_STATES = ("observed", "empty", "not_installed", "incompatible", "unavailable")
REASONS = ("unreachable", "timeout", "denied", "read_failed")
ATTRIBUTIONS = ("attributed", "unattributed", "outside_window", "no_publication", "publication_changed", "unobserved")
ERROR_CLASSES = frozenset({
    "lock_busy", "db_unavailable", "db_auth", "db_error", "fenced", "ingest_rejected", "publish_rejected",
    "dbt_exit_1", "dbt_exit_2", "dbt_exit_other", "retention_missing", "input_error", "input_changed",
    "identity_mismatch", "evidence_missing", "timeout", "killed", "containment_unconfirmed",
    "supervision_lost", "orchestrator_lost", "internal",
})

# Exactly the columns the views expose (a test compares information_schema to these). Every query names its columns.
STATUS_COLUMNS = ("schema_version", "window_max", "window_runs", "window_truncated", "runs_running", "runs_succeeded",
                  "runs_failed", "runs_cancelled", "runs_interrupted", "runs_recovered", "last_success_finished_at",
                  "current_dataset_version", "current_published_at", "current_run_id")
RUN_COLUMNS = ("run_id", "source", "state", "outcome", "error_class", "recovered", "cancel_requested_at", "started_at",
               "finished_at", "supervision", "published_dataset_version", "published_at", "publish_attempt",
               "is_current_publication")
ATTEMPT_COLUMNS = ("run_id", "stage", "attempt", "state", "result", "error_class", "started_at", "finished_at")
VIEWS = ("gold.v_pipeline_status", "gold.v_pipeline_runs", "gold.v_pipeline_attempts")


class Incompatible(Exception):
    """The views returned something this server does not understand. Nothing is interpreted."""


def need(condition):
    if not condition:
        raise Incompatible


def stamp(value, nullable=False):
    if value is None:
        need(nullable)
        return None
    need(isinstance(value, datetime) and value.tzinfo is not None)
    return value


def count(value, high=None):
    need(isinstance(value, int) and not isinstance(value, bool) and value >= 0 and (high is None or value <= high))
    return value


def seconds(start, end):
    delta = (end - start).total_seconds()
    return delta if delta >= 0 else None  # a clock step never becomes a negative duration


# ------------------------------------------------------------------ validation of one snapshot

def normalize_status(row):
    need(row["schema_version"] == SCHEMA and row["window_max"] == WINDOW)
    by_state = {state: count(row[f"runs_{state}"], WINDOW) for state in STATES}
    window_runs = count(row["window_runs"], WINDOW)
    need(sum(by_state.values()) == window_runs and isinstance(row["window_truncated"], bool))
    need(not row["window_truncated"] or window_runs == WINDOW)
    recovered = count(row["runs_recovered"], window_runs)
    version, published, run_id = row["current_dataset_version"], row["current_published_at"], row["current_run_id"]
    need((version is None) == (published is None) and (version is None or isinstance(version, str)))
    stamp(published, nullable=True)
    need(run_id is None or (version is not None and count(run_id) >= 1))
    return {"window": {"max_runs": WINDOW, "runs": window_runs, "truncated": row["window_truncated"]},
            "totals": {"scope": "recent_window", **by_state, "recovered": recovered},
            "last_success_in_window_finished_at": stamp(row["last_success_finished_at"], nullable=True),
            "current": {"dataset_version": version, "published_at": published, "run_id": run_id}}


def normalize_attempt(row):
    need(row["stage"] in STAGES and row["state"] in ATTEMPT_STATES and row["result"] in (None, *RESULTS))
    need(isinstance(row["attempt"], int) and 1 <= row["attempt"] <= 3)
    need(row["error_class"] is None or (isinstance(row["error_class"], str) and row["error_class"] in ERROR_CLASSES))
    started, finished = stamp(row["started_at"]), stamp(row["finished_at"], nullable=True)
    need((row["state"] == "running") == (finished is None))
    return {"stage": row["stage"], "attempt": row["attempt"], "state": row["state"], "result": row["result"],
            "error_class": row["error_class"], "started_at": started, "finished_at": finished,
            "duration_seconds": None if finished is None else seconds(started, finished)}


def awaiting_recovery(state, supervision, elapsed):
    """True only when a run is still `running`, its supervisor locks were observed absent, and it is older than the startup
    grace. False when it is not running or its supervisor holds it. None (not established) for unknown supervision, for a
    young run and for an unreadable clock. One observation proves nothing about the next instant (docs/DP06D.md section 5)."""
    if state != "running" or supervision == "held":
        return False
    if supervision == "not_held" and elapsed is not None and elapsed >= GRACE_SECONDS:
        return True
    return None


def normalize_run(row, attempts, now):
    need(row["source"] in SOURCES and row["state"] in STATES and row["outcome"] in (None, *OUTCOMES))
    need(row["supervision"] in SUPERVISION and (row["supervision"] == "not_applicable") == (row["state"] != "running"))
    need(row["error_class"] is None or (isinstance(row["error_class"], str) and row["error_class"] in ERROR_CLASSES))
    need(isinstance(row["recovered"], bool) and isinstance(row["is_current_publication"], bool))
    started = stamp(row["started_at"])
    finished, cancel = stamp(row["finished_at"], nullable=True), stamp(row["cancel_requested_at"], nullable=True)
    need((row["state"] == "running") == (finished is None))
    version, published, attempt = row["published_dataset_version"], row["published_at"], row["publish_attempt"]
    need((version is None) == (published is None) == (attempt is None))
    if version is None:
        need(not row["is_current_publication"])
        publication = None
    else:
        need(isinstance(version, str) and attempt in (1, 2))
        publication = {"dataset_version": version, "published_at": stamp(published), "publish_attempt": attempt,
                       "is_current": row["is_current_publication"]}
    elapsed = seconds(started, now) if row["state"] == "running" else None
    return {"run_id": count(row["run_id"], 2**31 - 1), "source": row["source"], "state": row["state"], "outcome": row["outcome"],
            "error_class": row["error_class"], "recovered": row["recovered"], "cancel_requested_at": cancel,
            "started_at": started, "finished_at": finished,
            "duration_seconds": None if finished is None else seconds(started, finished), "elapsed_seconds": elapsed,
            "supervision": row["supervision"],
            "awaiting_recovery": awaiting_recovery(row["state"], row["supervision"], elapsed),
            "publication": publication, "attempts": attempts}


def build(status_row, run_rows, attempt_rows, now):
    status = normalize_status(status_row)
    need(len(run_rows) == min(RUNS, status["window"]["runs"]) and len(attempt_rows) <= RUNS * MAX_ATTEMPTS)
    stamp(now)
    ids = [count(r["run_id"]) for r in run_rows]
    need(ids == sorted(set(ids), reverse=True))
    grouped = {run_id: [] for run_id in ids}
    for row in attempt_rows:
        need(row["run_id"] in grouped)
        grouped[row["run_id"]].append(normalize_attempt(row))
    need(all(len(a) <= MAX_ATTEMPTS for a in grouped.values()))
    runs = [normalize_run(r, grouped[r["run_id"]], now) for r in run_rows]
    current = status["current"]["run_id"]  # same snapshot as the runs: a run is current exactly when it owns the current publication
    need(all((r["publication"] is not None and r["publication"]["is_current"]) == (r["run_id"] == current) for r in runs))
    return {**status, "state": "empty" if status["window"]["runs"] == 0 else "observed", "reason": None, "runs": runs}


# ------------------------------------------------------------------ the one database observation

def failed(state, reason=None):
    return {"state": state, "reason": reason}


def classify(exc):
    """A fixed code from the SQLSTATE class only. The error text, which can carry hosts, SQL or credentials, is never read."""
    code = getattr(exc, "sqlstate", None) or ""
    if code in ("42703", "42P01", "42883"):
        return failed("incompatible")  # a view with another shape is not interpreted
    if code == "57014":
        return failed("unavailable", "timeout")
    if code == "42501" or code[:2] == "28":  # a missing grant, or a rejected credential (class 28)
        return failed("unavailable", "denied")
    if code[:2] in ("08", "53") or code[:3] == "57P" or (not code and isinstance(exc, psycopg.OperationalError)):
        return failed("unavailable", "unreachable")
    return failed("unavailable", "read_failed")


def read(db):
    present = db.execute("SELECT to_regclass('gold.v_pipeline_status') IS NOT NULL AS status, "
                         "to_regclass('gold.v_pipeline_runs') IS NOT NULL AS runs, "
                         "to_regclass('gold.v_pipeline_attempts') IS NOT NULL AS attempts").fetchone()
    found = sum(bool(v) for v in present.values())
    if found == 0:
        return failed("not_installed")
    need(found == 3)  # a partial installation is not interpreted
    status = db.execute(f"SELECT {', '.join(STATUS_COLUMNS)} FROM gold.v_pipeline_status LIMIT 2").fetchall()
    need(len(status) == 1)
    runs = db.execute(f"SELECT {', '.join(RUN_COLUMNS)} FROM gold.v_pipeline_runs ORDER BY run_id DESC LIMIT %s", (RUNS,)).fetchall()
    attempts = []
    if runs:
        attempts = db.execute(f"SELECT {', '.join(ATTEMPT_COLUMNS)} FROM gold.v_pipeline_attempts WHERE run_id = ANY(%s::integer[]) "
                              "ORDER BY run_id DESC, started_at, stage, attempt LIMIT %s",
                              ([r["run_id"] for r in runs], RUNS * MAX_ATTEMPTS)).fetchall()
    now = db.execute("SELECT clock_timestamp() AS now").fetchone()["now"]
    return build(status[0], runs, attempts, now)


def observe():
    """One restricted snapshot as the API role. Never raises into a route: every failure is an explicit state. Deliberately
    not routed through main.snapshot (which raises when nothing is published, yet a first or failed run must stay visible) and
    not counted in datapilot_database_errors_total, whose DP-06C meaning (errors during a published-snapshot read) is unchanged."""
    try:
        password = os.environ["API_PASSWORD"]
        with psycopg.connect(user="datapilot_api", password=password, connect_timeout=2, row_factory=dict_row) as db:
            db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            db.execute("SET LOCAL statement_timeout = '2s'")
            return read(db)
    except KeyError:
        return failed("unavailable", "unreachable")  # credentials are not configured
    except Incompatible:
        return failed("incompatible")
    except psycopg.Error as exc:
        logger.error("orchestration observation failure=%s", type(exc).__name__)
        return classify(exc)
    except Exception as exc:
        logger.error("orchestration observation failure=%s", type(exc).__name__)
        return failed("unavailable", "read_failed")


# ------------------------------------------------------------------ what a response may say now

def attribute(observation, probe):
    """(attribution, mismatch). The COMPLETE identity (dataset_version, published_at) is compared with the one publication the
    light probe observes; a target dataset version alone never establishes anything. `mismatch` asks the caller to refresh
    both caches (DP-06C rule: either side may be the stale one)."""
    if probe is None or probe.get("database") != "ok":
        return "unobserved", False
    current, meta = observation["current"], probe.get("meta")
    seen = current["dataset_version"] is not None
    if meta is None:
        return ("publication_changed", True) if seen else ("no_publication", False)
    if not seen or (meta["dataset_version"], meta["published_at"]) != (current["dataset_version"], current["published_at"]):
        return "publication_changed", True
    if current["run_id"] is not None:
        return "attributed", False
    return ("outside_window" if observation["window"]["truncated"] else "unattributed"), False


NOTE = ("Durable orchestration history from the pipeline ledger, limited to a recent window. It is not the dbt evidence "
        "reported under `pipeline`, and it carries no lifetime totals.")


def section(observation, observed_at, probe):
    """-> (the `orchestration` section, mismatch). `probe` is the ONE light observation the whole response is built from."""
    state = observation.get("state") if isinstance(observation, dict) else None
    out = {"evidence": "unavailable", "state": "unavailable", "reason": "read_failed", "observed_at": observed_at,
           "window": None, "totals": None, "last_success_in_window_finished_at": None,
           "current_publication": {"attribution": "unobserved", "run_id": None, "dataset_version": None, "published_at": None},
           "runs": [], "note": NOTE}
    if state not in LEDGER_STATES:
        return out, False
    out.update(state=state, reason=observation.get("reason") if state == "unavailable" else None)
    if state not in ("observed", "empty"):
        return out, False
    verdict, mismatch = attribute(observation, probe)
    current = observation["current"]
    tied = verdict in ("attributed", "unattributed", "outside_window")
    runs = observation["runs"]
    if verdict in ("unobserved", "publication_changed"):  # is_current belongs to another instant than the response
        runs = [{**r, "publication": r["publication"] and {**r["publication"], "is_current": None}} for r in runs]
    out.update(evidence="observed", window=observation["window"], totals=observation["totals"], runs=runs,
               last_success_in_window_finished_at=observation["last_success_in_window_finished_at"],
               current_publication={"attribution": verdict, "run_id": current["run_id"] if verdict == "attributed" else None,
                                    "dataset_version": current["dataset_version"] if tied else None,
                                    "published_at": current["published_at"] if tied else None})
    return out, mismatch


# ------------------------------------------------------------------ Prometheus families (fixed cardinality)

def one_hot(label, values, chosen):
    return [(((label, v),), int(v == chosen)) for v in values]


def families(view):
    """[(name, type, help, [(labels, value)])]. At most 43 series whatever the ledger holds. Labels are fixed enumerations
    only (`state`, `component` = stage). Gauges are absent, never zero, when the fact is unobserved. All values describe the
    recent window, never a lifetime."""
    p = "datapilot_orchestration_"
    out = [(p + "ledger_state", "gauge", "Observed (cached). One-hot state of the durable pipeline ledger observation.",
            one_hot("state", LEDGER_STATES, view["state"]))]
    if view["state"] not in ("observed", "empty"):
        return out + [(p + "current_publication_attribution", "gauge",
                       "Observed (cached). One-hot attribution of the currently published dataset to an orchestration run.",
                       one_hot("state", ATTRIBUTIONS, view["current_publication"]["attribution"]))]
    totals, window, runs = view["totals"], view["window"], view["runs"]
    out += [
        (p + "observed_timestamp_seconds", "gauge", "Unix time the ledger observation completed.", [((), view["observed_at"].timestamp())]),
        (p + "window_runs", "gauge", "Runs by state among the newest 50 recorded runs. A recent window, never a lifetime total.",
         [((("state", s),), totals[s]) for s in STATES]),
        (p + "window_runs_recovered", "gauge", "Runs in the recent window that the ledger recorded as recovered.", [((), totals["recovered"])]),
        (p + "window_truncated", "gauge", "1 when the ledger holds more runs than the window.", [((), int(window["truncated"]))]),
        (p + "last_success_in_window_timestamp_seconds", "gauge",
         "Finish time of the newest succeeded run in the window; absent when the window holds none (never or older).",
         [((), view["last_success_in_window_finished_at"].timestamp())] if view["last_success_in_window_finished_at"] else [])]
    latest = runs[0] if runs else None

    def one(value):
        return [] if latest is None or value is None else [((), value)]

    def stamped(key):
        return latest and latest[key] and latest[key].timestamp()

    awaiting = latest and latest["awaiting_recovery"]
    out += [
        (p + "latest_run_state", "gauge", "One-hot ledger state of the newest run; absent with no run.",
         one_hot("state", STATES, latest["state"]) if latest else []),
        (p + "latest_run_started_timestamp_seconds", "gauge", "Start time of the newest run.", one(stamped("started_at"))),
        (p + "latest_run_finished_timestamp_seconds", "gauge", "Finish time of the newest run; absent while it is running.",
         one(stamped("finished_at"))),
        (p + "latest_run_duration_seconds", "gauge", "Duration of the newest finished run.", one(latest and latest["duration_seconds"])),
        (p + "latest_run_cancel_requested", "gauge", "1 when a cancellation was recorded for the newest run.",
         one(latest and int(latest["cancel_requested_at"] is not None))),
        (p + "latest_run_recovered", "gauge", "1 when the ledger recorded the newest run as recovered.", one(latest and int(latest["recovered"]))),
        (p + "latest_run_awaiting_recovery", "gauge",
         "1 when the newest run is running but its supervisor locks were observed absent past the startup grace. Absent when not established.",
         one(None if awaiting is None else int(awaiting))),
        (p + "latest_run_attempts", "gauge", "Stage attempts of the newest run by stage (label component) and state.",
         [((("component", stage), ("state", s)), sum(a["stage"] == stage and a["state"] == s for a in latest["attempts"]))
          for stage in STAGES for s in ATTEMPT_STATES] if latest else []),
        (p + "current_publication_attribution", "gauge",
         "Observed (cached). One-hot attribution of the currently published dataset to an orchestration run in the window.",
         one_hot("state", ATTRIBUTIONS, view["current_publication"]["attribution"]))]
    return out
