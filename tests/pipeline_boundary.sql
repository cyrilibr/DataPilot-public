\set ON_ERROR_STOP on
-- DP-06D Phase 1a CI: run as the bootstrap superuser AFTER infra/pipeline.sql (and after infra/copilot_role.sql, so the
-- Copilot role is covered too). Everything runs inside one transaction that is ROLLED BACK, so the ledger stays empty.
--   docker compose exec -T db psql -U postgres -d datapilot -v ON_ERROR_STOP=1 < tests/pipeline_boundary.sql
-- Part 1 pins the catalog: roles, ownership, privileges, function hardening and the fence trigger.
-- Part 2 drives the guard triggers as a SUPERUSER, who bypasses privileges but not triggers: the invariants hold in the
-- database itself, not merely through the writer role's column grants. It cannot (and does not claim to) stop a superuser
-- who disables the triggers.
BEGIN;

CREATE FUNCTION pg_temp.expect(stmt text, code text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE got text;
BEGIN
    BEGIN
        EXECUTE stmt;
        got := NULL;
    EXCEPTION WHEN OTHERS THEN
        got := SQLSTATE;
    END;
    IF got IS DISTINCT FROM code THEN
        RAISE EXCEPTION 'expected % but got % for: %', code, coalesce(got, 'success'), stmt;
    END IF;
END $$;

-- ------------------------------------------------------------------------------------------------ part 1: catalog
DO $$
DECLARE
    role_name text;
    rel text;
    fn oid;
    bad integer;
    writer text := 'datapilot_pipeline';
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'datapilot_pipeline_owner' AND NOT rolcanlogin AND NOT rolsuper
                   AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls) THEN
        RAISE EXCEPTION 'datapilot_pipeline_owner must be a plain NOLOGIN role';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = writer AND rolcanlogin AND NOT rolsuper AND NOT rolcreatedb
                   AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
                   AND rolconfig @> ARRAY['default_transaction_isolation=read committed']) THEN
        RAISE EXCEPTION 'datapilot_pipeline must be a plain login role pinned to READ COMMITTED';
    END IF;
    IF pg_has_role(writer, 'datapilot_pipeline_owner', 'MEMBER') THEN
        RAISE EXCEPTION 'The writer must not be a member of the owner role';
    END IF;

    SELECT count(*) INTO bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'pipeline' AND c.relkind IN ('r', 'S') AND pg_get_userbyid(c.relowner) <> 'datapilot_pipeline_owner';
    IF bad > 0 OR pg_get_userbyid((SELECT nspowner FROM pg_namespace WHERE nspname = 'pipeline')) <> 'datapilot_pipeline_owner' THEN
        RAISE EXCEPTION 'Every pipeline object must belong to the NOLOGIN owner';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
               WHERE n.nspname = 'pipeline' AND a.grantee = 0)
       OR EXISTS (SELECT 1 FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname = 'pipeline' AND a.grantee = 0) THEN
        RAISE EXCEPTION 'PUBLIC holds a privilege on the pipeline schema';
    END IF;

    IF (SELECT array_agg(p.proname::text ORDER BY p.proname) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'pipeline') IS DISTINCT FROM ARRAY['fence_publication', 'forbid_change', 'guard_attempt_insert',
            'guard_attempt_update', 'guard_run_update', 'require_read_committed', 'supervised'] THEN
        RAISE EXCEPTION 'Unexpected set of pipeline functions';
    END IF;
    IF (SELECT array_agg(p.proname::text ORDER BY p.proname) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'pipeline' AND p.prosecdef) IS DISTINCT FROM ARRAY['fence_publication', 'guard_attempt_insert',
            'guard_attempt_update', 'guard_run_update', 'supervised'] THEN
        RAISE EXCEPTION 'Unexpected set of SECURITY DEFINER functions';
    END IF;
    SELECT count(*) INTO bad FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'pipeline'
      AND (pg_get_userbyid(p.proowner) <> 'datapilot_pipeline_owner'
           OR p.proacl IS NULL
           OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0)
           OR NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) c WHERE c LIKE 'search_path=%pg_catalog%pg_temp%'));
    IF bad > 0 THEN
        RAISE EXCEPTION 'Every pipeline function needs the owner, no PUBLIC execute and a pinned search_path';
    END IF;

    FOREACH role_name IN ARRAY ARRAY['datapilot_loader', 'datapilot_dbt', 'datapilot_api']
        || CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'datapilot_copilot')
                THEN ARRAY['datapilot_copilot'] ELSE ARRAY[]::text[] END LOOP
        IF has_schema_privilege(role_name, 'pipeline', 'USAGE,CREATE') THEN
            RAISE EXCEPTION '% holds a privilege on the pipeline schema', role_name;
        END IF;
        FOREACH rel IN ARRAY ARRAY['pipeline.runs', 'pipeline.stage_attempts', 'pipeline.publications'] LOOP
            IF has_table_privilege(role_name, rel, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
               OR has_any_column_privilege(role_name, rel, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
                RAISE EXCEPTION '% holds a privilege on %', role_name, rel;
            END IF;
        END LOOP;
        FOR fn IN SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'pipeline' LOOP
            IF has_function_privilege(role_name, fn, 'EXECUTE') THEN
                RAISE EXCEPTION '% may execute a pipeline function', role_name;
            END IF;
        END LOOP;
    END LOOP;

    FOREACH rel IN ARRAY ARRAY['pipeline.runs', 'pipeline.stage_attempts', 'pipeline.publications'] LOOP
        IF NOT has_table_privilege(writer, rel, 'SELECT')
           OR has_table_privilege(writer, rel, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
            RAISE EXCEPTION 'The writer holds exactly SELECT at table level on %', rel;
        END IF;
    END LOOP;
    IF (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a WHERE a.attrelid = 'pipeline.runs'::regclass
        AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege(writer, a.attrelid, a.attnum, 'INSERT'))
       IS DISTINCT FROM ARRAY['archive_sha256', 'definitions_revision', 'pipeline', 'source', 'supervisor_nonce',
                              'supervisor_pid', 'target_dataset_version']
       OR (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a WHERE a.attrelid = 'pipeline.runs'::regclass
           AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege(writer, a.attrelid, a.attnum, 'UPDATE'))
       IS DISTINCT FROM ARRAY['batch_id', 'cancel_requested_at', 'error_class', 'outcome', 'recovered', 'state']
       OR (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a WHERE a.attrelid = 'pipeline.stage_attempts'::regclass
           AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege(writer, a.attrelid, a.attnum, 'INSERT'))
       IS DISTINCT FROM ARRAY['attempt', 'fence_digest', 'run_id', 'stage']
       OR (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a WHERE a.attrelid = 'pipeline.stage_attempts'::regclass
           AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege(writer, a.attrelid, a.attnum, 'UPDATE'))
       IS DISTINCT FROM ARRAY['error_class', 'exit_code', 'result', 'state']
       OR has_any_column_privilege(writer, 'pipeline.publications', 'INSERT,UPDATE,REFERENCES') THEN
        RAISE EXCEPTION 'The writer column grants are not exactly the specified ones';
    END IF;
    IF has_schema_privilege(writer, 'published', 'CREATE') OR has_schema_privilege(writer, 'bronze', 'CREATE')
       OR has_any_column_privilege(writer, 'published.dataset', 'INSERT,UPDATE,REFERENCES')
       OR has_any_column_privilege(writer, 'published.quality_evidence', 'INSERT,UPDATE,REFERENCES')
       OR has_any_column_privilege(writer, 'bronze.batches', 'INSERT,UPDATE,REFERENCES') THEN
        RAISE EXCEPTION 'The writer may only read the three column sets it was granted outside its own schema';
    END IF;

    IF (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'published.dataset'::regclass AND NOT t.tgisinternal) <> 1
       OR NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'published.dataset'::regclass
                      AND t.tgname = 'pipeline_publication_fence' AND t.tgenabled = 'O' AND t.tgdeferrable
                      AND t.tginitdeferred AND t.tgconstraint <> 0
                      AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 0 AND (t.tgtype & 4) = 4 AND (t.tgtype & 24) = 0) THEN
        RAISE EXCEPTION 'published.dataset must carry exactly the enabled, deferred AFTER INSERT fence';
    END IF;
    FOREACH rel IN ARRAY ARRAY['pipeline.runs', 'pipeline.stage_attempts', 'pipeline.publications'] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = rel::regclass AND NOT t.tgisinternal
                       AND t.tgenabled = 'O' AND (t.tgtype & 32) = 32)
           OR NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = rel::regclass AND NOT t.tgisinternal
                          AND t.tgenabled = 'O' AND (t.tgtype & 8) = 8) THEN
            RAISE EXCEPTION '% must forbid DELETE and TRUNCATE', rel;
        END IF;
    END LOOP;
END $$;

-- ------------------------------------------------------------------------------------------------ part 2: triggers hold for a superuser
DO $$
DECLARE
    b bigint;
    r integer;
    sha text := repeat('b', 64);
    rev text := repeat('c', 64);
    tgt text := 'synthetic-' || repeat('b', 64) || '-' || repeat('c', 64);
BEGIN
    INSERT INTO bronze.batches (archive_sha256) VALUES (sha) RETURNING batch_id INTO b;
    UPDATE bronze.batches SET status = 'succeeded', finished_at = clock_timestamp() WHERE batch_id = b;
    INSERT INTO pipeline.runs (pipeline, source, archive_sha256, definitions_revision, target_dataset_version,
                               supervisor_pid, supervisor_nonce)
    VALUES ('warehouse_refresh', 'synthetic', sha, rev, tgt, pg_backend_pid(), 1) RETURNING run_id INTO r;

    -- immutable run intent
    PERFORM pg_temp.expect(format('UPDATE pipeline.runs SET source = ''olist'' WHERE run_id = %s', r), 'ZPL02');
    PERFORM pg_temp.expect(format('UPDATE pipeline.runs SET archive_sha256 = repeat(''a'', 64) WHERE run_id = %s', r), 'ZPL02');
    PERFORM pg_temp.expect(format('UPDATE pipeline.runs SET supervisor_pid = 2 WHERE run_id = %s', r), 'ZPL02');
    PERFORM pg_temp.expect(format('UPDATE pipeline.runs SET supervisor_nonce = 2 WHERE run_id = %s', r), 'ZPL02');
    PERFORM pg_temp.expect(format('UPDATE pipeline.runs SET started_at = now() WHERE run_id = %s', r), 'ZPL02');
    PERFORM pg_temp.expect(format('UPDATE pipeline.runs SET batch_id = %s WHERE run_id = %s', b, r), 'ZPL04');  -- no ingest yet
    PERFORM pg_temp.expect(format('INSERT INTO pipeline.stage_attempts (run_id, stage, attempt, fence_digest) VALUES (%s, ''publish'', 1, repeat(''d'', 64))', r), 'ZPL14');
    PERFORM pg_temp.expect(format('INSERT INTO pipeline.stage_attempts (run_id, stage, attempt) VALUES (%s, ''ingest'', 2)', r), 'ZPL12');

    INSERT INTO pipeline.stage_attempts (run_id, stage, attempt) VALUES (r, 'ingest', 1);
    PERFORM pg_temp.expect(format('UPDATE pipeline.stage_attempts SET fence_digest = repeat(''a'', 64) WHERE run_id = %s', r), 'ZPL15');
    PERFORM pg_temp.expect(format('UPDATE pipeline.stage_attempts SET started_at = now() WHERE run_id = %s', r), 'ZPL15');
    UPDATE pipeline.stage_attempts SET state = 'succeeded', result = 'loaded' WHERE run_id = r AND stage = 'ingest';
    PERFORM pg_temp.expect(format('UPDATE pipeline.stage_attempts SET exit_code = 1 WHERE run_id = %s AND stage = ''ingest''', r), 'ZPL03');
    PERFORM pg_temp.expect(format('INSERT INTO pipeline.stage_attempts (run_id, stage, attempt) VALUES (%s, ''ingest'', 2)', r), 'ZPL13');
    UPDATE pipeline.runs SET batch_id = b WHERE run_id = r;
    PERFORM pg_temp.expect(format('UPDATE pipeline.runs SET batch_id = %s WHERE run_id = %s', b + 1, r), 'ZPL04');  -- set once

    -- append-only
    PERFORM pg_temp.expect(format('DELETE FROM pipeline.runs WHERE run_id = %s', r), 'ZPL19');
    PERFORM pg_temp.expect(format('DELETE FROM pipeline.stage_attempts WHERE run_id = %s', r), 'ZPL19');

    -- attribution: a publication record exists only for a publish attempt, and then no non-success outcome is possible
    INSERT INTO pipeline.stage_attempts (run_id, stage, attempt, fence_digest) VALUES (r, 'publish', 1, repeat('d', 64));
    INSERT INTO pipeline.publications (run_id, attempt, dataset_version, published_at, batch_id, evidence_digest, xact_id)
    VALUES (r, 1, tgt, clock_timestamp(), b, repeat('e', 64), pg_current_xact_id());
    PERFORM pg_temp.expect(format('UPDATE pipeline.publications SET batch_id = batch_id WHERE run_id = %s', r), 'ZPL19');
    PERFORM pg_temp.expect(format('DELETE FROM pipeline.publications WHERE run_id = %s', r), 'ZPL19');
    PERFORM pg_temp.expect(format('UPDATE pipeline.stage_attempts SET state = ''failed'', error_class = ''killed'' WHERE run_id = %s AND stage = ''publish''', r), 'ZPL17');
    PERFORM pg_temp.expect(format('UPDATE pipeline.stage_attempts SET state = ''succeeded'', result = ''already_current'' WHERE run_id = %s AND stage = ''publish''', r), 'ZPL16');
    PERFORM pg_temp.expect(format('UPDATE pipeline.runs SET cancel_requested_at = now() WHERE run_id = %s', r), 'ZPL05');
    UPDATE pipeline.stage_attempts SET state = 'succeeded', result = 'published' WHERE run_id = r AND stage = 'publish';
    PERFORM pg_temp.expect(format('UPDATE pipeline.runs SET state = ''failed'', error_class = ''internal'' WHERE run_id = %s', r), 'ZPL09');
    PERFORM pg_temp.expect(format('UPDATE pipeline.runs SET state = ''interrupted'', error_class = ''orchestrator_lost'', recovered = true WHERE run_id = %s', r), 'ZPL09');
    UPDATE pipeline.runs SET state = 'succeeded', outcome = 'published' WHERE run_id = r;

    -- terminal immutability
    PERFORM pg_temp.expect(format('UPDATE pipeline.runs SET error_class = ''internal'' WHERE run_id = %s', r), 'ZPL03');
    PERFORM pg_temp.expect(format('INSERT INTO pipeline.stage_attempts (run_id, stage, attempt) VALUES (%s, ''ingest'', 4)', r), 'ZPL11');
    RAISE NOTICE 'pipeline boundary checks passed';
END $$;
ROLLBACK;
