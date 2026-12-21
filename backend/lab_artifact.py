
"""Validate and read the local frozen V2 publication, without loading model code."""

import hashlib
import json
import math
import os
import re
import stat
from datetime import date, timedelta
from functools import lru_cache
from pathlib import Path
from statistics import mean

import yaml
from jsonschema import Draft202012Validator, FormatChecker, ValidationError, validators
from referencing import Registry
from referencing.jsonschema import DRAFT202012

from backend.queries import IncompleteSnapshot

ROOT = Path(__file__).resolve().parents[1]
CURRENT = Path("/app/artifacts/forecasting-lab/current.json")
PROVENANCE = json.loads((ROOT / "lab/v2_provenance.json").read_bytes())
REVISION = PROVENANCE["revision_sha256"]
SETTINGS = json.loads((ROOT / "lab/protocol.json").read_bytes())
MODELS = tuple(SETTINGS["models"])
SPLITS = ("validation", "exploratory_tail")
WARNINGS = ("historical_only", "known_tail", "few_calibration_folds")
OLIST_WARNINGS = ("coverage_shift", "undercoverage")
WEEK = timedelta(weeks=1)
HORIZON = 8
MAX_BYTES = 1_048_576
MAX_INTEGER = 2**53 - 1
DISCRETE_FIELDS = {"n", "interval_n", "orders", "active_days", "zero_weeks"}
TOKEN = re.compile(rb'"(?:[^"\\]|\\.)*"|[{}\[\]]', re.DOTALL)


class InvalidArtifact(IncompleteSnapshot):
    pass


def require(condition, reason):
    if not condition:
        raise InvalidArtifact(reason)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False).encode("utf-8")


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


if digest(SETTINGS) != PROVENANCE["protocol_sha256"]:
    raise RuntimeError("Frozen V2 protocol settings changed")


def integer(token):
    # Bound length before converting untrusted input.
    require(len(token.lstrip("-")) <= 16, "unsafe integer")
    value = int(token)
    require(abs(value) <= MAX_INTEGER, "unsafe integer")
    return value


def real(token):
    value = float(token)
    require(math.isfinite(value), "nonfinite number")
    return value


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate JSON property")
        result[key] = value
    return result


def decode(data):
    require(0 < len(data) <= MAX_BYTES, "invalid file size")
    depth = 0
    for match in TOKEN.finditer(data):
        token = match[0]
        if token in (b"{", b"["):
            depth += 1
            require(depth <= 32, "excessive JSON depth")
        elif token in (b"}", b"]"):
            depth -= 1
            require(depth >= 0, "invalid JSON nesting")
    try:
        value = json.loads(data.decode("utf-8"), object_pairs_hook=unique_object,
                           parse_int=integer, parse_float=real, parse_constant=real)
        canonical(value)  # Reject escaped lone surrogates in keys or values.
        return value
    except (ValueError, RecursionError) as exc:
        raise InvalidArtifact("invalid JSON") from exc


def open_directory(path):
    # Anchor every lookup to an opened directory and reject symlinks at every component.
    path = path.absolute()
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open(path.anchor, flags)
    try:
        for part in path.parts[1:]:
            child = os.open(part, flags, dir_fd=directory)
            os.close(directory)
            directory = child
    except OSError:
        os.close(directory)
        raise
    return directory


def read_entry(directory, name):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=directory)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= MAX_BYTES, "invalid artifact file")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            return decode(stream.read(MAX_BYTES + 1))
    finally:
        os.close(fd)


def read_regular(path):
    try:
        directory = open_directory(path.parent)
        try:
            return read_entry(directory, path.name)
        finally:
            os.close(directory)
    except OSError as exc:
        raise InvalidArtifact("artifact cannot be read") from exc


@lru_cache(maxsize=1)
def artifact_validator():
    schema_path = ROOT / "contracts/forecasting-lab-artifact.schema.json"
    contract_path = schema_path.with_name("openapi.yaml")
    schema = {"$id": schema_path.as_uri(), **json.loads(schema_path.read_bytes())}
    contract = yaml.safe_load(contract_path.read_bytes())
    # Registry has no retrieval callback. Only the exact local contract is registered.
    registry = Registry().with_resource(contract_path.as_uri(), DRAFT202012.create_resource(contract))
    strict = validators.extend(Draft202012Validator, type_checker=Draft202012Validator.TYPE_CHECKER.redefine(
        "integer", lambda _, value: type(value) is int))
    return strict(schema, registry=registry, format_checker=FormatChecker())


def frozen_manifest():
    return {"settings": SETTINGS, **{key: PROVENANCE[key] for key in ("protocol_commit", "python",
                                                                    "machine", "packages")}}


def run_id(comparison):
    identity = comparison["identity"]
    diagnostics = comparison["diagnostics"]
    return digest({"schema_version": 1, "manifest": comparison["manifest"],
                   **{key: identity[key] for key in ("dataset_version", "source", "revision_sha256")},
                   **{key: diagnostics[key] for key in ("coverage_start", "coverage_end")}})


def require_snapshot(comparison, meta):
    identity = comparison["identity"]
    diagnostics = comparison["diagnostics"]
    require(all(meta[key] == identity[key] for key in ("dataset_version", "source"))
            and all(meta[key].isoformat() == diagnostics[key] for key in ("coverage_start", "coverage_end")),
            "artifact does not match the Gold snapshot")


def close(actual, expected):
    return (actual is None if expected is None else actual is not None
            and math.isclose(actual, expected, rel_tol=1e-9, abs_tol=1e-9))


def compare_fields(actual, expected, reason):
    for key, value in expected.items():
        matches = actual[key] == value if key in DISCRETE_FIELDS else close(actual[key], value)
        require(matches, reason)


def score(folds, baseline, leads=range(HORIZON)):
    errors, naive_errors, actuals, hits, widths = [], [], [], [], []
    for fold, naive in zip(folds, baseline, strict=True):
        for lead in leads:
            point = fold["points"][lead]
            actual = point["actual"]
            actuals.append(actual)
            errors.append(abs(actual - point["predicted"]))
            naive_errors.append(abs(actual - naive["points"][lead]["predicted"]))
            if point["interval"] is not None:
                low, high = (point["interval"][key] for key in ("lower", "upper"))
                hits.append(low <= actual <= high)
                widths.append(high - low)
    return {
        "n": len(errors), "mae": mean(errors), "rmse": math.sqrt(mean(e * e for e in errors)),
        "wape_pct": 100 * sum(errors) / sum(actuals) if sum(actuals) else None,
        "skill": 1 - sum(errors) / sum(naive_errors) if sum(naive_errors) else None,
        "interval_n": len(hits), "coverage": mean(hits) if hits else None,
        "mean_width": mean(widths) if widths else None,
    }


def calendar(comparison):
    rows = comparison["weekly_actuals"]
    diagnostics = comparison["diagnostics"]
    start, end = (date.fromisoformat(diagnostics[key]) for key in ("coverage_start", "coverage_end"))
    first = start + timedelta(days=7 - start.weekday())
    stop = end - timedelta(days=end.weekday() or 7)
    n = len(rows)
    require(first + n * WEEK == stop, "interior calendar differs from coverage")
    if comparison["identity"]["source"] == "olist":
        require(first == date(2016, 9, 5) and n == 110, "unexpected Olist calendar")
    tail = n - HORIZON
    first_origin = tail - HORIZON * ((tail - SETTINGS["min_train"]) // HORIZON)
    orders = [row["orders_placed"] for row in rows]
    active = [row["active_days"] for row in rows]
    for i, row in enumerate(rows):
        phase = "initial_training" if i < first_origin else "validation" if i < tail else "exploratory_tail"
        require(row["week_start"] == (first + i * WEEK).isoformat() and row["phase"] == phase,
                "invalid week date or phase")
        require(int(orders[i] > 0) <= active[i] <= min(7, orders[i]), "invalid weekly active days")
    require(diagnostics["zero_weeks"] == orders.count(0), "invalid zero-week count")
    prior = 0
    starts = range(n % HORIZON, n, HORIZON)
    require(len(diagnostics["blocks"]) == len(starts), "invalid diagnostic block count")
    for start, block in zip(starts, diagnostics["blocks"], strict=True):
        window = orders[start:start + HORIZON]
        volume = sum(window)
        require(block["start"] == (first + start * WEEK).isoformat(), "invalid diagnostic block date")
        compare_fields(block, {"orders": volume, "active_days": sum(active[start:start + HORIZON]),
                               "zero_weeks": window.count(0),
                               "change_pct": 100 * (volume / prior - 1) if prior else None},
                       "invalid diagnostic block totals")
        prior = volume
    return first, orders, list(range(first_origin, tail, HORIZON)), tail


def validate_fold(fold, model, first, train, orders, previous):
    require(fold["cutoff"] == (first + train * WEEK).isoformat() and fold["train_weeks"] == train,
            "wrong fold cutoff or training length")
    grid = SETTINGS["models"][model]
    expected_origins = []
    losses = fold["inner_mae"]
    if len(grid) > 1:
        expected_origins = sorted(list(range(train - HORIZON, SETTINGS["min_inner"] - 1, -HORIZON))
                                  [:SETTINGS["max_inner_folds"]])
        require(len(losses) == len(grid), "wrong grid score count")
    else:
        require(not losses, "fixed settings have no grid scores")
    config = grid[losses.index(min(losses))] if losses else grid[0]
    require(fold["inner_origins"] == expected_origins and fold["config"] == config,
            "wrong inner origins or winning configuration")
    n = len(previous)
    require(fold["calibration_n"] == n, "wrong calibration count")
    for lead, point in enumerate(fold["points"]):
        i = train + lead
        require(point["lead"] == lead + 1 and point["week_start"] == (first + i * WEEK).isoformat()
                and point["actual"] == orders[i], "wrong target week")
        prediction = point["predicted"]
        if model == "naive":
            require(prediction == orders[train - 1], "wrong persistence prediction")
        if model == "mean4":
            require(prediction == sum(orders[train - 4:train]) / 4, "wrong mean-four prediction")
        if min(orders[:train]) == max(orders[:train]):
            require(prediction == orders[0], "wrong constant-training prediction")
        band = point["interval"]
        if n < SETTINGS["interval_min_folds"]:
            require(band is None, "premature interval")
        else:
            errors = sorted(abs(p["points"][lead]["actual"] - p["points"][lead]["predicted"])
                            for p in previous)
            radius = errors[math.ceil((n + 1) * SETTINGS["interval_target"]) - 1]
            require(band is not None and band["lower"] <= prediction <= band["upper"]
                    and close(band["lower"], max(0, prediction - radius))
                    and close(band["upper"], prediction + radius), "wrong calibrated interval")


def validate_evidence(payload):
    comparison = payload["comparison"]
    identity = comparison["identity"]
    first, orders, origins, tail = calendar(comparison)
    paths = {}
    for backtest in payload["backtests"]:
        key = backtest["model"], backtest["split"]
        require(key not in paths and backtest["identity"] == identity, "duplicate path or mismatched identity")
        paths[key] = backtest["folds"]
    require(set(paths) == {(model, split) for model in MODELS for split in SPLITS}, "missing model/split pair")
    exact_mae = {}
    for split, cutoffs in zip(SPLITS, (origins, [tail]), strict=True):
        summary = comparison[split]
        require(summary["fold_count"] == len(cutoffs)
                and summary["start_date"] == (first + cutoffs[0] * WEEK).isoformat()
                and summary["end_date"] == (first + (cutoffs[-1] + HORIZON) * WEEK).isoformat(),
                "invalid split bounds")
        reported = {row["model"]: row for row in summary["models"]}
        require(set(reported) == set(MODELS), "missing summary model")
        baseline = paths["naive", split]
        require(len(baseline) == len(cutoffs), "wrong baseline fold count")
        for model in MODELS:
            folds = paths[model, split]
            require(len(folds) == len(cutoffs), "wrong fold count")
            prior = [] if split == "validation" else list(paths[model, "validation"])
            for index, (fold, cutoff) in enumerate(zip(folds, cutoffs, strict=True)):
                validate_fold(fold, model, first, cutoff, orders, prior)
                compare_fields(fold["metrics"], score([fold], [baseline[index]]), "wrong fold metrics")
                prior.append(fold)
            row = reported[model]
            pooled = score(folds, baseline)
            compare_fields(row["pooled"], pooled, "wrong pooled metrics")
            for lead, metrics in enumerate(row["by_lead"]):
                compare_fields(metrics, score(folds, baseline, [lead]), "wrong lead metrics")
            compare_fields(row["timing_totals_ms"], {key: sum(f["timing"][key] for f in folds)
                                                   for key in row["timing_totals_ms"]}, "wrong timing totals")
            if split == "validation":
                exact_mae[model] = pooled["mae"]
    ranked = sorted(MODELS, key=exact_mae.__getitem__)
    require(identity["selected"] == ranked[0], "wrong selected model")
    for split in SPLITS:
        require([row["model"] for row in comparison[split]["models"]] == ranked, "wrong leaderboard order")
    require([(r["model"], r["split"]) for r in payload["backtests"]]
            == [(model, split) for model in ranked for split in SPLITS], "wrong backtest order")
    sensitivity = comparison["sensitivity_only"]
    require(len(sensitivity) == len(origins), "wrong sensitivity count")
    baseline = paths["naive", "validation"]
    for i, (row, origin) in enumerate(zip(sensitivity, origins, strict=True)):
        maes = {model: mean(score([fold], [naive])["mae"]
                            for j, (fold, naive) in enumerate(zip(paths[model, "validation"], baseline, strict=True))
                            if j != i) for model in MODELS}
        require(row["omitted"] == (first + origin * WEEK).isoformat()
                and row["winner"] == min(MODELS, key=maes.__getitem__), "wrong sensitivity selection")
        compare_fields(row["mae"], maes, "wrong sensitivity scores")


def validate(artifact):
    try:
        artifact_validator().validate(artifact)
        payload = artifact["payload"]
        comparison = payload["comparison"]
        identity = comparison["identity"]
        require(identity["revision_sha256"] == REVISION
                and canonical(comparison["manifest"]) == canonical(frozen_manifest()),
                "incompatible evaluator manifest")
        require(artifact["payload_sha256"] == digest(payload)
                and identity["run_id"] == run_id(comparison), "artifact digest or run ID mismatch")
        validate_evidence(payload)
        return payload
    except (ValidationError, ValueError, OverflowError) as exc:
        raise InvalidArtifact("invalid artifact schema or values") from exc


def read_current():
    return validate(read_regular(CURRENT))
