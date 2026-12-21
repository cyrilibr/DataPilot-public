
"""Analytics and historical Forecasting Lab API entry point."""

import os
import re
from pathlib import Path
from typing import Annotated, Literal

from fastapi import Query, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

from backend import catalog_http, lab_artifact, main, observability, operations_http, quality_http
from backend.copilot_http import PATH as COPILOT_PATH, attach as attach_copilot

observability.configure_logging()  # first, so startup failures below are structured too
app = main.app
attach_copilot(app, main.contract)
# Build-time catalog artifact. A missing or invalid file leaves the four catalog routes answering 503 and does
# not affect any other route (see docs/DP06A_INTEGRATION.md).
catalog_http.attach(app, os.environ.get("CATALOG_SNAPSHOT") or Path(__file__).parents[1] / "catalog.snapshot.json")
# Build-time quality inventory plus one-snapshot retained evidence (docs/DP06B_INTEGRATION.md). A missing or invalid
# inventory answers 503 on the four quality routes only.
quality_http.attach(app, quality_http.inventory_path())
# DP-06E: read-only browser Operations API, disabled by default unless OPERATIONS_API=enabled at startup.
# Attached before observability.attach so Observe stays outermost; reads app.state.ops per request only.
operations_http.attach(app)
# DP-06C: structured logs, request metrics and guarded operational routes. Attached last so the observer is the
# outermost layer and also sees the Copilot route (docs/DP06C.md).
observability.instrument(main)
observability.attach(app, known=(COPILOT_PATH,))


class BacktestQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    run_id: str = Field(min_length=64, max_length=64, pattern=r"^[0-9a-f]{64}$")
    model: Literal["naive", "mean4", "ses", "holt", "arima", "xgboost", "lightgbm"]
    split: Literal["validation", "exploratory_tail"] = "validation"

    @field_validator("run_id")
    @classmethod
    def full_digest(cls, value):
        if not re.fullmatch(r"[0-9a-f]{64}", value):
            raise ValueError("Expected lowercase SHA-256 digest")
        return value


@app.get("/api/v1/forecasting-lab/comparison", operation_id="getForecastingLabComparison")
def comparison(request: Request):
    if request.query_params:
        raise main.InvalidQuery
    payload = lab_artifact.read_current()
    with main.snapshot() as (_, meta):
        lab_artifact.require_snapshot(payload["comparison"], meta)
        return payload["comparison"]


@app.get("/api/v1/forecasting-lab/backtest", operation_id="getForecastingLabBacktest")
def backtest(params: Annotated[BacktestQuery, Query()]):
    payload = lab_artifact.read_current()
    with main.snapshot() as (_, meta):
        comparison = payload["comparison"]
        lab_artifact.require_snapshot(comparison, meta)
        lab_artifact.require(params.run_id == comparison["identity"]["run_id"], "run is no longer current")
        return next(path for path in payload["backtests"]
                    if path["model"] == params.model and path["split"] == params.split)
