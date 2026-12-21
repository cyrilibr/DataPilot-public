"""Independent byte, plan and tree mutations. No SQL execution."""

import logging
from dataclasses import FrozenInstanceError, replace
from datetime import date, datetime
from hashlib import sha256

import pytest
from sqlglot import exp

from backend import copilot_guard as guard
from backend.copilot_catalog import COLUMNS
from backend.copilot_oracles import DIGESTS
from backend.copilot_planner import Scope, interpret
from backend.copilot_sql import REGISTRY, compile_plan

SCOPE = Scope(date(2018, 1, 7), date(2018, 1, 10), "synthetic-s1")
CASES = [
    ("show GMV", "total"), ("show AOV by day", "day"), ("show orders placed by week", "week"),
    ("freight by month", "month"), ("top 2 categories by GMV", "rank_gmv"),
    ("top 1 categories by items sold", "rank_items"),
]


@pytest.mark.parametrize("text,key", CASES)
def test_complete_sequence(text, key):
    plan = interpret(text, SCOPE)
    bundle = guard.validate(plan, compile_plan(plan))
    checks = ["meta", "days", "codes"] if plan.n else ["meta"]
    assert [r.template for r in bundle] == checks + [key]
    assert bundle[0].params == ()
    for read in bundle[1:]:
        assert read.params == (SCOPE.start, SCOPE.end) + ((plan.n,) if read.template.startswith("rank") else ())


@pytest.mark.parametrize("key", sorted(REGISTRY))
def test_registered_and_tree_mutations(key):
    entry = REGISTRY[key]
    assert sha256(entry.sql).hexdigest() == DIGESTS[key]
    tree = guard._parse(entry.sql)
    guard.check_tree(key, tree)
    assert tree.args["from_"].this.name == entry.view.split(".")[1]
    assert len(set(name for name, _ in entry.outputs)) == len(entry.outputs)
    # Mutations past the digest gate exercise the structural oracle itself.
    for field in tree.args:
        altered = tree.copy()
        del altered.args[field]
        with pytest.raises(guard.Rejected):
            guard.check_tree(key, altered)
    for mutation in [
        lambda t: t.set("unexpected", False),
        lambda t: t.set("where", exp.Boolean(this=True)),
        lambda t: t.expressions.append(exp.Star()),
        lambda t: t.find(exp.Identifier).set("quoted", 0),
        lambda t: t.find(exp.Table).set("db", exp.Identifier(this="published", quoted=False)),
        lambda t: t.find(exp.Literal).set("this", "888"),
        lambda t: t.add_comments(["unexpected"]),
        lambda t: t.meta.update(unreviewed=True),
    ]:
        altered = tree.copy()
        mutation(altered)
        with pytest.raises(guard.Rejected):
            guard.check_tree(key, altered)


def test_registry_and_projection_contract():
    guard.audit_registry()
    assert set(REGISTRY) == {"meta", "days", "codes", "total", "day", "week", "month", "rank_gmv", "rank_items"}
    assert tuple(name for name, _ in REGISTRY["meta"].outputs) == (
        "dataset_version", "source", "published_at", "currency", "coverage_start", "coverage_end")
    assert [len(cols) for cols in COLUMNS.values()] == [6, 13, 5]
    assert REGISTRY["codes"].outputs == (("codes", "bigint"), ("code_bytes", "integer"), ("label_bytes", "integer"))
    for name in ("total", "day", "week", "month"):
        assert [t for _, t in REGISTRY[name].outputs] == ["date", "date", "bigint"] + ["numeric"] * 12
    for name in ("rank_items", "rank_gmv"):
        assert REGISTRY[name].parameters == ("date", "date", "bigint")
        assert [t for _, t in REGISTRY[name].outputs] == ["text", "text", "text", "numeric"]
    with pytest.raises(TypeError):
        REGISTRY["new"] = REGISTRY["meta"]
    with pytest.raises(FrozenInstanceError):
        REGISTRY["day"].sql = b""


@pytest.mark.parametrize("key", sorted(REGISTRY))
def test_every_single_byte_position_rejected_before_parser(key, monkeypatch):
    monkeypatch.setattr(guard, "_parse", lambda *_: pytest.fail("mutated bytes reached parser"))
    raw = REGISTRY[key].sql
    for i, byte in enumerate(raw):
        with pytest.raises(guard.Rejected):
            guard._verify(key, raw[:i] + bytes([byte ^ 1]) + raw[i + 1:])
    for changed in (raw.lower(), raw + b" ", raw[:-1], raw + b";", bytearray(raw), raw + b"\x00"):
        with pytest.raises(guard.Rejected):
            guard._verify(key, changed)


@pytest.mark.parametrize("payload", [
    b"", b"SELECT 1", b"SELECT 1; SELECT 2", b"SELECT $$;$$", b"SELECT /* note */ 1",
    b"SELECT 1 INTO x", b"SELECT 1 FOR UPDATE", b"EXPLAIN SELECT 1", b"COPY x TO STDOUT",
    b"WITH x AS (SELECT 1) SELECT 1", b"WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x",
    b"WITH RECURSIVE x AS (SELECT 1) SELECT * FROM x", b"SELECT * FROM (SELECT 1) x",
    b"SELECT (SELECT 1)", b"SELECT 1 UNION SELECT 2", b"SELECT * FROM a CROSS JOIN LATERAL b",
    b"SELECT * FROM pg_catalog.pg_class", b"SELECT * FROM information_schema.tables",
    b"SELECT * FROM published.daily_kpis AS v_daily_kpis", b'SELECT * FROM "v_daily_kpis"',
    b"SELECT ctid, unavailable_orders FROM gold.v_daily_kpis", b"SELECT 1 AS x, 2 AS x",
    b"SELECT 't'::regclass", b"SELECT 1 OPERATOR(pg_catalog.+) 1", b"SELECT avg(rate) OVER ()",
    b"SELECT count(*) FILTER (WHERE true)", b"SELECT CASE WHEN false THEN pg_sleep(1) END",
    b"SELECT pg_advisory_lock(1)", b"SELECT set_config('x','y',true)", b"SELECT nextval('x')",
    b"SELECT pg_read_file('x')", b"SELECT * FROM public.f()", b"SELECT 1 OFFSET 10000",
    b"(" * 4097, b"\xff", b"\x00",
])
def test_untrusted_text_never_parsed(payload, monkeypatch):
    calls = []
    parser = guard.sqlglot.parse

    def observe(text, **kwargs):
        calls.append(text)
        return parser(text, **kwargs)

    monkeypatch.setattr(guard.sqlglot, "parse", observe)
    plan = interpret("show GMV", SCOPE)
    meta, total = compile_plan(plan)
    with pytest.raises(guard.Rejected):
        guard.validate(plan, (meta, replace(total, sql=payload)))
    assert calls == [REGISTRY["meta"].sql.decode()]


def test_wrong_sequence_or_bindings():
    plan = interpret("top 1 categories by GMV", SCOPE)
    meta, days, codes, rank = compile_plan(plan)
    a, b = SCOPE.start, SCOPE.end
    for params in [(a, b, True), (a, b, 1.0), (a, b, "1"), (a, b, 0), (a, b, 101),
                   (a, b, 2), (b, a, 1), (a, b), (a, b, 1, 2), (a.isoformat(), b, 1),
                   (datetime(2018, 1, 7), b, 1), [a, b, 1]]:
        with pytest.raises(guard.Rejected):
            guard.validate(plan, (meta, days, codes, replace(rank, params=params)))
    for bundle in [(rank,), (meta, codes, days, rank), (meta, days, codes, rank, rank),
                   (meta, days, codes, replace(rank, template="other")),
                   (meta, days, codes, replace(rank, sql=REGISTRY["rank_items"].sql))]:
        with pytest.raises(guard.Rejected):
            guard.validate(plan, bundle)


@pytest.mark.parametrize("bad", [[], [None], [exp.Command()], [exp.Select(), exp.Select()]])
def test_nonselect_or_multiple(monkeypatch, bad):
    monkeypatch.setattr(guard.sqlglot, "parse", lambda *args, **kwargs: bad)
    with pytest.raises(guard.Rejected):
        guard.audit_registry()


def test_version_and_warning_and_digest(monkeypatch):
    def noisy(*args, **kwargs):
        logging.getLogger("sqlglot").warning("bad parse")
        return [exp.Select()]

    with monkeypatch.context() as patch:
        patch.setattr(guard.sqlglot, "__version__", "other")
        with pytest.raises(guard.Rejected):
            guard.audit_registry()
    with monkeypatch.context() as patch:
        patch.setattr(guard.sqlglot, "parse", noisy)
        with pytest.raises(guard.Rejected, match="Parser failed"):
            guard.audit_registry()
    monkeypatch.setattr(guard, "DIGESTS", {**DIGESTS, "total": "0" * 64})
    with pytest.raises(guard.Rejected):
        guard.audit_registry()


@pytest.mark.parametrize("wide", [False, True])
def test_traversal_budget_even_if_oracle_agrees(monkeypatch, wide):
    expr = exp.Literal.number(1)
    if wide:
        tree = exp.Select(expressions=[expr] * 512)
    else:
        for _ in range(24):
            expr = exp.Paren(this=expr)
        tree = exp.Select(expressions=[expr])
    monkeypatch.setattr(guard, "expected", lambda _: tree)
    with pytest.raises(guard.Rejected):
        guard.check_tree("total", tree)


@pytest.mark.parametrize("key,change", [
    ("week", lambda t: t.find(exp.Cast).this.set("this", "day")),
    ("day", lambda t: t.find(exp.DataType).set("kind", exp.Identifier(this="text"))),
    ("rank_gmv", lambda t: t.find(exp.Ordered).set("desc", False)),
    ("rank_items", lambda t: t.find(exp.Collate).expression.this.set("this", "other")),
    ("codes", lambda t: t.find(exp.Distinct).set("expressions", [])),
    ("total", lambda t: t.find(exp.Parameter).this.set("this", "2")),
    ("total", lambda t: t.find(exp.Anonymous).set("this", "avg")),
    ("meta", lambda t: t.expressions.reverse()),
])
def test_policy_specific_ast_mutations(key, change):
    tree = guard._parse(REGISTRY[key].sql)
    change(tree)
    with pytest.raises(guard.Rejected):
        guard.check_tree(key, tree)
