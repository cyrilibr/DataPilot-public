\set ON_ERROR_STOP on
-- DP-06D Phase 3: the read-only monitoring boundary for the durable pipeline ledger (docs/DP06D_MONITORING.md).
-- Additive and idempotent. Apply AFTER infra/pipeline.sql, as the bootstrap superuser, with ON_ERROR_STOP:
--   docker compose exec -T db psql -U postgres -d datapilot -v ON_ERROR_STOP=1 < infra/pipeline_monitor.sql
-- Order: bronze.sql, silver.sql, gold.sql, quality.sql, pipeline.sql, pipeline_monitor.sql. One transaction: a failure leaves
-- the database exactly as it was. It needs no password, edits no Phase 1a object and never touches a pipeline function,
-- trigger, table or privilege.
--
-- THE BOUNDARY. Three views in schema gold, owned by the superuser exactly like every other gold view, are the ONLY thing
-- the API role may read. The API role gets SELECT on these three views and still holds NOTHING on schema pipeline, on its
-- tables, or on any pipeline function. security_barrier is a defence against predicate leakage, never the authorization:
-- authorization is the absence of every other privilege, which tests/pipeline_monitor_boundary.sql proves.
--
-- WHY NO FUNCTION IS CALLED. PostgreSQL checks the CALLER's EXECUTE privilege on functions used inside a view, and the
-- pipeline functions (including pipeline.supervised) are deliberately executable by nobody but their owner. So the
-- supervision observation is written inline over pg_catalog.pg_locks with the same three conditions pipeline.supervised
-- applies (recorded backend pid, this database, run key (71004, run_id) AND the 62-bit nonce key). Only a three-valued
-- text result leaves the view; the pid, the nonce and every lock row stay inside. pg_locks, pg_database and
-- pg_is_in_recovery are readable/executable by everyone, so no grant is needed or made. tests/pipeline_monitor_boundary.sql
-- checks this expression against pipeline.supervised() for held, absent, wrong-pid and wrong-nonce cases.
--
-- BOUNDED COST. Every view reads at most the 50 newest runs (deterministic ORDER BY run_id DESC LIMIT 50, primary-key order)
-- and their attempts (at most 250 rows); the status view is exactly one row. There is no whole-ledger aggregate: counts and
-- the last success describe that recent window only, and window_truncated says whether older runs exist.
--
-- Rollback (independent, preserves the whole ledger, fence and attributed publications): infra/pipeline_monitor_rollback.sql.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;

DO $$ BEGIN
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
        RAISE EXCEPTION 'Apply infra/pipeline_monitor.sql as the bootstrap superuser';
    END IF;
    IF to_regclass('pipeline.runs') IS NULL OR to_regclass('pipeline.stage_attempts') IS NULL
       OR to_regclass('pipeline.publications') IS NULL OR to_regclass('published.dataset') IS NULL
       OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'datapilot_api') THEN
        RAISE EXCEPTION 'Apply infra/gold.sql and infra/pipeline.sql before infra/pipeline_monitor.sql';
    END IF;
END $$;

-- ------------------------------------------------------------------------------------------------ runs (newest 50)
-- supervision: not_applicable unless the run is running; unknown on a standby (it cannot see the primary's advisory locks);
-- else held / not_held. It is a best-effort observation of one instant, never proof of liveness.
CREATE OR REPLACE VIEW gold.v_pipeline_runs WITH (security_barrier = true) AS
SELECT r.run_id,
       r.source,
       r.state,
       r.outcome,
       r.error_class::text AS error_class,
       r.recovered,
       r.cancel_requested_at,
       r.started_at,
       r.finished_at,
       CASE
           WHEN r.state <> 'running' THEN 'not_applicable'
           WHEN pg_catalog.pg_is_in_recovery() THEN 'unknown'
           WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_locks k
                        WHERE k.locktype = 'advisory' AND k.granted AND k.pid = r.supervisor_pid
                          AND k.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database())
                          AND k.objsubid = 2 AND k.classid = 71004::oid AND k.objid = r.run_id::oid)
                AND EXISTS (SELECT 1 FROM pg_catalog.pg_locks k
                            WHERE k.locktype = 'advisory' AND k.granted AND k.pid = r.supervisor_pid
                              AND k.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database())
                              AND k.objsubid = 1
                              AND ((k.classid::bigint << 32) | k.objid::bigint) = r.supervisor_nonce) THEN 'held'
           ELSE 'not_held'
       END AS supervision,
       p.dataset_version AS published_dataset_version,
       p.published_at AS published_at,
       p.attempt::integer AS publish_attempt,
       -- The COMPLETE identity: a run is the current publication only when version AND published_at both match.
       (p.run_id IS NOT NULL AND EXISTS (SELECT 1 FROM published.dataset d
                                         WHERE d.dataset_version = p.dataset_version AND d.published_at = p.published_at))
           AS is_current_publication
FROM (SELECT * FROM pipeline.runs ORDER BY run_id DESC LIMIT 50) r
LEFT JOIN LATERAL (
    SELECT p.* FROM pipeline.publications p WHERE p.run_id = r.run_id LIMIT 1
) p ON true;

-- ------------------------------------------------------------------------------------------------ attempts of those runs
-- Limit the indexed lookup per run so the planner cannot substitute an all-attempts join.
CREATE OR REPLACE VIEW gold.v_pipeline_attempts WITH (security_barrier = true) AS
SELECT a.run_id,
       a.stage,
       a.attempt::integer AS attempt,
       a.state,
       a.result,
       a.error_class::text AS error_class,
       a.started_at,
       a.finished_at
FROM (SELECT w.run_id FROM pipeline.runs w ORDER BY w.run_id DESC LIMIT 50) w
CROSS JOIN LATERAL (
    SELECT a.* FROM pipeline.stage_attempts a WHERE a.run_id = w.run_id
    LIMIT 5
) a;

-- ------------------------------------------------------------------------------------------------ status (exactly one row)
-- Window figures only. The last success is the newest succeeded run IN THE WINDOW; NULL cannot tell "never" from "older".
-- current_run_id is the window run whose attributed (dataset_version, published_at) equals the current publication.
CREATE OR REPLACE VIEW gold.v_pipeline_status WITH (security_barrier = true) AS
SELECT 'dp06d-m1'::text AS schema_version,
       50 AS window_max,
       w.n::integer AS window_runs,
       ((SELECT count(*) FROM (SELECT 1 FROM pipeline.runs ORDER BY run_id DESC LIMIT 51) t) > 50) AS window_truncated,
       w.running::integer AS runs_running,
       w.succeeded::integer AS runs_succeeded,
       w.failed::integer AS runs_failed,
       w.cancelled::integer AS runs_cancelled,
       w.interrupted::integer AS runs_interrupted,
       w.recovered::integer AS runs_recovered,
       w.last_success AS last_success_finished_at,
       d.dataset_version AS current_dataset_version,
       d.published_at AS current_published_at,
       (SELECT x.run_id
        FROM (SELECT r.run_id FROM pipeline.runs r ORDER BY r.run_id DESC LIMIT 50) x
        WHERE d.dataset_version IS NOT NULL AND (
            SELECT true FROM pipeline.publications p
            WHERE p.run_id = x.run_id AND p.dataset_version = d.dataset_version AND p.published_at = d.published_at
            LIMIT 1
        ) IS TRUE
        ORDER BY x.run_id DESC LIMIT 1) AS current_run_id
FROM (SELECT count(*) AS n,
             count(*) FILTER (WHERE q.state = 'running') AS running,
             count(*) FILTER (WHERE q.state = 'succeeded') AS succeeded,
             count(*) FILTER (WHERE q.state = 'failed') AS failed,
             count(*) FILTER (WHERE q.state = 'cancelled') AS cancelled,
             count(*) FILTER (WHERE q.state = 'interrupted') AS interrupted,
             count(*) FILTER (WHERE q.recovered) AS recovered,
             max(q.finished_at) FILTER (WHERE q.state = 'succeeded') AS last_success
      FROM (SELECT state, recovered, finished_at FROM pipeline.runs ORDER BY run_id DESC LIMIT 50) q) w
LEFT JOIN published.dataset d ON true;

-- ------------------------------------------------------------------------------------------------ grants
-- Bootstrap supplies the intended grant. Unexpected ownership or ACLs abort the whole transaction.
GRANT SELECT ON gold.v_pipeline_runs, gold.v_pipeline_attempts, gold.v_pipeline_status TO datapilot_api;
DO $$
DECLARE
    view_oid regclass;
    owner_oid oid := current_user::regrole;
    api_oid oid := 'datapilot_api'::regrole;
BEGIN
    FOREACH view_oid IN ARRAY ARRAY['gold.v_pipeline_runs'::regclass, 'gold.v_pipeline_attempts'::regclass,
                                   'gold.v_pipeline_status'::regclass] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = view_oid AND c.relowner = owner_oid)
           OR EXISTS (
               SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
               WHERE c.oid = view_oid AND acl.grantee <> owner_oid
                 AND (acl.grantee <> api_oid OR acl.privilege_type <> 'SELECT' OR acl.is_grantable)
           )
           OR EXISTS (
               SELECT 1 FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) acl WHERE a.attrelid = view_oid
           )
           OR NOT has_table_privilege(api_oid, view_oid, 'SELECT')
           OR has_any_column_privilege(api_oid, view_oid, 'INSERT,UPDATE,REFERENCES')
           OR has_table_privilege(api_oid, view_oid, 'DELETE,TRUNCATE,TRIGGER,SELECT WITH GRANT OPTION')
           OR EXISTS (
               SELECT 1 FROM pg_roles r WHERE (r.rolcanlogin OR left(r.rolname, 3) <> 'pg_') AND NOT r.rolsuper AND r.oid <> api_oid
                 AND (has_any_column_privilege(r.oid, view_oid, 'SELECT,INSERT,UPDATE,REFERENCES')
                      OR has_table_privilege(r.oid, view_oid, 'DELETE,TRUNCATE,TRIGGER'))
           ) THEN
            RAISE EXCEPTION 'Unexpected monitoring ownership or privileges on %', view_oid;
        END IF;
    END LOOP;
END $$;
COMMIT;
