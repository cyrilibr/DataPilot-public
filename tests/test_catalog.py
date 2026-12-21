"""DP-06A catalog, lineage, snapshot and provenance tests. Portable: no database, network or dbt (one optional
check runs `dbt parse` when dbt is installed, as in the checks image)."""

import json
import re
import shutil
import subprocess
from datetime import UTC, date, datetime
from pathlib import Path

import pytest
import yaml

from backend import catalog as c
from backend import catalog_build as b
from backend import copilot_catalog

ROOT = b.ROOT
LIVE_VERSION = ("olist-967e41e04fc306fe604e2a693f488995a8b41e5047418f8a5c8e4abd6deca784-"
                "0def5d726df3ab982150d44b4d47fe7ff36a4bfdbee6a567e57cec29c8b2384a")  # observed via GET /api/v1/dataset


@pytest.fixture(scope="module")
def cat():
    return b.build_catalog(strict=True)


@pytest.fixture
def clone(tmp_path):
    """A writable copy of exactly the files the generator reads."""
    shutil.copytree(ROOT / "warehouse", tmp_path / "warehouse", ignore=shutil.ignore_patterns("__pycache__", "target", "logs"))
    (tmp_path / "infra").mkdir()
    for name in ("bronze.sql", "gold.sql"):
        shutil.copy(ROOT / "infra" / name, tmp_path / "infra" / name)
    shutil.copytree(ROOT / "contracts", tmp_path / "contracts")
    (tmp_path / "docs").mkdir()
    shutil.copy(ROOT / "docs/METRICS.md", tmp_path / "docs/METRICS.md")
    return tmp_path


def edit(root, rel, old, new):
    path = Path(root) / rel
    text = path.read_bytes().decode()
    assert old in text, old
    path.write_bytes(text.replace(old, new, 1).encode())


def model(root, name, sql):
    (Path(root) / "warehouse/dbt/models" / f"{name}.sql").write_text(sql, encoding="utf-8", newline="\n")


def ids(cat, **match):
    return {o.id for o in cat.objects if all(getattr(o, k) == v for k, v in match.items())}


def rehash(cat, **changes):
    changed = cat.model_copy(update=changes)
    return changed.model_copy(update={"catalog_version": c.catalog_hash(changed)})


def observation(version, source="synthetic", views=None):
    return c.Observation(dataset_version=version, source=source, published_at=datetime(2020, 1, 10, tzinfo=UTC),
                         coverage_start=date(2020, 1, 1), coverage_end=date(2020, 1, 10), view_columns=views or {})


def statuses(result):
    return {x["claim"]: x["status"] for x in result["claims"]}


# ------------------------------------------------------------ completeness

def test_catalog_covers_the_defined_scope(cat):
    headers = b.literal(ROOT, "warehouse/olist.py", "HEADERS")
    models = {p.stem: p.parent.name for p in (ROOT / "warehouse/dbt/models").rglob("*.sql")}
    assert ids(cat, layer="source") == {f"source.{f}" for f in headers} and len(headers) == 9
    assert ids(cat, layer="bronze") == {"bronze.batches", "bronze.files", "bronze.records"}
    assert ids(cat, layer="silver") == {f"silver.{m}" for m, d in models.items() if d != "gold"}
    published = set(b.literal(ROOT, "warehouse/gold.py", "MODELS"))
    gold_models = {f"gold.{m}" for m, d in models.items() if d == "gold"}
    assert gold_models == {f"gold.{m}" for m in published}
    assert ids(cat, layer="gold") == gold_models | {"gold.dataset"}
    assert ids(cat, layer="reporting") == {"reporting." + v.split(".")[1] for v in copilot_catalog.COLUMNS}
    assert ids(cat, layer="metric") == {f"metric.{m}" for m in copilot_catalog.METRICS}
    assert (len(cat.objects), len(cat.edges), len(cat.unresolved)) == (50, 79, 0)  # regression anchor from DP-06A
    assert all(o.description for o in cat.objects)


def test_reporting_views_match_the_approved_projection(cat):
    for relation, approved in copilot_catalog.COLUMNS.items():
        view = c.get_object(cat, "reporting." + relation.split(".")[1])
        assert view.serving_relation == relation and view.observable
        assert [col.name for col in view.columns if col.in_approved_projection] == [name for name, _ in approved]
        assert {col.name: col.data_type for col in view.columns if col.in_approved_projection} == dict(approved)
    dataset = c.get_object(cat, "reporting.v_dataset")
    assert [col.name for col in dataset.columns if not col.in_approved_projection] == ["default_start", "default_end"]
    assert all(col.data_type is None for col in dataset.columns if not col.in_approved_projection)


def test_unavailable_metadata_is_explicit_and_never_invented(cat):
    assert {u.facet for u in cat.unavailable} >= {"column_lineage", "execution_history", "row_counts", "freshness",
                                                  "revenue_profit", "physical_constraints"}
    assert c.get_object(cat, "gold.fct_orders").columns is None and c.get_object(cat, "gold.fct_orders").unavailable == ("columns",)
    assert c.get_object(cat, "silver.orders").column_coverage == "tested_columns_only"
    assert all(o.keys is None for o in cat.objects if o.layer == "source")
    def keys(value):  # column names such as started_at are metadata; only JSON keys would be invented values
        if isinstance(value, dict):
            return set(value) | {k for v in value.values() for k in keys(v)}
        return {k for v in value for k in keys(v)} if isinstance(value, list) else set()

    assert not keys(cat.model_dump(mode="json")) & {"last_run", "executed_at", "started_at", "row_count", "rows", "status"}


def test_key_kinds_are_distinct_and_never_overstated(cat):
    sources = {"primary_key_constraint": {"infra/bronze.sql", "infra/gold.sql"}, "tested_unique": {"warehouse/dbt/models/schema.yml"}}
    for o in cat.objects:
        for k in o.keys or ():
            if k.kind in sources:
                assert k.source in sources[k.kind] and k.tier == "declared", (o.id, k)
            else:
                assert k.kind == "logical" and k.tier in ("documented", "source_inspected")
    assert c.get_object(cat, "silver.customers").keys[0].kind == "tested_unique"
    assert c.get_object(cat, "silver.order_items").keys[0].kind == "logical"
    assert c.get_object(cat, "bronze.records").keys[0].kind == "primary_key_constraint"
    assert c.get_object(cat, "gold.daily_kpis").keys[0].kind == "primary_key_constraint"
    assert c.get_object(cat, "reporting.v_daily_kpis").keys[0].kind == "logical"
    assert not [o.id for o in cat.objects if o.layer == "silver" and any(k.kind == "primary_key_constraint" for k in o.keys or ())]
    schema = yaml.safe_load((ROOT / "warehouse/dbt/models/schema.yml").read_text(encoding="utf-8"))
    for model_ in schema["models"]:
        unique = [col["name"] for col in model_["columns"] if "unique" in col.get("data_tests", [])]
        assert [k.columns[0] for k in c.get_object(cat, "silver." + model_["name"]).keys if k.kind == "tested_unique"] == unique


# ------------------------------------------------------- identity & determinism

def test_identities_are_stable_wellformed_and_deterministic(cat):
    again = b.build_catalog(strict=True)
    assert c.canonical(cat) == c.canonical(again) and c.dump_snapshot(cat) == c.dump_snapshot(again)
    assert [o.id for o in cat.objects] == sorted(o.id for o in cat.objects)
    assert [e.id for e in cat.edges] == sorted(e.id for e in cat.edges)
    assert all(c.OBJECT_ID.fullmatch(o.id) for o in cat.objects)
    assert cat.catalog_version == c.catalog_hash(cat)


def test_version_follows_content_not_checkout_location(cat, clone):
    assert b.build_catalog(clone).catalog_version == cat.catalog_version
    edit(clone, "warehouse/dbt/models/sellers.sql", "from parsed", "from parsed\n-- changed")
    changed = b.build_catalog(clone)
    assert changed.catalog_version != cat.catalog_version and changed.source_revision != cat.source_revision
    assert c.get_object(changed, "silver.sellers").definition.sha256 != c.get_object(cat, "silver.sellers").definition.sha256


def test_crlf_and_lf_sources_generate_identical_snapshots(cat, clone):
    expected = c.dump_snapshot(cat)
    for path in [*(clone / "warehouse").rglob("*"), *(clone / "infra").glob("*.sql"), clone / "docs/METRICS.md", *(clone / "contracts").glob("*.yaml")]:
        if path.is_file() and path.suffix in (".sql", ".yml", ".py", ".md", ".yaml"):
            path.write_bytes(path.read_bytes().replace(b"\r\n", b"\n").replace(b"\n", b"\r\n"))
    assert b.build_catalog(clone, strict=True).catalog_version == cat.catalog_version
    assert c.dump_snapshot(b.build_catalog(clone, strict=True)) == expected


def test_source_revision_matches_the_publisher_function_for_lf_content(tmp_path, monkeypatch):
    """Rebuild the publisher image layout (infra/gold.sql -> warehouse/gold.sql) with LF bytes and call revision()."""
    from warehouse import gold

    def lf_copy(src, dst):
        Path(dst).write_bytes(Path(src).read_bytes().replace(b"\r\n", b"\n"))

    image = tmp_path / "warehouse"
    shutil.copytree(ROOT / "warehouse", image, ignore=shutil.ignore_patterns("__pycache__"), copy_function=lf_copy)
    lf_copy(ROOT / "infra/gold.sql", image / "gold.sql")
    monkeypatch.setattr(gold, "__file__", str(image / "gold.py"))
    assert gold.revision() == b.source_revision(ROOT)


def test_publisher_revision_of_the_actual_tree_bytes_equals_the_canonical_revision(tmp_path, monkeypatch):
    """DP8-01: the image copies checkout bytes unmodified, so revision() over a raw copy must already be canonical.
    A CRLF checkout (core.autocrlf=true without .gitattributes) yields a different, uncatalogued identity."""
    from warehouse import gold
    image = tmp_path / "warehouse"
    shutil.copytree(ROOT / "warehouse", image, ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copyfile(ROOT / "infra/gold.sql", image / "gold.sql")
    monkeypatch.setattr(gold, "__file__", str(image / "gold.py"))
    assert gold.revision() == b.source_revision(ROOT)


# ------------------------------------------------------------- graph integrity

def test_graph_is_valid_directed_and_evidenced(cat):
    c.validate(cat)
    assert all(e.evidence and e.tier in c.STATIC_TIERS for e in cat.edges)
    assert {e.kind for e in cat.edges} == {"ingest", "transform", "release", "serve", "metric_input"}
    assert {e.dependency for e in cat.edges} == {"static"}  # no conditional dependency exists in this repository


def test_expected_dependency_directions(cat):
    edges = {e.id for e in cat.edges}
    for edge in ("source.olist_orders_dataset.csv->bronze.records", "bronze.records->silver.orders",
                 "silver.orders->gold.fct_orders", "gold.fct_order_items->gold.fct_orders", "gold.fct_orders->gold.daily_kpis",
                 "gold.daily_kpis->reporting.v_daily_kpis", "reporting.v_daily_kpis->metric.gmv_brl",
                 "reporting.v_daily_category_sales->metric.items_sold", "gold.dim_date->gold.dataset",
                 "bronze.batches->gold.dataset", "gold.dataset->reporting.v_dataset"):
        assert edge in edges, edge
    assert not {"silver.orders->bronze.records", "gold.fct_orders->gold.fct_order_items", "metric.gmv_brl->reporting.v_daily_kpis"} & edges
    assert next(e for e in cat.edges if e.id == "bronze.records->silver.orders").detail == "via records(olist_orders_dataset.csv)"


def test_declared_relationships_reference_real_objects_but_are_not_lineage(cat):
    edges, checked = {e.id for e in cat.edges}, 0
    for o in cat.objects:
        for rel in o.relationships:
            assert rel.references in {x.id for x in cat.objects} and rel.tier == "declared"
            checked += 1
    assert checked >= 8 and "silver.customers->silver.orders" not in edges


def test_dynamic_reconciliation_refs_expand_from_the_literal_dictionary(cat):
    parents = {e.source for e in cat.edges if e.target == "silver.reconciliation"}
    typed = {f"silver.{n}" for n in ("customers", "geolocation", "order_items", "order_payments", "order_reviews",
                                     "orders", "products", "sellers", "translations")}
    assert parents == typed | {"bronze.records", "bronze.files"}
    assert {e.dependency for e in cat.edges if e.target == "silver.reconciliation"} == {"static"}


# ------------------------------------------------- parser grammar and mutations

def parents(cat, oid):
    return {e.source: e for e in cat.edges if e.target == oid}


def test_quote_styles_package_refs_and_comments(clone):
    model(clone, "probe", "select * from {{ ref(\"customers\") }} a join {{ ref('datapilot', 'sellers') }} b on true\n"
                          "-- {{ ref('products') }}\n{# {{ ref('translations') }} #}\n/* {{ ref('geolocation') }} */\n")
    cat = b.build_catalog(clone, strict=True)
    assert set(parents(cat, "silver.probe")) == {"silver.customers", "silver.sellers"}
    assert {e.dependency for e in parents(cat, "silver.probe").values()} == {"static"}


@pytest.mark.parametrize("sql, expression", [
    ("{{ ref('customers', v=2) }}", "ref('customers', v=2)"),
    ("{{ ref('customers', version=2) }}", "ref('customers', version=2)"),
    ("{{ ref('other_pkg', 'customers') }}", "ref('other_pkg', 'customers')"),
    ("{{ ref(some_var) }}", "ref(some_var)"),
    ("{{ ref('cust' ~ 'omers') }}", "ref('cust' ~ 'omers')"),
    ("{{ ref('ghost') }}", "ref('ghost')"),
    ("{{ source('bronze', 'nope') }}", "source('bronze.nope')"),
    ("{{ source(x, 'records') }}", "source(x, 'records')"),
    ("{{ run_query('select 1') }}", "run_query('select 1')"),
    ("{{ undefined_macro('x') }}", "undefined_macro('x')"),
    ("{% for t in ['customers'] %}{{ ref(t) }}{% endfor %}", "ref(t)"),
    ("{% set d = {'a': foo} %}{% for k, v in d.items() %}{{ ref(k) }}{% endfor %}", "ref(k)"),
])
def test_unsupported_or_ambiguous_references_are_reported_never_dropped(clone, sql, expression):
    model(clone, "probe", f"select 1 {sql}\n")
    cat = b.build_catalog(clone)
    assert (("silver.probe"), expression) in {(u.object_id, u.expression) for u in cat.unresolved}
    assert not [e for e in cat.edges if e.target == "silver.probe"]
    with pytest.raises(c.CatalogError, match="unresolved"):
        b.build_catalog(clone, strict=True)


def test_unbalanced_jinja_is_reported(clone):
    model(clone, "probe", "{% if true %} {{ ref('customers') }}\n")
    cat = b.build_catalog(clone)
    assert any("Unclosed" in u.reason for u in cat.unresolved)
    model(clone, "probe", "{{ ref('customers') }} {% endif %}\n")
    assert any("Unbalanced" in u.reason for u in b.build_catalog(clone).unresolved)


def test_conditional_dependencies_are_possible_not_static(clone):
    model(clone, "probe", "select 1 {% if var('flag', false) %} from {{ ref('customers') }} {% else %} from {{ ref('sellers') }} {% endif %}"
                          " {% for t in ['x'] %} {{ ref('products') }} {% endfor %} {{ ref('translations') }}"
                          " {% if true %} {{ ref('translations') }} {% endif %}\n")
    got = {s: e.dependency for s, e in parents(b.build_catalog(clone, strict=True), "silver.probe").items()}
    assert got == {"silver.customers": "conditional", "silver.sellers": "conditional", "silver.products": "conditional",
                   "silver.translations": "static"}  # a static occurrence wins over a conditional one


def test_dictionary_loop_inside_a_condition_is_conditional(clone):
    model(clone, "probe", "{% set d = {'customers': 'a', 'sellers': 'b'} %}{% if var('x', 1) %}{% for k, v in d.items() %}{{ ref(k) }}{% endfor %}{% endif %}\n")
    got = parents(b.build_catalog(clone, strict=True), "silver.probe")
    assert {s: e.dependency for s, e in got.items()} == {"silver.customers": "conditional", "silver.sellers": "conditional"}


def test_macro_introduced_dependencies_and_their_limits(clone):
    (clone / "warehouse/dbt/macros/extra.sql").write_text(
        "{% macro cust() %}{{ ref('customers') }}{% endmacro %}\n{% macro dyn(x) %}{{ ref(x) }}{% endmacro %}\n"
        "{% macro maybe() %}{% if var('f', 0) %}{{ ref('sellers') }}{% endif %}{% endmacro %}\n"
        "{% macro ping() %}{{ pong() }}{% endmacro %}\n{% macro pong() %}{{ ping() }}{% endmacro %}\n", encoding="utf-8", newline="\n")
    model(clone, "probe", "select 1 {{ cust() }} {{ maybe() }} {{ dyn('customers') }} {{ ping() }}\n")
    cat = b.build_catalog(clone)
    got = parents(cat, "silver.probe")
    assert {s: (e.dependency, e.detail) for s, e in got.items()} == {
        "silver.customers": ("static", "via cust()"), "silver.sellers": ("conditional", "via maybe()")}
    reasons = {u.reason for u in cat.unresolved if u.object_id == "silver.probe"}
    assert any(r.startswith("In macro dyn") for r in reasons) and any("too deep" in r for r in reasons)
    (clone / "warehouse/dbt/macros/extra2.sql").write_text("{% macro cust() %}x{% endmacro %}\n", encoding="utf-8")
    with pytest.raises(c.CatalogError, match="Duplicate macro"):
        b.build_catalog(clone)


def test_duplicate_and_orphan_model_definitions_fail_generation(clone):
    (clone / "warehouse/dbt/models/sub").mkdir()
    model(clone, "sub/customers", "select 1\n")
    with pytest.raises(c.CatalogError, match="Duplicate model identifier customers"):
        b.build_catalog(clone)
    shutil.rmtree(clone / "warehouse/dbt/models/sub")
    edit(clone, "warehouse/dbt/models/schema.yml", "models:\n  - name: customers", "models:\n  - name: ghost_model\n  - name: customers")
    with pytest.raises(c.CatalogError, match="without a definition"):
        b.build_catalog(clone)


def test_unsupported_or_changed_ddl_fails_generation(clone):
    ddl = clone / "infra/gold.sql"
    original = ddl.read_bytes().decode()
    ddl.write_bytes((original + "\n-- CREATE VIEW gold.ignored AS select 1 from published.dataset;\n/* CREATE TABLE x.y (a int); */\n").encode())
    assert b.build_catalog(clone, strict=True).catalog_version  # commented-out DDL is ignored
    for statement in ("CREATE MATERIALIZED VIEW gold.mv AS select purchase_date from published.daily_kpis;",
                      "CREATE TABLE published.extra AS select 1;",
                      "CREATE VIEW gold.v_join AS select a.purchase_date from published.daily_kpis a join published.dataset b on true;",
                      "CREATE VIEW gold.v_where AS select purchase_date from published.daily_kpis where purchase_date > '2018-01-01';",
                      "CREATE OR REPLACE VIEW gold.v_expr AS select purchase_date + 1 from published.daily_kpis;",
                      "CREATE OR REPLACE VIEW gold.v_daily_kpis AS select purchase_date from published.daily_kpis;",
                      "CREATE TABLE published.dataset (a int);"):
        ddl.write_bytes((original + "\n" + statement + "\n").encode())
        with pytest.raises(c.CatalogError):
            b.build_catalog(clone)


def test_unapproved_reporting_view_fails_generation(clone):
    ddl = clone / "infra/gold.sql"
    ddl.write_bytes((ddl.read_bytes().decode() + "\nCREATE VIEW gold.v_extra AS select purchase_date from published.daily_kpis;\n").encode())
    with pytest.raises(c.CatalogError, match="approved projection"):
        b.build_catalog(clone)


def test_missing_ingest_or_publisher_statements_are_unresolved_even_if_commented(clone):
    edit(clone, "warehouse/gold.py", "INSERT INTO published.dataset", "INSERT INTO published.datasetx")
    edit(clone, "warehouse/gold.py", "def publish(", "# INSERT INTO published.dataset (x) FROM published.dim_date\ndef publish(")
    edit(clone, "warehouse/ingest.py", "COPY bronze.records", "COPY bronze.recordsx")
    cat = b.build_catalog(clone)
    assert "gold.dim_date->gold.dataset" not in {e.id for e in cat.edges}
    assert {u.object_id for u in cat.unresolved} == {"gold.dataset", "bronze.records"}
    assert not [e for e in cat.edges if e.kind == "ingest" and e.target == "bronze.records"]


def test_metric_with_unknown_input_fails_generation(clone, monkeypatch):
    odd = copilot_catalog.Metric("orders", (), "Broken.", "no_such_column")
    monkeypatch.setattr(copilot_catalog, "METRICS", {**copilot_catalog.METRICS, "broken": odd})
    with pytest.raises(c.CatalogError, match="no_such_column"):
        b.build_catalog(clone)


def synthetic_manifest(cat, drop=None, extra=None):
    nodes, sources = {}, {}
    for o in cat.objects:
        if o.type == "model":
            nodes[f"model.datapilot.{o.name}"] = {"resource_type": "model", "name": o.name, "depends_on": {"nodes": []}}
    for e in cat.edges:
        if e.kind != "transform" or (e.source, e.target) == drop:
            continue
        name = e.target.split(".")[1]
        if e.source.startswith("bronze."):
            sources[f"source.datapilot.{e.source}"] = {"source_name": "bronze", "name": e.source.split(".")[1]}
            nodes[f"model.datapilot.{name}"]["depends_on"]["nodes"].append(f"source.datapilot.{e.source}")
        else:
            nodes[f"model.datapilot.{name}"]["depends_on"]["nodes"].append(f"model.datapilot.{e.source.split('.')[1]}")
    if extra:
        nodes["model.datapilot.orders"]["depends_on"]["nodes"].append(extra)
    return {"nodes": nodes, "sources": sources}


def test_dbt_manifest_cross_check_agrees_or_fails(cat):
    assert b.build_catalog(manifest=synthetic_manifest(cat)).catalog_version == cat.catalog_version
    with pytest.raises(c.CatalogError, match="differ"):
        b.build_catalog(manifest=synthetic_manifest(cat, drop=("silver.orders", "gold.fct_orders")))
    with pytest.raises(c.CatalogError, match="differ"):
        b.build_catalog(manifest=synthetic_manifest(cat, extra="model.datapilot.sellers"))
    with pytest.raises(c.CatalogError, match="Unsupported manifest dependency"):
        b.build_catalog(manifest=synthetic_manifest(cat, extra="seed.datapilot.x"))
    with pytest.raises(c.CatalogError, match="unknown"):
        b.build_catalog(manifest=synthetic_manifest(cat, extra="model.datapilot.nope"))


@pytest.mark.skipif(shutil.which("dbt") is None, reason="dbt is installed only in the checks image")
def test_extracted_dependencies_equal_an_offline_dbt_parse(cat, tmp_path):
    env = {"PGHOST": "unused", "PGDATABASE": "unused", "DBT_ENV_SECRET_PASSWORD": "unused", "DP_SCHEMA": "candidate",
           "DBT_SEND_ANONYMOUS_USAGE_STATS": "false", "PATH": __import__("os").environ["PATH"], "HOME": str(tmp_path),
           "DBT_PROFILES_DIR": str(ROOT / "warehouse/dbt"), "DBT_PROJECT_DIR": str(ROOT / "warehouse/dbt")}
    subprocess.run(["dbt", "parse", "--vars", "batch_id: 1", "--no-partial-parse", "--target-path", str(tmp_path / "t"),
                    "--log-path", str(tmp_path / "l")], env=env, check=True, capture_output=True)
    manifest = json.loads((tmp_path / "t/manifest.json").read_text())
    assert b.build_catalog(manifest=manifest, strict=True).catalog_version == cat.catalog_version


# ------------------------------------------------------- validation and snapshots

def swap(cat, field, index, **changes):
    items = list(getattr(cat, field))
    items[index] = items[index].model_copy(update=changes)
    return cat.model_copy(update={field: tuple(items)})


def object_index(cat, oid):
    return next(i for i, o in enumerate(cat.objects) if o.id == oid)


def edge_index(cat, eid):
    return next(i for i, e in enumerate(cat.edges) if e.id == eid)


OBSERVED = c.Evidence(tier="observed", kind="x", source="y")


def test_validation_rejects_tampered_catalogs(cat):
    first, kpis = cat.edges[0], object_index(cat, "reporting.v_daily_kpis")
    orders, gmv = object_index(cat, "silver.orders"), object_index(cat, "metric.gmv_brl")
    metric = cat.objects[gmv].metric
    cases = {
        "Duplicate object": cat.model_copy(update={"objects": cat.objects + (cat.objects[0],)}),
        "not ordered": cat.model_copy(update={"objects": tuple(reversed(cat.objects))}),
        "Malformed object identifier": swap(cat, "objects", 0, id="Bad Id"),
        "Inconsistent layer": swap(cat, "objects", orders, layer="gold"),
        "Inconsistent layer, type": swap(cat, "objects", orders, type="view"),
        "Inconsistent facets": swap(cat, "objects", orders, definition=None),
        "Metric name mismatch": swap(cat, "objects", gmv, metric=metric.model_copy(update={"metric": "other"})),
        "Observable allowlist violated by silver.orders": swap(cat, "objects", orders, observable=True),
        "Observable allowlist violated by reporting.v_daily_kpis": swap(cat, "objects", kpis, serving_relation="silver.orders"),
        "without evidence": swap(cat, "objects", orders, evidence=()),
        "Non-static evidence tier": swap(cat, "objects", orders, evidence=(OBSERVED,)),
        "Column coverage": swap(cat, "objects", orders, column_coverage="unavailable"),
        "Duplicate columns": swap(cat, "objects", orders, columns=cat.objects[orders].columns * 2),
        "unknown object": swap(cat, "objects", orders, relationships=(cat.objects[orders].relationships[0].model_copy(update={"references": "silver.ghost"}),)),
        "unknown column": swap(cat, "objects", orders, relationships=(cat.objects[orders].relationships[0].model_copy(update={"references_column": "nope"}),)),
        "Relationship column": swap(cat, "objects", orders, relationships=(cat.objects[orders].relationships[0].model_copy(update={"column": "nope"}),)),
        "Key column unknown": swap(cat, "objects", object_index(cat, "bronze.files"), keys=(c.Key(columns=("nope",), kind="logical", tier="documented", source="x"),)),
        "Non-static evidence tier in silver.orders": swap(cat, "objects", orders, keys=(c.Key(columns=("order_id",), kind="logical", tier="verified", source="x"),)),
        "Dangling": swap(cat, "edges", 0, id="bronze.batches->gold.ghost", target="gold.ghost"),
        "Self edge": cat.model_copy(update={"edges": tuple(sorted(cat.edges + (first.model_copy(update={
            "id": "silver.orders->silver.orders", "source": "silver.orders", "target": "silver.orders"}),), key=lambda e: e.id))}),
        "Duplicate or unordered edge": cat.model_copy(update={"edges": cat.edges + (cat.edges[-1],)}),
        "identifier mismatch": swap(cat, "edges", 0, id="a->b"),
        "not permitted": swap(cat, "edges", edge_index(cat, "bronze.records->silver.orders"), kind="ingest"),
        "lacks evidence": swap(cat, "edges", 0, evidence=()),
        "Non-static evidence tier in": swap(cat, "edges", 0, evidence=(OBSERVED,)),
        "tier differs": swap(cat, "edges", 0, tier="declared" if first.tier != "declared" else "documented"),
        "cannot be conditional": swap(cat, "edges", edge_index(cat, "gold.daily_kpis->reporting.v_daily_kpis"), dependency="conditional"),
        "unknown object ": cat.model_copy(update={"unresolved": (c.Unresolved(object_id="silver.ghost", expression="x", reason="y", source="z"),)}),
        "input column": swap(cat, "objects", gmv, metric=metric.model_copy(update={"inputs": (metric.inputs[0].model_copy(update={"column": "nope"}),)})),
        "input view is unknown": swap(cat, "objects", gmv, metric=metric.model_copy(update={"inputs": (metric.inputs[0].model_copy(update={"view": "gold.dataset"}),)})),
        "lineage does not match": swap(cat, "objects", gmv, metric=metric.model_copy(update={"inputs": metric.inputs[:1]})),
        "Unsupported catalog schema": cat.model_copy(update={"schema_version": "dp06a-1"}),
        "does not match its content": swap(cat, "objects", orders, description="changed without rehash"),
    }
    for expected, broken in cases.items():
        with pytest.raises(c.CatalogError, match=expected):
            c.validate(broken)


def test_backward_and_cyclic_edges_are_rejected(cat):
    a, bb = "silver.order_reviews", "silver.selected_reviews"
    forward = next(e for e in cat.edges if e.id == f"{a}->{bb}")
    backward = forward.model_copy(update={"id": f"{bb}->{a}", "source": bb, "target": a})
    with pytest.raises(c.CatalogError, match="cycle"):
        c.validate(cat.model_copy(update={"edges": tuple(sorted(cat.edges + (backward,), key=lambda e: e.id))}))
    reverse = forward.model_copy(update={"id": "gold.fct_orders->silver.orders", "source": "gold.fct_orders", "target": "silver.orders"})
    with pytest.raises(c.CatalogError, match="direction"):
        c.validate(cat.model_copy(update={"edges": tuple(sorted(cat.edges + (reverse,), key=lambda e: e.id))}))


def test_snapshot_round_trip_is_canonical_and_bounded(cat, tmp_path):
    data = c.dump_snapshot(cat)
    assert c.load_snapshot(data) == cat and c.dump_snapshot(c.load_snapshot(data)) == data
    assert c.load_snapshot(data.decode()) == cat and data.endswith(b"\n") and len(data) < c.MAX_SNAPSHOT_BYTES
    (tmp_path / "s.json").write_bytes(data)
    assert c.load_snapshot_file(tmp_path / "s.json") == cat


def tampered(data, old, new):
    assert old in data
    return data.replace(old, new, 1)


def test_malformed_and_tampered_snapshots_are_rejected(cat):
    data = c.dump_snapshot(cat)
    doc = json.loads(data)
    version = cat.catalog_version.encode()
    cases = {
        "truncated": data[:-200], "empty": b"", "not json": b"not json", "not utf-8": b"\xff\xfe" + data,
        "array": b"[]", "null": b"null", "nested": b"[" * 100000 + b"]" * 100000,
        "reformatted": json.dumps(doc, indent=2).encode(),
        "key order": json.dumps(doc).encode(),
        "duplicate key": data.replace(b'{"', b'{"schema_version":"dp06a-2","', 1),
        "nan": tampered(data, b'"multiplier":1', b'"multiplier":NaN'),
        "extra field": tampered(data, b'{"', b'{"extra":1,"'),
        "wrong type": tampered(data, b'"observable":false', b'"observable":"no"'),
        "bad enum": tampered(data, b'"layer":"silver"', b'"layer":"platinum"'),
        "content changed": tampered(data, b"Typed sellers.", b"Typed sellerz."),
        "version changed": tampered(data, version, b"0" * 64),
        "oversized string": tampered(data, b"Typed sellers.", b"x" * (c.MAX_STRING + 1)),
        "oversized file": data + b" " * c.MAX_SNAPSHOT_BYTES,
    }
    for name, payload in cases.items():
        with pytest.raises(c.CatalogError):
            c.load_snapshot(payload)
        assert name
    renamed = json.loads(data)
    renamed["schema_version"] = "dp06a-1"
    with pytest.raises(c.CatalogError, match="schema version"):
        c.load_snapshot(json.dumps(renamed, sort_keys=True, separators=(",", ":"), ensure_ascii=False))


def test_rehashed_tampering_is_caught_by_semantic_validation(cat):
    """A privileged writer can recompute the checksum; graph and evidence rules still reject structural damage."""
    forged = rehash(cat, edges=cat.edges + (cat.edges[0].model_copy(update={"id": "silver.orders->bronze.records", "source": "silver.orders", "target": "bronze.records"}),))
    with pytest.raises(c.CatalogError):
        c.load_snapshot(c.canonical(forged) + b"\n")
    observed = rehash(cat, objects=swap(cat, "objects", 0, evidence=(OBSERVED,)).objects)
    with pytest.raises(c.CatalogError, match="Non-static"):
        c.load_snapshot(c.canonical(observed) + b"\n")
    # A consistent but wrong description passes: the checksum is integrity, not authenticity (documented trust model).
    c.load_snapshot(c.canonical(rehash(cat, objects=swap(cat, "objects", 0, description="rewritten").objects)) + b"\n")


def test_runtime_loader_needs_no_repository_sources(cat, tmp_path, monkeypatch):
    path = tmp_path / "catalog.snapshot.json"
    path.write_bytes(c.dump_snapshot(cat))
    empty = tmp_path / "empty"
    empty.mkdir()
    monkeypatch.chdir(empty)
    assert c.load_snapshot_file(path).catalog_version == cat.catalog_version
    source = Path(c.__file__).read_text(encoding="utf-8")
    assert not re.search(r"^\s*(import|from)\s+(yaml|ast|backend\.catalog_build|backend\.copilot_catalog)", source, re.M)
    assert "read_bytes" not in source and "docs/" not in source


def test_generator_cli_writes_the_canonical_snapshot(cat, tmp_path):
    out = tmp_path / "s.json"
    b.main(["--out", str(out)])
    assert out.read_bytes() == c.dump_snapshot(cat)
    broken = tmp_path / "broken"
    shutil.copytree(ROOT / "warehouse", broken / "warehouse", ignore=shutil.ignore_patterns("__pycache__"))
    with pytest.raises(OSError):
        b.main(["--root", str(broken), "--out", str(tmp_path / "x.json")])


# ------------------------------------------------------------------- traversal

def test_lineage_traversal_is_bounded_directional_and_ordered(cat):
    nodes, edges, unresolved, truncated = c.lineage(cat, "metric.gmv_brl", "upstream", 2)
    hops = {o.id: h for o, h in nodes}
    assert hops["metric.gmv_brl"] == 0 and hops["reporting.v_daily_kpis"] == -1 and hops["gold.daily_kpis"] == -2
    assert not truncated and all(h <= 0 for h in hops.values())
    assert {e.id for e in edges} == {"reporting.v_daily_kpis->metric.gmv_brl", "gold.daily_kpis->reporting.v_daily_kpis",
                                     "reporting.v_daily_category_sales->metric.gmv_brl", "gold.daily_category_sales->reporting.v_daily_category_sales"}
    down, *_ = c.lineage(cat, "silver.orders", "downstream", 1)
    assert all(h >= 0 for _, h in down) and "silver.order_diagnostics" in {o.id for o, _ in down}
    full, all_edges, _, full_truncated = c.lineage(cat)
    assert len(full) == 50 and len(all_edges) == 79 and not full_truncated and all(h is None for _, h in full)
    small, small_edges, _, small_truncated = c.lineage(cat, "gold.fct_orders", "both", 5, limit=4)
    assert len(small) == 4 and small_truncated and all(e.source in {o.id for o, _ in small} for e in small_edges)
    assert len(c.lineage(cat, None, limit=10**6)[0]) <= c.MAX_NODES
    assert c.lineage(cat, "gold.fct_orders") == c.lineage(cat, "gold.fct_orders")
    with pytest.raises(KeyError):
        c.lineage(cat, "gold.missing")


def test_adjacent_lists_direct_neighbours_only(cat):
    up, down = c.adjacent(cat, "gold.fct_orders")
    assert up == ["gold.fct_order_items", "gold.fct_order_payments", "silver.order_diagnostics", "silver.orders", "silver.selected_reviews"]
    assert down == ["gold.daily_category_sales", "gold.daily_kpis"]


# ------------------------------------------------------------------ metrics

def test_metric_provenance_preserves_approved_semantics(cat):
    metrics = {o.metric.metric: o.metric for o in cat.objects if o.metric}
    assert set(metrics) == set(copilot_catalog.METRICS) and not [m for m in metrics if re.search("revenue|profit", m)]
    for key, spec in copilot_catalog.METRICS.items():
        m = metrics[key]
        assert (m.unit, m.multiplier, m.divisor, m.definition) == (spec.unit, spec.multiplier, spec.divisor, spec.definition)
        shape = "category" if spec.shapes == ("categories",) else "kpi"
        assert [i.column for i in m.inputs if i.shape == shape] == [x for x in (spec.numerator, spec.denominator) if x]
        assert m.label and m.documented_formula, key
        assert m.null_handling == ("null when the denominator is zero" if spec.denominator else "zero when empty")
    assert [(i.column, i.role) for i in metrics["aov_brl"].inputs] == [("gmv_brl", "numerator"), ("merchandise_orders", "denominator")]
    assert metrics["cancellation_rate_pct"].multiplier == 100 and metrics["avg_delivery_hours"].divisor == 3600
    assert "Exclude freight and payments" in metrics["gmv_brl"].documented_formula
    assert [(i.view, i.shape) for i in metrics["items_sold"].inputs] == [("reporting.v_daily_category_sales", "category")]
    assert [(i.view, i.shape, i.column) for i in metrics["gmv_brl"].inputs] == [
        ("reporting.v_daily_kpis", "kpi", "gmv_brl"), ("reporting.v_daily_category_sales", "category", "gmv_brl")]
    assert {m.rounding for m in metrics.values() if m.unit in ("orders", "items")} == {"integer count; never rounded"}
    assert {m.rounding for m in metrics.values() if m.unit not in ("orders", "items")} == {"half-up to two decimals on the final result only"}
    assert metrics["gmv_brl"].api_operations == ("getSummary", "getTimeseries", "getCategories")
    assert metrics["items_sold"].api_operations == ("getCategories",) and metrics["orders_placed"].implemented_in == "backend/queries.py"


# ------------------------------------------------------ publication evidence

def test_no_observation_is_unavailable_and_never_verified(cat):
    for reason, expected in ((None, "not_configured"), ("observation_failed", "observation_failed")):
        result = c.publication_evidence(cat, None, reason)
        assert result["state"] == "not_observed" and result["reason"] == expected and result["dataset"] is None
        assert result["identity"]["status"] == "unavailable" and result["definitions"] == "unknown"
        assert statuses(result) == {"dataset_identity": "unavailable", "identity_consistency": "unavailable",
                                    "definitions_revision_correspondence": "unavailable", "reporting_view_columns": "unavailable",
                                    "transformation_execution": "not_established", "publisher_gate": "source_inspected"}


def test_matching_revision_verifies_correspondence_only_never_execution(cat):
    version = f"synthetic-{'b' * 64}-{cat.source_revision}"
    views = {i: tuple(col.name for col in c.get_object(cat, i).columns) for i in c.OBSERVABLE}
    result = c.publication_evidence(cat, observation(version, views=views))
    assert statuses(result) == {"dataset_identity": "observed", "identity_consistency": "observed",
                                "definitions_revision_correspondence": "verified", "reporting_view_columns": "observed",
                                "transformation_execution": "not_established", "publisher_gate": "source_inspected"}
    assert [x["status"] for x in result["claims"]].count("verified") == 1
    assert result["definitions"] == "identical" and result["identity"] == {"status": "recognized", "archive_sha256": "b" * 64, "published_revision": cat.source_revision}
    assert [v["columns_match"] for v in result["views"]] == [True, True, True]
    assert "3 of 3" in next(x["basis"] for x in result["claims"] if x["claim"] == "reporting_view_columns")


def test_live_published_version_is_not_established_for_this_checkout(cat):
    """The revision embedded in the published Olist version predates this checkout (publisher code changed)."""
    result = c.publication_evidence(cat, observation(LIVE_VERSION, source="olist"))
    assert result["definitions"] == "different" and result["identity"]["published_revision"] == LIVE_VERSION.rsplit("-", 1)[1]
    assert statuses(result)["definitions_revision_correspondence"] == "not_established" and "verified" not in statuses(result).values()


@pytest.mark.parametrize("version, source, status", [
    (f"olist-{'a' * 64}-{'0' * 64}", "synthetic", "source_mismatch"),
    (f"synthetic-{'a' * 64}-{'0' * 64}", "olist", "source_mismatch"),
    (f"synthetic-{'a' * 64}-{'0' * 64}", "other", "malformed"),
    ("synthetic-demo-1", "synthetic", "malformed"), ("", "synthetic", "malformed"),
    ("olist-" + "g" * 64 + "-" + "0" * 64, "olist", "malformed"), ("OLIST-" + "a" * 64 + "-" + "0" * 64, "olist", "malformed"),
    ("olist-" + "a" * 63 + "-" + "0" * 64, "olist", "malformed"), ("unknown-" + "a" * 64 + "-" + "0" * 64, "unknown", "malformed")])
def test_inconsistent_identity_never_produces_an_association(cat, version, source, status):
    result = c.publication_evidence(cat, observation(version, source=source))
    assert result["identity"] == {"status": status, "archive_sha256": None, "published_revision": None}
    assert result["definitions"] == "unknown" and "verified" not in statuses(result).values()
    assert statuses(result)["identity_consistency"] == "not_established"
    assert statuses(result)["definitions_revision_correspondence"] == "unavailable"


def test_synthetic_observation_with_an_olist_version_is_not_associated_even_if_revision_matches(cat):
    version = f"olist-{'a' * 64}-{cat.source_revision}"
    result = c.publication_evidence(cat, observation(version, source="synthetic"))
    assert result["definitions"] == "unknown" and statuses(result)["definitions_revision_correspondence"] == "unavailable"


def test_view_column_drift_and_unobservable_objects(cat):
    version = f"synthetic-{'b' * 64}-{cat.source_revision}"
    drift = c.publication_evidence(cat, observation(version, views={"reporting.v_daily_kpis": ("purchase_date",)}))
    assert drift["views"] == [{"object_id": "reporting.v_daily_kpis", "state": "observed", "columns_match": False}]
    assert "mismatch: reporting.v_daily_kpis" in next(x["basis"] for x in drift["claims"] if x["claim"] == "reporting_view_columns")
    with pytest.raises(c.CatalogError):
        c.publication_evidence(cat, observation(version, views={"silver.orders": ("order_id",)}))


# ------------------------------------------------------- sensitivity & scope

def test_catalog_contains_no_infrastructure_secrets_or_private_relations(cat):
    dump = c.dump_snapshot(cat).decode()
    for pattern in (r"[A-Za-z]:\\", r"\\\\", r"/Users/", r"postgres(ql)?://", r"(?i)password", r"(?i)secret", r"(?i)token",
                    r"datapilot_(api|dbt|loader)", r"\bcandidate\.", r"\bpublished\.", r"\bsilver\.\w+\.\w+"):
        assert not re.search(pattern, dump), pattern
    assert {o.id for o in cat.objects if o.serving_relation} == set(c.OBSERVABLE)
    assert all(not Path(e.source).is_absolute() for o in cat.objects for e in o.evidence)
    assert all(not Path(e.source).is_absolute() for edge in cat.edges for e in edge.evidence)


# ------------------------------------------------ DP-06A-I corrections

RELATIONS = {"reporting.v_dataset": "gold.v_dataset", "reporting.v_daily_kpis": "gold.v_daily_kpis",
             "reporting.v_daily_category_sales": "gold.v_daily_category_sales"}


def test_observable_mapping_is_exact_and_immutable(cat):
    assert dict(c.OBSERVABLE) == RELATIONS
    with pytest.raises(TypeError):
        c.OBSERVABLE["reporting.v_extra"] = "gold.v_extra"
    assert {o.id: o.serving_relation for o in cat.objects if o.observable} == RELATIONS


@pytest.mark.parametrize("object_id, relation", [
    ("reporting.v_dataset", "gold.v_other"), ("reporting.v_dataset", "gold.v_daily_kpis"),  # pattern-valid but wrong / swapped
    ("reporting.v_daily_kpis", "silver.orders"), ("reporting.v_daily_kpis", "gold.v_daily_kpis\n"),
    ("reporting.v_daily_category_sales", "published.daily_category_sales"), ("reporting.v_daily_category_sales", None)])
def test_tampered_serving_relation_is_rejected_even_with_a_recomputed_hash(cat, object_id, relation):
    forged = rehash(cat, objects=swap(cat, "objects", object_index(cat, object_id), serving_relation=relation).objects)
    assert forged.catalog_version == c.catalog_hash(forged)  # the checksum alone would accept it
    with pytest.raises(c.CatalogError, match="Observable allowlist"):
        c.load_snapshot(c.canonical(forged) + b"\n")


def test_extra_or_missing_observable_objects_are_rejected(cat):
    index = object_index(cat, "reporting.v_dataset")
    for changes in ({"observable": False}, {"id": "reporting.v_zzz", "name": "v_zzz"}):
        forged = rehash(cat, objects=swap(cat, "objects", index, **changes).objects)
        with pytest.raises(c.CatalogError):
            c.load_snapshot(c.canonical(forged) + b"\n")
    other = object_index(cat, "silver.orders")
    forged = rehash(cat, objects=swap(cat, "objects", other, observable=True, serving_relation="gold.v_dataset").objects)
    with pytest.raises(c.CatalogError, match="Observable allowlist"):
        c.load_snapshot(c.canonical(forged) + b"\n")


def test_adapter_takes_relations_only_from_the_trusted_mapping(cat, monkeypatch):
    """Even a catalog that bypassed validation cannot steer the adapter to another relation."""
    from contextlib import contextmanager
    from types import SimpleNamespace

    from backend import catalog_http, main

    queried = []

    class Db:
        def execute(self, query):
            queried.append(query.as_string().split("FROM ")[1].split(" LIMIT")[0])
            return SimpleNamespace(description=[SimpleNamespace(name="x")])

    @contextmanager
    def snapshot():
        yield Db(), {"dataset_version": "x", "source": "synthetic", "published_at": datetime(2020, 1, 1, tzinfo=UTC),
                     "coverage_start": date(2020, 1, 1), "coverage_end": date(2020, 1, 2)}

    monkeypatch.setattr(main, "snapshot", snapshot)
    index = object_index(cat, "reporting.v_dataset")
    hostile = cat.model_copy(update={"objects": swap(cat, "objects", index, serving_relation='silver"."orders').objects})
    catalog_http.observe_snapshot(hostile)()
    assert sorted(queried) == sorted(f'"{r.split(".")[0]}"."{r.split(".")[1]}"' for r in RELATIONS.values())


@pytest.mark.parametrize("version", [
    "", " ", "\n", "synthetic-{a}-{r}\n", " synthetic-{a}-{r}", "synthetic-{a}-{r} ", "synthetic-{a}-{r}\r\n", "synthetic-{a}-{r}\x00",
    "\nsynthetic-{a}-{r}", "synthetic-{a}-{r}-extra", "synthetic--{r}", "synthetic-{a}", "SYNTHETIC-{a}-{r}",
    "synthetic-{a}-{r}\u2028", "synthetic-{A}-{r}", "synthetic\n-{a}-{r}"])
def test_dataset_identity_requires_a_full_string_match(cat, version):
    a, r = "a" * 64, "b" * 64
    version = version.format(a=a, r=r, A=a.upper())
    result = c.publication_evidence(cat, observation(version, source="synthetic"))
    assert result["identity"]["status"] == "malformed" and result["definitions"] == "unknown"
    assert "verified" not in statuses(result).values()
    assert c.identity(observation(f"synthetic-{a}-{r}"))[0] == "recognized"  # the well-formed control still passes


def test_truncation_reports_edge_only_limits(cat, monkeypatch):
    nodes, edges, _, truncated = c.lineage(cat, "metric.gmv_brl", "upstream", 4)
    assert len(edges) > 3 and not truncated
    monkeypatch.setattr(c, "MAX_LINEAGE_EDGES", 3)
    nodes_capped, edges_capped, _, truncated = c.lineage(cat, "metric.gmv_brl", "upstream", 4)
    assert len(nodes_capped) == len(nodes) and len(edges_capped) == 3 and truncated  # nodes fit; only edges were cut
    _, _, _, whole = c.lineage(cat)
    assert whole  # the full graph has 79 edges > 3
    monkeypatch.setattr(c, "MAX_LINEAGE_EDGES", len(edges))
    assert not c.lineage(cat, "metric.gmv_brl", "upstream", 4)[3]  # exactly at the limit is not truncated
