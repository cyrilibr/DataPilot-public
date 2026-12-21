"""Offline checks for tools/contract_examples.py. Run: python3 -m unittest -q tools/test_contract_examples.py"""
import json
import tempfile
import unittest
from pathlib import Path

import yaml

from tools import contract_examples as ce


def contract(example):
    return {"paths": {"/x": {"get": {"responses": {200: {"$ref": "#/components/responses/R"}}}}},
            "components": {"responses": {"R": {"content": {"application/json": {"example": example}}}}}}


class Extract(unittest.TestCase):
    def test_the_real_contract_extracts_and_round_trips(self):
        out = ce.examples(yaml.safe_load(ce.CONTRACT.read_bytes()))
        self.assertIn("GET /api/v1/operations/health 200 example", out)
        self.assertIn("POST /api/v1/copilot/turns 200 answered", out)
        self.assertEqual(json.loads(json.dumps(out, allow_nan=False)), out)

    def test_refs_and_integer_status_are_normalized(self):
        self.assertEqual(ce.examples(contract({"a": 1})), {"GET /x 200 example": {"a": 1}})

    def test_values_a_json_client_would_not_see_fail_closed(self):
        for bad in (yaml.safe_load("d: 2018-01-08"), {1: "int key"}, [yaml.safe_load("t: 2026-05-01T12:00:00Z")]):
            with self.assertRaises(ce.ContractError):
                ce.examples(contract(bad))
        remote = contract({})
        remote["paths"]["/x"]["get"]["responses"][200] = {"$ref": "other.yaml#/R"}
        with self.assertRaises(ce.ContractError):
            ce.examples(remote)

    def test_it_never_overwrites_its_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "examples.json"
            self.assertEqual(0, ce.main(["x", str(out)]))
            self.assertEqual("contracts/openapi.yaml", json.loads(out.read_text("utf-8"))["contract"])
            with self.assertRaises(FileExistsError):
                ce.main(["x", str(out)])


if __name__ == "__main__":
    unittest.main()
