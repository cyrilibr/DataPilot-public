"""A scripted stand-in for warehouse.pipeline_stage, started by the REAL warehouse.pipeline.ProcessRunner in the Linux process
tests. Usage: python -m pipeline_fake_stage STAGE MODE [FILE] --result-fd N --supervisor PID. Not collected by pytest."""
import json
import os
import signal
import subprocess
import sys
import time

from warehouse.pipeline_stage import contain_on_parent_death, report


def main():
    *args, _, fd, _, supervisor = sys.argv[1:]
    stage, mode, *rest = args
    fd, supervisor = int(fd), int(supervisor)
    out = rest[0] if rest else None

    def record(**pids):
        with open(out, "w") as handle:
            json.dump(pids, handle)

    if mode == "ok":
        report(fd, ok=True, stage=stage, result="published")
    elif mode == "fail":
        report(fd, ok=False, stage=stage, error_class="db_unavailable", exit_code=None)
        return 1
    elif mode == "crash":
        return 3
    elif mode == "flood":
        os.write(fd, b"x" * 8192)
    elif mode == "continuous":
        record(leader=os.getpid())
        while True:
            os.write(fd, b"x" * 65536)
    elif mode == "env":
        record(keys=sorted(os.environ))
        report(fd, ok=True, stage=stage, result="published")
    elif mode == "orphan":  # leaves a descendant behind after a clean exit
        record(grandchild=subprocess.Popen(["sleep", "600"]).pid)
        report(fd, ok=True, stage=stage, result="published")
    else:  # sleep | stubborn | tree
        if mode == "stubborn":
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
        contain_on_parent_death(supervisor)
        grandchild = subprocess.Popen(["sleep", "600"]).pid if mode == "tree" else None
        record(leader=os.getpid(), grandchild=grandchild)
        time.sleep(600)
    return 0


if __name__ == "__main__":
    sys.exit(main())
