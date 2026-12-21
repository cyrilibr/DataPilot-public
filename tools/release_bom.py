"""Print the release bill of materials (docs/RELEASE.md) for one commit, as JSON on stdout. Stdlib and git only.

    python3 tools/release_bom.py [REV] [--merges-since BASE]

Every value is read from Git objects (git cat-file), never from the working tree, so a CRLF checkout cannot change it.
Fields that only a build, CI run or rehearsal can supply are emitted as null under "to_be_recorded": never fill them by
hand from memory. The commit being described cannot contain its own SHA, so store the output next to the release
record, not in the tree.
"""
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EVALUATOR = ("lab/benchmark.py", "lab/models.py", "lab/protocol.json", "lab/requirements.txt", "backend/forecast.py",
             "backend/main.py")  # lab.benchmark.manifest() order
LOCKS = ("backend/requirements.txt", "requirements-dbt.txt", "requirements-test.txt", "lab/requirements.txt",
         "lab/runtime-requirements.txt", "frontend/package.json", "frontend/package-lock.json")
HASHED = ("contracts/openapi.yaml", "contracts/forecasting-lab-artifact.schema.json", "lab/v2_provenance.json",
          "warehouse/quality_inventory.json", "frontend/src/mock/quality.inventory.json", ".gitattributes")
PINNED_IMAGE = re.compile(rb"(?:FROM|image:)\s+(\S+@sha256:[0-9a-f]{64})")


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, check=True, capture_output=True).stdout


def blob(rev, path):
    return git("cat-file", "blob", f"{rev}:{path}")


def sha(data):
    return hashlib.sha256(data).hexdigest()


def gold_revision(rev):
    """warehouse.gold.revision() over committed bytes; infra/gold.sql plays warehouse/gold.sql inside the image."""
    files = {"gold.py": "warehouse/gold.py", "gold.sql": "infra/gold.sql", "gold_validation.py": "warehouse/gold_validation.py"}
    for path in git("ls-tree", "-r", "--name-only", "-z", rev, "--", "warehouse/dbt").decode().split("\0"):
        if path.endswith((".sql", ".yml")):
            files[path[len("warehouse/"):]] = path
    digest = hashlib.sha256()
    for rel in sorted(files, key=lambda r: r.split("/")):  # pathlib ordering compares path parts
        digest.update(rel.encode() + b"\0" + blob(rev, files[rel]) + b"\0")
    return digest.hexdigest(), len(files)


def evaluator_revision(rev):
    digest = hashlib.sha256()
    for path in EVALUATOR:
        digest.update(path.rsplit("/", 1)[-1].encode() + b"\0" + blob(rev, path) + b"\0")
    return digest.hexdigest()


def bom(rev="HEAD", merges_since=None):
    commit = git("rev-parse", "--verify", f"{rev}^{{commit}}").decode().strip()
    provenance = json.loads(blob(commit, "lab/v2_provenance.json"))
    gold, inputs = gold_revision(commit)
    evaluator = evaluator_revision(commit)
    inventories = [blob(commit, p) for p in ("warehouse/quality_inventory.json", "frontend/src/mock/quality.inventory.json")]
    images = sorted({m.decode() for p in ("infra/warehouse.Dockerfile", "compose.yaml") for m in PINNED_IMAGE.findall(blob(commit, p))})
    out = {
        "schema": "datapilot-release-bom/1",
        "commit": commit,
        "tree": git("rev-parse", f"{commit}^{{tree}}").decode().strip(),
        "parents": git("log", "-1", "--format=%P", commit).decode().split(),
        "canonical": {
            "gold_revision": gold, "gold_revision_inputs": inputs,
            "evaluator_revision_sha256": evaluator,
            "evaluator_matches_provenance": evaluator == provenance["revision_sha256"],
            "quality_inventories_identical": inventories[0] == inventories[1],
            "sha256": {p: sha(blob(commit, p)) for p in HASHED},
        },
        "dependencies_sha256": {p: sha(blob(commit, p)) for p in LOCKS},
        "runtimes": {"lab_python": provenance["python"], "lab_machine": provenance["machine"],
                     "lab_protocol_commit": provenance["protocol_commit"],
                     "node": blob(commit, "frontend/.node-version").decode().strip(), "pinned_base_images": images},
        "to_be_recorded": {"built_image_ids": None, "ci_runs": None, "rehearsal_report": None, "dataset_archive_sha256": None,
                           "lab_artifact_run_id": None, "release_tag": None},
    }
    if merges_since:
        out["merges"] = [dict(zip(("commit", "parents"), (line.split()[0], line.split()[1:])))
                         for line in git("log", "--merges", "--format=%H %P", f"{merges_since}..{commit}").decode().splitlines()]
    return out


def main(argv):
    args = argv[1:]
    since = None
    if "--merges-since" in args:
        i = args.index("--merges-since")
        since = args[i + 1] if i + 1 < len(args) else None
        if since is None:
            print("usage: release_bom.py [REV] [--merges-since BASE]", file=sys.stderr)
            return 64
        del args[i:i + 2]
    if len(args) > 1:
        print("usage: release_bom.py [REV] [--merges-since BASE]", file=sys.stderr)
        return 64
    print(json.dumps(bom(args[0] if args else "HEAD", since), indent=1, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
