\set ON_ERROR_STOP on
-- DP-06D Phase 3 CI: run as the bootstrap superuser AFTER infra/pipeline_monitor.sql, infra/pipeline.sql and
-- infra/copilot_role.sql. One transaction that is ROLLED BACK, so the ledger and the publication stay as they were:
--   docker compose exec -T db psql -U postgres -d datapilot -v ON_ERROR_STOP=1 < tests/pipeline_monitor_boundary.sql
-- Part 1 pins the catalog: ownership, the exact grants, columns, security_barrier, and that nothing of Phase 1a changed.
-- Part 2 drives the views AS the API role over synthetic ledger rows: supervision against pipeline.supervised(), the complete
-- publication identity, the window caps, and every denied path. security_barrier is never counted as authorization here;
-- every denial below comes from a missing privilege.
BEGIN;

CREATE FUNCTION pg_temp.api_value(stmt text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
    EXECUTE 'SET LOCAL ROLE datapilot_api';
    EXECUTE stmt INTO v;
    EXECUTE 'RESET ROLE';
    RETURN v;
END $$;

CREATE FUNCTION pg_temp.new_run(p_pid integer, p_nonce bigint, p_sha text DEFAULT repeat('7', 64)) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE r integer;
BEGIN
    INSERT INTO pipeline.runs (pipeline, source, archive_sha256, definitions_revision, target_dataset_version, supervisor_pid, supervisor_nonce)
    VALUES ('warehouse_refresh', 'synthetic', p_sha, repeat('c', 64), 'synthetic-' || p_sha || '-' || repeat('c', 64), p_pid, p_nonce)
    RETURNING run_id INTO r;
    RETURN r;
END $$;

CREATE FUNCTION pg_temp.fail_run(p_run integer) RETURNS void LANGUAGE sql AS $$
    UPDATE pipeline.runs SET state = 'failed', error_class = 'internal' WHERE run_id = p_run;
$$;

-- The view's supervision text must equal what Phase 1a's pipeline.supervised() says (held / not held) while the run is running.
CREATE FUNCTION pg_temp.agree(p_run integer, p_expected boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE f boolean := pipeline.supervised(p_run); v text;
BEGIN
    v := pg_temp.api_value(format('SELECT supervision FROM gold.v_pipeline_runs WHERE run_id = %s', p_run));
    IF f IS DISTINCT FROM p_expected OR v IS DISTINCT FROM (CASE WHEN p_expected THEN 'held' ELSE 'not_held' END) THEN
        RAISE EXCEPTION 'supervision mismatch for run %: pipeline.supervised=% view=% expected=%', p_run, f, v, p_expected;
    END IF;
END $$;

-- ------------------------------------------------------------------------------------------------ part 1: catalog
DO $$
DECLARE
    v text;
    role_name text;
    fn oid;
    bad integer;
    api_oid oid := (SELECT oid FROM pg_roles WHERE rolname = 'datapilot_api');
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'datapilot_copilot') THEN
        RAISE EXCEPTION 'Apply infra/copilot_role.sql first: Copilot isolation must be proven, not skipped';
    END IF;
    FOREACH v IN ARRAY ARRAY['gold.v_pipeline_runs', 'gold.v_pipeline_attempts', 'gold.v_pipeline_status'] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = v::regclass AND c.relkind = 'v'
                       AND c.reloptions @> ARRAY['security_barrier=true']
                       AND (SELECT rolsuper FROM pg_roles WHERE oid = c.relowner)) THEN
            RAISE EXCEPTION '% must be a security_barrier view owned by the bootstrap superuser', v;
        END IF;
        IF NOT has_table_privilege('datapilot_api', v, 'SELECT')
           OR has_table_privilege('datapilot_api', v, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
            RAISE EXCEPTION 'datapilot_api must hold exactly SELECT on %', v;
        END IF;
        -- the ACL names the owner and the API role and nobody else, and gives the API role SELECT only
        SELECT count(*) INTO bad FROM pg_class c, aclexplode(c.relacl) a
        WHERE c.oid = v::regclass AND a.grantee NOT IN (c.relowner, api_oid);
        IF bad > 0 OR EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
                              WHERE c.oid = v::regclass AND a.grantee = api_oid AND (a.privilege_type <> 'SELECT' OR a.is_grantable)) THEN
            RAISE EXCEPTION 'Unexpected grantee or privilege on %', v;
        END IF;
        FOREACH role_name IN ARRAY ARRAY['datapilot_loader', 'datapilot_dbt', 'datapilot_copilot', 'datapilot_pipeline'] LOOP
            IF has_table_privilege(role_name, v, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
               OR has_any_column_privilege(role_name, v, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
                RAISE EXCEPTION '% holds a privilege on %', role_name, v;
            END IF;
        END LOOP;
    END LOOP;

    -- exactly the allowlisted columns, in order
    IF (SELECT array_agg(column_name::text ORDER BY ordinal_position) FROM information_schema.columns
        WHERE table_schema = 'gold' AND table_name = 'v_pipeline_runs')
       IS DISTINCT FROM ARRAY['run_id', 'source', 'state', 'outcome', 'error_class', 'recovered', 'cancel_requested_at', 'started_at',
                              'finished_at', 'supervision', 'published_dataset_version', 'published_at', 'publish_attempt', 'is_current_publication']
       OR (SELECT array_agg(column_name::text ORDER BY ordinal_position) FROM information_schema.columns
           WHERE table_schema = 'gold' AND table_name = 'v_pipeline_attempts')
          IS DISTINCT FROM ARRAY['run_id', 'stage', 'attempt', 'state', 'result', 'error_class', 'started_at', 'finished_at']
       OR (SELECT array_agg(column_name::text ORDER BY ordinal_position) FROM information_schema.columns
           WHERE table_schema = 'gold' AND table_name = 'v_pipeline_status')
          IS DISTINCT FROM ARRAY['schema_version', 'window_max', 'window_runs', 'window_truncated', 'runs_running', 'runs_succeeded',
                                 'runs_failed', 'runs_cancelled', 'runs_interrupted', 'runs_recovered', 'last_success_finished_at',
                                 'current_dataset_version', 'current_published_at', 'current_run_id'] THEN
        RAISE EXCEPTION 'A monitoring view exposes other columns than the allowlist';
    END IF;

    -- the API role: exactly seven relations, nothing in schema pipeline, no function
    SELECT count(*) INTO bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f') AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
      AND has_any_column_privilege('datapilot_api', c.oid, 'SELECT');
    IF bad <> 7 THEN
        RAISE EXCEPTION 'datapilot_api reads % relations, expected exactly the 7 gold views', bad;
    END IF;
    IF has_schema_privilege('datapilot_api', 'pipeline', 'USAGE,CREATE') OR has_schema_privilege('datapilot_api', 'gold', 'CREATE') THEN
        RAISE EXCEPTION 'datapilot_api holds a schema privilege it must not hold';
    END IF;
    FOR fn IN SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'pipeline' LOOP
        IF has_function_privilege('datapilot_api', fn, 'EXECUTE') THEN
            RAISE EXCEPTION 'datapilot_api may execute a pipeline function';
        END IF;
    END LOOP;

    -- Phase 1a is untouched: same tables, same function set, no monitoring object inside schema pipeline
    IF (SELECT array_agg(c.relname::text ORDER BY c.relname) FROM pg_class c WHERE c.relnamespace = 'pipeline'::regnamespace
        AND c.relkind IN ('r', 'v', 'm', 'p', 'f')) IS DISTINCT FROM ARRAY['publications', 'runs', 'stage_attempts']
       OR (SELECT array_agg(p.proname::text ORDER BY p.proname) FROM pg_proc p WHERE p.pronamespace = 'pipeline'::regnamespace)
          IS DISTINCT FROM ARRAY['fence_publication', 'forbid_change', 'guard_attempt_insert', 'guard_attempt_update', 'guard_run_update',
                                 'require_read_committed', 'supervised'] THEN
        RAISE EXCEPTION 'The pipeline schema changed';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'published.dataset'::regclass AND t.tgname = 'pipeline_publication_fence'
                   AND t.tgenabled = 'O' AND t.tgdeferrable AND t.tginitdeferred) THEN
        RAISE EXCEPTION 'The publication fence changed';
    END IF;

    -- Copilot: still exactly the three approved relations, and nothing of the ledger
    SELECT count(*) INTO bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f') AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
      AND has_any_column_privilege('datapilot_copilot', c.oid, 'SELECT');
    IF bad <> 3 THEN
        RAISE EXCEPTION 'Copilot role reads % relations, expected exactly the 3 approved views', bad;
    END IF;
END $$;

-- ------------------------------------------------------------------------------------------------ part 2: behaviour as the API role
-- Leftover runs (a failed earlier step) would trip the one-running-run index; settle them inside this rolled-back transaction.
UPDATE pipeline.stage_attempts SET state = 'failed', error_class = 'internal' WHERE state = 'running';
UPDATE pipeline.runs SET state = 'failed', error_class = 'internal' WHERE state = 'running';
DELETE FROM published.dataset;

-- supervision: the same three conditions as pipeline.supervised(), for held and for every way of not holding
DO $$
DECLARE
    r integer;
    n bigint := 8123456789;
    x bigint := 8123456790;
BEGIN
    r := pg_temp.new_run(pg_backend_pid(), n);                                             -- held: right pid, run key, nonce
    PERFORM pg_advisory_lock(71004, r); PERFORM pg_advisory_lock(n);
    PERFORM pg_temp.agree(r, true);
    PERFORM pg_advisory_unlock(71004, r); PERFORM pg_advisory_unlock(n);
    PERFORM pg_temp.agree(r, false);                                                       -- released
    PERFORM pg_temp.fail_run(r);
    IF pg_temp.api_value(format('SELECT supervision FROM gold.v_pipeline_runs WHERE run_id = %s', r)) IS DISTINCT FROM 'not_applicable' THEN
        RAISE EXCEPTION 'a finished run is never supervised';
    END IF;

    r := pg_temp.new_run(pg_backend_pid(), n);                                             -- run key without the nonce
    PERFORM pg_advisory_lock(71004, r);
    PERFORM pg_temp.agree(r, false);
    PERFORM pg_advisory_unlock_all(); PERFORM pg_temp.fail_run(r);

    r := pg_temp.new_run(pg_backend_pid(), n);                                             -- nonce without the run key
    PERFORM pg_advisory_lock(n);
    PERFORM pg_temp.agree(r, false);
    PERFORM pg_advisory_unlock_all(); PERFORM pg_temp.fail_run(r);

    r := pg_temp.new_run(pg_backend_pid(), n);                                             -- run key plus a DIFFERENT nonce
    PERFORM pg_advisory_lock(71004, r); PERFORM pg_advisory_lock(x);
    PERFORM pg_temp.agree(r, false);
    PERFORM pg_advisory_unlock_all(); PERFORM pg_temp.fail_run(r);

    r := pg_temp.new_run(1, n);                                                            -- keys held, but not by the RECORDED pid
    PERFORM pg_advisory_lock(71004, r); PERFORM pg_advisory_lock(n);
    PERFORM pg_temp.agree(r, false);
    PERFORM pg_advisory_unlock_all(); PERFORM pg_temp.fail_run(r);

    r := pg_temp.new_run(pg_backend_pid(), n);                                             -- the key of ANOTHER run
    PERFORM pg_advisory_lock(71004, r + 1); PERFORM pg_advisory_lock(n);
    PERFORM pg_temp.agree(r, false);
    PERFORM pg_advisory_unlock_all(); PERFORM pg_temp.fail_run(r);

    r := pg_temp.new_run(pg_backend_pid(), n);                                             -- held again after all the failures
    PERFORM pg_advisory_lock(71004, r); PERFORM pg_advisory_lock(n);
    PERFORM pg_temp.agree(r, true);
    PERFORM pg_advisory_unlock_all(); PERFORM pg_temp.fail_run(r);
END $$;

-- publication identity: complete (dataset_version, published_at) or nothing
DO $$
DECLARE
    b bigint;
    r integer;
    pub timestamptz;
    tgt text := 'synthetic-' || repeat('7', 64) || '-' || repeat('c', 64);
BEGIN
    INSERT INTO bronze.batches (archive_sha256) VALUES (repeat('7', 64)) RETURNING batch_id INTO b;
    UPDATE bronze.batches SET status = 'succeeded', finished_at = clock_timestamp() WHERE batch_id = b;
    r := pg_temp.new_run(1, 1);
    INSERT INTO pipeline.stage_attempts (run_id, stage, attempt) VALUES (r, 'ingest', 1);
    UPDATE pipeline.stage_attempts SET state = 'succeeded', result = 'loaded' WHERE run_id = r AND stage = 'ingest';
    UPDATE pipeline.runs SET batch_id = b WHERE run_id = r;
    INSERT INTO pipeline.stage_attempts (run_id, stage, attempt, fence_digest) VALUES (r, 'publish', 1, repeat('d', 64));
    INSERT INTO published.dataset (batch_id, dataset_version, source, coverage_start, coverage_end)
    VALUES (b, tgt, 'synthetic', '2018-01-01', '2018-01-02') RETURNING published_at INTO pub;
    INSERT INTO pipeline.publications (run_id, attempt, dataset_version, published_at, batch_id, evidence_digest, xact_id)
    VALUES (r, 1, tgt, pub, b, repeat('e', 64), pg_current_xact_id());
    UPDATE pipeline.stage_attempts SET state = 'succeeded', result = 'published' WHERE run_id = r AND stage = 'publish';
    UPDATE pipeline.runs SET state = 'succeeded', outcome = 'published' WHERE run_id = r;

    IF pg_temp.api_value(format('SELECT is_current_publication::text FROM gold.v_pipeline_runs WHERE run_id = %s', r)) IS DISTINCT FROM 'true'
       OR pg_temp.api_value('SELECT current_run_id::text FROM gold.v_pipeline_status') IS DISTINCT FROM r::text
       OR pg_temp.api_value(format('SELECT published_dataset_version FROM gold.v_pipeline_runs WHERE run_id = %s', r)) IS DISTINCT FROM tgt THEN
        RAISE EXCEPTION 'the attributed publication is not current';
    END IF;

    -- the SAME dataset_version published again (a new published_at) is not this run's publication
    UPDATE published.dataset SET published_at = published_at + interval '1 second';
    IF pg_temp.api_value(format('SELECT is_current_publication::text FROM gold.v_pipeline_runs WHERE run_id = %s', r)) IS DISTINCT FROM 'false'
       OR pg_temp.api_value('SELECT coalesce(current_run_id::text, ''none'') FROM gold.v_pipeline_status') IS DISTINCT FROM 'none'
       OR pg_temp.api_value('SELECT current_dataset_version FROM gold.v_pipeline_status') IS DISTINCT FROM tgt THEN
        RAISE EXCEPTION 'a version alone established attribution';
    END IF;

    DELETE FROM published.dataset;
    IF pg_temp.api_value('SELECT count(*)::text FROM gold.v_pipeline_status') IS DISTINCT FROM '1'
       OR pg_temp.api_value('SELECT coalesce(current_dataset_version, ''none'') FROM gold.v_pipeline_status') IS DISTINCT FROM 'none'
       OR pg_temp.api_value(format('SELECT is_current_publication::text FROM gold.v_pipeline_runs WHERE run_id = %s', r)) IS DISTINCT FROM 'false' THEN
        RAISE EXCEPTION 'with nothing published the status row must still exist and nothing is current';
    END IF;
END $$;

-- bounded reads: 55 more runs leave exactly 50 visible, newest first, and one status row
DO $$
DECLARE
    r integer;
    expected text;
BEGIN
    FOR i IN 1..55 LOOP
        r := pg_temp.new_run(1, 1);
        PERFORM pg_temp.fail_run(r);
    END LOOP;
    SELECT string_agg(run_id::text, ',' ORDER BY run_id DESC) INTO expected FROM (SELECT run_id FROM pipeline.runs ORDER BY run_id DESC LIMIT 50) w;
    IF pg_temp.api_value('SELECT string_agg(run_id::text, '','' ORDER BY run_id DESC) FROM gold.v_pipeline_runs') IS DISTINCT FROM expected
       OR pg_temp.api_value('SELECT count(*)::text FROM gold.v_pipeline_status') IS DISTINCT FROM '1'
       OR pg_temp.api_value('SELECT window_runs::text || window_truncated::text FROM gold.v_pipeline_status') IS DISTINCT FROM '50true'
       OR pg_temp.api_value('SELECT (count(*) <= 250)::text FROM gold.v_pipeline_attempts') IS DISTINCT FROM 'true'
       OR pg_temp.api_value('SELECT count(*)::text FROM gold.v_pipeline_attempts WHERE run_id < ' || (SELECT min(run_id) FROM (SELECT run_id FROM pipeline.runs ORDER BY run_id DESC LIMIT 50) m))
          IS DISTINCT FROM '0' THEN
        RAISE EXCEPTION 'the window is not the 50 newest runs';
    END IF;
END $$;

-- every other path is denied to the API role, by privilege and not by the barrier
SET LOCAL ROLE datapilot_api;
DO $$
BEGIN
    BEGIN PERFORM 1 FROM pipeline.runs; RAISE EXCEPTION 'ledger readable' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM 1 FROM pipeline.stage_attempts; RAISE EXCEPTION 'attempts readable' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM 1 FROM pipeline.publications; RAISE EXCEPTION 'publications readable' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM pipeline.supervised(1); RAISE EXCEPTION 'function callable' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM supervisor_pid FROM gold.v_pipeline_runs; RAISE EXCEPTION 'pid exposed' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN undefined_column THEN NULL; END;
    BEGIN PERFORM supervisor_nonce FROM gold.v_pipeline_runs; RAISE EXCEPTION 'nonce exposed' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN undefined_column THEN NULL; END;
    BEGIN PERFORM fence_digest FROM gold.v_pipeline_attempts; RAISE EXCEPTION 'fence digest exposed' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN undefined_column THEN NULL; END;
    BEGIN PERFORM exit_code FROM gold.v_pipeline_attempts; RAISE EXCEPTION 'exit code exposed' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN undefined_column THEN NULL; END;
    BEGIN PERFORM batch_id FROM gold.v_pipeline_runs; RAISE EXCEPTION 'batch exposed' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN undefined_column THEN NULL; END;
    BEGIN PERFORM target_dataset_version FROM gold.v_pipeline_runs; RAISE EXCEPTION 'target exposed' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN undefined_column THEN NULL; END;
    BEGIN PERFORM evidence_digest FROM gold.v_pipeline_status; RAISE EXCEPTION 'evidence digest exposed' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN undefined_column THEN NULL; END;
    BEGIN INSERT INTO gold.v_pipeline_attempts (run_id, stage, attempt) VALUES (1, 'ingest', 1); RAISE EXCEPTION 'insert allowed' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN OTHERS THEN IF SQLSTATE = 'ZMB01' THEN RAISE; END IF; END;
    BEGIN UPDATE gold.v_pipeline_attempts SET state = 'failed'; RAISE EXCEPTION 'update allowed' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN OTHERS THEN IF SQLSTATE = 'ZMB01' THEN RAISE; END IF; END;
    BEGIN DELETE FROM gold.v_pipeline_attempts; RAISE EXCEPTION 'delete allowed' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN OTHERS THEN IF SQLSTATE = 'ZMB01' THEN RAISE; END IF; END;
    BEGIN INSERT INTO gold.v_pipeline_runs (run_id) VALUES (1); RAISE EXCEPTION 'run insert allowed' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN OTHERS THEN IF SQLSTATE = 'ZMB01' THEN RAISE; END IF; END;
    BEGIN EXECUTE 'CREATE VIEW gold.v_pipeline_extra AS SELECT 1'; RAISE EXCEPTION 'view creation allowed' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN EXECUTE 'TRUNCATE gold.v_pipeline_runs'; RAISE EXCEPTION 'truncate allowed' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN OTHERS THEN IF SQLSTATE = 'ZMB01' THEN RAISE; END IF; END;
END $$;
RESET ROLE;

-- the Copilot role cannot read any monitoring view or any ledger table, and nobody else was given anything
SET LOCAL ROLE datapilot_copilot;
DO $$
BEGIN
    BEGIN PERFORM 1 FROM gold.v_pipeline_runs; RAISE EXCEPTION 'copilot reads runs view' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM 1 FROM gold.v_pipeline_attempts; RAISE EXCEPTION 'copilot reads attempts view' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM 1 FROM gold.v_pipeline_status; RAISE EXCEPTION 'copilot reads status view' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM 1 FROM pipeline.runs; RAISE EXCEPTION 'copilot reads the ledger' USING ERRCODE = 'ZMB01';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
SELECT 'pipeline monitor boundary checks passed' AS result;
ROLLBACK;
