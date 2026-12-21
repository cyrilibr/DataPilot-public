"""Deterministic browser endpoint with its own transport and admission policy."""

import asyncio
import json
import re
import time
import unicodedata
from collections import deque
from datetime import date
from threading import Event, Lock
from uuid import uuid4

from fastapi import Request
from jsonschema import Draft202012Validator, FormatChecker
from starlette.requests import ClientDisconnect
from starlette.responses import Response

from backend import copilot_results as results
from backend.copilot_catalog import METRICS, VERSION
from backend.copilot_executor import Busy, Executor
from backend.copilot_guard import POLICY
from backend.copilot_planner import GRAMMAR, Clarification, Rejection, Scope, interpret
from backend.copilot_readiness import Unavailable
from backend.copilot_sql import REGISTRY, compile_plan
from backend.copilot_telemetry import logger, phase

PATH = "/api/v1/copilot/turns"
HOSTS = {"localhost:8000", "127.0.0.1:8000"}
ORIGINS = {"http://localhost:5173", "http://127.0.0.1:5173"}
ALLOWED_HEADERS = {"content-type", "x-datapilot-copilot"}
MODE = {"mode": "deterministic", "grammar_revision": GRAMMAR, "status": "not_applicable"}
TURN_SECONDS = 20
BODY_LIMIT = 8192
RESPONSE_LIMIT = 65536
ERRORS = {
    "ORIGIN_DENIED": (403, "The browser request was denied."),
    "DATASET_CHANGED": (409, "Reload dataset metadata and submit again."),
    "REQUEST_LIMIT": (413, "The request exceeds the body limit."),
    "UNSUPPORTED_MEDIA": (415, "Send uncompressed UTF-8 application/json."),
    "VALIDATION_ERROR": (422, "Check the question, dates and dataset version."),
    "BUSY": (429, "Copilot is busy. Try again later."),
    "INTERNAL_ERROR": (500, "Copilot could not complete the request."),
    "DATA_UNAVAILABLE": (503, "Copilot data is temporarily unavailable."),
    "RESULT_LIMIT": (503, "The result exceeds the response limit."),
    "TURN_TIMEOUT": (504, "The Copilot turn timed out."),
}
CLARIFY = {
    "METRIC": "Choose one supported metric.",
    "DATES": "Use the same dates as the selected range.",
    "GRAIN": "Choose day, week or month.",
    "TOP_N": "Choose a ranking size from 1 to 100.",
    "TOO_MANY_BUCKETS": "Use a shorter range or a wider grain.",
    "INTENT_UNCERTAIN": "Restate the question with an explicit metric.",
}


class Failure(Exception):
    pass


class Admission:
    def __init__(self):
        self.lock = Lock()
        self.starts = deque()
        self.active = 0

    def enter(self):
        with self.lock:
            now = time.monotonic()
            while self.starts and self.starts[0] <= now - 60:
                self.starts.popleft()
            if self.active >= 2 or len(self.starts) >= 10:
                raise Busy()
            self.starts.append(now)
            self.active += 1

    def leave(self):
        with self.lock:
            self.active -= 1


def _unique(items):
    result = dict(items)
    if len(result) != len(items):
        raise ValueError()
    return result


def _nonfinite(_):
    raise ValueError()


def _has_controls(text):
    return any(unicodedata.category(char) in ("Cc", "Cf", "Cs") for char in text)


async def _decode(request, validator, rid):
    body = bytearray()
    with phase("body", rid):
        async for chunk in request.stream():
            if len(chunk) > BODY_LIMIT - len(body):
                raise Failure("REQUEST_LIMIT")
            body.extend(chunk)
    with phase("validation", rid):
        return _validate(body, validator)


def _validate(body, validator):
    try:
        data = json.loads(body.decode("utf-8"), object_pairs_hook=_unique, parse_constant=_nonfinite)
        # Valid requests have only two object levels. Reject deeper input before schema traversal.
        stack = [(data, 1)]
        while stack:
            value, depth = stack.pop()
            if depth > 4:
                raise ValueError()
            if isinstance(value, dict):
                if any(_has_controls(key) for key in value):
                    raise ValueError()
                stack.extend((v, depth + 1) for v in value.values())
            elif isinstance(value, list):
                stack.extend((v, depth + 1) for v in value)
            elif isinstance(value, str) and _has_controls(value):
                raise ValueError()
        if not validator.is_valid(data):
            raise ValueError()
        dates = data["range"]
        return data["question"], Scope(date.fromisoformat(dates["start_date"]),
                                       date.fromisoformat(dates["end_date"]), data["expected_dataset_version"])
    except (ValueError, RecursionError):
        raise Failure("VALIDATION_ERROR") from None


async def _disconnect(request):
    while (await request.receive())["type"] != "http.disconnect":
        pass


async def _execute(executor, plan, request, deadline, lease, rid):
    cancel = Event()
    watcher = asyncio.create_task(_disconnect(request))
    worker = asyncio.create_task(asyncio.to_thread(executor.execute, plan, cancel=cancel, deadline=deadline,
                                                   lease=lease, rid=rid))
    try:
        done, _ = await asyncio.wait((worker, watcher), timeout=max(0, deadline - time.monotonic()),
                                     return_when=asyncio.FIRST_COMPLETED)
        if watcher in done:
            raise ClientDisconnect()
        if worker not in done or time.monotonic() >= deadline:
            raise Failure("TURN_TIMEOUT")
        return worker.result()
    finally:
        cancel.set()
        watcher.cancel()
        await asyncio.gather(watcher, return_exceptions=True)
        if not worker.done():
            # The executor retains its own permit until cleanup is confirmed.
            worker.add_done_callback(_consume_worker)
        else:
            _consume_worker(worker)


def _consume_worker(task):
    if not task.cancelled():
        task.exception()


def _answer(plan, summary):
    reads = compile_plan(plan)
    template = reads[-1].template
    statement = REGISTRY[template]
    spec = METRICS[plan.metric]
    shape = "rank" if plan.n else plan.kind
    rows = [list(row) for row in summary["rows"]]
    if (summary["metric"] != plan.metric or summary["template"] != template
            or summary["dataset"]["dataset_version"] != plan.scope.version or summary["returned_rows"] != len(rows)):
        raise Unavailable()
    dates = [plan.scope.start.isoformat(), plan.scope.end.isoformat()]
    columns = [("category_code", "text"), ("category_label", "text")] if plan.n else [
        ("start_date", "date"), ("end_date", "date")]
    value_type = "nullable_decimal" if spec.denominator else ("integer" if spec.unit in ("orders", "items") else "decimal")
    columns.append(("value", value_type))
    metric = {"metric": plan.metric, "unit": spec.unit}
    if spec.denominator:
        metric.update(numerator=spec.numerator, denominator=spec.denominator)
        columns.extend([("numerator", "exact_decimal"), ("eligible_orders", "integer")])
    result = {
        "shape": shape, "returned_rows": len(rows), "truncated": summary["truncated"],
        "table": {"measure": metric, "columns": [{"name": n, "type": t} for n, t in columns], "rows": rows},
        "evidence": {"catalog": VERSION, "policy": POLICY, "template": template, "view": statement.view,
                     "checks": [read.template for read in reads[:-1]], "sql": statement.sql.decode(),
                     "bindings": dates + ([plan.n] if plan.n else [])},
        "visualization": {"kind": "card", "value": "value"},
    }
    if shape == "series":
        result["visualization"] = ({"kind": "line", "x": "start_date", "y": "value"}
                                   if any(row[2] is not None for row in rows) else {"kind": "none"})
    if shape == "rank":
        available = summary["available_rows"]
        if len(rows) != min(plan.n, available) or summary["truncated"] != (available > plan.n):
            raise Unavailable()
        result["available_rows"] = available
        result["visualization"] = ({"kind": "bar", "x": "category_code", "y": "value"}
                                   if rows else {"kind": "none"})
    return {
        "status": "answered", "dataset": summary["dataset"], "range": dict(zip(("start_date", "end_date"), dates)),
        "answer": _narrative(spec, shape, rows), "citation": {"row": 0, "column": "value"} if rows else None,
        "warning": "HISTORICAL_INCOMPLETE_FOLLOW_UP", "result": result,
    }


def _narrative(spec, shape, rows):
    if not rows:
        return f"{spec.definition} No categories qualified in the selected range."
    first = rows[0]
    value = first[2]
    context = {"total": "Selected range", "series": f"First bucket [{first[0]}, {first[1]})",
               "rank": "First returned category"}[shape]
    units = {"percent": "%", "BRL": " BRL", "score": " out of 5"}.get(spec.unit, f" {spec.unit}")
    claim = "unavailable with zero eligible orders" if value is None else f"{value}{units}"
    if value is not None and spec.denominator:
        claim += f" across {first[4]} eligible orders"
    return f"{spec.definition} {context} — {claim}."


class PendingSuccess(Response):
    """Keep both registrations through ASGI response start, even if send raises."""

    def __init__(self, body, headers, executor, lease, deadline, admission, failure, supervise):
        super().__init__(body, 200, headers, "application/json")
        self.executor, self.lease, self.deadline = executor, lease, deadline
        self.admission, self.failure = admission, failure
        self.supervise = supervise

    async def __call__(self, scope, receive, send):
        error = None
        try:
            event = {"type": "http.response.start", "status": 200, "headers": self.raw_headers}
            try:
                if self.supervise is not None:
                    async with asyncio.timeout(max(0, self.deadline - time.monotonic())):
                        await self.supervise()
                pending = self.executor.handoff(self.lease, self.deadline, send, event)
            except Unavailable:
                error = self.failure("DATA_UNAVAILABLE")
            except TimeoutError:
                try:
                    self.executor.check_ready(self.lease)
                except Unavailable:
                    error = self.failure("DATA_UNAVAILABLE")
                else:
                    error = self.failure("TURN_TIMEOUT")
            else:
                if pending is None:
                    error = self.failure("TURN_TIMEOUT")
                else:
                    await pending
        finally:
            self.executor.end_turn()
            self.admission.leave()
        if error is not None:
            self.status_code, self.raw_headers, self.body = error.status_code, error.raw_headers, error.body
            await super().__call__(scope, receive, send)
        else:
            await send({"type": "http.response.body", "body": self.body})


class CopilotDispatch:
    """Only this route bypasses the existing GET-only CORS and request context."""

    def __init__(self, app, endpoint):
        self.app, self.endpoint = app, endpoint

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope["path"] == PATH and scope["method"] in ("POST", "OPTIONS"):
            start = time.monotonic_ns()
            reply = await self.endpoint(Request(scope, receive))
            elapsed = (time.monotonic_ns() - start) // 1_000_000
            method = scope["method"]
            outcome = "aborted"
            try:
                await reply(scope, receive, send)
                outcome = "disconnected" if method == "POST" and reply.status_code == 204 else "response"
            except (ClientDisconnect, OSError):
                outcome = "disconnected"
                raise
            finally:
                logger.info("request=%s method=%s outcome=%s status=%d application_ms=%d turn_budget_ms=%d bytes=%d",
                            reply.headers["X-Request-ID"], method, outcome, reply.status_code, elapsed,
                            TURN_SECONDS * 1000 if method == "POST" else 0, len(reply.body))
        else:
            await self.app(scope, receive, send)


def attach(app, contract):
    app.state.copilot_admission = Admission()
    responses = contract["paths"][PATH]["post"]["responses"]

    def schema(spec):
        return Draft202012Validator({**spec, "components": contract["components"]}, format_checker=FormatChecker())

    request_schema = schema({"$ref": "#/components/schemas/CopilotTurn"})
    response_schemas = {int(k): schema(v["content"]["application/json"]["schema"]) for k, v in responses.items()}

    @app.options(PATH, include_in_schema=False)
    @app.post(PATH, operation_id="createCopilotTurn")
    async def turn(request: Request):
        admission = app.state.copilot_admission
        start = time.monotonic()
        deadline = start + TURN_SECONDS
        rid = uuid4().hex
        headers = {"X-Request-ID": rid, "Cache-Control": "no-store", "Vary": "Origin"}
        mode = None
        admitted = False
        lease = None
        supervise = request.scope.get("datapilot_supervise")
        has_query = bool(request.scope["query_string"])
        # Keep rejected query text out of downstream server access logs.
        request.scope["query_string"] = b""

        def single(name):
            values = request.headers.getlist(name)
            return values[0] if len(values) == 1 else None

        def response(status, data):
            with phase("serialization", rid):
                body = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
                if len(body) > RESPONSE_LIMIT:
                    raise results.ResultLimit()
                if not response_schemas[status].is_valid(json.loads(body)):
                    raise Failure("INTERNAL_ERROR")
                if status == 200:
                    return PendingSuccess(body, headers, executor, lease, deadline, admission, failure, supervise)
                return Response(body, status, headers, "application/json")

        def failure(code):
            status, message = ERRORS[code]
            logger.info("request=%s error=%s", rid, code)
            return response(status, {"error": {"code": code, "message": message, "request_id": rid}, "provider": mode})

        try:
            origin = single("origin")
            if single("host") not in HOSTS or origin not in ORIGINS:
                raise Failure("ORIGIN_DENIED")
            if request.method == "OPTIONS":
                requested = single("access-control-request-headers")
                fields = [x.strip().lower() for x in requested.split(",")] if requested else []
                if (has_query or single("access-control-request-method") != "POST" or len(fields) != 2
                        or set(fields) != ALLOWED_HEADERS or request.headers.getlist("access-control-request-private-network")):
                    raise Failure("ORIGIN_DENIED")
                if supervise is not None:
                    try:
                        await supervise()
                    except Unavailable:
                        raise Failure("ORIGIN_DENIED") from None
                headers.update({"Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "POST",
                                "Access-Control-Allow-Headers": "Content-Type, X-DataPilot-Copilot",
                                "Vary": "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"})
                return Response(status_code=204, headers=headers)
            if single("x-datapilot-copilot") != "1":
                raise Failure("ORIGIN_DENIED")
            headers.update({"Access-Control-Allow-Origin": origin, "Access-Control-Expose-Headers": "X-Request-ID"})
            admission.enter()
            admitted = True
            content_type = single("content-type")
            encodings = request.headers.getlist("content-encoding")
            if (not content_type or not re.fullmatch(r'application/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?',
                                                     content_type, re.IGNORECASE)
                    or encodings not in ([], ["identity"])):
                raise Failure("UNSUPPORTED_MEDIA")
            lengths = request.headers.getlist("content-length")
            if has_query or (lengths and (len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,20}", lengths[0]))):
                raise Failure("VALIDATION_ERROR")
            if lengths and int(lengths[0]) > BODY_LIMIT:
                raise Failure("REQUEST_LIMIT")
            executor = getattr(app.state, "copilot_executor", None)
            if type(executor) is Executor:
                try:
                    # Pin eligibility before awaiting the host or consuming the body.
                    lease = executor.begin_turn()
                except Unavailable:
                    pass  # Validate the bounded body first, without admitting this request later.
            eligible = lease is not None
            async with asyncio.timeout(max(0, deadline - time.monotonic())):
                if eligible and supervise is not None:
                    try:
                        await supervise()
                    except Unavailable:
                        eligible = False
                question, scope = await _decode(request, request_schema, rid)
            mode = MODE
            if not eligible:
                raise Unavailable()
            executor.check_ready(lease)
            with phase("interpret", rid):
                outcome = interpret(question, scope)
            database_start = time.monotonic()
            database_ms = 0
            if isinstance(outcome, Clarification):
                payload = dict(status="clarification_required", reason=outcome.reason, message=CLARIFY[outcome.reason],
                               suggestions=["Show GMV", "Show orders placed by week", "Top 5 categories by GMV"])
            elif isinstance(outcome, Rejection):
                payload = dict(status="rejected", reason=outcome.reason, message="This question cannot be answered safely.")
            else:
                summary = await _execute(executor, outcome, request, deadline, lease, rid)
                database_ms = min(5000, int((time.monotonic() - database_start) * 1000))
                payload = _answer(outcome, summary)
            total = int((time.monotonic() - start) * 1000)
            if time.monotonic() >= deadline:
                raise Failure("TURN_TIMEOUT")
            payload.update(request_id=rid, provider=mode, timings_ms={
                "total": total, "inference": 0, "database": database_ms, "validation": max(0, total - database_ms)})
            reply = response(200, payload)
            admitted = False  # PendingSuccess owns both registrations through response start.
            return reply
        except ClientDisconnect:
            return Response(status_code=204, headers=headers)
        except (TimeoutError, Failure, Unavailable) as exc:
            code = next((name for kind, name in (
                (TimeoutError, "TURN_TIMEOUT"), (Busy, "BUSY"), (results.Changed, "DATASET_CHANGED"),
                (results.OutsideCoverage, "VALIDATION_ERROR"), (results.ResultLimit, "RESULT_LIMIT"),
                (Unavailable, "DATA_UNAVAILABLE")) if isinstance(exc, kind)), None)
            code = code or exc.args[0]
        except Exception:
            code = "INTERNAL_ERROR"
        finally:
            if admitted:
                if lease is not None:
                    executor.end_turn()
                admission.leave()
        return failure(code)

    app.add_middleware(CopilotDispatch, endpoint=turn)
