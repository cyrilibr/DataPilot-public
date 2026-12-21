"""guard-1. Validate an entire read sequence. Never parse caller-supplied bytes."""

import logging
import warnings
from datetime import date
from hashlib import sha256
from threading import RLock, get_ident

import sqlglot
from sqlglot import exp

from backend.copilot_catalog import COLUMNS
from backend.copilot_oracles import DIGESTS, expected
from backend.copilot_planner import Plan
from backend.copilot_sql import REGISTRY, Bound

POLICY = "guard-1"
_PARSE_LOCK = RLock()


class Rejected(ValueError):
    """No SQL, parameter or parser detail in the outward error."""


class _ParserWarnings(logging.Handler):
    def __init__(self):
        super().__init__(logging.WARNING)
        self.thread = get_ident()

    def emit(self, record):
        if record.thread == self.thread:
            raise Rejected("Parser warning")


def _parse(sql: bytes) -> exp.Select:
    if sqlglot.__version__ != "28.10.1":
        raise Rejected("Parser version mismatch")
    logger = logging.getLogger("sqlglot")
    handler = _ParserWarnings()
    with _PARSE_LOCK, warnings.catch_warnings():
        warnings.simplefilter("error")
        logger.addHandler(handler)
        try:
            trees = sqlglot.parse(sql.decode("utf-8", "strict"), read="postgres",
                                  error_level=sqlglot.ErrorLevel.IMMEDIATE)
        except Exception:
            raise Rejected("Parser failed") from None
        finally:
            logger.removeHandler(handler)
            handler.close()
    if len(trees) != 1 or type(trees[0]) is not exp.Select:
        raise Rejected("Expected one SELECT")
    return trees[0]


def check_tree(key: str, tree: exp.Select) -> None:
    """Compare every argument, including absent versus explicit null and bool versus int."""
    view = REGISTRY[key].view
    approved = dict(COLUMNS[view])
    stack = [(tree, expected(key), 1)]
    count = 0
    while stack:
        node, oracle, depth = stack.pop()
        if type(node) is not type(oracle):
            raise Rejected("Unexpected AST type")
        if isinstance(node, exp.Expression):
            count += 1
            if (count > 512 or depth > 24 or node.comments or node.args.keys() != oracle.args.keys()
                    or node.meta.keys() - {"start", "end", "line", "col"}):
                raise Rejected("Unexpected AST structure")
            if type(node) is exp.Table and f"{node.db}.{node.name}" != view:
                raise Rejected("Wrong view")
            # Qualified collation identifiers are represented as Column nodes.
            if type(node) is exp.Column and not node.table and node.name not in approved:
                raise Rejected("Unapproved column")
            stack.extend((v, oracle.args[k], depth + 1) for k, v in node.args.items())
        elif type(node) is list:
            if len(node) != len(oracle):
                raise Rejected("Unexpected AST list")
            stack.extend((v, w, depth) for v, w in zip(node, oracle, strict=True))
        elif node != oracle:
            raise Rejected("Unexpected AST value")


def _verify(key: str, sql: bytes):
    registered = REGISTRY[key]
    if (type(sql) is not bytes or len(sql) > 4096 or sql != registered.sql
            or sha256(registered.sql).hexdigest() != DIGESTS[key]):
        raise Rejected("Unregistered bytes")
    tree = _parse(registered.sql)
    check_tree(key, tree)
    if tuple(item.alias_or_name for item in tree.expressions) != tuple(name for name, _ in registered.outputs):
        raise Rejected("Output mismatch")


def audit_registry():
    if REGISTRY.keys() != DIGESTS.keys() or len(REGISTRY) != 9:
        raise Rejected("Registry mismatch")
    for key, statement in REGISTRY.items():
        _verify(key, statement.sql)


def validate(plan: Plan, reads: tuple[Bound, ...]) -> tuple[Bound, ...]:
    if type(plan) is not Plan or type(reads) is not tuple:
        raise Rejected("Invalid bundle")
    plan.__post_init__()
    plan.scope.__post_init__()
    if plan.kind == "categories":
        keys = ("meta", "days", "codes", "rank_items" if plan.metric == "items_sold" else "rank_gmv")
    elif plan.kind == "series":
        keys = ("meta", plan.grain)
    else:
        keys = ("meta", "total")
    if len(reads) != len(keys):
        raise Rejected("Wrong statement count")
    for key, read in zip(keys, reads, strict=True):
        if type(read) is not Bound or type(read.template) is not str or read.template != key:
            raise Rejected("Wrong template")
        params = () if key == "meta" else (plan.scope.start, plan.scope.end)
        if key in ("rank_items", "rank_gmv"):
            params += (plan.n,)
        types = {"date": date, "bigint": int}
        if (type(read.params) is not tuple or len(read.params) != len(params)
                or tuple(map(type, read.params)) != tuple(types[t] for t in REGISTRY[key].parameters)
                or read.params != params):
            raise Rejected("Incorrect binding")
        _verify(key, read.sql)
    return reads


audit_registry()
