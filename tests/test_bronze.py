import os
from concurrent.futures import ThreadPoolExecutor

import psycopg
import pytest

from conftest import REVIEWS, TRANSLATION
from warehouse.ingest import ingest
from warehouse.olist import HEADERS, ArchiveError, archive_sha256


def db(user, password_variable):
    return psycopg.connect(user=user, password=os.environ[password_variable], connect_timeout=5)


def dbt():
    return db("datapilot_dbt", "DBT_PASSWORD")


def test_atomic_success_and_repeat_ingestion(make_archive):
    path = make_archive()
    with path.open("rb") as stream:
        digest = archive_sha256(stream)
    with dbt() as connection:
        already_exists = connection.execute(
            "SELECT count(*) FROM bronze.batches WHERE archive_sha256 = %s",
            (digest,),
        ).fetchone()[0] == 1
    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.map(ingest, [path, path])
    repeated = ingest(path)
    assert first["batch_id"] == second["batch_id"] == repeated["batch_id"]
    assert repeated["status"] == "already_loaded"
    expected_statuses = {"already_loaded"} if already_exists else {"loaded", "already_loaded"}
    assert {first["status"], second["status"]} == expected_statuses
    assert repeated["file_counts"] == dict.fromkeys(HEADERS, 1)
    assert repeated["total_rows"] == 9
    with dbt() as connection:
        batch_id = first["batch_id"]
        saved = connection.execute(
            "SELECT source_file, count(*) FROM bronze.records WHERE batch_id = %s GROUP BY 1",
            (batch_id,),
        )
        assert dict(saved.fetchall()) == repeated["file_counts"]
        assert connection.execute(
            "SELECT count(*) FROM bronze.batches WHERE archive_sha256 = %s",
            (first["archive_sha256"],),
        ).fetchone() == (1,)
        assert connection.execute(
            """
            SELECT record_number, fields ->> 'review_comment_title', fields ->> 'review_comment_message'
            FROM bronze.records WHERE batch_id = %s AND source_file = %s
            """,
            (batch_id, REVIEWS),
        ).fetchone() == (1, "", 'Ótimo, "chegou"\r\nNext line')


def test_malformed_final_member_rolls_back_all_files_and_records(make_archive):
    path = make_archive(overrides={TRANSLATION: HEADERS[TRANSLATION] + "\nprivate-field\n"})
    with path.open("rb") as stream:
        digest = archive_sha256(stream)
    with dbt() as connection:
        last_batch_id = connection.execute(
            "SELECT coalesce(max(batch_id), 0) FROM bronze.batches WHERE archive_sha256 = %s",
            (digest,),
        ).fetchone()[0]
    for _ in range(2):
        with pytest.raises(ArchiveError, match=r"Batch \d+: .*field count at record 1") as error:
            ingest(path)
        assert "private-field" not in str(error.value)
    with dbt() as connection:
        batches = connection.execute(
            """
            SELECT batch_id, status, error, finished_at FROM bronze.batches
            WHERE archive_sha256 = %s AND batch_id > %s
            """,
            (digest, last_batch_id),
        ).fetchall()
        assert len(batches) == 2
        for batch_id, status, error, finished_at in batches:
            assert status == "failed"
            assert "record 1" in error and "private-field" not in error
            assert finished_at is not None
            for statement in (
                "SELECT count(*) FROM bronze.files WHERE batch_id = %s",
                "SELECT count(*) FROM bronze.records WHERE batch_id = %s",
            ):
                assert connection.execute(statement, (batch_id,)).fetchone() == (0,)


@pytest.mark.parametrize(
    ("user", "password_variable", "statement"),
    [
        ("datapilot_loader", "PGPASSWORD", "SELECT * FROM bronze.records"),
        ("datapilot_loader", "PGPASSWORD", "DELETE FROM bronze.files"),
        ("datapilot_loader", "PGPASSWORD", "CREATE TABLE public.extra (value int)"),
        ("datapilot_dbt", "DBT_PASSWORD", "UPDATE bronze.files SET row_count = 0"),
        ("datapilot_api", "API_PASSWORD", "SELECT * FROM bronze.records"),
        ("datapilot_api", "API_PASSWORD", "SELECT * FROM bronze.batches"),
        ("datapilot_dbt", "DBT_PASSWORD", "CREATE TEMP TABLE extra (value int)"),
        ("datapilot_loader", "PGPASSWORD", "CREATE TEMP TABLE extra (value int)"),
    ],
)
def test_separate_roles_deny_out_of_scope_access(user, password_variable, statement):
    with db(user, password_variable) as connection:
        with pytest.raises(psycopg.errors.InsufficientPrivilege), connection.transaction(force_rollback=True):
            connection.execute(statement)


def test_api_is_read_only_without_warehouse_or_temp_grants():
    with db("datapilot_api", "API_PASSWORD") as connection:
        assert connection.execute("SHOW transaction_read_only").fetchone() == ("on",)
        assert connection.execute("SHOW statement_timeout").fetchone() == ("2s",)
        assert connection.execute(
            "SELECT has_database_privilege(current_database(), 'CREATE, TEMPORARY')"
        ).fetchone() == (False,)
        assert connection.execute("SELECT has_schema_privilege('bronze', 'USAGE')").fetchone() == (False,)
