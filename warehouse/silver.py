"""Serialize rebuilds of the private, single-batch Silver workspace."""

import argparse
import os
from contextlib import contextmanager
import subprocess

import psycopg


@contextmanager
def locked_batch(batch_id):
    password = os.environ.get("DBT_PASSWORD", os.environ["PGPASSWORD"])
    with psycopg.connect(user="datapilot_dbt", password=password, autocommit=True) as db:
        if not db.execute("SELECT pg_try_advisory_lock(71002)").fetchone()[0]:
            raise RuntimeError("Silver or Gold build already running")
        batch = db.execute(
            "SELECT archive_sha256 FROM bronze.batches WHERE batch_id = %s AND status = 'succeeded'",
            (batch_id,),
        ).fetchone()
        if not batch:
            raise ValueError("Expected a successful Bronze batch")
        env = {k: v for k, v in os.environ.items() if "PASSWORD" not in k}
        env["DBT_ENV_SECRET_PASSWORD"] = password
        yield db, batch[0], env


def build(batch_id):
    with locked_batch(batch_id) as (_, _, env):
        env["DP_SCHEMA"] = "silver"
        subprocess.run(
            ["dbt", "build", "--vars", f"batch_id: {batch_id}",
             "--exclude", "path:models/gold", "path:tests/gold"],
            env=env, check=True,
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("batch_id", type=int)
    build(parser.parse_args().batch_id)
