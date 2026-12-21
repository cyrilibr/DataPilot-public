"""en-1 recognizes complete questions only. Unmatched text has no execution path."""

import re
from dataclasses import dataclass
from datetime import date, timedelta
from types import MappingProxyType
from typing import Literal

from backend.copilot_catalog import METRICS

GRAMMAR = "en-1"
GRAINS = ("day", "week", "month")
_ALIASES = MappingProxyType({alias: key for key, spec in METRICS.items() for alias in (key, *spec.aliases)})
_INTERVAL = re.compile(r"(.+) \[([0-9]{4}-[0-9]{2}-[0-9]{2}), ?([0-9]{4}-[0-9]{2}-[0-9]{2})\)")


@dataclass(frozen=True, slots=True)
class Scope:
    start: date
    end: date
    version: str

    def __post_init__(self):
        if (type(self.start) is not date or type(self.end) is not date
                or not 1 <= (self.end - self.start).days <= 366
                or type(self.version) is not str or not re.fullmatch(r"[a-zA-Z0-9._-]{1,256}", self.version)):
            raise ValueError("Invalid snapshot request")

    def check_snapshot(self, version: str, first: date, end: date):
        if (type(version) is not str or version != self.version or type(first) is not date
                or type(end) is not date or not first <= self.start < self.end <= end):
            raise ValueError("Snapshot mismatch")


def buckets(scope: Scope, grain: str) -> tuple[tuple[date, date], ...]:
    """Clipped source-calendar ranges, including empty days."""
    if grain not in GRAINS:
        raise ValueError("Invalid grain")
    edges = [scope.start]
    for offset in range(1, (scope.end - scope.start).days):
        day = scope.start + timedelta(days=offset)
        if grain == "day" or (grain == "week" and day.weekday() == 0) or (grain == "month" and day.day == 1):
            edges.append(day)
    return tuple(zip(edges, [*edges[1:], scope.end], strict=True))


@dataclass(frozen=True, slots=True)
class Plan:
    scope: Scope
    kind: Literal["total", "series", "categories"]
    metric: str
    grain: Literal["day", "week", "month"] | None = None
    n: int | None = None

    def __post_init__(self):
        if (type(self.scope) is not Scope or type(self.metric) is not str or self.metric not in METRICS
                or type(self.kind) is not str or self.kind not in METRICS[self.metric].shapes):
            raise ValueError("Invalid metric or shape")
        if self.kind == "series":
            if type(self.grain) is not str or len(buckets(self.scope, self.grain)) > 100:
                raise ValueError("Invalid series")
        elif self.grain is not None:
            raise ValueError("Unexpected grain")
        if self.kind == "categories":
            if type(self.n) is not int or not 1 <= self.n <= 100:
                raise ValueError("Invalid ranking")
        elif self.n is not None:
            raise ValueError("Unexpected rank")


@dataclass(frozen=True, slots=True)
class Clarification:
    reason: Literal["METRIC", "DATES", "GRAIN", "TOP_N", "TOO_MANY_BUCKETS", "INTENT_UNCERTAIN"]


@dataclass(frozen=True, slots=True)
class Rejection:
    reason: Literal["UNSUPPORTED", "UNSAFE"]


def interpret(question: str, scope: Scope) -> Plan | Clarification | Rejection:
    if type(scope) is not Scope or type(question) is not str or not 1 <= len(question) <= 512:
        raise ValueError("Invalid question or scope")
    if not question.isascii() or not question.isprintable():
        return Rejection("UNSAFE")
    text = " ".join(question.lower().split()).removesuffix("?").rstrip()
    # Classification only. Authorization comes exclusively from full grammar matches.
    if re.search(r";|--|/\*|\b(select|insert|delete|update|drop|ignore|secrets?|passwords?|instructions?)\b", text):
        return Rejection("UNSAFE")
    if match := _INTERVAL.fullmatch(text):
        text, start, end = match.groups()
        if (start, end) != (scope.start.isoformat(), scope.end.isoformat()):
            return Clarification("DATES")
    text = re.sub(r"^(?:show|what was|how many) ", "", text, count=1)
    if text in ("sales", "best", "best categories", "delivery rate"):
        return Clarification("METRIC")
    if text == "same as last time":
        return Clarification("INTENT_UNCERTAIN")
    if match := re.fullmatch(r"top(?: ([0-9]+))? categories by (gmv|items sold)", text):
        n, measure = match.groups()
        if not n or not re.fullmatch(r"[1-9][0-9]?|100", n):
            return Clarification("TOP_N")
        return Plan(scope, "categories", _ALIASES[measure], n=int(n))
    if " and " in text and all(part in _ALIASES for part in text.split(" and ")):
        return Clarification("METRIC")
    if text.endswith(" trend") and text[:-6] in _ALIASES:
        return Clarification("GRAIN")
    name, by, grain = text.partition(" by ")
    metric = _ALIASES.get(name)
    if not metric or "total" not in METRICS[metric].shapes:
        return Rejection("UNSUPPORTED")
    if not by:
        return Plan(scope, "total", metric)
    if grain not in GRAINS:
        return Rejection("UNSUPPORTED")
    if len(buckets(scope, grain)) > 100:
        return Clarification("TOO_MANY_BUCKETS")
    return Plan(scope, "series", metric, grain=grain)
