"""Synthetic publications used to generate and verify the DP-06B contract examples. Everything here is SYNTHETIC:
dbt artifacts come from tests/dbt_fixture.py, never from a real Olist execution."""
from datetime import date, datetime, timezone

from backend import catalog as domain
from backend import catalog_build, quality as q, quality_collect as c, quality_http
from tests import dbt_fixture as fx

REVISION = "b" * 64
VERSION = f"synthetic-{'a' * 64}-{REVISION}"
OLIST = ("olist-967e41e04fc306fe604e2a693f488995a8b41e5047418f8a5c8e4abd6deca784-"
         "0def5d726df3ab982150d44b4d47fe7ff36a4bfdbee6a567e57cec29c8b2384a")
IDENT = c.Identity(dataset_version=VERSION, batch_id=1, invocation_id=fx.INVOCATION, definitions_revision=REVISION)
INV = c.build_inventory(fx.MANIFEST)


def catalog():
    return catalog_build.build_catalog(strict=True)


def prepared(run=None, manifest=None, identity=IDENT, gates=None, rows=None):
    return c.prepare(run if run is not None else fx.run_results(), manifest if manifest is not None else fx.manifest_bytes(),
                     identity, fx.gates() if gates is None else gates, fx.reconciliation_input() if rows is None else rows, INV)


def observation(cat, version=VERSION, columns=None):
    views = {i: tuple(x.name for x in domain.get_object(cat, i).columns) for i in domain.OBSERVABLE}
    views.update(columns or {})
    return domain.Observation(dataset_version=version, source=version.split("-")[0], published_at=datetime(2020, 1, 10, tzinfo=timezone.utc),
                              coverage_start=date(2020, 1, 1), coverage_end=date(2020, 1, 10), view_columns=views)


def snap(cat, version=VERSION, record=None, installed=True, row="auto", read_failed=False, columns=None):
    if row == "auto":
        row = fx.snapshot_row(record) if record is not None else None
    return quality_http.Snapshot(observation(cat, version, columns), installed, row, read_failed)


def fragment():
    cat = catalog()
    _, _, record = prepared()
    boom = _raise
    scenarios = {
        "retained_synthetic": ("SYNTHETIC publication with retained, eligible evidence", lambda: snap(cat, record=record)),
        "historical_olist": ("Historical Olist publication: dataset identified, no retained evidence", lambda: snap(cat, OLIST)),
        "not_installed": ("Retention migration not applied", lambda: snap(cat, installed=False)),
        "invalid_evidence": ("SYNTHETIC stored evidence that belongs to another publication",
                             lambda: snap(cat, f"synthetic-{'9' * 64}-{REVISION}", record=record)),
        "observation_unavailable": ("Runtime observation unavailable", boom)}
    return quality_http.contract_fragment(INV, cat, scenarios)


def _raise():
    raise RuntimeError("warehouse unreachable")
