
"""Publish a verified frozen V2 report. Run offline from the HTTP service."""

import argparse
import copy
import fcntl
import json
import os
import stat
from secrets import token_hex
from datetime import date
from pathlib import Path

import psycopg

from backend import lab_artifact as artifact, main
from backend.queries import IncompleteSnapshot


def keys(value, expected):
    artifact.require(type(value) is dict and value.keys() == set(expected.split()), "unexpected report structure")


def fold(source, cutoff, train):
    keys(source, "config inner_origins inner_mae timing point bands calibration_n actual metrics")
    points = []
    for lead, (actual, predicted, band) in enumerate(
            zip(source["actual"], source["point"], source["bands"], strict=True)):
        interval = None
        if band is not None:
            lower, upper = band
            interval = {"target": 0.8, "lower": lower, "upper": upper}
        points.append({"week_start": (cutoff + lead * artifact.WEEK).isoformat(),
                       "lead": lead + 1, "actual": actual, "predicted": predicted, "interval": interval})
    return {"cutoff": cutoff.isoformat(), "train_weeks": train, "points": points,
            **{key: source[key] for key in ("config", "inner_origins", "inner_mae", "timing",
                                          "metrics", "calibration_n")}}


def project(report):
    keys(report, "manifest usage first_monday weekly_actuals active_days edges blocks selected validation "
                 "folds exploratory_tail sensitivity_only evaluation_seconds")
    elapsed = report["evaluation_seconds"]
    artifact.require(type(elapsed) in (float, int) and elapsed >= 0, "invalid evaluator duration")
    manifest = report["manifest"]
    keys(manifest, "dataset_version source coverage protocol_commit revision_sha256 settings python machine packages")
    coverage_start, coverage_end = manifest["coverage"]
    identity = {key: manifest[key] for key in ("dataset_version", "source", "revision_sha256")}
    identity.update(benchmark=manifest["settings"]["benchmark"], usage=report["usage"],
                    horizon_weeks=manifest["settings"]["horizon"], selected=report["selected"],
                    warnings=list(artifact.WARNINGS + (artifact.OLIST_WARNINGS if identity["source"] == "olist" else ())))
    first = date.fromisoformat(report["first_monday"])
    train_start = report["folds"][0]["train_weeks"]
    tail_start = len(report["weekly_actuals"]) - artifact.HORIZON
    tail = report["exploratory_tail"]
    keys(tail, "cutoff models summary")
    edges = report["edges"]
    keys(edges, "leading_orders trailing_orders first_eight last_eight first_eight_active_days "
                "last_eight_active_days zero_weeks")
    orders, active = report["weekly_actuals"], report["active_days"]
    artifact.require(edges["first_eight"] == orders[:8] and edges["last_eight"] == orders[-8:]
                     and edges["first_eight_active_days"] == sum(active[:8])
                     and edges["last_eight_active_days"] == sum(active[-8:]), "inconsistent edge observations")
    comparison = {
        "identity": identity,
        "manifest": {key: manifest[key] for key in ("protocol_commit", "settings", "python", "machine", "packages")},
        "weekly_actuals": [
            {"week_start": (first + i * artifact.WEEK).isoformat(), "orders_placed": count, "active_days": days,
             "phase": "initial_training" if i < train_start else "validation" if i < tail_start else "exploratory_tail"}
            for i, (count, days) in enumerate(zip(orders, active, strict=True))
        ],
        "diagnostics": {"coverage_start": coverage_start, "coverage_end": coverage_end, "blocks": report["blocks"],
                        **{key: edges[key] for key in ("leading_orders", "trailing_orders", "zero_weeks")}},
        "sensitivity_only": report["sensitivity_only"],
    }
    identity["run_id"] = artifact.run_id(comparison)
    keys(report["validation"], " ".join(artifact.MODELS))
    ranked = sorted(artifact.MODELS, key=lambda model: report["validation"][model]["pooled"]["mae"])
    backtests = {}
    for split, source_summary, source_folds in (
        ("validation", report["validation"], report["folds"]),
        ("exploratory_tail", tail["summary"], [{"train_weeks": tail_start, "cutoff": tail["cutoff"],
                                                "models": tail["models"]}]),
    ):
        keys(source_summary, " ".join(artifact.MODELS))
        comparison[split] = {
            "start_date": source_folds[0]["cutoff"],
            "end_date": (date.fromisoformat(source_folds[-1]["cutoff"]) + artifact.HORIZON * artifact.WEEK).isoformat(),
            "fold_count": len(source_folds),
            "models": [{"model": model, **source_summary[model]} for model in ranked],
        }
        for source in source_folds:
            keys(source, "cutoff train_weeks models")
            keys(source["models"], " ".join(artifact.MODELS))
        for model in ranked:
            artifact.require("model" not in source_summary[model], "unexpected summary field")
            backtests[model, split] = {
                "identity": identity, "model": model, "split": split,
                "folds": [fold(source["models"][model], date.fromisoformat(source["cutoff"]), source["train_weeks"])
                          for source in source_folds],
            }
    payload = {"comparison": comparison,
               "backtests": [backtests[model, split] for model in ranked for split in artifact.SPLITS]}
    return {"schema_version": 1, "payload_sha256": artifact.digest(payload), "payload": payload}


def without_timing(payload):
    value = copy.deepcopy(payload)
    for split in artifact.SPLITS:
        for model in value["comparison"][split]["models"]:
            del model["timing_totals_ms"]
    for backtest in value["backtests"]:
        for item in backtest["folds"]:
            del item["timing"]
    return artifact.canonical(value)


def publish(document, current=artifact.CURRENT):
    payload = artifact.validate(document)
    data = artifact.canonical(document)
    artifact.require(len(data) <= artifact.MAX_BYTES, "publication exceeds size cap")
    directory = artifact.open_directory(current.parent)
    try:
        lock_descriptor = os.open(".publisher.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
                                  mode=0o600, dir_fd=directory)
        try:
            artifact.require(stat.S_ISREG(os.fstat(lock_descriptor).st_mode), "invalid publisher lock")
            fcntl.flock(lock_descriptor, fcntl.LOCK_EX)
            return publish_locked(payload, data, current, directory)
        finally:
            os.close(lock_descriptor)
    finally:
        os.close(directory)


def publish_locked(payload, data, current, directory):
    # Fail before touching the current entry if directory synchronization is unavailable.
    os.fsync(directory)
    existing = None
    try:
        info = os.stat(current.name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        artifact.require(stat.S_ISREG(info.st_mode), "current entry is not a regular file")
        existing = artifact.validate(artifact.read_entry(directory, current.name))

    comparison = payload["comparison"]
    if existing is not None and existing["comparison"]["identity"]["run_id"] == comparison["identity"]["run_id"]:
        artifact.require(without_timing(existing) == without_timing(payload), "same run has changed evidence")
        with main.snapshot() as (_, meta):
            artifact.require_snapshot(comparison, meta)
        return info.st_size

    temporary = ".publish-" + token_hex(16)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                 mode=0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as stream:
            os.fchmod(stream.fileno(), 0o644)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        with main.snapshot() as (_, meta):
            artifact.require_snapshot(comparison, meta)
            os.replace(temporary, current.name, src_dir_fd=directory, dst_dir_fd=directory)
            os.fsync(directory)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass
    return len(data)


def cli():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    args = parser.parse_args()
    try:
        document = project(artifact.read_regular(args.report))
        count = publish(document)
    except (IncompleteSnapshot, psycopg.Error, OSError, ValueError, TypeError, KeyError, IndexError, OverflowError) as exc:
        # Internal path, query and untrusted input details stay out of terminal logs.
        parser.exit(1, f"Forecasting Lab publication failed ({type(exc).__name__})\n")
    identity = document["payload"]["comparison"]["identity"]
    print(json.dumps({"bytes": count, "run_id": identity["run_id"], "revision_sha256": identity["revision_sha256"]}))


if __name__ == "__main__":
    cli()
