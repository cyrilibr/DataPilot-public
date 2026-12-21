"""Offline one-shot initializer. Only empty disposable Linux volumes are acceptable."""
import os
import re
import secrets
import stat
import sys
from pathlib import Path

from test_forecasting_lab_api import doc, save
from backend.copilot_readiness import digest


def directory(name, uid, gid, mode):
    path = Path("/") / name
    mounts = {line.split()[4] for line in Path("/proc/self/mountinfo").read_text().splitlines()}
    if str(path) not in mounts or any(path.iterdir()):
        raise RuntimeError("expected an empty mount")
    os.chown(path, uid, gid)
    path.chmod(mode)
    return path


def initialize(generation):
    values = {key: secrets.token_hex(32) for key in ("admin", "restricted", "analytics", "loader", "dbt", "mac")}
    values["generation"] = digest(generation)
    for name, uid, keys in (
        ("database", 0, ("admin", "loader", "dbt", "analytics")),
        ("api", 65534, ("analytics",)),
        ("bootstrap", 21004, ("admin", "restricted", "generation")),
        ("contain", 21004, ("admin", "generation")),
        ("worker", 21002, ("restricted", "mac", "generation")),
        ("issuer", 21001, ("admin", "mac", "generation")),
    ):
        root = directory(name, uid, uid, 0o500)
        for key in keys:
            path = root / key
            path.write_text(values[key], encoding="ascii")
            os.chown(path, uid, uid)
            path.chmod(0o400)
    directory("control", 21001, 21002, 0o750)
    directory("turns", 21002, 21003, 0o750)
    directory("receipt", 21004, 21001, 0o2750)
    save(directory("artifact", 0, 0, 0o755) / "current.json", doc())


def rotate(old, generation):
    values = dict(restricted=secrets.token_hex(32), mac=secrets.token_hex(32), generation=digest(generation))
    for path in (Path("/control/lease"), Path("/turns/http")):
        if path.exists():
            if not path.is_socket():
                raise RuntimeError("Unexpected socket path")
            path.unlink()
    for name, keys in (("bootstrap", ["restricted"]), ("worker", ["restricted", "mac"]),
                       ("issuer", ["mac"]), ("contain", [])):
        root = Path("/") / name
        if (root / "generation").read_text("ascii") != digest(old):
            raise RuntimeError("Unexpected prior generation")
        for key in [*keys, "generation"]:
            path = root / key
            info = path.lstat()
            if info.st_mode != stat.S_IFREG | 0o400 or info.st_nlink != 1 or path.read_text("ascii") == values[key]:
                raise RuntimeError("Unsafe rotation")
            path.write_text(values[key], encoding="ascii")


if __name__ == "__main__":
    if not all(re.fullmatch("[0-9a-f]{32}", value) for value in sys.argv[1:]):
        raise SystemExit(1)
    if len(sys.argv) == 2:
        initialize(sys.argv[1])
    else:
        rotate(*sys.argv[1:])
