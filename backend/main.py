"""Loopback analytics over the approved Gold views."""

import logging
import os
import re
from contextlib import contextmanager
from datetime import UTC, date
from pathlib import Path
from typing import Annotated, Literal
from uuid import uuid4

import psycopg
import yaml
from fastapi import FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from psycopg.rows import dict_row
from pydantic import BaseModel, ConfigDict, Field, field_validator

from backend import queries

contract = yaml.safe_load((Path(__file__).parents[1] / "contracts/openapi.yaml").read_text(encoding="utf-8"))
app = FastAPI(docs_url=None, redoc_url=None, redirect_slashes=False)
app.openapi = lambda: contract
logger = logging.getLogger(__name__)


class Dates(BaseModel):
    model_config = ConfigDict(extra="forbid")
    start_date: date
    end_date: date

    @field_validator("start_date", "end_date", mode="before")
    @classmethod
    def calendar_date(cls, value):
        if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
            raise ValueError("Expected YYYY-MM-DD")
        return date.fromisoformat(value)


class Series(Dates):
    grain: Literal["day", "week", "month"] = "day"


class Ranking(Dates):
    page: int = Field(default=1, ge=1, le=10000)
    page_size: int = Field(default=20, ge=1, le=100)

    @field_validator("page", "page_size", mode="before")
    @classmethod
    def positive_integer(cls, value):
        if not re.fullmatch(r"[1-9][0-9]{0,4}", str(value)):
            raise ValueError("Expected positive integer")
        return value


class InvalidQuery(Exception):
    pass


def error(request, status, code, message):
    return JSONResponse({"error": {"code": code, "message": message,
                                   "request_id": request.state.request_id}}, status_code=status)


@app.exception_handler(RequestValidationError)
@app.exception_handler(InvalidQuery)
async def invalid(request, exc):
    return error(request, 422, "VALIDATION_ERROR", "Check query parameters and dataset coverage.")


@app.middleware("http")
async def request_context(request: Request, call_next):
    request.state.request_id = uuid4().hex
    try:
        if len(request.query_params.multi_items()) != len(request.query_params):
            response = await invalid(request, None)
        else:
            response = await call_next(request)
    except Exception as exc:
        logger.error("request_id=%s failure=%s", request.state.request_id, type(exc).__name__)
        if isinstance(exc, (psycopg.Error, queries.IncompleteSnapshot)):
            response = error(request, 503, "DATA_UNAVAILABLE", "Analytics are temporarily unavailable.")
        else:
            response = error(request, 500, "INTERNAL_ERROR", "An unexpected error occurred.")
    response.headers["X-Request-ID"] = request.state.request_id
    response.headers["Cache-Control"] = "no-store"
    return response


app.add_middleware(
    CORSMiddleware, allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_methods=["GET"], allow_credentials=False, expose_headers=["X-Request-ID"],
)


@contextmanager
def snapshot(params=None):
    if params and not 1 <= (params.end_date - params.start_date).days <= 366:
        raise InvalidQuery
    with psycopg.connect(user="datapilot_api", password=os.environ["API_PASSWORD"],
                         connect_timeout=2, row_factory=dict_row) as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        db.execute("SET LOCAL statement_timeout = '2s'")
        meta = db.execute("""
            SELECT dataset_version, source, published_at, currency, coverage_start, coverage_end,
                   default_start, default_end FROM gold.v_dataset
        """).fetchone()
        if not meta:
            raise queries.IncompleteSnapshot
        if params:
            if params.start_date < meta["coverage_start"] or params.end_date > meta["coverage_end"]:
                raise InvalidQuery
            yield db, {"dataset_version": meta["dataset_version"], **params.model_dump()}
        else:
            yield db, meta


@app.get("/api/v1/dataset", operation_id="getDataset")
def dataset(request: Request):
    if request.query_params:
        raise InvalidQuery
    with snapshot() as (_, meta):
        return {
            "dataset_version": meta["dataset_version"], "source": meta["source"],
            "published_at": meta["published_at"].astimezone(UTC), "currency": meta["currency"],
            "coverage": {"start_date": meta["coverage_start"], "end_date": meta["coverage_end"]},
            "default_range": {"start_date": meta["default_start"], "end_date": meta["default_end"]},
        }


@app.get("/api/v1/summary", operation_id="getSummary")
def summary(params: Annotated[Dates, Query()]):
    with snapshot(params) as (db, result):
        return {**result, "metrics": queries.buckets(db, params.start_date, params.end_date)[0]["metrics"]}


@app.get("/api/v1/timeseries", operation_id="getTimeseries")
def timeseries(params: Annotated[Series, Query()]):
    with snapshot(params) as (db, result):
        return {**result, "buckets": queries.buckets(db, params.start_date, params.end_date, params.grain)}


@app.get("/api/v1/categories", operation_id="getCategories")
def categories(params: Annotated[Ranking, Query()]):
    with snapshot(params) as (db, result):
        return {**result, **queries.categories(db, params.start_date, params.end_date, params.page, params.page_size)}
