"""Synthetic-only tests for the frozen V2 protocol."""

import hashlib
import json
import math
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import MagicMock, patch

from lab import benchmark as lab
from lab import models

FIRST = date(2020, 1, 6)


class BenchmarkTests(unittest.TestCase):
    def test_synthetic_snapshot_and_manifest(self):
        first = FIRST - timedelta(days=1)
        end = FIRST + timedelta(weeks=50, days=3)
        rows = [{"purchase_date": first + timedelta(days=i), "orders_placed": 2}
                for i in range((end - first).days)]
        meta = {"source": "synthetic", "dataset_version": "fixture",
                "coverage_start": first, "coverage_end": end}
        db = MagicMock()
        db.execute.return_value.fetchall.return_value = rows
        with patch.object(lab.v1, "snapshot") as snapshot:
            snapshot.return_value.__enter__.return_value = db, meta
            report = lab.run()
            db.execute.assert_called_once_with(
                "SELECT purchase_date, orders_placed FROM gold.v_daily_kpis ORDER BY purchase_date")
            self.assertEqual(report["weekly_actuals"], [14] * 50)
            self.assertEqual(report["blocks"][-1]["active_days"], 56)
            manifest = json.loads(json.dumps(report, default=str, allow_nan=False))["manifest"]
            self.assertEqual(manifest["dataset_version"], "fixture")
            self.assertEqual(manifest["settings"], lab.PROTOCOL)
            self.assertEqual(len(manifest["revision_sha256"]), 64)
            rows.pop()
            with self.assertRaisesRegex(ValueError, "Missing"):
                lab.run()

    def test_this_runtime_reproduces_the_frozen_provenance_exactly(self):
        # DP8-02: the publisher compares the whole manifest; an extra or missing distribution is unpublishable.
        provenance = json.loads((Path(lab.__file__).parent / "v2_provenance.json").read_bytes())
        manifest = lab.manifest({"dataset_version": "fixture", "source": "synthetic",
                                 "coverage_start": FIRST, "coverage_end": FIRST + timedelta(weeks=50)})
        for key in ("packages", "python", "machine", "protocol_commit", "revision_sha256"):
            self.assertEqual(manifest[key], provenance[key], key)
        settings = json.dumps(manifest["settings"], sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        self.assertEqual(hashlib.sha256(settings.encode()).hexdigest(), provenance["protocol_sha256"])

    def test_calibration_excludes_current_fold(self):
        y = [10] * 62 + [999] * 8
        folds = lab.evaluate(FIRST, y + [0] * 8)["folds"]
        self.assertEqual(len(folds), 5)
        for name, result in folds[-1]["models"].items():
            with self.subTest(model=name):
                self.assertEqual(result["calibration_n"], 4)
                self.assertEqual(result["bands"], [[10, 10]] * 8)
                self.assertEqual(result["metrics"]["coverage"], 0)

    def test_linear_trend_and_v1_anchors(self):
        y = list(range(30))
        self.assertEqual(models.forecast("naive", y, {})[0], [29] * 8)
        self.assertEqual(models.forecast("mean4", y, {"window": 4})[0], [27.5] * 8)
        path, _ = models.forecast("holt", y, lab.MODELS["holt"][1])
        gains = [b - a for a, b in zip(path, path[1:])]
        self.assertTrue(all(g > 0 for g in gains))
        self.assertAlmostEqual(gains[-1] / gains[-2], 0.9)
        self.assertEqual(models.features([2, 4, 6, 8]), [8, 2, 2, 3])
        with self.assertRaisesRegex(ValueError, "constant differences"):
            models.fit("arima", y, lab.MODELS["arima"][0])

    def test_seasonal_determinism_and_future_mutation(self):
        y = [100 + round(20 * math.sin(i * math.pi / 4)) + (i * 13) % 7 for i in range(54)]
        a = lab.evaluate(FIRST, y)
        b = lab.evaluate(FIRST, y[:-8] + [9000] * 8)
        self.assertEqual(a["selected"], b["selected"])
        for name in lab.MODELS:
            for x, z in zip(a["folds"], b["folds"], strict=True):
                left, right = x["models"][name], z["models"][name]
                self.assertEqual({k: v for k, v in left.items() if k != "timing"},
                                 {k: v for k, v in right.items() if k != "timing"})
            for key in ("config", "point", "inner_mae", "bands"):
                self.assertEqual(a["exploratory_tail"]["models"][name][key],
                                 b["exploratory_tail"]["models"][name][key])

    def test_nested_cutoffs_and_no_teacher_forcing(self):
        seen = []

        def trace(name, train, config):
            seen.append(train[:])
            return [train[-1]] * 8, {}

        with patch.object(lab, "forecast", trace):
            _, origins, _ = lab.tune("lightgbm", list(range(30)))
        self.assertEqual(origins, [14, 22])
        self.assertEqual(seen, [list(range(14)), list(range(22))] * 2)
        y = [i + (i * 13) % 7 for i in range(50)]
        a = lab.backtest(y, 30, [])
        b = lab.backtest(y[:30] + [8000] * 20, 30, [])
        for name in lab.MODELS:
            self.assertEqual(a[name]["point"], b[name]["point"])
            self.assertEqual(a[name]["inner_mae"], b[name]["inner_mae"])

    def test_zero_and_v1_schedule(self):
        r = lab.evaluate(FIRST, [0] * 110)
        self.assertEqual([f["train_weeks"] for f in r["folds"]], list(range(30, 95, 8)))
        self.assertEqual(r["selected"], "naive")
        for model in r["validation"].values():
            m = model["pooled"]
            self.assertEqual((m["n"], m["interval_n"], m["coverage"]), (72, 40, 1))
            self.assertEqual((m["mae"], m["rmse"], m["skill"], m["wape_pct"]), (0, 0, None, None))
            self.assertEqual([lead["n"] for lead in model["by_lead"]], [9] * 8)

    def test_break_and_prequential_intervals(self):
        r = lab.evaluate(FIRST, [100] * 102 + [0] * 8)
        p = r["exploratory_tail"]["models"]["naive"]
        self.assertEqual(p["bands"], [[100, 100]] * 8)
        self.assertEqual(p["metrics"]["coverage"], 0)
        self.assertEqual(p["metrics"]["mae"], 100)
        self.assertIsNone(p["metrics"]["wape_pct"])
        self.assertEqual(r["validation"]["naive"]["pooled"]["mae"], 0)
        history = [{"point": [0] * 8, "actual": [i, 1] * 4} for i in range(1, 10)]
        self.assertEqual(lab.intervals([2] * 8, history[:3]), [None] * 8)
        self.assertEqual(lab.intervals([2] * 8, history)[:2], [[0, 10], [1, 3]])

    def test_metrics_and_failure(self):
        p = {"actual": [1, 3] * 4, "point": [0, 3] * 4, "bands": [None] * 8}
        naive = {**p, "point": [0] * 8}
        m = lab.score([p], [naive])
        self.assertEqual((m["mae"], m["wape_pct"], m["skill"]), (0.5, 25, 0.75))
        self.assertAlmostEqual(m["rmse"], math.sqrt(0.5))
        with self.assertRaises(ValueError):
            lab.evaluate(FIRST, [0] * 49)
        with patch.object(models, "fit", return_value=lambda: [math.nan] * 8):
            with self.assertRaisesRegex(RuntimeError, "naive failed"):
                lab.evaluate(FIRST, [1] * 50)
        with patch.object(models, "fit", return_value=lambda: [1] * 7):
            with self.assertRaisesRegex(ValueError, "Incomplete"):
                models.forecast("naive", [1] * 30, {})
