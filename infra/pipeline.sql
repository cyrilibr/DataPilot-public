\set ON_ERROR_STOP on
-- DP-06D Phase 1a: durable pipeline ledger and publication fence. Additive and idempotent. Apply AFTER infra/quality.sql
-- as the bootstrap superuser, with PIPELINE_PASSWORD (24+ characters, distinct from the other four) in the environment:
--   docker compose exec -T -e PIPELINE_PASSWORD db psql -U postgres -d datapilot -v ON_ERROR_STOP=1 < infra/pipeline.sql
-- Order: bronze.sql, silver.sql, gold.sql, quality.sql, pipeline.sql. One transaction: a failure leaves the database unchanged.
-- It never edits gold.sql or any publisher file, so `warehouse.gold.revision()` (and every dataset_version) is unchanged.
--
-- TRUST BOUNDARY (docs/DP06D.md): the fence governs the ORCHESTRATED publication path. A publication made without the
-- orchestration context is unaffected and stays unattributed. The bootstrap superuser owns published.dataset in this
-- repository. A deployment that gives the publisher ownership also lets it disable the trigger. A database owner or
-- superuser can bypass this protection.
--
-- Rollback (owner-run, as the superuser):
--   DROP TRIGGER pipeline_publication_fence ON published.dataset;
--   DROP SCHEMA pipeline CASCADE;
--   DROP ROLE datapilot_pipeline; DROP ROLE datapilot_pipeline_owner;
-- (REVOKE the column grants on bronze.batches, published.dataset and published.quality_evidence first if DROP ROLE complains.)
\set pipeline_password ''
\set postgres_password ''
\set loader_password ''
\set dbt_password ''
\set api_password ''
\getenv pipeline_password PIPELINE_PASSWORD
\getenv postgres_password POSTGRES_PASSWORD
\getenv loader_password LOADER_PASSWORD
\getenv dbt_password DBT_PASSWORD
\getenv api_password API_PASSWORD

SELECT length(:'pipeline_password') >= 24 AND :'pipeline_password' NOT LIKE 'replace-with-%'
       AND '' NOT IN (:'postgres_password', :'loader_password', :'dbt_password', :'api_password')
       AND :'pipeline_password' NOT IN (:'postgres_password', :'loader_password', :'dbt_password', :'api_password') AS valid_password
\gset
\if :valid_password
\else
DO $$ BEGIN
    RAISE EXCEPTION 'Set all four existing credentials and a distinct PIPELINE_PASSWORD (24+ characters)';
END $$;
\endif

BEGIN;
DO $$ BEGIN
    IF to_regclass('published.dataset') IS NULL OR to_regclass('published.quality_evidence') IS NULL THEN
        RAISE EXCEPTION 'Apply infra/gold.sql and infra/quality.sql before infra/pipeline.sql';
    END IF;
END $$;

-- ------------------------------------------------------------------------------------------------ roles
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'datapilot_pipeline_owner') AS new_owner \gset
\if :new_owner
CREATE ROLE datapilot_pipeline_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
\endif
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'datapilot_pipeline') AS new_login \gset
\if :new_login
CREATE ROLE datapilot_pipeline LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
    PASSWORD :'pipeline_password';
\else
ALTER ROLE datapilot_pipeline LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
    PASSWORD :'pipeline_password';
\endif
-- READ COMMITTED is part of the serialization argument (docs/DP06D.md); every guard also checks it.
ALTER ROLE datapilot_pipeline SET default_transaction_isolation = 'read committed';
ALTER ROLE datapilot_pipeline SET statement_timeout = '30s';
ALTER ROLE datapilot_pipeline SET idle_in_transaction_session_timeout = '60s';
GRANT CONNECT ON DATABASE datapilot TO datapilot_pipeline;

CREATE SCHEMA IF NOT EXISTS pipeline AUTHORIZATION datapilot_pipeline_owner;
REVOKE ALL ON SCHEMA pipeline FROM PUBLIC;
GRANT USAGE ON SCHEMA pipeline TO datapilot_pipeline;

-- Read-only facts the owner (inside the SECURITY DEFINER guards) and the orchestrator need. Column level, nothing else.
GRANT USAGE ON SCHEMA bronze, published TO datapilot_pipeline_owner, datapilot_pipeline;
GRANT SELECT (batch_id, archive_sha256, status) ON bronze.batches TO datapilot_pipeline_owner, datapilot_pipeline;
GRANT SELECT (dataset_version, published_at, batch_id, source) ON published.dataset
    TO datapilot_pipeline_owner, datapilot_pipeline;
GRANT SELECT (dataset_version, evidence_digest) ON published.quality_evidence
    TO datapilot_pipeline_owner, datapilot_pipeline;

-- ------------------------------------------------------------------------------------------------ vocabulary
DO $$ BEGIN
    CREATE DOMAIN pipeline.error_class AS text CHECK (VALUE IN (
        'lock_busy', 'db_unavailable', 'db_auth', 'db_error', 'fenced', 'ingest_rejected', 'publish_rejected',
        'dbt_exit_1', 'dbt_exit_2', 'dbt_exit_other', 'retention_missing', 'input_error', 'input_changed',
        'identity_mismatch', 'evidence_missing', 'timeout', 'killed', 'containment_unconfirmed',
        'supervision_lost', 'orchestrator_lost', 'internal'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ------------------------------------------------------------------------------------------------ tables
-- One row per orchestration run. The supervisor is the orchestrator's lock session: its backend pid and a random 62-bit
-- nonce are recorded at insert and never change; the fence accepts a publication only while THAT backend holds BOTH
-- advisory keys (71004, run_id) and the nonce.
CREATE TABLE IF NOT EXISTS pipeline.runs (
    run_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    pipeline text NOT NULL CHECK (pipeline = 'warehouse_refresh'),
    source text NOT NULL CHECK (source IN ('olist', 'synthetic')),
    archive_sha256 text NOT NULL CHECK (archive_sha256 ~ '^[0-9a-f]{64}$'),
    definitions_revision text NOT NULL CHECK (definitions_revision ~ '^[0-9a-f]{64}$'),
    target_dataset_version text NOT NULL,
    state text NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'succeeded', 'failed', 'cancelled', 'interrupted')),
    batch_id bigint,
    outcome text CHECK (outcome IN ('published', 'already_current')),
    error_class pipeline.error_class,
    recovered boolean NOT NULL DEFAULT false,
    supervisor_pid integer NOT NULL CHECK (supervisor_pid > 0),
    supervisor_nonce bigint NOT NULL CHECK (supervisor_nonce > 0),
    cancel_requested_at timestamptz,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz,
    CHECK (target_dataset_version = source || '-' || archive_sha256 || '-' || definitions_revision),
    CHECK ((state = 'running') = (finished_at IS NULL)),
    CHECK ((state = 'succeeded') = (outcome IS NOT NULL)),
    CHECK ((state IN ('failed', 'interrupted')) = (error_class IS NOT NULL)),
    CHECK (state <> 'cancelled' OR cancel_requested_at IS NOT NULL),
    CHECK (state <> 'succeeded' OR batch_id IS NOT NULL),
    CHECK (NOT recovered OR state IN ('succeeded', 'interrupted'))
);
CREATE UNIQUE INDEX IF NOT EXISTS one_running_run ON pipeline.runs ((true)) WHERE state = 'running';

CREATE TABLE IF NOT EXISTS pipeline.stage_attempts (
    run_id integer NOT NULL REFERENCES pipeline.runs (run_id),
    stage text NOT NULL CHECK (stage IN ('ingest', 'publish')),
    attempt smallint NOT NULL CHECK (attempt BETWEEN 1 AND 3),
    state text NOT NULL DEFAULT 'running'
        CHECK (state IN ('running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')),
    result text,
    error_class pipeline.error_class,
    exit_code smallint,
    fence_digest text CHECK (fence_digest ~ '^[0-9a-f]{64}$'),
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz,
    PRIMARY KEY (run_id, stage, attempt),
    CHECK (attempt <= CASE stage WHEN 'ingest' THEN 3 ELSE 2 END),
    CHECK ((stage = 'publish') = (fence_digest IS NOT NULL)),
    CHECK ((state = 'running') = (finished_at IS NULL)),
    CHECK ((state = 'succeeded') = (result IS NOT NULL)),
    CHECK ((state IN ('failed', 'timed_out', 'interrupted')) = (error_class IS NOT NULL)),
    CHECK (result IS NULL
           OR (stage = 'ingest' AND result IN ('loaded', 'already_loaded'))
           OR (stage = 'publish' AND result IN ('published', 'already_current')))
);
CREATE UNIQUE INDEX IF NOT EXISTS one_running_attempt ON pipeline.stage_attempts (run_id) WHERE state = 'running';

-- Written ONLY by the fence, in the same transaction as the publication it attributes.
CREATE TABLE IF NOT EXISTS pipeline.publications (
    run_id integer PRIMARY KEY,
    stage text NOT NULL DEFAULT 'publish' CHECK (stage = 'publish'),
    attempt smallint NOT NULL,
    dataset_version text NOT NULL,
    published_at timestamptz NOT NULL,
    batch_id bigint NOT NULL,
    evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
    xact_id xid8 NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (run_id, stage, attempt) REFERENCES pipeline.stage_attempts (run_id, stage, attempt)
);

ALTER DOMAIN pipeline.error_class OWNER TO datapilot_pipeline_owner;
ALTER TABLE pipeline.runs OWNER TO datapilot_pipeline_owner;
ALTER TABLE pipeline.stage_attempts OWNER TO datapilot_pipeline_owner;
ALTER TABLE pipeline.publications OWNER TO datapilot_pipeline_owner;

-- ------------------------------------------------------------------------------------------------ functions
-- Every SECURITY DEFINER function pins its search_path and schema-qualifies everything else. Error codes are the
-- contract (docs/DP06D.md): ZPL = ledger invariant, ZPF = publication fence. They are plain five-character SQLSTATEs, so a
-- caller classifies by `sqlstate`, never by message text.
CREATE OR REPLACE FUNCTION pipeline.require_read_committed(p_code text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'The pipeline ledger requires READ COMMITTED' USING ERRCODE = p_code;
    END IF;
END $$;

-- True only while the run's recorded supervisor backend holds BOTH keys. pg_locks is live, not MVCC: this is an observation
-- at the instant of the call and proves nothing about the next instant (docs/DP06D.md, serialization).
CREATE OR REPLACE FUNCTION pipeline.supervised(p_run integer) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT EXISTS (
        SELECT 1 FROM pipeline.runs r
        WHERE r.run_id = p_run
          AND EXISTS (SELECT 1 FROM pg_catalog.pg_locks k
                      WHERE k.locktype = 'advisory' AND k.granted AND k.pid = r.supervisor_pid
                        AND k.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database())
                        AND k.objsubid = 2 AND k.classid = 71004::oid AND k.objid = r.run_id::oid)
          AND EXISTS (SELECT 1 FROM pg_catalog.pg_locks k
                      WHERE k.locktype = 'advisory' AND k.granted AND k.pid = r.supervisor_pid
                        AND k.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database())
                        AND k.objsubid = 1
                        AND ((k.classid::bigint << 32) | k.objid::bigint) = r.supervisor_nonce)
    );
$$;

CREATE OR REPLACE FUNCTION pipeline.forbid_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    RAISE EXCEPTION 'Pipeline ledger rows are append-only' USING ERRCODE = 'ZPL19';
END $$;

CREATE OR REPLACE FUNCTION pipeline.guard_run_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    pub pipeline.publications%ROWTYPE;
    has_pub boolean;
    att pipeline.stage_attempts%ROWTYPE;
BEGIN
    PERFORM pipeline.require_read_committed('ZPL01');
    -- Row-level: this trigger runs with the row already locked by the UPDATE, so the publications read below is taken after
    -- any in-flight fence on the same run has committed or rolled back (docs/DP06D.md).
    IF (NEW.run_id, NEW.pipeline, NEW.source, NEW.archive_sha256, NEW.definitions_revision, NEW.target_dataset_version,
        NEW.supervisor_pid, NEW.supervisor_nonce, NEW.started_at)
       IS DISTINCT FROM
       (OLD.run_id, OLD.pipeline, OLD.source, OLD.archive_sha256, OLD.definitions_revision, OLD.target_dataset_version,
        OLD.supervisor_pid, OLD.supervisor_nonce, OLD.started_at) THEN
        RAISE EXCEPTION 'Pipeline run intent is immutable' USING ERRCODE = 'ZPL02';
    END IF;
    IF OLD.state <> 'running' THEN
        RAISE EXCEPTION 'A terminal pipeline run is immutable' USING ERRCODE = 'ZPL03';
    END IF;
    SELECT * INTO pub FROM pipeline.publications p WHERE p.run_id = OLD.run_id;
    has_pub := FOUND;

    IF NEW.batch_id IS DISTINCT FROM OLD.batch_id AND (
           OLD.batch_id IS NOT NULL OR NEW.batch_id IS NULL
           OR NOT EXISTS (SELECT 1 FROM bronze.batches b WHERE b.batch_id = NEW.batch_id
                          AND b.status = 'succeeded' AND b.archive_sha256 = NEW.archive_sha256)
           OR NOT EXISTS (SELECT 1 FROM pipeline.stage_attempts s
                          WHERE s.run_id = NEW.run_id AND s.stage = 'ingest' AND s.state = 'succeeded')) THEN
        RAISE EXCEPTION 'The run batch is set once, from a succeeded batch of this archive after a successful ingest'
            USING ERRCODE = 'ZPL04';
    END IF;

    IF NEW.cancel_requested_at IS DISTINCT FROM OLD.cancel_requested_at THEN
        -- Set once, never after a publication was attributed to this run (the cancel is then too late and is refused).
        IF OLD.cancel_requested_at IS NOT NULL OR NEW.cancel_requested_at IS NULL OR has_pub THEN
            RAISE EXCEPTION 'Invalid cancellation request' USING ERRCODE = 'ZPL05';
        END IF;
        NEW.cancel_requested_at := pg_catalog.clock_timestamp();
    END IF;

    IF NEW.recovered IS DISTINCT FROM OLD.recovered
       AND (OLD.recovered OR NEW.state NOT IN ('succeeded', 'interrupted')) THEN
        RAISE EXCEPTION 'recovered may only be set with a recovered succeeded or interrupted outcome' USING ERRCODE = 'ZPL06';
    END IF;

    IF NEW.state <> 'running' THEN
        IF EXISTS (SELECT 1 FROM pipeline.stage_attempts s WHERE s.run_id = OLD.run_id AND s.state = 'running') THEN
            RAISE EXCEPTION 'Finish every stage attempt before the run' USING ERRCODE = 'ZPL07';
        END IF;
        NEW.finished_at := pg_catalog.clock_timestamp();
        IF NEW.state = 'succeeded' THEN
            IF NOT EXISTS (SELECT 1 FROM pipeline.stage_attempts s
                           WHERE s.run_id = OLD.run_id AND s.stage = 'ingest' AND s.state = 'succeeded') THEN
                RAISE EXCEPTION 'A succeeded run needs a succeeded ingest' USING ERRCODE = 'ZPL08';
            END IF;
            IF NEW.outcome = 'published' THEN
                IF NOT has_pub THEN
                    RAISE EXCEPTION 'outcome published requires an atomic publication record' USING ERRCODE = 'ZPL08';
                END IF;
                SELECT * INTO att FROM pipeline.stage_attempts s
                    WHERE s.run_id = OLD.run_id AND s.stage = 'publish' AND s.attempt = pub.attempt;
                IF NOT FOUND OR att.state <> 'succeeded' OR att.result IS DISTINCT FROM 'published' THEN
                    RAISE EXCEPTION 'The attributed publish attempt must have succeeded as published' USING ERRCODE = 'ZPL08';
                END IF;
            ELSIF NEW.outcome = 'already_current' THEN
                -- A no-op: nothing was published, so a recorded cancellation wins (the run ends cancelled instead).
                IF has_pub OR NEW.cancel_requested_at IS NOT NULL
                   OR NOT EXISTS (SELECT 1 FROM pipeline.stage_attempts s
                                  WHERE s.run_id = OLD.run_id AND s.stage = 'publish'
                                    AND s.state = 'succeeded' AND s.result = 'already_current')
                   OR NOT EXISTS (SELECT 1 FROM published.dataset d
                                  WHERE d.dataset_version = NEW.target_dataset_version AND d.batch_id = NEW.batch_id) THEN
                    RAISE EXCEPTION 'already_current needs a no-op publish, no cancellation and a current target'
                        USING ERRCODE = 'ZPL08';
                END IF;
            ELSE
                RAISE EXCEPTION 'A succeeded run needs an outcome' USING ERRCODE = 'ZPL08';
            END IF;
        ELSE
            IF has_pub THEN
                RAISE EXCEPTION 'A publication is attributed to this run: reconcile it as succeeded' USING ERRCODE = 'ZPL09';
            END IF;
            IF NEW.state = 'interrupted' AND pipeline.supervised(OLD.run_id) THEN
                RAISE EXCEPTION 'The supervisor still holds this run' USING ERRCODE = 'ZPL10';
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION pipeline.guard_attempt_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    run pipeline.runs%ROWTYPE;
    last_attempt integer;
BEGIN
    PERFORM pipeline.require_read_committed('ZPL01');
    SELECT * INTO run FROM pipeline.runs r WHERE r.run_id = NEW.run_id FOR UPDATE;
    IF NOT FOUND OR run.state <> 'running' OR run.cancel_requested_at IS NOT NULL THEN
        RAISE EXCEPTION 'No new attempt for a finished run or after a cancellation request' USING ERRCODE = 'ZPL11';
    END IF;
    SELECT coalesce(max(s.attempt), 0) INTO last_attempt
        FROM pipeline.stage_attempts s WHERE s.run_id = NEW.run_id AND s.stage = NEW.stage;
    IF NEW.attempt <> last_attempt + 1 THEN
        RAISE EXCEPTION 'Attempt numbers are sequential' USING ERRCODE = 'ZPL12';
    END IF;
    IF EXISTS (SELECT 1 FROM pipeline.stage_attempts s
               WHERE s.run_id = NEW.run_id AND s.stage = NEW.stage AND s.state = 'succeeded') THEN
        RAISE EXCEPTION 'The stage already succeeded' USING ERRCODE = 'ZPL13';
    END IF;
    IF NEW.stage = 'publish' THEN
        IF run.batch_id IS NULL OR NOT EXISTS (SELECT 1 FROM pipeline.stage_attempts s
                                               WHERE s.run_id = NEW.run_id AND s.stage = 'ingest' AND s.state = 'succeeded') THEN
            RAISE EXCEPTION 'publish needs a succeeded ingest and a batch' USING ERRCODE = 'ZPL14';
        END IF;
    ELSIF EXISTS (SELECT 1 FROM pipeline.stage_attempts s WHERE s.run_id = NEW.run_id AND s.stage = 'publish') THEN
        RAISE EXCEPTION 'ingest cannot follow publish' USING ERRCODE = 'ZPL14';
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION pipeline.guard_attempt_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    run pipeline.runs%ROWTYPE;
    attributed boolean;
    any_attributed boolean;
BEGIN
    PERFORM pipeline.require_read_committed('ZPL01');
    -- Serialize with the fence, cancel and recovery on the run row BEFORE reading publications. Callers should lock the run
    -- row first (docs/DP06D.md lock order); the reverse order can only deadlock, which fails closed.
    SELECT * INTO run FROM pipeline.runs r WHERE r.run_id = OLD.run_id FOR UPDATE;
    IF OLD.state <> 'running' THEN
        RAISE EXCEPTION 'A terminal stage attempt is immutable' USING ERRCODE = 'ZPL03';
    END IF;
    IF (NEW.run_id, NEW.stage, NEW.attempt, NEW.fence_digest, NEW.started_at)
       IS DISTINCT FROM (OLD.run_id, OLD.stage, OLD.attempt, OLD.fence_digest, OLD.started_at) THEN
        RAISE EXCEPTION 'Stage attempt identity is immutable' USING ERRCODE = 'ZPL15';
    END IF;
    IF NEW.state <> 'running' THEN
        NEW.finished_at := pg_catalog.clock_timestamp();
        IF OLD.stage = 'publish' THEN
            SELECT EXISTS (SELECT 1 FROM pipeline.publications p WHERE p.run_id = OLD.run_id AND p.attempt = OLD.attempt)
                INTO attributed;
            SELECT EXISTS (SELECT 1 FROM pipeline.publications p WHERE p.run_id = OLD.run_id) INTO any_attributed;
            IF NEW.state = 'succeeded' THEN
                IF NEW.result = 'published' AND NOT attributed THEN
                    RAISE EXCEPTION 'published requires an atomic publication record for this attempt' USING ERRCODE = 'ZPL16';
                ELSIF NEW.result = 'already_current' AND (any_attributed OR NOT EXISTS (
                        SELECT 1 FROM published.dataset d
                        WHERE d.dataset_version = run.target_dataset_version AND d.batch_id = run.batch_id)) THEN
                    RAISE EXCEPTION 'already_current needs an unattributed run and a current target' USING ERRCODE = 'ZPL16';
                END IF;
            ELSIF any_attributed THEN
                RAISE EXCEPTION 'A publication is attributed to this run: reconcile the attempt as succeeded' USING ERRCODE = 'ZPL17';
            END IF;
        END IF;
        IF NEW.state = 'cancelled' AND run.cancel_requested_at IS NULL THEN
            RAISE EXCEPTION 'A cancelled stage attempt requires a cancellation request' USING ERRCODE = 'ZPL20';
        END IF;
        IF NEW.state = 'interrupted' AND pipeline.supervised(OLD.run_id) THEN
            RAISE EXCEPTION 'The supervisor still holds this run' USING ERRCODE = 'ZPL18';
        END IF;
    END IF;
    RETURN NEW;
END $$;

-- The publication fence. Fires at COMMIT of the publisher's transaction (deferred constraint trigger). Without an
-- orchestration context it does nothing at all. With a complete, valid context it ADMITS the publication only if every
-- check below holds, and records the attribution in the same transaction. The run row stays locked FOR UPDATE until that
-- transaction ends, which is what serializes cancellation and recovery behind an admitted publication.
-- It does NOT prove the supervisor is still alive at the instant of COMMIT: see docs/DP06D.md.
CREATE OR REPLACE FUNCTION pipeline.fence_publication() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '30s' AS $$
DECLARE
    ctx_run text := nullif(current_setting('datapilot.pipeline_run', true), '');
    ctx_attempt text := nullif(current_setting('datapilot.pipeline_attempt', true), '');
    ctx_fence text := nullif(current_setting('datapilot.pipeline_fence', true), '');
    run pipeline.runs%ROWTYPE;
    att pipeline.stage_attempts%ROWTYPE;
    evidence text;
BEGIN
    IF ctx_run IS NULL AND ctx_attempt IS NULL AND ctx_fence IS NULL THEN
        RETURN NULL;
    END IF;
    IF ctx_run IS NULL OR ctx_attempt IS NULL OR ctx_fence IS NULL
       OR ctx_run !~ '^[1-9][0-9]{0,9}$' OR NOT pg_input_is_valid(ctx_run, 'integer')
       OR ctx_attempt !~ '^[1-3]$' OR ctx_fence !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Malformed or partial pipeline publication context' USING ERRCODE = 'ZPF01';
    END IF;
    PERFORM pipeline.require_read_committed('ZPF02');

    SELECT * INTO run FROM pipeline.runs r WHERE r.run_id = ctx_run::integer FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Unknown pipeline run' USING ERRCODE = 'ZPF03';
    END IF;
    IF run.state <> 'running' THEN
        RAISE EXCEPTION 'The pipeline run is no longer running' USING ERRCODE = 'ZPF04';
    END IF;
    IF run.cancel_requested_at IS NOT NULL THEN
        RAISE EXCEPTION 'Cancellation was requested for the pipeline run' USING ERRCODE = 'ZPF05';
    END IF;
    SELECT * INTO att FROM pipeline.stage_attempts s
        WHERE s.run_id = run.run_id AND s.stage = 'publish' AND s.attempt = ctx_attempt::smallint;
    IF NOT FOUND OR att.state <> 'running' THEN
        RAISE EXCEPTION 'No running publish attempt for this context' USING ERRCODE = 'ZPF06';
    END IF;
    IF att.fence_digest IS DISTINCT FROM encode(sha256(convert_to(ctx_fence, 'UTF8')), 'hex') THEN
        RAISE EXCEPTION 'Wrong attempt fence token' USING ERRCODE = 'ZPF07';
    END IF;
    IF NOT pipeline.supervised(run.run_id) THEN
        RAISE EXCEPTION 'The recorded supervisor does not hold this run' USING ERRCODE = 'ZPF08';
    END IF;
    IF NEW.dataset_version <> run.target_dataset_version OR NEW.batch_id IS DISTINCT FROM run.batch_id
       OR NEW.source <> run.source THEN
        RAISE EXCEPTION 'The publication does not match the run intent' USING ERRCODE = 'ZPF09';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM published.dataset d WHERE d.dataset_version = NEW.dataset_version
                   AND d.published_at = NEW.published_at AND d.batch_id = NEW.batch_id) THEN
        RAISE EXCEPTION 'The inserted publication is not the current one at commit' USING ERRCODE = 'ZPF10';
    END IF;
    SELECT q.evidence_digest INTO evidence FROM published.quality_evidence q WHERE q.dataset_version = NEW.dataset_version;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'No retained quality evidence for the publication' USING ERRCODE = 'ZPF11';
    END IF;
    IF EXISTS (SELECT 1 FROM pipeline.publications p WHERE p.run_id = run.run_id) THEN
        RAISE EXCEPTION 'The run already has a publication' USING ERRCODE = 'ZPF12';
    END IF;
    INSERT INTO pipeline.publications (run_id, stage, attempt, dataset_version, published_at, batch_id, evidence_digest, xact_id)
    VALUES (run.run_id, 'publish', att.attempt, NEW.dataset_version, NEW.published_at, NEW.batch_id, evidence,
            pg_catalog.pg_current_xact_id());
    RETURN NULL;
END $$;

-- ------------------------------------------------------------------------------------------------ triggers
CREATE OR REPLACE TRIGGER guard_run_update BEFORE UPDATE ON pipeline.runs
    FOR EACH ROW EXECUTE FUNCTION pipeline.guard_run_update();
CREATE OR REPLACE TRIGGER guard_attempt_insert BEFORE INSERT ON pipeline.stage_attempts
    FOR EACH ROW EXECUTE FUNCTION pipeline.guard_attempt_insert();
CREATE OR REPLACE TRIGGER guard_attempt_update BEFORE UPDATE ON pipeline.stage_attempts
    FOR EACH ROW EXECUTE FUNCTION pipeline.guard_attempt_update();
CREATE OR REPLACE TRIGGER no_delete BEFORE DELETE ON pipeline.runs
    FOR EACH ROW EXECUTE FUNCTION pipeline.forbid_change();
CREATE OR REPLACE TRIGGER no_delete BEFORE DELETE ON pipeline.stage_attempts
    FOR EACH ROW EXECUTE FUNCTION pipeline.forbid_change();
CREATE OR REPLACE TRIGGER no_change BEFORE UPDATE OR DELETE ON pipeline.publications
    FOR EACH ROW EXECUTE FUNCTION pipeline.forbid_change();
CREATE OR REPLACE TRIGGER no_truncate BEFORE TRUNCATE ON pipeline.runs
    FOR EACH STATEMENT EXECUTE FUNCTION pipeline.forbid_change();
CREATE OR REPLACE TRIGGER no_truncate BEFORE TRUNCATE ON pipeline.stage_attempts
    FOR EACH STATEMENT EXECUTE FUNCTION pipeline.forbid_change();
CREATE OR REPLACE TRIGGER no_truncate BEFORE TRUNCATE ON pipeline.publications
    FOR EACH STATEMENT EXECUTE FUNCTION pipeline.forbid_change();

-- Every function belongs to the NOLOGIN owner and is callable by nobody directly (triggers do not need EXECUTE at fire time).
DO $$
DECLARE f regprocedure;
BEGIN
    FOR f IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'pipeline' LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO datapilot_pipeline_owner', f);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    END LOOP;
END $$;

-- The fence is the only thing that touches published.dataset. It is AFTER INSERT and deferred to COMMIT. OR REPLACE is not
-- supported for constraint triggers (PostgreSQL 16), so a re-run drops and recreates it inside this transaction.
DROP TRIGGER IF EXISTS pipeline_publication_fence ON published.dataset;
CREATE CONSTRAINT TRIGGER pipeline_publication_fence AFTER INSERT ON published.dataset
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pipeline.fence_publication();

-- ------------------------------------------------------------------------------------------------ the orchestrator's grants
-- Column level only, so the database (not the client) decides what an orchestrator can write. started_at, finished_at,
-- cancel timestamps and every identity column are set by the guards, never by the client. Nobody can write publications.
REVOKE ALL ON pipeline.runs, pipeline.stage_attempts, pipeline.publications FROM datapilot_pipeline;
GRANT SELECT ON pipeline.runs, pipeline.stage_attempts, pipeline.publications TO datapilot_pipeline;
GRANT INSERT (pipeline, source, archive_sha256, definitions_revision, target_dataset_version, supervisor_pid,
              supervisor_nonce) ON pipeline.runs TO datapilot_pipeline;
GRANT UPDATE (state, outcome, error_class, batch_id, cancel_requested_at, recovered) ON pipeline.runs TO datapilot_pipeline;
GRANT INSERT (run_id, stage, attempt, fence_digest) ON pipeline.stage_attempts TO datapilot_pipeline;
GRANT UPDATE (state, result, error_class, exit_code) ON pipeline.stage_attempts TO datapilot_pipeline;
COMMIT;
