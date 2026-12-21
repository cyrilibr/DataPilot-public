"""Load one Olist archive atomically into PostgreSQL Bronze."""

import argparse
import json
import sys
from pathlib import Path
from zipfile import BadZipFile, ZipFile

import psycopg
from psycopg.types.json import Jsonb

from warehouse.olist import HEADERS, ArchiveError, archive_sha256, source_records, validate_members

# Dedicated transaction lock for the Bronze loader in this database.
BRONZE_LOCK = 51303736892753


def load_files(connection, batch_id, archive):
    validate_members(archive)
    with connection.cursor() as cursor:
        for name in HEADERS:
            cursor.execute(
                "INSERT INTO bronze.files (batch_id, source_file) VALUES (%s, %s)",
                (batch_id, name),
            )
            count = 0
            with cursor.copy(
                "COPY bronze.records (batch_id, source_file, record_number, fields) FROM STDIN"
            ) as copy:
                for count, fields in source_records(archive, name):
                    copy.write_row((batch_id, name, count, Jsonb(fields)))
            cursor.execute(
                "UPDATE bronze.files SET row_count = %s WHERE batch_id = %s AND source_file = %s",
                (count, batch_id, name),
            )


def database_failure(error):
    return f"Database operation failed (SQLSTATE {error.sqlstate or 'unavailable'})"


def ingest(path: Path):
    # Both hashes and the ZIP reader use the same open file handle.
    with path.open("rb") as stream, psycopg.connect(connect_timeout=5) as connection:
        digest = archive_sha256(stream)
        with connection.transaction():
            connection.execute("SELECT pg_advisory_xact_lock(%s)", (BRONZE_LOCK,))
            existing = connection.execute(
                "SELECT batch_id FROM bronze.batches WHERE archive_sha256 = %s AND status = 'succeeded'",
                (digest,),
            ).fetchone()
            failure = None
            if existing is None:
                batch_id = connection.execute(
                    "INSERT INTO bronze.batches (archive_sha256) VALUES (%s) RETURNING batch_id",
                    (digest,),
                ).fetchone()[0]
                try:
                    # Roll back every file on error, retaining only the failed attempt metadata.
                    with connection.transaction(), ZipFile(stream) as archive:
                        load_files(connection, batch_id, archive)
                        if archive_sha256(stream) != digest:
                            raise ArchiveError("Archive changed during ingestion")
                except ArchiveError as error:
                    failure = str(error)
                except (BadZipFile, OSError):
                    failure = "Cannot read the supplied ZIP archive"
                except psycopg.Error as error:
                    failure = database_failure(error)
                connection.execute(
                    """
                    UPDATE bronze.batches
                    SET status = %s, error = %s, finished_at = clock_timestamp()
                    WHERE batch_id = %s
                    """,
                    ("failed" if failure else "succeeded", failure, batch_id),
                )
            else:
                batch_id = existing[0]

            files = dict(connection.execute(
                "SELECT source_file, row_count FROM bronze.files WHERE batch_id = %s",
                (batch_id,),
            ).fetchall())
    if failure:
        raise ArchiveError(f"Batch {batch_id}: {failure}")
    return {
        "batch_id": batch_id,
        "archive_sha256": digest,
        "status": "already_loaded" if existing else "loaded",
        "file_counts": files,
        "total_rows": sum(files.values()),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    try:
        result = ingest(args.archive)
    except ArchiveError as error:
        print(error, file=sys.stderr)
        return 1
    except OSError:
        print("Cannot open or hash the supplied archive", file=sys.stderr)
        return 1
    except psycopg.Error as error:
        print(database_failure(error), file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
