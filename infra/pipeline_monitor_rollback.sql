\set ON_ERROR_STOP on
-- DP-06D Phase 3 independent rollback. Run as the bootstrap superuser with ON_ERROR_STOP. Removes ONLY the three monitoring
-- views (and with them the API role's three SELECT grants). The pipeline ledger, the publication fence, every attributed
-- publication, every role and every Phase 1a privilege are untouched. There is no CASCADE: if something unexpected depends
-- on a view, the statement fails and nothing is dropped.
--
-- Dependency order for a later FULL pipeline rollback (docs/DP06D.md section 10): run THIS script first, then the Phase 1a
-- rollback. Reversed, `DROP SCHEMA pipeline CASCADE` would silently drop these views too (they depend on the pipeline
-- tables); that is harmless but unrecorded, which is why the order is documented. Idempotent: a second run is a no-op.
BEGIN;
DROP VIEW IF EXISTS gold.v_pipeline_status, gold.v_pipeline_attempts, gold.v_pipeline_runs;
COMMIT;
