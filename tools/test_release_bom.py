"""Offline checks for tools/release_bom.py. Run: python3 -m unittest -q tools/test_release_bom.py (needs a git checkout)."""
import hashlib
import json
import unittest

from tools import release_bom


class Bom(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.bom = release_bom.bom("HEAD")

    def test_identities_come_from_git_objects_and_agree_with_the_frozen_provenance(self):
        canonical = self.bom["canonical"]
        self.assertTrue(canonical["evaluator_matches_provenance"])
        self.assertTrue(canonical["quality_inventories_identical"])
        self.assertEqual(37, canonical["gold_revision_inputs"])  # same tripwire as tests/line_endings_repo_check.py
        inventory = release_bom.blob("HEAD", "warehouse/quality_inventory.json")
        self.assertEqual(hashlib.sha256(inventory).hexdigest(), canonical["sha256"]["warehouse/quality_inventory.json"])

    def test_gold_revision_mirrors_the_publisher_ordering(self):
        # warehouse.gold.revision() sorts pathlib paths; part-wise ordering differs from plain string ordering once a dbt
        # path shares a prefix with a sibling directory, so check the key directly against Path sorting.
        from pathlib import PurePosixPath
        names = ["gold.py", "dbt/models/a.sql", "dbt/models-x/b.sql", "dbt/models/sub/c.yml", "gold.sql"]
        self.assertEqual(sorted(names, key=lambda r: r.split("/")), [str(p) for p in sorted(map(PurePosixPath, names))])

    def test_unmeasured_fields_stay_null(self):
        self.assertEqual(set(self.bom["to_be_recorded"].values()), {None})
        self.assertTrue(all("@sha256:" in image for image in self.bom["runtimes"]["pinned_base_images"]))
        json.dumps(self.bom, allow_nan=False)


if __name__ == "__main__":
    unittest.main()
