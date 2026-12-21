"""DP8-01 static checks. Stdlib and git only, no database: run with `python -m unittest -q tests/line_endings_repo_check.py`
from a git checkout.

Files whose raw bytes become a published identity (warehouse.gold.revision, lab.benchmark.manifest) or must be byte-canonical
(warehouse/quality_inventory.json) have to reach the image as the committed LF blobs. This simulates a Windows
core.autocrlf=true checkout with git itself, so it also runs on Linux CI. It proves nothing about an image build."""
import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# Mirrors warehouse.gold.revision() in the repository layout (infra/gold.sql is warehouse/gold.sql in the image).
GOLD = ("warehouse/gold.py", "warehouse/gold_validation.py", "infra/gold.sql",
        ":(glob)warehouse/dbt/**/*.sql", ":(glob)warehouse/dbt/**/*.yml")
# lab.benchmark.manifest() order: benchmark.py, models.py, protocol.json, requirements.txt, v1 forecast, backend/main.py.
EVALUATOR = ("lab/benchmark.py", "lab/models.py", "lab/protocol.json", "lab/requirements.txt", "backend/forecast.py",
             "backend/main.py")
INVENTORY = "warehouse/quality_inventory.json"
# Not hashed raw (the catalog generator LF-normalizes), so deliberately left to the user's checkout settings.
UNPINNED = ("infra/bronze.sql", "docs/METRICS.md", "contracts/openapi.yaml", ".github/workflows/bronze.yml")


def git(*args, config=()):
    return subprocess.run(["git", *config, *args], cwd=ROOT, check=True, capture_output=True).stdout


def tracked(*specs):
    return git("ls-files", "-z", "--", *specs).decode().split("\0")[:-1]


class LineEndings(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.gold = tracked(*GOLD)
        cls.paths = [*cls.gold, *EVALUATOR, INVENTORY]
        cls.tmp = tempfile.TemporaryDirectory()
        git("checkout-index", f"--prefix={Path(cls.tmp.name).as_posix()}/", "--", *cls.paths,
            config=("-c", "core.autocrlf=true"))
        cls.export = Path(cls.tmp.name)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_hashed_inputs_and_only_they_are_pinned_to_lf(self):
        # Deliberate tripwire: a new dbt file changes the Gold revision, so update this count consciously.
        self.assertEqual(37, len(self.gold))
        for path in self.paths:
            self.assertEqual(git("check-attr", "text", "eol", "--", path).decode(),
                             f"{path}: text: set\n{path}: eol: lf\n")
        for path in UNPINNED:
            self.assertIn(f"{path}: eol: unspecified\n", git("check-attr", "eol", "--", path).decode())

    def test_an_autocrlf_checkout_writes_the_committed_bytes(self):
        for path in self.paths:
            data = (self.export / path).read_bytes()
            self.assertFalse(b"\r" in data, f"{path} has CR bytes")
            self.assertEqual(git("cat-file", "blob", f":{path}"), data, path)

    def test_the_evaluator_hash_of_that_checkout_matches_its_frozen_provenance(self):
        digest = hashlib.sha256()
        for path in EVALUATOR:
            digest.update(Path(path).name.encode() + b"\0" + (self.export / path).read_bytes() + b"\0")
        provenance = json.loads((ROOT / "lab/v2_provenance.json").read_bytes())
        self.assertEqual(provenance["revision_sha256"], digest.hexdigest())

    def test_ci_runs_this_check_on_the_host_checkout(self):
        self.assertIn("tests/line_endings_repo_check.py", (ROOT / ".github/workflows/bronze.yml").read_text("utf-8"))


if __name__ == "__main__":
    unittest.main()
