"""DP-06A build-time catalog generation: repository source inspection -> validated canonical snapshot.

Supported grammar (anything else is reported in `unresolved` or fails generation; it never disappears silently):
- dbt models: `ref('m')`, `ref("m")`, `ref('<this project>', 'm')`, `source('bronze', 't')` with literal arguments,
  after removing Jinja `{# #}` and SQL `--` / `/* */` comments. Versioned refs, external-package refs and dynamic
  arguments are unresolved. A `ref(var)` is resolved only inside `{% for var, _ in d.items() %}` over a literal
  `{% set d = {'k': 'v', ...} %}` dictionary.
- Project macros (macros/*.sql) are expanded one level at a time (depth <= 4) for their own literal ref/source calls;
  calls to anything else (unknown macros, run_query, adapter, ...) are unresolved.
- Dependencies inside any other `{% if %}`, `{% for %}`, `{% macro %}`, `{% call %}` block are `conditional`
  (possible), the rest are `static`. Neither is evidence that a transformation ran.
- DDL: plain `CREATE TABLE s.t (...)` and `CREATE [OR REPLACE] VIEW s.v AS select <names or "expr as alias"> from
  s.t;`. Any other CREATE TABLE/VIEW form, a duplicate relation, or a view with joins/filters fails generation.
Not inspected: dbt singular tests, seeds, snapshots, exposures, column-level lineage.
"""

import argparse
import ast
import bisect
import hashlib
import json
import re
import sys
from pathlib import Path

import yaml

from backend import copilot_catalog
from backend.catalog import (SCHEMA_VERSION, Catalog, CatalogError, CatalogObject, Column, Definition, Edge,
                             Evidence, Grain, Key, MetricInput, MetricProvenance, OBSERVABLE, Relationship, STATIC_TIERS,
                             Unavailable, Unresolved, canonical, catalog_hash, dump_snapshot, tier_of, validate)

ROOT = Path(__file__).resolve().parents[1]
DM, SL = "docs/DATA_MODEL.md", "docs/BACKEND_SILVER.md"
MACRO_DEPTH = 4
BUILTINS = {"ref", "source", "var", "config", "env_var", "is_incremental", "int", "str", "range", "len", "length", "tojson"}


# ---------------------------------------------------------------- file access

def read(root, rel):
    """LF-normalized text so Windows checkouts hash like the Linux publisher image."""
    return (Path(root) / rel).read_bytes().replace(b"\r\n", b"\n").decode("utf-8")


def source_revision(root=ROOT):
    """Normalized-LF mirror of warehouse.gold.revision() over the repository layout (infra/gold.sql plays
    warehouse/gold.sql inside the publisher image). Parity with the real function is asserted in tests for LF
    content. This is a canonical-source revision, not a byte comparison with an unknown publisher image: the real
    function hashes raw bytes, so a CRLF worktree built into an image yields a different value."""
    root = Path(root)
    wh = root / "warehouse"
    files = {"gold.py": wh / "gold.py", "gold.sql": root / "infra/gold.sql", "gold_validation.py": wh / "gold_validation.py"}
    for pattern in ("dbt/**/*.sql", "dbt/**/*.yml"):
        files.update({p.relative_to(wh).as_posix(): p for p in wh.glob(pattern)})
    digest = hashlib.sha256()
    for rel in sorted(files):
        digest.update(rel.encode() + b"\0" + files[rel].read_bytes().replace(b"\r\n", b"\n") + b"\0")
    return digest.hexdigest()


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def literal(root, rel, name):
    try:
        for node in ast.parse(read(root, rel)).body:
            if isinstance(node, ast.Assign) and any(getattr(t, "id", None) == name for t in node.targets):
                return ast.literal_eval(node.value)
    except (SyntaxError, ValueError) as exc:
        raise CatalogError(f"Cannot read {name} from {rel}: {type(exc).__name__}") from None
    raise CatalogError(f"{name} not found in {rel}")


def py_strings(root, rel):
    """String constants of a Python file, so statement checks ignore comments and unused code text."""
    return [n.value for n in ast.walk(ast.parse(read(root, rel))) if isinstance(n, ast.Constant) and isinstance(n.value, str)]


# ------------------------------------------------------------------ SQL / DDL

JINJA_COMMENT = re.compile(r"\{#.*?#\}", re.S)
SQL_TOKEN = re.compile(r"'(?:[^']|'')*'|--[^\n]*|/\*.*?\*/", re.S)


def strip_comments(text):
    text = JINJA_COMMENT.sub(" ", text)
    return SQL_TOKEN.sub(lambda m: m.group(0) if m.group(0)[0] == "'" else " ", text)


def split_top(text):
    """Split on commas outside parentheses and quotes."""
    parts, depth, current, quote = [], 0, "", None
    for ch in text:
        if quote:
            quote = None if ch == quote else quote
        elif ch in "'\"":
            quote = ch
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        if ch == "," and depth == 0 and not quote:
            parts.append(current.strip())
            current = ""
        else:
            current += ch
    return [p for p in parts + [current.strip()] if p]


TABLE_STMT = re.compile(r"\bCREATE\s+(?:UNLOGGED\s+|TEMP(?:ORARY)?\s+)?TABLE\b", re.I)
VIEW_STMT = re.compile(r"\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+|MATERIALIZED\s+)?(?:RECURSIVE\s+)?VIEW\b", re.I)


def parse_ddl(sql, path):
    """(tables, views) from supported DDL; fail generation if any CREATE statement is not understood."""
    sql = strip_comments(sql)
    tables, views = {}, {}
    for match in re.finditer(r"CREATE TABLE (?:IF NOT EXISTS )?(\w+\.\w+) \((.*?)\n?\);", sql, re.S):
        name, columns, key = match.group(1), [], None
        if name in tables:
            raise CatalogError(f"Duplicate table {name} in {path}")
        for item in split_top(match.group(2)):
            if re.match(r"(PRIMARY KEY|FOREIGN KEY|CHECK|UNIQUE|CONSTRAINT)\b", item):
                pk = re.match(r"PRIMARY KEY \(([^)]*)\)", item)
                key = tuple(c.strip() for c in pk.group(1).split(",")) if pk else key
                continue
            column, rest = item.split(None, 1)
            data_type = re.split(r"\s+(?:NOT|DEFAULT|PRIMARY|CHECK|REFERENCES|GENERATED|UNIQUE)\b", rest)[0].strip()
            columns.append((column, data_type))
            if "PRIMARY KEY" in rest:
                key = (column,)
            ref = re.search(r"REFERENCES (\w+\.\w+)(?:\s*\((\w+)\))?", rest)
            if ref:
                columns[-1] += (ref.group(1), ref.group(2) or column)
        tables[name] = (columns, key)
    for m in re.finditer(r"CREATE (?:OR REPLACE )?VIEW (\w+\.\w+) AS\s*select (.*?)\s+from (\w+\.\w+);", sql, re.S | re.I):
        if m.group(1) in views:
            raise CatalogError(f"Duplicate view {m.group(1)} in {path}")
        names = []
        for item in split_top(m.group(2)):
            alias = re.search(r"\sas\s+(\w+)\s*$", item, re.I)
            if alias:
                names.append(alias.group(1))
            elif re.fullmatch(r"\w+", item):
                names.append(item)
            else:
                raise CatalogError(f"Unsupported view column expression in {m.group(1)}: {item[:40]}")
        views[m.group(1)] = (tuple(names), m.group(3))
    if len(TABLE_STMT.findall(sql)) != len(tables) or len(VIEW_STMT.findall(sql)) != len(views):
        raise CatalogError(f"Unsupported CREATE TABLE or VIEW form in {path}")
    return tables, views


# ----------------------------------------------------------------- dbt / Jinja

TAG = re.compile(r"\{%-?\s*(\w+)\b(.*?)-?%\}", re.S)
EXPR = re.compile(r"\{\{(.*?)\}\}", re.S)
CALL = re.compile(r"(?<![\w.])(\w+)\s*\(")
MACRO = re.compile(r"\{%-?\s*macro\s+(\w+)\s*\(([^)]*)\)\s*-?%\}(.*?)\{%-?\s*endmacro\s*-?%\}", re.S)
CLOSERS = {"endif": "if", "endfor": "for", "endmacro": "macro", "endcall": "call", "endfilter": "filter",
           "endset": "set", "endwith": "with"}
OPENERS = {"if", "for", "macro", "call", "filter", "with"}
DICT_BODY = re.compile(r"^\s*(\w+)\s*=\s*\{(.*)\}\s*$", re.S)
DICT_ENTRY = re.compile(r"\s*'(\w+)'\s*:\s*'[^']*'\s*(?:,|$)")
LOOP_BODY = re.compile(r"^\s*(\w+)\s*,\s*\w+\s+in\s+(\w+)\.items\(\)\s*$")


def literal_dict(body):
    """Keys of a `{'k': 'v', ...}` literal, or None if it is anything else."""
    keys, pos = [], 0
    body = body.strip()
    while pos < len(body):
        m = DICT_ENTRY.match(body, pos)
        if not m:
            return None
        keys.append(m.group(1))
        pos = m.end()
    return keys


def balanced(text, start):
    """Index after the parenthesis that closes the one at text[start - 1]."""
    depth, quote = 1, None
    for i in range(start, len(text)):
        ch = text[i]
        if quote:
            quote = None if ch == quote else quote
        elif ch in "'\"":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i
    return None


def classify(arg):
    arg = arg.strip()
    text = re.fullmatch(r"(['\"])([^'\"]*)\1", arg)
    if text:
        return "str", text.group(2)
    kw = re.fullmatch(r"(\w+)\s*=\s*.+", arg, re.S)
    if kw:
        return "kw", kw.group(1)
    if re.fullmatch(r"[A-Za-z_]\w*", arg):
        return "name", arg
    return "expr", arg


class Analysis:
    def __init__(self, macros, project, depth=0, in_macro=False):
        self.macros, self.project, self.depth, self.in_macro = macros, project, depth, in_macro
        self.deps, self.unresolved = [], []  # (kind, target, conditional, via) / (expression, reason)

    def bad(self, expr, reason):
        self.unresolved.append((expr, reason))

    def call(self, name, raw, stack, conditional):
        args = [classify(a) for a in split_top(raw)]
        shown = f"{name}({raw.strip()[:60]})"
        if name == "ref":
            kinds = [k for k, _ in args]
            if "kw" in kinds:
                return self.bad(shown, "Versioned or keyword ref is not supported.")
            if kinds == ["str"]:
                return self.deps.append(("ref", args[0][1], conditional, None))
            if kinds == ["str", "str"]:
                if args[0][1] == self.project:
                    return self.deps.append(("ref", args[1][1], conditional, None))
                return self.bad(shown, "Ref to an external package is not supported.")
            if kinds == ["name"]:
                loop = next((b for b in reversed(stack) if b.get("var") == args[0][1]), None)
                if loop:
                    return [self.deps.append(("ref", k, conditional, None)) for k in loop["keys"]]
                return self.bad(shown, "Dynamic ref is not a loop over a literal dictionary.")
            return self.bad(shown, "Ref arguments are not literals.")
        if name == "source":
            if [k for k, _ in args] == ["str", "str"]:
                return self.deps.append(("source", f"{args[0][1]}.{args[1][1]}", conditional, None))
            return self.bad(shown, "Source arguments are not literals.")
        if name in BUILTINS:
            return None
        if name in self.macros:
            if self.depth >= MACRO_DEPTH:
                return self.bad(shown, "Macro nesting is too deep.")
            inner = Analysis(self.macros, self.project, self.depth + 1, True)
            inner.run(self.macros[name]["body"], f"macro {name}")
            via = f"{name}({', '.join(v for k, v in args if k == 'str')})"
            self.deps += [(k, t, conditional or c, v or via) for k, t, c, v in inner.deps]
            self.unresolved += [(e, f"In macro {name}: {r}") for e, r in inner.unresolved]
            return None
        return self.bad(shown, "Unsupported function or macro.")

    def run(self, text, label):
        text = strip_comments(text)
        dicts, stack, items = {}, [], []
        items += [(m.start(), "tag", m) for m in TAG.finditer(text)] + [(m.start(), "expr", m) for m in EXPR.finditer(text)]
        for _, kind, m in sorted(items, key=lambda i: i[0]):
            if kind == "tag":
                name, body = m.group(1), m.group(2)
                if name == "macro":
                    stack.append({"name": "macro"})
                    continue
                self.scan(body, stack)
                if name in CLOSERS:
                    if not stack or stack[-1]["name"] != CLOSERS[name]:
                        self.bad(m.group(0)[:40], "Unbalanced Jinja block.")
                    else:
                        stack.pop()
                elif name == "set" and "=" not in body.split("%")[0]:
                    stack.append({"name": "set"})
                elif name == "set":
                    entry = DICT_BODY.match(body)
                    keys = literal_dict(entry.group(2)) if entry else None
                    if keys is not None:
                        dicts[entry.group(1)] = keys
                elif name in OPENERS:
                    block = {"name": name}
                    loop = LOOP_BODY.match(body) if name == "for" else None
                    if loop and loop.group(2) in dicts:
                        block.update(var=loop.group(1), keys=dicts[loop.group(2)])
                    stack.append(block)
            else:
                self.scan(m.group(1), stack)
        if stack:
            self.bad(label, "Unclosed Jinja block.")

    def scan(self, code, stack):
        conditional = any(b["name"] != "for" or "keys" not in b for b in stack)
        pos = 0
        while True:
            m = CALL.search(code, pos)
            if not m:
                return
            end = balanced(code, m.end())
            if end is None:
                return self.bad(m.group(0), "Unbalanced call.")
            self.call(m.group(1), code[m.end():end], stack, conditional)
            pos = m.end()


def load_macros(root):
    macros = {}
    for path in sorted((Path(root) / "warehouse/dbt/macros").glob("*.sql")):
        for m in MACRO.finditer(strip_comments(read(root, path.relative_to(root)))):
            if m.group(1) in macros:
                raise CatalogError(f"Duplicate macro {m.group(1)}")
            macros[m.group(1)] = {"body": m.group(3), "path": path.relative_to(root).as_posix()}
    return macros


# ------------------------------------------------------------ curated metadata
# Descriptions and grains cannot be derived from code. They are the only hand-written metadata; tests check that
# every object is covered and that keys agree with dbt uniqueness tests and DDL primary keys.
CURATED = {
    "bronze.batches": ("Ledger of ingestion attempts with archive SHA-256 and status.", "One row per ingestion batch", DM),
    "bronze.files": ("Per-batch source file ledger with loaded row counts.", "One row per batch and source file", DM),
    "bronze.records": ("Parsed CSV data records preserved as text-valued JSON.",
                       "One row per CSV data record, keyed by batch, file and record number", DM),
    "silver.customers": ("Typed order-facing customer records.", "One row per customer_id", DM),
    "silver.geolocation": ("Geolocation preserved at source record grain; ZIP prefixes are nonunique and not joined in v1.",
                           "One row per source record", DM),
    "silver.order_diagnostics": ("Per-order delivery and on-time eligibility flags and payment-versus-merchandise deltas.",
                                 "One row per order", SL),
    "silver.order_items": ("Typed order item lines with exact two-decimal money.", "One row per order item", DM),
    "silver.order_payments": ("Typed payment lines; installments describe the line and do not multiply its value.",
                              "One row per order payment line", DM),
    "silver.order_reviews": ("Typed review candidates at Bronze record grain.", "One row per source review record", DM),
    "silver.orders": ("Typed purchase orders with lifecycle timestamps and issue flags.", "One row per order", DM),
    "silver.products": ("Typed products; source 'lenght' columns renamed.", "One row per product", DM),
    "silver.reconciliation": ("Per-file comparison of the file ledger, raw Bronze counts and retained Silver rows.",
                              "One row per source file", SL),
    "silver.review_diagnostics": ("Review candidates labelled with their selection outcome.",
                                  "One row per source review record", SL),
    "silver.selected_reviews": ("The single valid answered review chosen per order.", "One row per order with a valid review", DM),
    "silver.sellers": ("Typed sellers.", "One row per seller", DM),
    "silver.translations": ("Category translation keyed by Portuguese category.", "One row per Portuguese category", DM),
    "gold.dim_customer": ("Order-facing buyer attributes and internal customer_unique_id.", "One row per order-facing customer_id", DM),
    "gold.dim_date": ("Calendar spine over observed purchase coverage.", "One calendar date", DM),
    "gold.dim_product": ("Product with original category code and English display label; unknown category reserved.",
                         "One row per product_id", DM),
    "gold.dim_seller": ("Seller state.", "One row per seller_id", DM),
    "gold.fct_orders": ("Order facts with item and payment rollups and the selected review score.", "One row per order_id", DM),
    "gold.fct_order_items": ("Item-grain facts with product and seller keys, price and freight.",
                             "One row per (order_id, order_item_id)", DM),
    "gold.fct_order_payments": ("Payment-line facts; installments do not multiply value.",
                                "One row per (order_id, payment_sequential)", DM),
    "gold.daily_kpis": ("Additive daily purchase-cohort sums and denominators.", "One purchase date", DM),
    "gold.daily_category_sales": ("Delivered items and GMV by purchase date and category.",
                                  "One purchase date and category", DM),
    "gold.dataset": ("Singleton release metadata written by the publisher: batch, version, source and coverage.",
                     "One published snapshot", DM),
    "reporting.v_dataset": ("Approved reporting view of the published snapshot identity and coverage.",
                            "One published snapshot", DM),
    "reporting.v_daily_kpis": ("Approved reporting view of additive daily KPI components.", "One purchase date", DM),
    "reporting.v_daily_category_sales": ("Approved reporting view of delivered category sales.",
                                         "One purchase date and category", DM),
}
LOGICAL_KEYS = {  # documented keys without a dbt uniqueness test or DDL primary key
    "silver.order_items": ("order_id", "order_item_id"), "silver.order_payments": ("order_id", "payment_sequential"),
    "silver.order_diagnostics": ("order_id",), "silver.review_diagnostics": ("record_number",),
    "silver.reconciliation": ("source_file",), "gold.dim_date": ("date",), "gold.dim_customer": ("customer_id",),
    "gold.dim_product": ("product_id",), "gold.dim_seller": ("seller_id",), "gold.fct_orders": ("order_id",),
    "gold.fct_order_items": ("order_id", "order_item_id"), "gold.fct_order_payments": ("order_id", "payment_sequential"),
}
UNAVAILABLE_FACETS = (
    Unavailable(facet="column_lineage", reason="No column-level evidence; no dbt manifest or parsed column SQL is retained."),
    Unavailable(facet="execution_history", reason="dbt run results are written to ephemeral container storage and not retained."),
    Unavailable(facet="row_counts", reason="Not observable with the API role and not recorded in the repository."),
    Unavailable(facet="freshness", reason="No pipeline schedule or freshness signal exists yet."),
    Unavailable(facet="silver_candidate_state", reason="Silver and candidate schemas are private scratch space outside API grants."),
    Unavailable(facet="revenue_profit", reason="Costs, taxes, commissions and refunds are absent; only delivered merchandise GMV exists."),
    Unavailable(facet="physical_constraints", reason="Declared primary keys are DDL text; constraints in the database are not observed."),
)


def ev(tier, kind, source):
    return Evidence(tier=tier, kind=kind, source=source)


def metric_docs(root):
    """field -> (label, formula) from docs/METRICS.md rows; category-only rows never override KPI rows."""
    try:
        text = read(root, "docs/METRICS.md")
    except FileNotFoundError:
        return {}
    found = {}
    for row in re.findall(r"^\| (.+?) \| (.+?) \|$", text, re.M):
        fields = re.findall(r"`(\w+)`", row[0])
        label = row[0].rsplit(" / ", 1)[-1] if " / " in row[0] else None
        for field in fields:
            if not row[0].startswith("Category") or field not in found:
                found.setdefault(field, (label, row[1]))
    return found


# --------------------------------------------------------------------- build

def manifest_edges(manifest, ids):
    """(upstream id, downstream id) pairs between models and Bronze sources from a dbt manifest.json.
    `dbt parse` is offline and credential-free; its model dependencies are authoritative for ref/source."""
    pairs = set()
    try:
        for node in manifest["nodes"].values():
            if node["resource_type"] != "model":
                continue
            for dep in node["depends_on"]["nodes"]:
                if dep.startswith("model."):
                    pairs.add((ids[manifest["nodes"][dep]["name"]], ids[node["name"]]))
                elif dep.startswith("source."):
                    source = manifest["sources"][dep]
                    pairs.add((f"{source['source_name']}.{source['name']}", ids[node["name"]]))
                else:
                    raise CatalogError(f"Unsupported manifest dependency {dep}")
    except KeyError as exc:
        raise CatalogError(f"Manifest names an unknown model or source: {exc}") from None
    return pairs

def build_catalog(root=ROOT, strict=False, manifest=None):
    """Inspect the repository and return a validated Catalog. `strict` fails on any unresolved reference;
    `manifest` (a parsed dbt manifest.json) must agree exactly with the extracted model dependencies."""
    root = Path(root)
    bronze_sql, gold_sql = read(root, "infra/bronze.sql"), read(root, "infra/gold.sql")
    tables, views = {}, {}
    for rel, text in (("infra/bronze.sql", bronze_sql), ("infra/gold.sql", gold_sql)):
        t, v = parse_ddl(text, rel)
        if tables.keys() & t.keys() or views.keys() & v.keys():
            raise CatalogError("Relation defined in more than one DDL file")
        tables.update(t)
        views.update(v)
    schema = yaml.safe_load(read(root, "warehouse/dbt/models/schema.yml"))
    project = yaml.safe_load(read(root, "warehouse/dbt/dbt_project.yml"))["name"]
    headers = literal(root, "warehouse/olist.py", "HEADERS")
    published = literal(root, "warehouse/gold.py", "MODELS")
    gold_strings, ingest_strings = py_strings(root, "warehouse/gold.py"), py_strings(root, "warehouse/ingest.py")
    contract = yaml.safe_load(read(root, "contracts/openapi.yaml"))
    macros = load_macros(root)
    objects, edges, unresolved = {}, {}, []

    def add(oid, name, layer, type_, **kw):
        if oid in objects:
            raise CatalogError(f"Duplicate object identifier {oid}")
        curated = CURATED.get(oid)
        objects[oid] = dict(
            id=oid, name=name, layer=layer, type=type_, description=kw.pop("description", curated[0] if curated else None),
            grain=Grain(text=curated[1], tier="documented", source=curated[2]) if curated else kw.pop("grain", None),
            keys=None, columns=None, column_coverage="unavailable", relationships=(), definition=None,
            serving_relation=kw.pop("serving_relation", None), published=kw.pop("published", None),
            observable=oid in OBSERVABLE, metric=None, evidence=[], **kw)

    def link(source, target, kind, evidence, detail=None, dependency="static"):
        key = f"{source}->{target}"
        old = edges.get(key)
        merged = tuple(dict.fromkeys((old.evidence if old else ()) + tuple(evidence)))
        dependency = "static" if "static" in (dependency, old.dependency if old else dependency) else "conditional"
        detail = "; ".join(dict.fromkeys(d for d in ((old.detail if old else None), detail) if d)) or None
        edges[key] = Edge(id=key, source=source, target=target, kind=kind, evidence=merged, tier=tier_of(merged),
                          dependency=dependency, detail=detail)

    def miss(oid, expression, reason, source):
        unresolved.append(Unresolved(object_id=oid, expression=expression, reason=reason, source=source))

    # Source files and Bronze (DDL gives complete columns and declared primary keys).
    for file, header in sorted(headers.items()):
        oid = f"source.{file}"
        add(oid, file, "source", "source_file", description=f"Olist source CSV {file}.",
            grain=Grain(text="One row per CSV data record", tier="documented", source=DM))
        objects[oid]["columns"] = tuple(Column(name=c, data_type=None) for c in header.split(","))
        objects[oid]["column_coverage"] = "complete"
        objects[oid]["evidence"].append(ev("source_inspected", "csv_header", "warehouse/olist.py"))
        for target, stmt in (("bronze.files", "INSERT INTO bronze.files"), ("bronze.records", "COPY bronze.records")):
            if any(re.search(re.escape(stmt) + r"\b", s) for s in ingest_strings):
                link(oid, target, "ingest", [ev("source_inspected", "ingest_code", "warehouse/ingest.py")])
            else:
                miss(target, stmt, "Ingest statement not found; source edge omitted.", "warehouse/ingest.py")
    for name in ("batches", "files", "records"):
        oid = f"bronze.{name}"
        if f"bronze.{name}" not in tables:
            raise CatalogError(f"Missing DDL for {oid}")
        add(oid, name, "bronze", "table")
        columns, key = tables[oid]
        objects[oid].update(columns=tuple(Column(name=c[0], data_type=c[1]) for c in columns), column_coverage="complete",
                            keys=(Key(columns=key, kind="primary_key_constraint", tier="declared", source="infra/bronze.sql"),))
        objects[oid]["evidence"] += [ev("declared", "ddl", "infra/bronze.sql"), ev("documented", "docs", DM)]
        objects[oid]["relationships"] = tuple(
            Relationship(column=c[0], references=c[2], references_column=c[3], tier="declared", source="infra/bronze.sql")
            for c in columns if len(c) > 2)

    # dbt models: ids first (duplicates and orphan schema entries fail), then dependencies.
    model_files = sorted((root / "warehouse/dbt/models").rglob("*.sql"))
    ids = {}
    for path in model_files:
        if path.stem in ids:
            raise CatalogError(f"Duplicate model identifier {path.stem}")
        ids[path.stem] = f"{'gold' if path.parent.name == 'gold' else 'silver'}.{path.stem}"
    declared = {}
    for m in schema["models"]:
        if m["name"] in declared:
            raise CatalogError(f"Duplicate schema.yml model {m['name']}")
        if m["name"] not in ids:
            raise CatalogError(f"schema.yml declares a model without a definition: {m['name']}")
        declared[m["name"]] = m
    declared_sources = {f"{s['name']}.{t['name']}" for s in schema["sources"] for t in s["tables"]}
    for path in model_files:
        rel = path.relative_to(root).as_posix()
        text = read(root, rel)
        oid = ids[path.stem]
        add(oid, path.stem, oid.split(".")[0], "model", published=(path.stem in published) if oid.startswith("gold") else False)
        columns, relationships = [], []
        for col in declared.get(path.stem, {}).get("columns", []):
            tests = []
            for t in col.get("data_tests", []):
                tests.append(t if isinstance(t, str) else next(iter(t)))
                if isinstance(t, dict) and "relationships" in t:
                    args = t["relationships"]["arguments"]
                    target = re.search(r"ref\('(\w+)'\)", args["to"]).group(1)
                    if target not in ids:
                        raise CatalogError(f"schema.yml relationship from {oid} targets unknown model {target}")
                    relationships.append(Relationship(column=col["name"], references=ids[target], references_column=args["field"],
                                                      tier="declared", source="warehouse/dbt/models/schema.yml"))
            columns.append(Column(name=col["name"], data_type=None, tests=tuple(tests)))
        objects[oid].update(columns=tuple(columns) or None, column_coverage="tested_columns_only" if columns else "unavailable",
                            relationships=tuple(relationships), definition=Definition(path=rel, sha256=sha(text)))
        objects[oid]["evidence"].append(ev("source_inspected", "dbt_sql", rel))
        analysis = Analysis(macros, project)
        analysis.run(text, rel)
        for expression, reason in analysis.unresolved:
            miss(oid, expression, reason, rel)
        for kind, target, conditional, via in analysis.deps:
            dep = "conditional" if conditional else "static"
            evidence = [ev("declared", "dbt_macro" if via else f"dbt_{kind}", rel)]
            if kind == "ref" and target in ids:
                link(ids[target], oid, "transform", evidence, via and f"via {via}", dep)
            elif kind == "ref":
                miss(oid, f"ref('{target}')", "Referenced model does not exist; dependency not established.", rel)
            elif target in declared_sources:
                link(f"bronze.{target.split('.')[1]}", oid, "transform", evidence, via and f"via {via}", dep)
            else:
                miss(oid, f"source('{target}')", "Source not declared in schema.yml; dependency not established.", rel)
    for oid, o in objects.items():  # keys: tested uniqueness, DDL constraints and documented keys stay distinct
        if o["type"] != "model":
            continue
        unique = [c.name for c in o["columns"] or () if "unique" in c.tests]
        keys = [Key(columns=(c,), kind="tested_unique", tier="declared", source="warehouse/dbt/models/schema.yml") for c in unique]
        if not keys and oid in LOGICAL_KEYS:
            keys = [Key(columns=LOGICAL_KEYS[oid], kind="logical", tier="documented", source=DM)]
        ddl = tables.get(f"published.{o['name']}") if oid.startswith("gold.") else None
        if ddl:  # published daily tables declare complete columns and a primary key in infra/gold.sql
            o["columns"] = tuple(Column(name=n, data_type=t, tests=()) for n, t, *_ in ddl[0])
            o["column_coverage"] = "complete"
            keys = [Key(columns=ddl[1], kind="primary_key_constraint", tier="declared", source="infra/gold.sql")]
        o["keys"] = tuple(keys) or None
        if oid in CURATED:
            o["evidence"].append(ev("documented", "docs", CURATED[oid][2]))

    # Release metadata table and reporting views.
    add("gold.dataset", "dataset", "gold", "table", published=True)
    if "published.dataset" not in tables:
        raise CatalogError("Missing DDL for published.dataset")
    cols, key = tables["published.dataset"][:2]
    objects["gold.dataset"].update(
        columns=tuple(Column(name=c[0], data_type=c[1]) for c in cols), column_coverage="complete",
        keys=(Key(columns=key, kind="primary_key_constraint", tier="declared", source="infra/gold.sql"),))
    objects["gold.dataset"]["evidence"] += [ev("declared", "ddl", "infra/gold.sql"), ev("source_inspected", "publisher", "warehouse/gold.py")]
    link("bronze.batches", "gold.dataset", "release", [ev("declared", "foreign_key", "infra/gold.sql")], "batch_id references bronze.batches")
    if any(re.search(r"INSERT INTO published\.dataset\b", s) and re.search(r"FROM published\.dim_date\b", s) for s in gold_strings):
        link("gold.dim_date", "gold.dataset", "release", [ev("source_inspected", "publisher", "warehouse/gold.py")],
             "coverage_start and coverage_end come from dim_date")
    else:
        miss("gold.dataset", "INSERT INTO published.dataset", "Publisher statement not found; release edge omitted.", "warehouse/gold.py")
    for view, (names, relation) in sorted(views.items()):
        oid = f"reporting.{view.split('.')[1]}"
        add(oid, view.split(".")[1], "reporting", "view", serving_relation=view)
        base = {c[0]: c[1] for c in tables[relation][0]} if relation in tables else {}
        approved = dict(copilot_catalog.COLUMNS.get(view, ()))
        objects[oid].update(
            columns=tuple(Column(name=n, data_type=approved.get(n) or base.get(n), in_approved_projection=n in approved)
                          for n in names), column_coverage="complete")
        pk = tables[relation][1] if relation in tables else None
        if pk and set(pk) <= set(names):  # a plain projection keeps the underlying key
            objects[oid]["keys"] = (Key(columns=pk, kind="logical", tier="source_inspected", source="infra/gold.sql"),)
        objects[oid]["evidence"] += [ev("declared", "view_ddl", "infra/gold.sql"),
                                     ev("declared", "approved_projection", "backend/copilot_catalog.py"), ev("documented", "docs", DM)]
        name = relation.split(".")[1]
        parent = "gold.dataset" if name == "dataset" else f"gold.{name}"
        if relation.startswith("published.") and parent in objects and (name == "dataset" or name in published):
            link(parent, oid, "serve", [ev("declared", "view_ddl", "infra/gold.sql"), ev("source_inspected", "publisher", "warehouse/gold.py")])
        else:
            miss(oid, relation, "View source is not a published Gold object; dependency not established.", "infra/gold.sql")
    for oid in objects:
        if oid.startswith(("gold.dim_", "gold.fct_", "gold.daily_")) or oid == "gold.dataset":
            objects[oid]["evidence"].append(ev("source_inspected", "publisher_copy", "warehouse/gold.py"))
    approved_views = {f"reporting.{k.split('.')[1]}" for k in copilot_catalog.COLUMNS}
    if approved_views != set(OBSERVABLE) or {o for o in objects if o.startswith("reporting.")} != approved_views:
        raise CatalogError("Reporting views differ from the approved projection allowlist")

    # Metric provenance from the approved catalog, KPI contract and METRICS.md; no calculation is performed.
    docs = metric_docs(root)
    kpis, cat_fields = (set(contract["components"]["schemas"][n]["properties"]) for n in ("Kpis", "Category"))
    view_of = {"categories": "reporting.v_daily_category_sales", "other": "reporting.v_daily_kpis"}
    for key, m in sorted(copilot_catalog.METRICS.items()):
        sources = [] if m.shapes == ("categories",) else [(view_of["other"], "kpi", ((m.numerator, "numerator"), (m.denominator, "denominator")))]
        if key in cat_fields:
            sources.append((view_of["categories"], "category", ((key, "numerator"),)))
        inputs = tuple(MetricInput(column=c, view=v, role=r, shape=s) for v, s, cols in sources for c, r in cols if c)
        missing = [i.column for i in inputs if i.column not in {c.name for c in objects[i.view]["columns"]}]
        label, formula = docs.get(key, (None, None))
        ops = tuple(op for op, fields in (("getSummary", kpis), ("getTimeseries", kpis), ("getCategories", cat_fields)) if key in fields)
        notes = ("Category totals come from reporting.v_daily_category_sales; summary and series from reporting.v_daily_kpis.",) if len(sources) > 1 else ()
        oid = f"metric.{key}"
        add(oid, key, "metric", "metric", description=m.definition,
            grain=Grain(text="Purchase-date cohort (half-open date ranges)", tier="documented", source="docs/METRICS.md"))
        objects[oid]["metric"] = MetricProvenance(
            metric=key, label=label, unit=m.unit, definition=m.definition, documented_formula=formula,
            multiplier=m.multiplier, divisor=m.divisor, inputs=inputs, grain="purchase_date", implemented_in="backend/queries.py",
            null_handling="null when the denominator is zero" if m.denominator else "zero when empty",
            rounding="integer count; never rounded" if m.unit in ("orders", "items") else "half-up to two decimals on the final result only",
            api_operations=ops, notes=notes)
        objects[oid]["evidence"] += [ev("declared", "approved_metric_catalog", "backend/copilot_catalog.py"),
                                     ev("documented", "docs", "docs/METRICS.md")]
        if missing:  # a metric whose declared inputs are absent would be misleading in any form
            raise CatalogError(f"Metric {key} input column(s) {missing} are not in the reporting view")
        for view in sorted({i.view for i in inputs}):
            shape = next(i.shape for i in inputs if i.view == view)
            link(view, oid, "metric_input", [ev("declared", "approved_metric_catalog", "backend/copilot_catalog.py")],
                 f"{shape} shape inputs: " + ", ".join(i.column for i in inputs if i.view == view))

    for o in objects.values():
        o["evidence"] = tuple(dict.fromkeys(o["evidence"]))
        facets = (("grain", o["grain"]),) if o["type"] == "metric" else (
            ("description", o["description"]), ("grain", o["grain"]), ("keys", o["keys"]), ("columns", o["columns"]))
        o["unavailable"] = tuple(f for f, v in facets if v is None)
    body = dict(schema_version=SCHEMA_VERSION, catalog_version="", source_revision=source_revision(root),
                dataset={"name": "Olist Brazilian E-Commerce Public Dataset", "license": "CC BY-NC-SA 4.0",
                         "attribution": "Olist and collaborators", "evidence": f"{DM} (documented)"},
                objects=tuple(CatalogObject(**objects[k]) for k in sorted(objects)), edges=tuple(edges[k] for k in sorted(edges)),
                unresolved=tuple(sorted(unresolved, key=lambda u: (u.object_id, u.expression, u.reason))),
                unavailable=UNAVAILABLE_FACETS)
    draft = Catalog(**body)
    catalog = draft.model_copy(update={"catalog_version": catalog_hash(draft)})
    validate(catalog)
    if manifest is not None:
        names = {o.name: o.id for o in catalog.objects if o.type == "model"}
        expected = manifest_edges(manifest, names)
        found = {(e.source, e.target) for e in catalog.edges if e.kind == "transform"}
        if expected != found:
            raise CatalogError(f"Extracted dependencies differ from the dbt manifest: "
                               f"missing {sorted(expected - found)[:3]}, extra {sorted(found - expected)[:3]}")
    if strict and catalog.unresolved:
        raise CatalogError(f"{len(catalog.unresolved)} unresolved reference(s); first: "
                           f"{catalog.unresolved[0].object_id} {catalog.unresolved[0].expression}")
    return catalog


def main(argv=None):
    parser = argparse.ArgumentParser(description="Generate the canonical DP-06A catalog snapshot (fails on unresolved references).")
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, help="dbt manifest.json (from an offline `dbt parse`) to cross-check")
    args = parser.parse_args(argv)
    manifest = json.loads(args.manifest.read_text(encoding="utf-8")) if args.manifest else None
    catalog = build_catalog(args.root, strict=True, manifest=manifest)
    args.out.write_bytes(dump_snapshot(catalog))
    print(f"catalog_version={catalog.catalog_version} source_revision={catalog.source_revision} "
          f"objects={len(catalog.objects)} edges={len(catalog.edges)}")


if __name__ == "__main__":
    sys.exit(main())
