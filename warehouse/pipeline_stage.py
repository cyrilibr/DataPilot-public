"""DP-06D Phase 1b: one pipeline stage in its own process, started and supervised by warehouse.pipeline.

    python -m warehouse.pipeline_stage ingest ARCHIVE --result-fd N --supervisor PID
    python -m warehouse.pipeline_stage publish BATCH_ID {olist|synthetic} --result-fd N --supervisor PID

It reuses the frozen `ingest.ingest` and `gold.publish` unchanged and reports through ONE JSON line on the inherited
result descriptor. The vocabulary is closed: no exception text, path, SQL or data value ever leaves this process. The
child never holds the ledger credential; the supervisor gives it only what its own stage needs (docs/DP06D.md).
"""
import argparse
import ctypes
import json
import os
import re
import signal
import subprocess
import sys
from pathlib import Path

import psycopg

from warehouse.olist import ArchiveError

# Closed vocabulary; a unit test pins it to the pipeline.error_class domain in infra/pipeline.sql.
ERROR_CLASSES = frozenset({
    "lock_busy", "db_unavailable", "db_auth", "db_error", "fenced", "ingest_rejected", "publish_rejected",
    "dbt_exit_1", "dbt_exit_2", "dbt_exit_other", "retention_missing", "input_error", "input_changed",
    "identity_mismatch", "evidence_missing", "timeout", "killed", "containment_unconfirmed",
    "supervision_lost", "orchestrator_lost", "internal"})
RESULTS = {"ingest": frozenset({"loaded", "already_loaded"}), "publish": frozenset({"published", "already_current"})}
DATABASE_ERRORS = frozenset({"db_unavailable", "db_auth", "db_error", "fenced", "identity_mismatch", "evidence_missing", "internal"})
REPORT_ERRORS = {
    "ingest": DATABASE_ERRORS | {"ingest_rejected", "input_error", "input_changed"},
    "publish": DATABASE_ERRORS | {"lock_busy", "dbt_exit_1", "dbt_exit_2", "dbt_exit_other", "retention_missing", "publish_rejected"},
}
FENCE_CLASS = {"ZPF01": "internal", "ZPF02": "internal", "ZPF09": "identity_mismatch", "ZPF11": "evidence_missing"}
INGEST_DB_FAILURE = re.compile(r"Batch [0-9]+: Database operation failed \(SQLSTATE ([0-9A-Z]{5})\)")


def classify_sqlstate(sqlstate):
    if sqlstate is None:
        return "db_error"
    if sqlstate.startswith("28"):
        return "db_auth"
    # Connection-level and start/stop conditions only: 53100 (disk full), 53200 (out of memory), 57P04 (database dropped) are not.
    if sqlstate in ("08001", "08003", "08006", "57P01", "57P02", "57P03", "53300"):
        return "db_unavailable"
    if sqlstate.startswith("ZPF"):
        return FENCE_CLASS.get(sqlstate, "fenced")
    return "db_error"


def classify(stage, error):
    """(error_class, exit_code) for an exception from the frozen stage function. Message text is only matched, never kept."""
    message = str(error)
    if isinstance(error, subprocess.CalledProcessError):
        code = error.returncode
        return {1: "dbt_exit_1", 2: "dbt_exit_2"}.get(code, "dbt_exit_other"), code if 0 <= code < 32768 else None
    if isinstance(error, psycopg.Error):
        return classify_sqlstate(error.sqlstate), None
    if stage == "ingest":
        if isinstance(error, ArchiveError):
            if "changed during ingestion" in message:
                return "input_changed", None
            found = INGEST_DB_FAILURE.fullmatch(message)
            if found and classify_sqlstate(found.group(1)) in ("db_unavailable", "db_auth"):
                return classify_sqlstate(found.group(1)), None
            return "ingest_rejected", None
        if isinstance(error, OSError):
            return "input_error", None
    elif isinstance(error, RuntimeError):
        if message == "Silver or Gold build already running":
            return "lock_busy", None
        if "retention is not installed" in message:
            return "retention_missing", None
    elif isinstance(error, ValueError):
        return ("identity_mismatch" if "successful Bronze batch" in message else "publish_rejected"), None
    return "internal", None


def run_stage(args):
    """The frozen functions, imported lazily so the ingest child never needs the dbt stack."""
    if args.stage == "ingest":
        from warehouse.ingest import ingest
        done = ingest(Path(args.archive))
        return {"result": done["status"], "batch_id": done["batch_id"], "archive_sha256": done["archive_sha256"]}
    from warehouse import gold
    outcome = gold.publish(args.batch_id, args.source)
    return {"result": {"published": "published", "already_published": "already_current"}[outcome]}


def contain_on_parent_death(supervisor_pid):
    """Linux best effort: if the supervisor dies, SIGKILL this stage's whole process group (the frozen publisher spawns dbt,
    which a bare parent-death signal to this leader would orphan). Only when this process leads its own group, so it can never
    signal the supervisor. The container PID-1 boundary is the guarantee; this narrows the gap outside it."""
    if not sys.platform.startswith("linux") or os.getpgrp() != os.getpid():
        return False
    try:
        signal.signal(signal.SIGUSR1, lambda *_: os.killpg(os.getpgrp(), signal.SIGKILL))
        if ctypes.CDLL(None, use_errno=True).prctl(1, signal.SIGUSR1) != 0:  # PR_SET_PDEATHSIG
            return False
    except (OSError, AttributeError, ValueError):
        return False
    if os.getppid() != supervisor_pid:  # the supervisor was already gone before the signal was armed
        os.killpg(os.getpgrp(), signal.SIGKILL)
    return True


def report(fd, **fields):
    os.write(fd, (json.dumps({"v": 1, **fields}, sort_keys=True, separators=(",", ":")) + "\n").encode())


def parser():
    p = argparse.ArgumentParser(prog="warehouse.pipeline_stage")
    sub = p.add_subparsers(dest="stage", required=True)
    sub.add_parser("ingest").add_argument("archive")
    publish = sub.add_parser("publish")
    publish.add_argument("batch_id", type=int)
    publish.add_argument("source", choices=("olist", "synthetic"))
    for child in sub.choices.values():
        child.add_argument("--result-fd", type=int, required=True)
        child.add_argument("--supervisor", type=int, required=True)
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    contain_on_parent_death(args.supervisor)
    try:
        report(args.result_fd, ok=True, stage=args.stage, **run_stage(args))
        return 0
    except Exception as error:  # reported by class only; the text is dropped on purpose
        error_class, code = classify(args.stage, error)
        report(args.result_fd, ok=False, stage=args.stage, error_class=error_class, exit_code=code)
        return 1


if __name__ == "__main__":
    sys.exit(main())
