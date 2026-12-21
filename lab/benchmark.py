"""Run with python -m lab.benchmark. Only the completed report goes to stdout."""

import hashlib
import json
import math
import platform
import sys
from datetime import date
from importlib.metadata import distributions
from pathlib import Path
from statistics import mean
from time import perf_counter

from backend import forecast as v1
from lab.models import H, PROTOCOL, forecast

MODELS = PROTOCOL["models"]


def tune(name, train):
    grid = MODELS[name]
    if len(grid) == 1:
        return grid[0], [], []
    origins = list(range(len(train) - H, PROTOCOL["min_inner"] - 1, -H))
    origins = sorted(origins[:PROTOCOL["max_inner_folds"]])
    if not origins:
        raise ValueError("No complete inner fold")
    losses = []
    for config in grid:
        errors = []
        for i in origins:
            path, _ = forecast(name, train[:i], config)
            errors.extend(abs(y - p) for y, p in zip(train[i:i + H], path, strict=True))
        losses.append(mean(errors))
    return grid[losses.index(min(losses))], origins, losses


def intervals(path, previous):
    n = len(previous)
    if n < PROTOCOL["interval_min_folds"]:
        return [None] * H
    rank = math.ceil((n + 1) * PROTOCOL["interval_target"])
    bounds = []
    for lead, point in enumerate(path):
        radius = sorted(abs(p["actual"][lead] - p["point"][lead]) for p in previous)[rank - 1]
        bounds.append([max(0, point - radius), point + radius])
    return bounds


def score(paths, baseline, leads=range(H)):
    errors, naive_errors, actuals, hits, widths = [], [], [], [], []
    for path, naive in zip(paths, baseline, strict=True):
        for i in leads:
            y = path["actual"][i]
            actuals.append(y)
            errors.append(abs(y - path["point"][i]))
            naive_errors.append(abs(y - naive["point"][i]))
            if path["bands"][i] is not None:
                low, high = path["bands"][i]
                hits.append(low <= y <= high)
                widths.append(high - low)
    return {
        "n": len(errors), "mae": mean(errors), "rmse": math.sqrt(mean(e * e for e in errors)),
        "wape_pct": 100 * sum(errors) / sum(actuals) if sum(actuals) else None,
        "skill": 1 - sum(errors) / sum(naive_errors) if sum(naive_errors) else None,
        "interval_n": len(hits), "coverage": mean(hits) if hits else None,
        "mean_width": mean(widths) if widths else None,
    }


def backtest(weeks, origin, previous):
    train = weeks[:origin]
    block = {}
    for name in MODELS:
        try:
            start = perf_counter()
            config, inner, losses = tune(name, train)
            elapsed = (perf_counter() - start) * 1000
            point, timing = forecast(name, train, config)
            bands = intervals(point, [fold[name] for fold in previous])
        except Exception as exc:
            raise RuntimeError(f"{name} failed at week {origin}: {type(exc).__name__}") from exc
        block[name] = {
            "config": config, "inner_origins": inner, "inner_mae": losses,
            "timing": {"tuning_ms": elapsed, **timing},
            "point": point, "bands": bands, "calibration_n": len(previous),
        }
    for result in block.values():
        result["actual"] = weeks[origin:origin + H]
    for result in block.values():
        result["metrics"] = score([result], [block["naive"]])
    return block


def summarize(folds):
    baseline = [fold["naive"] for fold in folds]
    summary = {}
    for name in MODELS:
        paths = [fold[name] for fold in folds]
        summary[name] = {
            "pooled": score(paths, baseline),
            "by_lead": [score(paths, baseline, [i]) for i in range(H)],
            "timing_totals_ms": {key: sum(p["timing"][key] for p in paths)
                                 for key in paths[0]["timing"]},
        }
    return summary


def evaluate(first, weeks):
    if first.weekday() or len(weeks) < PROTOCOL["min_train"] + 3 * H:
        raise ValueError("Need at least 50 complete weeks starting Monday")
    start = perf_counter()
    development = weeks[:-H]
    origins = list(reversed(range(len(development) - H, PROTOCOL["min_train"] - 1, -PROTOCOL["step"])))
    folds = []
    for i in origins:
        folds.append(backtest(development, i, folds))
    validation = summarize(folds)
    selected = min(MODELS, key=lambda name: validation[name]["pooled"]["mae"])
    sensitivity = []
    for j, origin in enumerate(origins):
        maes = {name: mean(f[name]["metrics"]["mae"] for k, f in enumerate(folds) if k != j)
                for name in MODELS}
        sensitivity.append({"omitted": first + origin * v1.WEEK, "mae": maes, "winner": min(maes, key=maes.get)})
    tail = backtest(weeks, len(development), folds)
    return {
        "selected": selected, "validation": validation,
        "folds": [{"cutoff": first + i * v1.WEEK, "train_weeks": i, "models": f}
                  for i, f in zip(origins, folds, strict=True)],
        "exploratory_tail": {"cutoff": first + len(development) * v1.WEEK, "models": tail,
                             "summary": summarize([tail])},
        "sensitivity_only": sensitivity,
        "evaluation_seconds": perf_counter() - start,
    }


def diagnostics(first, weeks, active_days):
    blocks = []
    for i in range(len(weeks) % H, len(weeks), H):
        volume = sum(weeks[i:i + H])
        prior = blocks[-1]["orders"] if blocks else 0
        blocks.append({"start": first + i * v1.WEEK, "orders": volume,
                       "active_days": sum(active_days[i:i + H]), "zero_weeks": weeks[i:i + H].count(0),
                       "change_pct": 100 * (volume / prior - 1) if prior else None})
    return blocks


def manifest(meta):
    root = Path(__file__).parent
    revision = hashlib.sha256()
    for path in (root / "benchmark.py", root / "models.py", root / "protocol.json",
                 root / "requirements.txt", Path(v1.__file__), root.parent / "backend/main.py"):
        revision.update(path.name.encode() + b"\0" + path.read_bytes() + b"\0")
    return {
        "dataset_version": meta["dataset_version"], "source": meta["source"],
        "coverage": [meta["coverage_start"], meta["coverage_end"]],
        "protocol_commit": "f5568540a53ad2fa85b0ca0005f3ff15a6759243",
        "revision_sha256": revision.hexdigest(), "settings": PROTOCOL,
        "python": platform.python_version(), "machine": platform.machine(),
        "packages": dict(sorted((d.name, d.version) for d in distributions())),
    }


def run():
    with v1.snapshot() as (db, meta):
        rows = db.execute("SELECT purchase_date, orders_placed FROM gold.v_daily_kpis ORDER BY purchase_date").fetchall()
    first, weeks, edges = v1.weekly_counts(rows, meta["coverage_start"], meta["coverage_end"])
    if meta["source"] == "olist" and (first != date(2016, 9, 5) or len(weeks) != 110):
        raise ValueError("Unexpected Olist calendar for the frozen benchmark")
    left = (first - meta["coverage_start"]).days
    active = [sum(r["orders_placed"] > 0 for r in rows[i:i + 7])
              for i in range(left, left + len(weeks) * 7, 7)]
    return {
        "manifest": manifest(meta), "usage": "historical_evaluation_only",
        "first_monday": first, "weekly_actuals": weeks, "active_days": active,
        "edges": edges, "blocks": diagnostics(first, weeks, active),
        **evaluate(first, weeks),
    }


if __name__ == "__main__":
    try:
        print(json.dumps(run(), default=str, allow_nan=False))
    except (v1.psycopg.Error, v1.IncompleteSnapshot):
        sys.exit("Published snapshot unavailable")
    except (ValueError, RuntimeError) as exc:
        sys.exit(str(exc))
