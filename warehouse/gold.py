"""Validate an isolated batch and atomically replace the private reporting snapshot."""

import argparse
import hashlib
import json
import shutil
import subprocess
import tempfile
from pathlib import Path

from psycopg import sql

from backend import quality, quality_collect
from warehouse.gold_validation import verify_publication
from warehouse.silver import locked_batch

MODELS = ("dim_date", "dim_customer", "dim_product", "dim_seller", "fct_orders",
          "fct_order_items", "fct_order_payments", "daily_kpis", "daily_category_sales")


def revision():
    root = Path(__file__).parent
    digest = hashlib.sha256()
    for path in sorted([Path(__file__), root / "gold.sql", root / "gold_validation.py", *root.glob("dbt/**/*.sql"),
                        *root.glob("dbt/**/*.yml")]):
        digest.update(path.relative_to(root).as_posix().encode() + b"\0" + path.read_bytes() + b"\0")
    return digest.hexdigest()


def replace_snapshot(db, batch_id, version, source, results):
    # Fence any dbt worker that outlived its original lock connection.
    models = Path(__file__).parent / "dbt" / "models"
    expected = {p.stem for p in models.rglob("*.sql")}
    built = {r["unique_id"].split(".")[-1] for r in results["results"] if r["unique_id"].startswith("model.")}
    passed = {r["unique_id"].split(".")[-1] for r in results["results"] if r["status"] == "pass"}
    if (built != expected or not {"grains", "rollups", "daily", "cohorts", "reconciled", "reviews"} <= passed
            or any(r["status"] not in ("success", "pass") for r in results["results"])):
        raise ValueError("Incomplete candidate build")
    for name in sorted(built):
        db.execute(sql.SQL("LOCK TABLE candidate.{} IN SHARE MODE").format(sql.Identifier(name)))
        if db.execute("SELECT obj_description(to_regclass(%s), 'pg_class')",
                      (f"candidate.{name}",)).fetchone()[0] != results["metadata"]["invocation_id"]:
            raise ValueError("Candidate build changed")
    if db.execute("SELECT DISTINCT batch_id FROM candidate.orders").fetchall() != [(batch_id,)]:
        raise ValueError("Wrong or empty candidate batch")

    for name in MODELS:
        table = sql.Identifier(name)
        if not name.startswith("daily_"):
            db.execute(sql.SQL("CREATE TABLE IF NOT EXISTS published.{0} (LIKE candidate.{0})").format(table))
        # DELETE preserves previous rows for readers using an older MVCC snapshot.
        db.execute(sql.SQL("DELETE FROM published.{}").format(table))
        columns = db.execute(sql.SQL("SELECT * FROM published.{} LIMIT 0").format(table)).description
        names = sql.SQL(", ").join(sql.Identifier(c.name) for c in columns)
        db.execute(sql.SQL("INSERT INTO published.{0} SELECT {1} FROM candidate.{0}").format(table, names))
    db.execute("DELETE FROM published.dataset")
    db.execute("""
        INSERT INTO published.dataset (batch_id, dataset_version, source, coverage_start, coverage_end)
        SELECT %s, %s, %s, min(date), max(date) + 1 FROM published.dim_date
    """, (batch_id, version, source))


def expected_inventory():
    """The approved check and model inventory (regenerate: python -m backend.quality_collect --manifest M --catalog C
    --out warehouse/quality_inventory.json). A CI test compares it with a real `dbt parse` of the project."""
    return quality.load_inventory((Path(__file__).parent / "quality_inventory.json").read_bytes())


def retain_quality(db, batch_id, version, rev, results, run_results, manifest):
    """Inside the publication transaction, after verify_publication: validate this invocation's artifacts, require them
    to be ELIGIBLE and store them with the dataset. Any failure raises and rolls the whole publication back."""
    # candidate.reconciliation was locked (SHARE MODE) and fenced to this invocation by replace_snapshot.
    rows = db.execute("SELECT source_file, row_count, bronze_count, retained, reconciled "
                      "FROM candidate.reconciliation ORDER BY source_file").fetchall()
    identity = quality_collect.Identity(dataset_version=version, batch_id=batch_id,
                                        invocation_id=results["metadata"]["invocation_id"], definitions_revision=rev)
    # verify_publication returned, so every publisher gate holds; they are recorded only now, never earlier.
    gates = {f"dq.gate.{name}": True for name in quality_collect.GATES}
    inventory, evidence, record = quality_collect.prepare(run_results, manifest, identity, gates, rows,
                                                           expected_inventory())
    db.execute("DELETE FROM published.quality_evidence")
    db.execute("""
        INSERT INTO published.quality_evidence (dataset_version, schema_version, inventory_digest, evidence_digest, record)
        VALUES (%s, %s, %s, %s, %s)
    """, (evidence.dataset_version, quality.SCHEMA_VERSION, inventory.inventory_digest, evidence.evidence_digest,
          record.decode("utf-8")))
    # Read back through the same transaction: the stored text must reload to the same eligible evidence.
    stored = db.execute("""
        SELECT q.record, q.dataset_version, q.evidence_digest FROM published.quality_evidence q
        JOIN published.dataset d USING (dataset_version) WHERE d.batch_id = %s AND d.dataset_version = %s
    """, (batch_id, version)).fetchall()
    if len(stored) != 1 or stored[0][1:] != (version, evidence.evidence_digest) or stored[0][0].encode("utf-8") != record:
        raise ValueError("Quality evidence does not match the published dataset")
    if quality.load_record(stored[0][0])[1].evidence_digest != evidence.evidence_digest:
        raise ValueError("Stored quality evidence does not reload")


def require_retention(db):
    if db.execute("SELECT to_regclass('published.quality_evidence')").fetchone()[0] is None:
        raise RuntimeError("Quality evidence retention is not installed; apply infra/quality.sql after infra/gold.sql")


def publish(batch_id, source):
    with locked_batch(batch_id) as (db, archive, env):
        rev = revision()
        version = f"{source}-{archive}-{rev}"
        if db.execute("SELECT 1 FROM published.dataset WHERE dataset_version = %s AND batch_id = %s",
                      (version, batch_id)).fetchone():
            return "already_published"
        require_retention(db)
        env["DP_SCHEMA"] = "candidate"
        # A fresh target directory per invocation: the artifacts read below can only come from this dbt run.
        target = tempfile.mkdtemp(prefix="dp-gold-")
        env["DBT_TARGET_PATH"] = target
        try:
            subprocess.run(["dbt", "build", "--vars", f"batch_id: {batch_id}"], env=env, check=True)
            run_results = quality_collect.read_bounded(Path(target) / "run_results.json", quality_collect.MAX_RUN_RESULTS)
            manifest = quality_collect.read_bounded(Path(target) / "manifest.json", quality_collect.MAX_MANIFEST)
        finally:
            shutil.rmtree(target, ignore_errors=True)
        results = json.loads(run_results)
        with db.transaction():
            replace_snapshot(db, batch_id, version, source, results)
            verify_publication(db)
            retain_quality(db, batch_id, version, rev, results, run_results, manifest)
        return "published"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("batch_id", type=int)
    parser.add_argument("source", choices=("olist", "synthetic"))
    args = parser.parse_args()
    print(publish(args.batch_id, args.source))
