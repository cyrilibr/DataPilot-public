"""DP-06D Phase 1b: REAL process-group supervision (warehouse.pipeline.ProcessRunner) with a scripted stage. No database.

Linux only (session and process-group semantics). The CI `checks` container runs them, and the workflow fails the job
if any test_pipeline* test is skipped there.
"""
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

from warehouse.pipeline import Config, ProcessRunner, become_subreaper

pytestmark = pytest.mark.skipif(not sys.platform.startswith("linux"), reason="process groups are Linux only")
TESTS = Path(__file__).resolve().parent
ROOT = TESTS.parent
PYTHONPATH = os.pathsep.join(filter(None, (str(TESTS), str(ROOT), os.environ.get("PYTHONPATH"))))


@pytest.fixture(autouse=True)
def adopt_orphans():
    become_subreaper()


@pytest.fixture
def runner():
    return ProcessRunner(Config(ledger_password="x" * 24, grace=1), module="pipeline_fake_stage", confirm_s=5.0)


def env():
    return {"PATH": os.environ["PATH"], "PYTHONPATH": PYTHONPATH}


def dead(pid, seconds=5.0):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        try:
            os.waitpid(pid, os.WNOHANG)  # a zombie child of this test process counts as gone once reaped
        except ChildProcessError:
            pass
        time.sleep(0.05)
    return False


def pids(path, seconds=10.0):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if path.exists() and path.read_text():
            return json.loads(path.read_text())
        time.sleep(0.05)
    raise AssertionError("the stage never recorded its pids")


def test_clean_exit_and_failure_reports_are_parsed(runner):
    done = runner.run(["publish", "ok"], env(), 30, lambda: None)
    assert (done.kind, done.returncode, done.contained) == ("exited", 0, True) and done.report["result"] == "published"
    failed = runner.run(["publish", "fail"], env(), 30, lambda: None)
    assert failed.returncode == 1 and failed.report["error_class"] == "db_unavailable" and failed.contained


def test_supervisor_can_disable_dumpability_without_changing_test_process():
    code = ("import ctypes; from warehouse.pipeline import protect_supervisor; "
            "assert protect_supervisor(); assert ctypes.CDLL(None).prctl(3, 0, 0, 0, 0) == 0")  # PR_GET_DUMPABLE
    subprocess.run([sys.executable, "-B", "-c", code], cwd=ROOT, env=env(), check=True, timeout=10)


def test_a_crash_without_a_report_and_an_oversized_report_are_not_trusted(runner):
    crashed = runner.run(["publish", "crash"], env(), 30, lambda: None)
    assert crashed.returncode == 3 and crashed.report is None
    flood = runner.run(["publish", "flood"], env(), 30, lambda: None)
    assert flood.returncode == 0 and flood.contained and flood.report is None


@pytest.mark.parametrize("reason", ["timeout", "cancel", "supervision_lost"])
def test_continuous_malformed_output_keeps_monitoring_effective(runner, tmp_path, reason):
    marker = tmp_path / "writer.json"
    began = time.monotonic()
    checks = 0

    def monitor():
        nonlocal checks
        if marker.is_file():
            checks += 1
        return reason if reason != "timeout" and checks >= 2 else None

    result = runner.run(["publish", "continuous", str(marker)], env(), 2 if reason == "timeout" else 8, monitor)
    assert (result.kind, result.report, result.contained) == (reason, None, True)
    assert checks >= 2 and time.monotonic() - began < 8
    assert dead(json.loads(marker.read_text())["leader"])


@pytest.mark.parametrize("confirmed", [True, False])
def test_exception_path_reports_group_containment(runner, tmp_path, monkeypatch, confirmed):
    marker = tmp_path / "exception.json"

    def monitor():
        if marker.exists():
            raise RuntimeError("unexpected monitor failure")

    if not confirmed:
        monkeypatch.setattr(runner, "_empty", lambda *_: False)
    result = runner.run(["publish", "stubborn", str(marker)], env(), 10, monitor)
    assert (result.kind, result.report, result.contained) == ("error", None, confirmed)
    assert dead(json.loads(marker.read_text())["leader"])


def test_the_child_environment_is_exactly_the_allowlist(runner, tmp_path):
    dump = tmp_path / "env.json"
    runner.run(["publish", "env", str(dump)], {**env(), "PGHOST": "db"}, 30, lambda: None)
    keys = set(json.loads(dump.read_text())["keys"]) - {"LC_CTYPE"}  # CPython may add this one itself
    assert keys == {"PATH", "PYTHONPATH", "PGHOST"}


def test_timeout_kills_the_whole_group_and_confirms_it(runner, tmp_path):
    marker = tmp_path / "t.json"
    out = runner.run(["publish", "tree", str(marker)], env(), 2, lambda: None)
    found = json.loads(marker.read_text())
    assert (out.kind, out.contained) == ("timeout", True)
    assert dead(found["leader"]) and dead(found["grandchild"])


def test_cancel_stops_the_group_gracefully(runner, tmp_path):
    marker = tmp_path / "c.json"
    out = runner.run(["publish", "sleep", str(marker)], env(), 60, lambda: "cancel" if marker.exists() else None)
    assert (out.kind, out.contained) == ("cancel", True) and dead(json.loads(marker.read_text())["leader"])


def test_supervision_loss_kills_immediately_without_grace(runner, tmp_path):
    marker = tmp_path / "s.json"
    began = time.monotonic()
    out = runner.run(["publish", "stubborn", str(marker)], env(), 60, lambda: "supervision_lost" if marker.exists() else None)
    assert out.kind == "supervision_lost" and out.contained and time.monotonic() - began < 5
    assert dead(json.loads(marker.read_text())["leader"])


def test_a_child_ignoring_sigterm_is_killed_after_the_bounded_grace(runner, tmp_path):
    marker = tmp_path / "k.json"
    began = time.monotonic()
    out = runner.run(["publish", "stubborn", str(marker)], env(), 2, lambda: None)
    assert (out.kind, out.contained) == ("timeout", True) and time.monotonic() - began < 10
    assert dead(json.loads(marker.read_text())["leader"])


def test_descendants_left_behind_after_a_clean_exit_are_contained(runner, tmp_path):
    marker = tmp_path / "o.json"
    out = runner.run(["publish", "orphan", str(marker)], env(), 30, lambda: None)
    assert out.returncode == 0 and out.contained
    assert dead(json.loads(marker.read_text())["grandchild"])


def test_the_stage_group_dies_when_the_supervisor_is_killed(tmp_path):
    """Supervisor loss outside the PID-1 container boundary: the stage arms a parent-death signal that kills its whole group."""
    marker = tmp_path / "p.json"
    code = ("import os, sys\n"
            "from warehouse.pipeline import Config, ProcessRunner\n"
            "config = Config(ledger_password='x' * 24)\n"
            f"ProcessRunner(config, module='pipeline_fake_stage').run(['publish', 'tree', {str(marker)!r}],\n"
            f"    {{'PATH': os.environ['PATH'], 'PYTHONPATH': {PYTHONPATH!r}}}, 600, lambda: None)\n")
    supervisor = subprocess.Popen([sys.executable, "-c", code], cwd=ROOT, env={**os.environ, "PYTHONPATH": PYTHONPATH})
    try:
        found = pids(marker)
        supervisor.send_signal(signal.SIGKILL)
        supervisor.wait(timeout=10)
        assert dead(found["leader"]) and dead(found["grandchild"]), "stage processes outlived their supervisor"
    finally:
        if supervisor.poll() is None:
            supervisor.kill()
            supervisor.wait()
