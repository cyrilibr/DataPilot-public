"""Offline, fixed-origin backtest of Monday-to-Sunday purchase counts."""

import json
import sys
from datetime import timedelta
from fractions import Fraction

import psycopg

from backend.main import snapshot
from backend.queries import IncompleteSnapshot

WEEK = timedelta(weeks=1)
HORIZON = 8
MIN_TRAIN = 26
LAGS = 4
NEIGHBORS = 5


def weekly_counts(rows, start, end):
    """Require the complete Gold date spine, including explicit zero days."""
    if len(rows) != (end - start).days:
        raise ValueError("Missing or extra daily rows")
    for offset, row in enumerate(rows):
        if row["purchase_date"] != start + timedelta(days=offset):
            raise ValueError("Missing, duplicated or unordered date")
        if type(row["orders_placed"]) is not int or row["orders_placed"] < 0:
            raise ValueError("Invalid daily count")

    # Exclude both weeks touching a coverage edge, even if an edge aligns.
    first = start + timedelta(days=7 - start.weekday())
    stop = end - timedelta(days=end.weekday() or 7)
    if first >= stop:
        raise ValueError("No complete interior weeks")
    counts = [row["orders_placed"] for row in rows]
    left, right = (first - start).days, (stop - start).days
    weeks = [sum(counts[i:i + 7]) for i in range(left, right, 7)]
    edges = {
        "leading_orders": sum(counts[:left]), "trailing_orders": sum(counts[right:]),
        "first_eight": weeks[:HORIZON], "last_eight": weeks[-HORIZON:],
        "first_eight_active_days": sum(n > 0 for n in counts[left:right][:7 * HORIZON]),
        "last_eight_active_days": sum(n > 0 for n in counts[left:right][-7 * HORIZON:]),
        "zero_weeks": weeks.count(0),
    }
    return first, weeks, edges


def predict(train):
    """Each neighbor must have its entire eight-week outcome before the cutoff."""
    if len(train) < MIN_TRAIN:
        raise ValueError("Insufficient training history")
    recent = train[-LAGS:]

    def distance(i):
        return sum((a - b) ** 2 for a, b in zip(train[i - LAGS:i], recent, strict=True))

    # Stable sorting breaks equal distances in favor of the most recent window.
    candidates = range(len(train) - HORIZON, LAGS - 1, -1)
    nearest = sorted(candidates, key=distance)[:NEIGHBORS]
    return {
        "naive": [train[-1]] * HORIZON,
        "mean4": [Fraction(sum(recent), LAGS)] * HORIZON,
        "knn5": [Fraction(sum(train[i + h] for i in nearest), NEIGHBORS) for h in range(HORIZON)],
    }


def errors(predictions, actual):
    return {name: sum(abs(y - p) for y, p in zip(actual, values, strict=True))
            for name, values in predictions.items()}


def scores(losses, n, volume):
    return {name: {
        "mae": float(loss / n),
        "wape_pct": float(100 * loss / volume) if volume else None,
        "mae_minus_naive": float((loss - losses["naive"]) / n),
    } for name, loss in losses.items()}


def validate(development):
    # Anchor folds at the end so no development week after the first fit is skipped.
    origins = range(len(development) - HORIZON, MIN_TRAIN - 1, -HORIZON)
    if len(origins) < 2:
        raise ValueError("Need at least 50 interior weeks for two validation folds and holdout")
    folds = []
    totals = {}
    volume = 0
    for origin in reversed(origins):
        predicted = predict(development[:origin])
        actual = development[origin:origin + HORIZON]
        losses = errors(predicted, actual)
        for name, loss in losses.items():
            totals[name] = totals.get(name, 0) + loss
        volume += sum(actual)
        folds.append({"train_weeks": origin, "orders": sum(actual),
                      "scores": scores(losses, HORIZON, sum(actual))})
    # Insertion order favors the naive baseline on an exact tie.
    return min(totals, key=totals.get), folds, scores(totals, len(folds) * HORIZON, volume)


def evaluate(first, weeks):
    development = weeks[:-HORIZON]
    selected, folds, pooled = validate(development)
    for fold in folds:
        fold["cutoff"] = first + fold["train_weeks"] * WEEK
    predictions = predict(development)
    actual = weeks[-HORIZON:]
    holdout = {
        "cutoff": first + len(development) * WEEK,
        "orders": sum(actual),
        "predictions": {name: list(map(float, values)) for name, values in predictions.items()},
        "scores": scores(errors(predictions, actual), HORIZON, sum(actual)),
    }
    # Refit only after scoring. No feedback from holdout errors into selection.
    return {
        "horizon_weeks": HORIZON, "first_monday": first, "week_count": len(weeks),
        "interior_orders": sum(weeks), "folds": folds, "validation": pooled,
        "selected": selected, "holdout": holdout,
        "forecast_cutoff": first + len(weeks) * WEEK,
        "forecast": list(map(float, predict(weeks)[selected])),
    }


def run():
    with snapshot() as (db, meta):
        rows = db.execute("""
            SELECT purchase_date, orders_placed
            FROM gold.v_daily_kpis ORDER BY purchase_date
        """).fetchall()
    first, weeks, edges = weekly_counts(rows, meta["coverage_start"], meta["coverage_end"])
    return {
        "usage": "historical_evaluation_only",
        "dataset_version": meta["dataset_version"], "source": meta["source"],
        "coverage_start": meta["coverage_start"], "coverage_end": meta["coverage_end"],
        "edges": edges, **evaluate(first, weeks),
    }


if __name__ == "__main__":
    try:
        print(json.dumps(run(), default=str, allow_nan=False))
    except (psycopg.Error, IncompleteSnapshot):
        sys.exit("Published snapshot unavailable")
    except ValueError as exc:
        sys.exit(str(exc))
