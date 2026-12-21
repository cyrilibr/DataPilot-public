\set ON_ERROR_STOP on
BEGIN;
CREATE SCHEMA IF NOT EXISTS silver AUTHORIZATION datapilot_dbt;

CREATE OR REPLACE FUNCTION bronze.guard_batch() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.status <> 'running' OR NEW.status = 'running' THEN
        RAISE EXCEPTION 'Invalid batch transition';
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE TRIGGER guard_batch BEFORE UPDATE ON bronze.batches
FOR EACH ROW EXECUTE FUNCTION bronze.guard_batch();

-- Check once per COPY, locking the parent against concurrent finalization.
CREATE OR REPLACE FUNCTION bronze.guard_writes() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    id bigint;
BEGIN
    FOR id IN SELECT DISTINCT batch_id FROM incoming LOOP
        PERFORM 1 FROM bronze.batches WHERE batch_id = id AND status = 'running' FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Batch is closed';
        END IF;
    END LOOP;
    RETURN NULL;
END $$;

CREATE OR REPLACE TRIGGER guard_records AFTER INSERT ON bronze.records
REFERENCING NEW TABLE AS incoming FOR EACH STATEMENT EXECUTE FUNCTION bronze.guard_writes();
CREATE OR REPLACE TRIGGER guard_files AFTER INSERT ON bronze.files
REFERENCING NEW TABLE AS incoming FOR EACH STATEMENT EXECUTE FUNCTION bronze.guard_writes();
CREATE OR REPLACE TRIGGER guard_counts AFTER UPDATE ON bronze.files
REFERENCING NEW TABLE AS incoming FOR EACH STATEMENT EXECUTE FUNCTION bronze.guard_writes();
COMMIT;
