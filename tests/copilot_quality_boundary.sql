\set ON_ERROR_STOP on
-- CI: after infra/quality.sql and infra/copilot_role.sql are installed, the restricted Copilot role cannot reach the
-- quality evidence relations and still reads exactly the three approved reporting views. Fails the step on any breach.
DO $$
DECLARE readable int;
BEGIN
    IF has_table_privilege('datapilot_copilot', 'gold.v_quality_evidence', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_any_column_privilege('datapilot_copilot', 'gold.v_quality_evidence', 'SELECT,INSERT,UPDATE,REFERENCES')
       OR has_any_column_privilege('datapilot_copilot', 'published.quality_evidence', 'SELECT,INSERT,UPDATE,REFERENCES')
       OR has_table_privilege('datapilot_copilot', 'published.quality_evidence', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_schema_privilege('datapilot_copilot', 'published', 'USAGE')
       OR has_schema_privilege('datapilot_copilot', 'candidate', 'USAGE') THEN
        RAISE EXCEPTION 'Copilot role holds a privilege on quality evidence';
    END IF;
    SELECT count(*) INTO readable FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f') AND s.nspname NOT LIKE 'pg\_%' AND s.nspname <> 'information_schema'
      AND has_any_column_privilege('datapilot_copilot', c.oid, 'SELECT');
    IF readable <> 3 THEN
        RAISE EXCEPTION 'Copilot role reads % relations, expected exactly the 3 approved views', readable;
    END IF;
END $$;
SET ROLE datapilot_copilot;
DO $$
BEGIN
    BEGIN PERFORM 1 FROM gold.v_quality_evidence; RAISE EXCEPTION 'quality view is readable by the Copilot role';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM 1 FROM published.quality_evidence; RAISE EXCEPTION 'quality table is readable by the Copilot role';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    PERFORM 1 FROM gold.v_dataset LIMIT 1;  -- the approved views stay readable
END $$;
RESET ROLE;

-- DP-06D Phase 1a: the pipeline ledger and its functions are outside the Copilot role's reach too. The block is inert only
-- when infra/pipeline.sql is not installed. The readable-relation count above (exactly the 3 approved views) already scans every
-- schema, so a pipeline relation granted to the Copilot role would also fail that check.
DO $$
DECLARE
    rel text;
    fn oid;
BEGIN
    IF to_regnamespace('pipeline') IS NULL THEN
        RETURN;
    END IF;
    IF has_schema_privilege('datapilot_copilot', 'pipeline', 'USAGE,CREATE') THEN
        RAISE EXCEPTION 'Copilot role holds a privilege on the pipeline schema';
    END IF;
    FOREACH rel IN ARRAY ARRAY['pipeline.runs', 'pipeline.stage_attempts', 'pipeline.publications'] LOOP
        IF has_table_privilege('datapilot_copilot', rel, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           OR has_any_column_privilege('datapilot_copilot', rel, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
            RAISE EXCEPTION 'Copilot role holds a privilege on %', rel;
        END IF;
    END LOOP;
    FOR fn IN SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'pipeline' LOOP
        IF has_function_privilege('datapilot_copilot', fn, 'EXECUTE') THEN
            RAISE EXCEPTION 'Copilot role may execute a pipeline function';
        END IF;
    END LOOP;
END $$;
SET ROLE datapilot_copilot;
DO $$
BEGIN
    IF to_regnamespace('pipeline') IS NULL THEN
        RETURN;
    END IF;
    BEGIN PERFORM 1 FROM pipeline.runs; RAISE EXCEPTION 'pipeline ledger is readable by the Copilot role';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    BEGIN PERFORM pipeline.supervised(1); RAISE EXCEPTION 'pipeline function is callable by the Copilot role';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
