\set ON_ERROR_STOP on
-- DP-06B-I: additive, idempotent retention of publication quality evidence. Apply AFTER infra/gold.sql.
-- Order: bronze.sql, silver.sql, gold.sql, quality.sql. One transaction: a failure leaves the database unchanged.
-- Existing publications keep working and simply have no evidence row ("not retained").
-- Rollback (owner-run, see docs/DP06B_INTEGRATION.md): DROP VIEW gold.v_quality_evidence; DROP TABLE published.quality_evidence;
BEGIN;
-- Evidence is stored as canonical UTF-8 JSON text (not jsonb): the loader validates the exact bytes and digests.
-- ON DELETE CASCADE keeps an older publisher (which only deletes the dataset row) working, and means evidence can
-- never outlive the dataset it describes.
CREATE TABLE IF NOT EXISTS published.quality_evidence (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    dataset_version text UNIQUE NOT NULL REFERENCES published.dataset (dataset_version) ON DELETE CASCADE,
    schema_version text NOT NULL CHECK (schema_version ~ '^dp06b-[0-9]{1,3}$'),
    inventory_digest text NOT NULL CHECK (inventory_digest ~ '^[0-9a-f]{64}$'),
    evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
    record text NOT NULL CHECK (octet_length(record) BETWEEN 2 AND 1048576),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON published.quality_evidence FROM PUBLIC;
-- The publisher may insert and delete (replace) evidence in its publication transaction; nobody updates it.
GRANT SELECT, INSERT, DELETE ON published.quality_evidence TO datapilot_dbt;

CREATE OR REPLACE VIEW gold.v_quality_evidence AS
select dataset_version, schema_version, inventory_digest, evidence_digest, record
from published.quality_evidence;
REVOKE ALL ON gold.v_quality_evidence FROM PUBLIC;
-- The API role reads only this view (owner privileges), never the table; it holds no write privilege.
GRANT SELECT ON gold.v_quality_evidence TO datapilot_api;
COMMIT;
