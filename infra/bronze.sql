\set ON_ERROR_STOP on
\getenv bootstrap_password POSTGRES_PASSWORD
\getenv loader_password LOADER_PASSWORD
\getenv dbt_password DBT_PASSWORD
\getenv api_password API_PASSWORD

SELECT count(DISTINCT value) = 4
       AND bool_and(length(value) >= 24 AND value NOT LIKE 'replace-with-%') AS valid_passwords
FROM unnest(ARRAY[:'bootstrap_password', :'loader_password', :'dbt_password', :'api_password']) AS value
\gset
\if :valid_passwords
\else
DO $$ BEGIN
    RAISE EXCEPTION 'Set four distinct database passwords of at least 24 characters';
END $$;
\endif

BEGIN;
REVOKE ALL ON DATABASE datapilot FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE ROLE datapilot_loader LOGIN PASSWORD :'loader_password';
CREATE ROLE datapilot_dbt LOGIN PASSWORD :'dbt_password';
CREATE ROLE datapilot_api LOGIN PASSWORD :'api_password';
GRANT CONNECT ON DATABASE datapilot TO datapilot_loader, datapilot_dbt, datapilot_api;
ALTER ROLE datapilot_api SET default_transaction_read_only = on;
ALTER ROLE datapilot_api SET statement_timeout = '2s';

CREATE SCHEMA bronze;

CREATE TABLE bronze.batches (
    batch_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    archive_sha256 text NOT NULL CHECK (archive_sha256 ~ '^[0-9a-f]{64}$'),
    status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz,
    error text,
    CHECK ((status = 'running') = (finished_at IS NULL)),
    CHECK ((status = 'failed') = (error IS NOT NULL))
);
CREATE UNIQUE INDEX one_success_per_archive ON bronze.batches (archive_sha256)
    WHERE status = 'succeeded';

CREATE TABLE bronze.files (
    batch_id bigint NOT NULL REFERENCES bronze.batches (batch_id),
    source_file text NOT NULL,
    row_count bigint NOT NULL DEFAULT 0 CHECK (row_count >= 0),
    PRIMARY KEY (batch_id, source_file)
);

CREATE TABLE bronze.records (
    batch_id bigint NOT NULL,
    source_file text NOT NULL,
    record_number bigint NOT NULL CHECK (record_number >= 1),
    fields jsonb NOT NULL CHECK (jsonb_typeof(fields) = 'object'),
    PRIMARY KEY (batch_id, source_file, record_number),
    FOREIGN KEY (batch_id, source_file) REFERENCES bronze.files (batch_id, source_file)
);

GRANT USAGE ON SCHEMA bronze TO datapilot_loader, datapilot_dbt;
GRANT SELECT ON ALL TABLES IN SCHEMA bronze TO datapilot_dbt;
GRANT SELECT ON bronze.batches, bronze.files TO datapilot_loader;
GRANT INSERT (archive_sha256), UPDATE (status, finished_at, error)
    ON bronze.batches TO datapilot_loader;
GRANT INSERT (batch_id, source_file), UPDATE (row_count) ON bronze.files TO datapilot_loader;
GRANT INSERT ON bronze.records TO datapilot_loader;
COMMIT;
