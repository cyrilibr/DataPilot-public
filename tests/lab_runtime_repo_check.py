"""DP8-02 static checks. Stdlib only, no Docker: run with `python -m unittest -q tests/lab_runtime_repo_check.py`.

The V2 publisher requires the evaluator manifest to equal lab/v2_provenance.json exactly, including every installed
distribution. The Lab image must therefore install the frozen runtime only, never later API-only packages such as
SQLGlot, which the API and checks images still need. This checks the build inputs; lab/test_lab.py checks the real image."""
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# The base of the recorded 449a769 evaluator image (Python 3.12.16, pip 25.0.1 in the provenance). Deliberately not tied
# to api-base: that image may move on, the frozen evaluator may not.
FROZEN_BASE = "python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"


def text(path):
    return (ROOT / path).read_text(encoding="utf-8")


def pins(path):
    norm = lambda name: re.sub(r"[-_.]+", "-", name).lower()  # noqa: E731 - PEP 503 name normalization
    found = {}
    for line in text(path).splitlines():
        name, version = line.split(";")[0].strip().split("==")
        if norm(name) in found:
            raise AssertionError(f"{path} pins {name} twice")
        found[norm(name)] = version
    return found


def stage(dockerfile, name):
    return re.search(rf"^FROM (\S+) AS {name}\n(.*?)(?=^FROM |\Z)", dockerfile, re.S | re.M).groups()


class LabRuntime(unittest.TestCase):
    def setUp(self):
        self.dockerfile = text("infra/warehouse.Dockerfile")
        self.provenance = json.loads((ROOT / "lab/v2_provenance.json").read_bytes())

    def test_the_lab_stage_starts_from_the_frozen_base_not_the_api_runtime(self):
        base, body = stage(self.dockerfile, "lab")
        self.assertEqual(FROZEN_BASE, base)
        self.assertNotIn("api-base", body)
        self.assertNotIn("backend/requirements.txt", body)
        installs = re.findall(r"pip install [^&\n]*-r (\S+)", body)
        self.assertEqual(["lab/runtime-requirements.txt", "lab/requirements.txt"], installs)
        self.assertNotRegex(body, r"pip install [^&\n]*==")  # no inline pins beside the two files

    def test_installed_pins_are_exactly_the_frozen_provenance_packages(self):
        runtime, lab = pins("lab/runtime-requirements.txt"), pins("lab/requirements.txt")
        self.assertFalse({k for k in runtime.keys() & lab.keys() if runtime[k] != lab[k]}, "conflicting pins")
        expected = {re.sub(r"[-_.]+", "-", k).lower(): v for k, v in self.provenance["packages"].items()}
        self.assertEqual(expected.pop("pip"), "25.0.1")  # supplied by the pinned base image, not a requirements file
        self.assertEqual(expected, {**runtime, **lab})

    def test_api_only_parser_stays_in_the_api_and_checks_images(self):
        self.assertEqual("28.10.1", pins("backend/requirements.txt")["sqlglot"])
        self.assertNotIn("sqlglot", pins("lab/runtime-requirements.txt"))
        for name in ("api-base", "checks"):
            self.assertIn("-r backend/requirements.txt", stage(self.dockerfile, name)[1], name)

    def test_the_build_context_and_ci_carry_the_inputs(self):
        context = text(".dockerignore").splitlines()
        for path in ("lab/runtime-requirements.txt", "lab/requirements.txt", "lab/v2_provenance.json"):
            self.assertIn(f"!{path}", context, path)
        self.assertIn("lab/v2_provenance.json", stage(self.dockerfile, "lab")[1])  # read by lab/test_lab.py
        self.assertIn("tests/lab_runtime_repo_check.py", text(".github/workflows/bronze.yml"))


if __name__ == "__main__":
    unittest.main()
