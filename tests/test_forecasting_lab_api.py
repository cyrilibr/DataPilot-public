
import copy
import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import date, timedelta
from threading import Event

import psycopg
import pytest
from fastapi.testclient import TestClient

from backend import api, lab_artifact as artifact, main
from lab import publish_artifact as publisher
from test_api import published  # noqa: F401 - synthetic Gold fixture

client = TestClient(api.app)
LAB = "/api/v1/forecasting-lab"
FIRST = date(2020, 1, 6)
REAL_SNAPSHOT = main.snapshot
TIMING = {"tuning_ms": 0, "fit_ms": 0, "inference_ms": 0}


def synthetic_report(n, level, tail_level, version="synthetic-lab-1"):
    report = {
        "manifest": {**copy.deepcopy(artifact.frozen_manifest()), "dataset_version": version, "source": "synthetic",
                     "coverage": [(FIRST - timedelta(days=1)).isoformat(),
                                  (FIRST + n * artifact.WEEK + timedelta(days=3)).isoformat()],
                     "revision_sha256": artifact.REVISION},
        "usage": "historical_evaluation_only", "first_monday": FIRST.isoformat(), "selected": "naive",
        "evaluation_seconds": 0,
    }
    # Distribute each week's arrivals evenly over a complete daily spine, including zero-volume edge days.
    daily = [0]
    for total in [level] * (n - 8) + [tail_level] * 8:
        each, extra = divmod(total, 7)
        daily.extend(each + int(day < extra) for day in range(7))
    daily.extend([0] * 3)
    weeks = [sum(daily[i:i + 7]) for i in range(1, len(daily) - 3, 7)]
    active = [sum(value > 0 for value in daily[i:i + 7]) for i in range(1, len(daily) - 3, 7)]
    report.update(weekly_actuals=weeks, active_days=active,
                  edges={"leading_orders": daily[0], "trailing_orders": sum(daily[-3:]),
                         "first_eight": weeks[:8], "last_eight": weeks[-8:],
                         "first_eight_active_days": sum(active[:8]), "last_eight_active_days": sum(active[-8:]),
                         "zero_weeks": weeks.count(0)}, blocks=[])
    prior = 0
    for start in range(n % 8, n, 8):
        volume = sum(weeks[start:start + 8])
        report["blocks"].append({"start": (FIRST + start * artifact.WEEK).isoformat(),
                                 "orders": volume, "active_days": sum(active[start:start + 8]),
                                 "zero_weeks": weeks[start:start + 8].count(0),
                                 "change_pct": 100 * (volume / prior - 1) if prior else None})
        prior = volume

    def metrics(n, observed, bands):
        error = abs(level - observed)
        return {"n": n, "mae": error, "rmse": error, "wape_pct": 100 * error / observed if observed else None,
                "skill": 0 if error else None, "interval_n": bands,
                "coverage": int(error == 0) if bands else None, "mean_width": 0 if bands else None}

    def split(cutoffs):
        folds = []
        for train in cutoffs:
            past = train // 8 - starts[0] // 8
            observed = weeks[train]
            bands = past >= 4
            rows = {}
            for model, grid in artifact.SETTINGS["models"].items():
                tuned = len(grid) > 1
                inner = sorted(list(range(train - 8, 13, -8))[:3]) if tuned else []
                rows[model] = {"config": grid[0], "inner_origins": inner, "inner_mae": [0, 0] if tuned else [],
                               "timing": dict(TIMING), "point": [float(level)] * 8,
                               "bands": [[level, level] for _ in range(8)] if bands else [None] * 8,
                               "calibration_n": past, "actual": weeks[train:train + 8],
                               "metrics": metrics(8, observed, 8 if bands else 0)}
            folds.append({"cutoff": (FIRST + train * artifact.WEEK).isoformat(), "train_weeks": train, "models": rows})
        count = len(cutoffs)
        bands = sum(f["models"]["naive"]["bands"][0] is not None for f in folds)
        summary = {model: {"pooled": metrics(count * 8, observed, bands * 8),
                           "by_lead": [metrics(count, observed, bands) for _ in range(8)],
                           "timing_totals_ms": dict(TIMING)} for model in artifact.MODELS}
        return folds, summary

    starts = list(reversed(range(n - 16, 25, -8)))
    folds, validation = split(starts)
    (tail,), tail_summary = split([n - 8])
    report.update(folds=folds, validation=validation,
                  exploratory_tail={"cutoff": tail["cutoff"], "models": tail["models"], "summary": tail_summary},
                  sensitivity_only=[{"omitted": fold["cutoff"], "winner": "naive",
                                     "mae": dict.fromkeys(artifact.MODELS, 0)} for fold in folds])
    return report


def doc(version="synthetic-lab-1", n=110, level=0, tail=0):
    return publisher.project(synthetic_report(n, level, tail, version))


def meta(document):
    comparison = document["payload"]["comparison"]
    return {**{key: comparison["identity"][key] for key in ("dataset_version", "source")},
            **{key: date.fromisoformat(comparison["diagnostics"][key]) for key in ("coverage_start", "coverage_end")}}


def save(path, document):
    path.write_bytes(artifact.canonical(document))


def refresh(document):
    document["payload_sha256"] = artifact.digest(document["payload"])
    return document


def assert_response(response, status):
    assert response.status_code == status, response.text
    assert response.headers["cache-control"] == "no-store"
    request_id = response.headers["x-request-id"]
    assert request_id
    body = response.json()
    if status != 200:
        assert body["error"]["request_id"] == request_id
        assert body["error"]["code"] == {422: "VALIDATION_ERROR", 503: "DATA_UNAVAILABLE", 500: "INTERNAL_ERROR"}[status]
    return body


@pytest.fixture
def served(monkeypatch, tmp_path):
    document = doc()
    current = tmp_path / "current.json"
    save(current, document)
    monkeypatch.setattr(artifact, "CURRENT", current)

    @contextmanager
    def snapshot():
        yield None, meta(document)

    monkeypatch.setattr(main, "snapshot", snapshot)
    return current, document


@pytest.mark.parametrize("model", artifact.MODELS)
@pytest.mark.parametrize("split", artifact.SPLITS)
def test_all_backtests(served, model, split):
    _, document = served
    comparison = assert_response(client.get(f"{LAB}/comparison"), 200)
    assert comparison == document["payload"]["comparison"]
    run_id = comparison["identity"]["run_id"]
    response = client.get(f"{LAB}/backtest", params={"run_id": run_id, "model": model, "split": split})
    path = assert_response(response, 200)
    expected = next(row for row in document["payload"]["backtests"] if (row["model"], row["split"]) == (model, split))
    assert path == expected
    if split == "validation":
        default = client.get(f"{LAB}/backtest", params={"run_id": run_id, "model": model})
        assert assert_response(default, 200) == expected


@pytest.mark.parametrize("route,query", [
    ("comparison", "?test=1"), ("comparison", "?x=1&%78=2"),
    ("backtest", ""), ("backtest", "?model=naive"), ("backtest", f"?run_id={'a'*64}"),
    ("backtest", f"?run_id={'A'*64}&model=naive"), ("backtest", f"?run_id={'a'*64}%0A&model=naive"),
    ("backtest", f"?run_id={'a'*64}&model=Naive"), ("backtest", f"?run_id={'a'*64}&model=naive&split="),
    ("backtest", f"?run_id={'a'*64}&model=naive&%6dodel=ses"), ("backtest", f"?run_id={'a'*64}&model=naive&x="),
    ("backtest", f"?run_id={'a'*64}&model=naive&split=tail"),
])
def test_query_validation_before_io(monkeypatch, route, query):
    def no_io():
        pytest.fail("validated query reached I/O")

    monkeypatch.setattr(artifact, "read_current", no_io)
    monkeypatch.setattr(main, "snapshot", no_io)
    assert_response(client.get(f"{LAB}/{route}{query}"), 422)


@pytest.mark.parametrize("n,level,tail,bands,tail_coverage", [
    (50, 14, 14, 0, None), (110, 0, 0, 40, 1), (110, 100, 0, 40, 0),
])
def test_synthetic_protocol(n, level, tail, bands, tail_coverage):
    payload = artifact.validate(doc(n=n, level=level, tail=tail))
    comparison = payload["comparison"]
    assert comparison["identity"]["selected"] == "naive"
    assert len(comparison["weekly_actuals"]) == n
    assert comparison["validation"]["fold_count"] == (2 if n == 50 else 9)
    assert comparison["validation"]["models"][0]["pooled"]["interval_n"] == bands
    assert comparison["exploratory_tail"]["models"][0]["pooled"]["coverage"] == tail_coverage
    if n == 50:
        first_ses = next(row for row in payload["backtests"] if (row["model"], row["split"]) == ("ses", "validation"))
        assert first_ses["folds"][0]["inner_origins"] == [18]
    if tail == 0:
        pooled = comparison["exploratory_tail"]["models"][0]["pooled"]
        assert pooled["wape_pct"] is None
        assert pooled["skill"] == (0 if level else None)
        assert pooled["mae"] == level


@pytest.mark.parametrize("raw", [
    b"", b"{", b"\xff", b"\xef\xbb\xbf{}", b"{}{}",
    b'{"a":1,"a":2}', b'{"a":{"b":1,"b":2}}', b'{"a":"\\ud800"}',
    b'{"a":NaN}', b'{"a":Infinity}', b'{"a":1e999}',
    b'{"a":9007199254740992}', b"[" * 33 + b"0" + b"]" * 33, b" " * (artifact.MAX_BYTES + 1),
])
def test_malformed_files(served, raw):
    current, _ = served
    current.write_bytes(raw)
    assert_response(client.get(f"{LAB}/comparison"), 503)


@pytest.mark.parametrize("alter", [
    lambda d: d.update(schema_version=2),
    lambda d: d["payload"]["comparison"]["manifest"]["packages"].update(lightgbm="0.0.0"),
    lambda d: d["payload"]["comparison"]["manifest"]["packages"].update(sqlglot="28.10.1"),
    lambda d: d["payload"]["comparison"]["identity"].update(revision_sha256="b" * 64),
    lambda d: d["payload"]["comparison"]["identity"].update(run_id="b" * 64),
    lambda d: d["payload"]["comparison"]["identity"]["warnings"].reverse(),
    lambda d: d["payload"]["comparison"]["weekly_actuals"][0].update(orders_placed=0.0),
    lambda d: d["payload"]["comparison"]["weekly_actuals"][0].update(active_days=False),
    lambda d: d["payload"]["comparison"]["weekly_actuals"][0].update(week_start="2020-02-31"),
    lambda d: d["payload"]["comparison"]["weekly_actuals"][0].update(phase="validation"),
    lambda d: d["payload"]["comparison"]["validation"].update(fold_count=8),
    lambda d: d["payload"]["comparison"]["validation"]["models"].reverse(),
    lambda d: d["payload"]["comparison"]["sensitivity_only"][0].update(winner="ses"),
    lambda d: d["payload"]["comparison"]["diagnostics"]["blocks"][0].update(change_pct=0),
    lambda d: d["payload"]["backtests"].pop(),
    lambda d: d["payload"]["backtests"].__setitem__(1, d["payload"]["backtests"][0]),
    lambda d: d["payload"]["backtests"][0].update(unexpected=True),
    lambda d: d["payload"]["backtests"][0]["folds"][0].update(config={"window": 4}),
    lambda d: d["payload"]["backtests"][0]["folds"][0].update(calibration_n=1),
    lambda d: d["payload"]["backtests"][0]["folds"][0]["points"][0].update(actual=2),
    lambda d: d["payload"]["backtests"][0]["folds"][4]["points"][0]["interval"].update(upper=1),
    lambda d: d["payload"]["backtests"][0]["folds"][0]["metrics"].update(mae=1),
])
def test_semantically_corrupt_publications(served, alter):
    current, document = served
    alter(document)
    save(current, refresh(document))
    assert_response(client.get(f"{LAB}/comparison"), 503)


@pytest.mark.parametrize("change", [
    lambda packages: packages.update(sqlglot="28.10.1"),  # DP8-02: an API-only package inherited by the Lab image
    lambda packages: packages.pop("pip"),
])
def test_publisher_rejects_a_runtime_other_than_the_frozen_distributions(served, change):
    current, _ = served
    old_bytes = current.read_bytes()
    report = synthetic_report(110, 0, 0, "synthetic-lab-2")
    change(report["manifest"]["packages"])
    document = publisher.project(report)  # the real stdout projection, so run_id and digest stay self-consistent
    with pytest.raises(artifact.InvalidArtifact, match="incompatible evaluator manifest"):
        publisher.publish(document, current)
    assert current.read_bytes() == old_bytes


def test_wrong_digest(served):
    current, document = served
    document["payload_sha256"] = "0" * 64
    save(current, document)
    assert_response(client.get(f"{LAB}/comparison"), 503)


@pytest.mark.parametrize("key,value", [
    ("dataset_version", "old"), ("source", "olist"), ("coverage_end", date(2030, 1, 1)),
])
def test_stale_snapshot(served, monkeypatch, key, value):
    _, document = served

    @contextmanager
    def stale():
        yield None, {**meta(document), key: value}

    monkeypatch.setattr(main, "snapshot", stale)
    assert_response(client.get(f"{LAB}/comparison"), 503)


def test_missing_and_stale_run(served):
    current, _ = served
    assert_response(client.get(f"{LAB}/backtest", params={"run_id": "a" * 64, "model": "naive"}), 503)
    current.unlink()
    assert_response(client.get(f"{LAB}/comparison"), 503)


def test_symlink_and_fifo(served, monkeypatch):
    current, _ = served
    target = current.with_name("target.json")
    current.rename(target)
    current.symlink_to(target)
    assert_response(client.get(f"{LAB}/comparison"), 503)
    current.unlink()
    os.mkfifo(current)
    with pytest.raises(artifact.InvalidArtifact):
        artifact.read_regular(current)
    nested = current.parent / "real" / "nested"
    nested.mkdir(parents=True)
    target.rename(nested / current.name)
    alias = current.parent / "alias"
    alias.symlink_to(nested.parent, target_is_directory=True)
    monkeypatch.setattr(artifact, "CURRENT", alias / nested.name / current.name)
    assert_response(client.get(f"{LAB}/comparison"), 503)


@pytest.mark.parametrize("error,status", [(psycopg.OperationalError, 503), (RuntimeError, 500)])
def test_db_and_unexpected_failures(served, monkeypatch, error, status):
    def unavailable():
        raise error("not for clients")

    monkeypatch.setattr(main, "snapshot", unavailable)
    response = client.get(f"{LAB}/comparison")
    assert_response(response, status)
    assert "not for clients" not in response.text


def test_timing_idempotence_and_changed_evidence(served):
    current, original = served
    old_bytes = current.read_bytes()
    changed = copy.deepcopy(original)
    changed["payload"]["backtests"][0]["folds"][0]["timing"]["fit_ms"] = 1
    changed["payload"]["comparison"]["validation"]["models"][0]["timing_totals_ms"]["fit_ms"] = 1
    comparison = changed["payload"]["comparison"]
    assert artifact.run_id(comparison) == comparison["identity"]["run_id"]
    assert refresh(changed)["payload_sha256"] != original["payload_sha256"]
    assert publisher.publish(changed, current) == len(old_bytes)
    assert current.read_bytes() == old_bytes
    altered_report = synthetic_report(110, 1, 1)
    with pytest.raises(artifact.InvalidArtifact, match="changed evidence"):
        publisher.publish(publisher.project(altered_report), current)
    assert current.read_bytes() == old_bytes


def test_precommit_and_directory_fsync_fail_closed(served, monkeypatch):
    current, original = served
    old_bytes = current.read_bytes()
    new = doc(version="synthetic-lab-2")

    @contextmanager
    def snapshot():
        yield None, meta(new)

    monkeypatch.setattr(main, "snapshot", snapshot)
    real_replace = os.replace

    def denied(*args, **kwargs):
        raise OSError("replacement unsupported")

    monkeypatch.setattr(os, "replace", denied)
    with pytest.raises(OSError):
        publisher.publish(new, current)
    assert current.read_bytes() == old_bytes
    assert not list(current.parent.glob(".publish-*"))
    monkeypatch.setattr(os, "replace", real_replace)
    monkeypatch.setattr(os, "fsync", denied)
    with pytest.raises(OSError):
        publisher.publish(new, current)
    assert current.read_bytes() == old_bytes
    assert artifact.validate(original)


def test_reader_descriptor_and_writer_serialization(served, monkeypatch):
    current, original = served
    first, second = doc("synthetic-lab-2"), doc("synthetic-lab-3")
    committed = iter((first, second))
    first_ready, second_attempted, second_entered, release = Event(), Event(), Event(), Event()
    real_replace, real_flock = os.replace, publisher.fcntl.flock

    def flock(fd, operation):
        if first_ready.is_set():
            second_attempted.set()
        real_flock(fd, operation)

    @contextmanager
    def snapshot():
        change = next(committed)
        if change is second:
            second_entered.set()
        yield None, meta(change)

    def replace(src, dest, **kwargs):
        if not first_ready.is_set():
            first_ready.set()
            assert release.wait(5)
        real_replace(src, dest, **kwargs)

    monkeypatch.setattr(main, "snapshot", snapshot)
    monkeypatch.setattr(os, "replace", replace)
    monkeypatch.setattr(publisher.fcntl, "flock", flock)
    with current.open("rb") as reader, ThreadPoolExecutor(max_workers=2) as pool:
        a = pool.submit(publisher.publish, first, current)
        try:
            assert first_ready.wait(5)
            b = pool.submit(publisher.publish, second, current)
            assert second_attempted.wait(5)
            assert not second_entered.wait(0.1)
            assert artifact.read_regular(current) == original
        finally:
            release.set()
        assert a.result(timeout=5) and b.result(timeout=5)
        assert artifact.decode(reader.read()) == original
    assert artifact.read_regular(current) == second


def test_gold_snapshot_replacement(served, published, monkeypatch):
    current, first = served
    second = doc("synthetic-lab-2")
    old_meta, new_meta = meta(first), meta(second)
    # This database is the synthetic checks service. Save its metadata and restore it even on failure.
    with psycopg.connect(user="datapilot_dbt", password=os.environ["DBT_PASSWORD"], autocommit=True) as db:
        original = db.execute("""
            SELECT batch_id, source, published_at, dataset_version, coverage_start, coverage_end FROM published.dataset
        """).fetchone()

        def set_meta(values):
            with db.transaction():
                db.execute("DELETE FROM published.dataset")
                db.execute("""
                    INSERT INTO published.dataset
                        (batch_id, source, published_at, dataset_version, coverage_start, coverage_end)
                    VALUES (%s, %s, %s, %s, %s, %s)
                """, (*original[:3], *values))

        def tuple_meta(value):
            return tuple(value[key] for key in ("dataset_version", "coverage_start", "coverage_end"))

        set_meta(tuple_meta(old_meta))
        try:
            @contextmanager
            def race():
                with REAL_SNAPSHOT() as (transaction, metadata):
                    assert metadata["dataset_version"] == old_meta["dataset_version"]
                    set_meta(tuple_meta(new_meta))
                    assert transaction.execute("SELECT dataset_version FROM gold.v_dataset").fetchone()[
                        "dataset_version"] == old_meta["dataset_version"]
                    yield transaction, metadata

            monkeypatch.setattr(main, "snapshot", race)
            assert_response(client.get(f"{LAB}/comparison"), 200)
            monkeypatch.setattr(main, "snapshot", REAL_SNAPSHOT)
            assert_response(client.get(f"{LAB}/comparison"), 503)
            publisher.publish(second, current)
            new = assert_response(client.get(f"{LAB}/comparison"), 200)
            assert new["identity"]["dataset_version"] == new_meta["dataset_version"]
            assert_response(client.get(f"{LAB}/backtest", params={"run_id": first["payload"]["comparison"][
                "identity"]["run_id"], "model": "naive"}), 503)
        finally:
            set_meta(original[3:])
