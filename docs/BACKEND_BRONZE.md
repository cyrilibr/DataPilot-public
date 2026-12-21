# DP-01 Bronze ingestion

> **Historical milestone record, not setup instructions.** For installation use [INSTALL.md](INSTALL.md). These commands predate Quality evidence, the pipeline ledger and the Lab, and they assume batch `1`. The evidence below is kept unchanged as a record of that milestone.

This checkpoint implements PostgreSQL bootstrap and Bronze ingestion on `feat/backend`, based on approved design commit `472a690`. See [Silver](BACKEND_SILVER.md) for the migration and dbt build.

## Local setup

Run from the root of `DataPilot-backend` with Docker Desktop running. Copy `.env.example` to an ignored local `.env` if one does not exist. Set four distinct password values of at least 24 characters, preferably random hex strings. Set `OLIST_ARCHIVE` to the absolute path of the original ZIP outside the repository. On Windows, use forward slashes in the path. Keep passwords in the local env file and avoid printing the expanded Compose configuration.

```powershell
docker compose -p datapilot-bronze-fixtures up -d --wait db
Get-Content -Raw infra/silver.sql | docker compose -p datapilot-bronze-fixtures exec -T db psql -X -U postgres -d datapilot
Get-Content -Raw infra/gold.sql | docker compose -p datapilot-bronze-fixtures exec -T db psql -X -U postgres -d datapilot
docker compose -p datapilot-bronze-fixtures run --build --rm checks
docker compose -p datapilot-bronze -f compose.yaml -f infra/compose.olist.yaml run --build --rm warehouse
docker compose -p datapilot-bronze -f compose.yaml -f infra/compose.olist.yaml run --rm warehouse
```

The fixture commands run all Pytest tests against synthetic data in a separate database. CI runs the same fixture suite. The warehouse commands load Olist and return the existing batch on repeat with `status: "already_loaded"`. Only the Olist override mounts the ZIP. The bind is read-only and requires the source file to exist. The Docker build allowlist excludes local env files and data.

PostgreSQL uses a named volume on a private Compose network with no published port. Its health check connects over SCRAM as the loader and checks that Bronze is ready. Stop the Olist database with `docker compose -p datapilot-bronze stop db` to keep its data. Role initialization runs on an empty volume. Editing `.env` for an existing volume does not rotate passwords stored in PostgreSQL.

## Load behavior and roles

- Bronze stores one JSON object of original strings per logical CSV record, keyed by batch ID, exact CSV name and one-based record number after the header. Empty strings, leading zeros and quoted multiline fields survive parsing. The batch ledger stores the SHA-256 of the ZIP bytes, timestamps and status. File metadata stores parsed row counts.
- The loader checks the exact CSV names and ordered headers, streams each CSV into PostgreSQL with COPY, and rechecks the ZIP hash before commit. One advisory transaction lock serializes loaders. Successful imports commit together. Malformed input rolls back every file and commits only bounded failure metadata. If the process or connection dies before commit, PostgreSQL rolls back the entire attempt. Re-run the command after correcting the input or restoring connectivity.
- `datapilot_loader` inserts raw records and maintains batch and file metadata. It cannot read raw records or delete rows. `datapilot_dbt` reads Bronze and receives transformation-schema privileges in the next checkpoint. `datapilot_api` has no Bronze access and defaults to read-only transactions with a two-second timeout. Base role credentials are separate, and each has no temporary-table privilege. The PostgreSQL bootstrap account owns schema setup.
- A successful batch keeps raw records even when fields are null-like, duplicate business keys occur or status is unexpected. Silver owns typing, business key checks and referential integrity. The parser rejects structural errors. Neither the loader JSON output nor standard errors print source rows.

Inspect Bronze metadata from the local database container as an operator:

```powershell
docker compose -p datapilot-bronze exec -T db psql -U postgres -d datapilot -c 'SELECT batch_id, archive_sha256, status, finished_at, error FROM bronze.batches ORDER BY batch_id;'
docker compose -p datapilot-bronze exec -T db psql -U postgres -d datapilot -c 'SELECT batch_id, source_file, row_count FROM bronze.files ORDER BY batch_id, source_file;'
```


## Measured validation and handoff

The local Docker run used Python 3.12.16 and PostgreSQL 16.15. Pytest passed all 20 tests. Tests cover exact headers, malformed input, original field values, rollback and error redaction, concurrent and repeat ingestion, and allowed and denied database privileges. Both Compose configurations validated. Git exclusions covered local env files, ZIPs, CSVs and raw/processed data directories. No raw input was extracted.

Batch `1` loaded archive SHA-256 `967e41e04fc306fe604e2a693f488995a8b41e5047418f8a5c8e4abd6deca784`. An independent host CSV scan, the Bronze records and the file ledger agreed on all counts. Record numbers were contiguous within each source file. The second run returned `already_loaded` with batch `1` and the same counts. PostgreSQL still held exactly one batch.

| Source file | Loaded records |
| --- | ---: |
| `olist_customers_dataset.csv` | 99,441 |
| `olist_geolocation_dataset.csv` | 1,000,163 |
| `olist_order_items_dataset.csv` | 112,650 |
| `olist_order_payments_dataset.csv` | 103,886 |
| `olist_order_reviews_dataset.csv` | 99,224 |
| `olist_orders_dataset.csv` | 99,441 |
| `olist_products_dataset.csv` | 32,951 |
| `olist_sellers_dataset.csv` | 3,095 |
| `product_category_name_translation.csv` | 71 |
| **Total** | **1,550,922** |

Live database checks confirmed loader insert access without raw-record reads, dbt read access without writes, no Bronze access for the API, and no TEMP grants for any workload role. The archive mount was read-only. The database ran on an internal network with zero host port bindings and named storage.

Next checkpoint implements Silver typing, uniqueness and reconciliation tests before publishing Gold. This checkpoint validates the workflow locally. GitHub Actions will exercise it on the next authorized push or PR event.
