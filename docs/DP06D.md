# DP-06D: durable orchestration (Phase 1a ledger and fence, Phase 1b orchestrator)

Phase 1a (sections 1-11) was validated on PostgreSQL by CI run 49872031946 (SHA 3d90fc3). Sections 8 and 9 below keep the
author's original pre-CI wording ("PENDING CI") as history; that CI run settled them. **Phase 1b (section 12) is written but
not yet executed against PostgreSQL or in the Linux container: its database and container tests are PENDING CI.** Nothing
here changes a frozen file, an API, the frontend or the active Olist database.

Scope: `infra/pipeline.sql`, `tests/test_pipeline_postgres.py`, `tests/pipeline_boundary.sql`,
`tests/pipeline_repo_check.py`, an extension of `tests/copilot_quality_boundary.sql`, CI wiring in
`.github/workflows/bronze.yml` and one placeholder in `.env.example`.

## 1. Resolution of the mandatory corrections

| # | Correction | Resolution |
|---|---|---|
| 1 | `pg_locks` is not atomic with COMMIT | No instantaneous revocation is claimed. The serialization boundary is the **run row lock** (section 5). Recovery reconciles a publication attributed in the same transaction before it records anything else; the database refuses `failed`/`interrupted`/`cancelled` for a run or attempt that has a `pipeline.publications` row (ZPL09, ZPL17). Adversarial test: `test_supervisor_lost_after_admission_before_commit_is_attributed_and_reconciled`, plus `test_recovery_first_then_late_commit_rolls_back`. |
| 2 | A matching key alone is insufficient | The run records `supervisor_pid` and a random 62-bit `supervisor_nonce`. The fence and the `interrupted` guards require that backend pid to hold both `(71004, run_id)` and the nonce key. A reused PID is a new backend that does not hold the nonce lock. This is a binding against races and stale rows, **not authentication**: see section 7. |
| 3 | Manual publication stays supported | The fence is a no-op unless the three `datapilot.pipeline_*` settings are present. Any partial or malformed set is rejected (ZPF01). Tests: `test_malformed_or_partial_context_is_rejected`, `test_ordinary_manual_connections_are_unaffected`, and the whole existing suite running after `pipeline.sql` is applied (CI step order). |
| 4 | DB-enforced ledger | Section 4. |
| 5 | Corrected T2 | `test_manual_republish_of_an_older_version_is_unattributed`: A through orchestration, B, then A republished manually. Publishing an already-current version is a no-op and is never attributed (`test_already_current_run_is_never_attributed`). |
| 6 | Cancellation when the target already existed | Section 6. A publication is attributed only by the fence, atomically; there is no other writer of `pipeline.publications`. |

## 2. Objects and privileges

- Roles: `datapilot_pipeline_owner` (NOLOGIN; owns the schema, tables, functions and domain) and `datapilot_pipeline` (LOGIN
  writer; READ COMMITTED, `statement_timeout` 30 s, `idle_in_transaction_session_timeout` 60 s). The writer is not a member of
  the owner. Bootstrap requires `POSTGRES_PASSWORD`, `LOADER_PASSWORD`, `DBT_PASSWORD` and `API_PASSWORD` for comparison.
  `PIPELINE_PASSWORD` must be 24+ characters, differ from each of those four credentials, and use a real value rather than
  a `replace-with-` placeholder. Validation errors contain no credential values.
- Schema `pipeline` has no PUBLIC privilege. The loader, dbt, API and Copilot roles hold nothing on it (tested in
  `tests/pipeline_boundary.sql` and `tests/copilot_quality_boundary.sql`).
- Writer: column-level `INSERT`/`UPDATE` only, as listed in `infra/pipeline.sql`; `SELECT` on the three ledger tables; no
  write of any kind on `pipeline.publications`; column-level `SELECT` on `bronze.batches`, `published.dataset` and
  `published.quality_evidence` (facts the orchestrator needs); no `CREATE` anywhere.
- Functions are owned by the owner role, `EXECUTE` is revoked from PUBLIC, and the five `SECURITY DEFINER` ones pin
  `search_path = pg_catalog, pg_temp`.
- The Copilot role keeps exactly the three approved readable relations.

## 3. Trust boundary

The ledger and fence give **integrity against races and bugs**. They do not authenticate against the database owner, a
superuser, the owner of `published.dataset` or any role that can disable triggers or alter these functions. In the repository
bootstrap `gold.sql` is applied by the superuser, so the dbt publisher role does **not** own `published.dataset` and cannot
drop or disable the fence (asserted by `test_publisher_role_cannot_disable_the_fence_in_the_repository_bootstrap`). A
deployment where that role owns the table would lose that property.

## 4. Invariants and error codes

All codes are custom five-character SQLSTATEs raised by the database.

| Code | Invariant |
|---|---|
| ZPL01 | The ledger requires READ COMMITTED |
| ZPL02 | Run intent (pipeline, source, archive, revision, target, supervisor pid/nonce, started_at) is immutable |
| ZPL03 | A terminal run or attempt is immutable |
| ZPL04 | `batch_id` is set once, from a succeeded batch of this archive, after a succeeded ingest |
| ZPL05 | Cancel request is set once and never after a publication was attributed |
| ZPL06 | `recovered` only with a recovered succeeded or interrupted outcome, set once |
| ZPL07 | Every attempt is finished before the run |
| ZPL08 | A succeeded run needs a succeeded ingest and an outcome consistent with attribution (`published` needs the atomic record; `already_current` needs a no-op publish, no cancel request and a current target) |
| ZPL09 | No non-success terminal run while a publication is attributed |
| ZPL10 | `interrupted` is refused while the recorded supervisor still holds the run |
| ZPL11 | No new attempt for a finished run or after a cancellation request |
| ZPL12 | Attempt numbers are sequential |
| ZPL13 | No new attempt after the stage succeeded |
| ZPL14 | Stage order: `publish` needs a succeeded ingest and a batch; `ingest` cannot follow `publish` |
| ZPL15 | Attempt identity (run, stage, attempt, fence digest, started_at) is immutable |
| ZPL16 | Attempt result consistent with attribution (`published` needs its record; `already_current` needs none and a current target) |
| ZPL17 | No non-success publish attempt while a publication is attributed |
| ZPL18 | `interrupted` attempt refused while the supervisor holds the run |
| ZPL19 | `runs`, `stage_attempts` and `publications` are append-only (no delete, truncate, or publication update) |
| ZPL20 | A cancelled attempt requires a recorded cancellation request |
| ZPF01 | Malformed or partial publication context. Run IDs use canonical decimal digits in the range 1–2147483647. |
| ZPF02 | Fence requires READ COMMITTED |
| ZPF03 | Unknown run |
| ZPF04 | Run no longer running |
| ZPF05 | Cancellation was requested |
| ZPF06 | No running publish attempt for the context |
| ZPF07 | Wrong attempt fence token (only its SHA-256 is stored) |
| ZPF08 | The recorded supervisor does not hold the run |
| ZPF09 | Publication does not match the run intent (version, batch, source) |
| ZPF10 | The inserted row is not the current publication at commit |
| ZPF11 | No retained quality evidence |
| ZPF12 | The run already has a publication |

Check constraints and unique partial indexes additionally enforce: at most 3 ingest and 2 publish attempts, one running run
and one running attempt at a time, state/outcome/error-class/finished_at coherence, and the closed `error_class` domain.

## 5. Publication and recovery serialization

1. **Admission** happens at COMMIT of the publisher transaction (deferred constraint trigger). It locks the run row
   `FOR UPDATE`, validates run state, cancel flag, running attempt, token digest, supervisor binding, intent, currency of the
   inserted row and evidence, then inserts `pipeline.publications` in the **same transaction**. Lock is held until that
   transaction ends.
2. **Cancel, recovery and any run/attempt update** need the same row lock. They wait behind an admitted publication and, at
   READ COMMITTED, then see its committed attribution (guards re-read it after the lock). They cannot record a conflicting
   outcome: ZPL05, ZPL09, ZPL17 refuse it.
3. **Not atomic**: the `pg_locks` supervisor check in step 1 observes the instant it runs, not the instant of the commit that
   follows. If the supervisor dies right after admission, the publication still commits **with** its attribution, and recovery
   reconciles it as `succeeded` (`recovered = true`). If recovery wins the row lock first it records `interrupted` only if the
   supervisor does not hold the run; a later commit then fails ZPF04 and rolls back. Either order leaves exactly one
   consistent record; none leaves a publication without attribution for an orchestrated run.
4. A publication committed by a context-free (manual) connection is intentionally unattributed.

Reference recovery protocol (Phase 1b implements it): READ COMMITTED; `SET LOCAL lock_timeout` and a `statement_timeout` above
the role default; lock the run row first, then attempts; if a `publications` row exists reconcile attempt and run as
succeeded/published (`recovered = true`); else if not supervised mark attempts then run `interrupted`; commit.

## 6. Cancellation

- Record the run's cancellation request before marking an attempt `cancelled`. The request blocks all new attempts for
  that run, including retries. An in-flight attempt can still report a failure or timeout. Recovery can still record
  interruption when the supervisor has lost its locks and no publication was attributed.
- Before the fence: the publisher rolls back (ZPF05) and the run ends `cancelled`.
- During admission: cancel waits for the row lock, then is refused as too late (ZPL05); the run ends `succeeded`/`published`.
- Target already current (publish is a no-op): a recorded cancel request wins and the run ends `cancelled`; ZPL08 forbids
  `succeeded/already_current` once cancel is recorded. No attribution is ever recorded for a no-op.

## 7. Supervisor binding evaluation

PID + `(71004, run_id)` alone would accept a reused PID. Adding the nonce lock closes that without `pg_read_all_stats`. A
role that can read the ledger and open its own session could take the same two keys and impersonate the supervisor; the
binding is not authentication against such a role.

## 8. Phase 1a verification still open (cannot be settled without PostgreSQL)

- the `PGOPTIONS` custom settings reach the fence through `options`-less `datapilot_dbt` connections;
- COMMIT-time `ZPF*` SQLSTATEs surface unchanged through psycopg;
- the identity column insert works without sequence grants;
- a deferred trigger fires for `datapilot_dbt` without `EXECUTE`/schema `USAGE` on the function;
- the `pg_locks` layout for `(int, int)` and `bigint` advisory keys as assumed.

## 9. Tests: written versus executed

| Check | State |
|---|---|
| In-memory compilation of the two pipeline test modules and `bash -n` on workflow scripts | passed locally |
| `python -m unittest -q tests/pipeline_repo_check.py` | 10 passed locally |
| `python -m unittest -q tests/dp06c_tooling_check.py` | 55 passed locally |
| Targeted pytest collection of the pipeline and Copilot PostgreSQL modules | 31 pipeline cases collected. Copilot reported its intended isolated-project skip. |
| `tests/test_pipeline_postgres.py` (including cancellation, run ID and publication restoration regressions) | written, **PENDING CI** |
| Install-time password checks, one duplicate per existing credential followed by a distinct password | written, **PENDING CI** |
| `tests/pipeline_boundary.sql` | written, **PENDING CI** |
| `tests/copilot_quality_boundary.sql` extension | written, **PENDING CI** |
| Existing suite after `pipeline.sql` (T20) | **PENDING CI** |

Full suite collection on Windows stopped at `test_forecasting_lab_api.py` because it imports Unix-only `fcntl`. The local
Olist and quality run reported 160 passed, two canonical-inventory failures against the CRLF checkout, and one dbt skip
because dbt was absent. The frozen inventory and test files retain their baseline Git contents.

## 10. Apply and rollback (isolated stack only)

    docker compose exec -T -e PIPELINE_PASSWORD db psql -U postgres -d datapilot -v ON_ERROR_STOP=1 < infra/pipeline.sql

Rollback: `DROP TRIGGER pipeline_publication_fence ON published.dataset; DROP SCHEMA pipeline CASCADE; DROP ROLE
datapilot_pipeline; DROP ROLE datapilot_pipeline_owner;` (the trigger is dropped first so the schema drop cannot leave
`published.dataset` publishing against a missing function). Never run against the active Olist database before CI passes.

## 11. Isolated CI validation plan

1. Fresh CI stack: bronze, silver, gold and quality SQL. Check that `pipeline.sql` rejects each of the four existing
   credentials as `PIPELINE_PASSWORD`, then apply with a distinct generated password.
2. Run the full pytest suite, including `tests/test_pipeline_postgres.py` from the `checks` image. The job fails on pytest
   failure or a skip in quality/catalog/gold/pipeline/dbt. The Copilot PostgreSQL suite keeps its `DP05_ISOLATED` gate.
   The pipeline fixture restores the dataset row, retained evidence and all nine tables from `gold.MODELS` together after
   each test. It checks row equality and table existence after commit, including after the real publisher runs.
3. `tests/pipeline_boundary.sql` as postgres, after `copilot_role.sql`; `tests/copilot_quality_boundary.sql`.
4. `python3 -m unittest -q tests/pipeline_repo_check.py` on the host.
5. Section 8 items are confirmed by the first green run; any red result is reported, not patched around.

## 12. Phase 1b: the orchestrator (`warehouse/pipeline.py`, `warehouse/pipeline_stage.py`)

The implemented database contract of Phase 1a is authoritative. The orchestrator only drives it and never records an outcome
the ledger would refuse. The Dockerfile gains one `COPY` line (silver stage); no schema, API, frontend or frozen file changes.

### 12.1 CLI and fixed exit codes

    python -m warehouse.pipeline run --archive PATH --source {olist|synthetic}
    python -m warehouse.pipeline status [RUN_ID]      # JSON, latest run by default
    python -m warehouse.pipeline cancel RUN_ID

| Code | Meaning |
|---|---|
| 0 | run succeeded (`published` or `already_current`); status shown; cancel recorded |
| 1 | run failed (stage failure, retries exhausted, internal error) |
| 2 | invalid arguments, configuration or unreadable archive (no run recorded) |
| 3 | another orchestrator holds the global lock (no run recorded) |
| 4 | run cancelled |
| 5 | run failed on a timeout (stage timeout or overall deadline) |
| 6 | containment could not be confirmed: failed closed |
| 7 | supervision or the ledger was lost: the run was left for recovery or recorded `interrupted` |
| 8 | unknown run id |
| 9 | cancel refused: the run is finished or a publication was already attributed |

Arguments are validated by `argparse` with a fixed error message (the supplied values are never echoed). Configuration comes
from the environment and every value is range-checked; an invalid value reports only the variable NAME.

| Variable | Use |
|---|---|
| `PIPELINE_PASSWORD` | ledger role `datapilot_pipeline` (24+ characters, supervisor only, never given to a child) |
| `PGPASSWORD` | loader credential, the one the existing ingest CLI already reads; given to the ingest child only |
| `DBT_PASSWORD` | publisher credential; given to the publish child only. The three passwords must differ |
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PGSSLMODE` | required single TCP host, port 5432 as pinned by the frozen dbt profile, database `datapilot` by default, and SSL mode `prefer` by default |
| `PIPELINE_INGEST_TIMEOUT_S` 900, `PIPELINE_PUBLISH_TIMEOUT_S` 1800, `PIPELINE_DEADLINE_S` 3600 | per-attempt timeouts and the overall deadline |
| `PIPELINE_BACKOFF_BASE_S` 2, `PIPELINE_BACKOFF_CAP_S` 30, `PIPELINE_TERM_GRACE_S` 10 | bounded backoff and the SIGTERM-to-SIGKILL grace |
| `PIPELINE_TEST_MODE` 0 | `1` permits non-PID-1 `run` on Linux for the `synthetic` source in isolated tests only |

Production `run` requires Linux PID 1 in an isolated PID namespace. Runtime validation and Linux `PR_SET_DUMPABLE=0`
must succeed before opening connections. The synthetic test bypass changes only the PID-1 check.

### 12.2 Lifecycle

1. Hash the archive (the run's identity), compute `definitions_revision`, derive `target_dataset_version` exactly as
   `gold.publish` does. An unreadable archive stops here (exit 2) with no ledger row.
2. Take the **global lock** `pg_try_advisory_lock(71003)` on the supervisor connection (exit 3 if held).
3. **Recover** every `running` row (section 12.4). The global lock serializes compliant orchestrators in this database.
4. Insert the run with the supervisor connection's `pg_backend_pid()` and a random 62-bit nonce, then hold the nonce key and
   the per-run key `(71004, run_id)` on that same connection. The pair is what the fence checks.
5. **Ingest** (max 3 attempts), then **publish** (max 2). Silver is not a prerequisite: `gold.publish` runs its own `dbt
   build` into `candidate`. Each attempt is one ledger row, started in a transaction that locks the run row first (which also
   refuses a new attempt once a cancel is recorded) and finished the same way.
6. Ingest success requires the child's reported archive hash to equal the run's (`input_changed` otherwise) and the ledger to
   accept the batch (ZPL04: succeeded batch of this archive; `identity_mismatch` otherwise).
7. Each publish attempt gets a fresh 256-bit token. Only its SHA-256 is stored (`fence_digest`); the plaintext reaches the
   frozen publisher through `PGOPTIONS` (`datapilot.pipeline_run/attempt/fence`), which libpq applies to the connection that
   commits the publication. After EVERY publish attempt the ledger transaction locks the run row and **reconciles the atomic
   attribution first**: a committed publication wins over whatever the child, a timeout or a kill suggests.
8. A child reporting `already_published` becomes `already_current`; a recorded cancel then wins and the run ends `cancelled`
   (ZPL08 forbids the alternative). A child claiming `published` without an atomic record is a failure (`identity_mismatch`).

### 12.3 Supervision and containment

- **Stage children** run as `python -m warehouse.pipeline_stage ...` in their own session (`start_new_session`), so the
  process group is the unit of containment. They report through ONE JSON line on an inherited pipe (not stdout: dbt writes
  there). A report is one LF-terminated JSON object of at most 4 KiB with exact fields, types and unique keys. Each poll
  reads up to 16 KiB and retains at most 4 KiB plus one overflow byte. Exit 0 requires a valid success report. Exit 1
  requires a valid failure report to use its classification. A negative status is `killed`.
- **Health** checks the exact advisory key identities before recording and launching attempts, after child exit, and during
  polling and retry backoff. Each process poll checks timeout, lock health and recorded cancellation as applicable, then
  sleeps up to 0.5 s. Database round trips, process launch and scheduling add time between checks. Supervisor and ledger
  connections request a 5 s connect timeout, a 2 s default server statement timeout, TCP keepalives (5 s idle, 3 s interval,
  3 probes), and a 10 s TCP user timeout where supported. Row-locked ledger operations use 25 s lock and 28 s statement
  timeouts. These settings address separate failure modes and give no absolute application wall-clock guarantee.
- **Termination** (timeout, cancel): SIGTERM to the group, bounded grace, SIGKILL, then confirmation that the group is empty
  by `killpg(pgid, 0)` while reaping group members (`waitpid(-pgid)`, with the supervisor as a child subreaper so adopted
  orphans can be reaped). The default grace is 10 s, and post-SIGKILL confirmation gets 10 s. Supervision loss,
  unexpected runner exceptions, and cleanup after normal child exit skip the grace. Confirmation observes the recorded
  process group and cannot find descendants that changed groups or sessions.
- **Unconfirmed containment** produces exit 6 and ends retries. A run can still be `succeeded` if its publication was
  attributed. A later ledger error may leave the run for recovery. A publish that already acquired the fence's run row
  lock can still commit with its attribution. Later fence admission depends on the ledger state and the supervisor locks.
- **Container boundary**: Linux kills the remaining processes in a private PID namespace when its PID 1 exits. The
  synthetic test bypass relies on process group containment and the best-effort stage parent-death signal
  (`PR_SET_PDEATHSIG`), armed after `exec`.
- SIGTERM and SIGINT to the orchestrator record a cancel through the ledger and take the cancellation path. If the ledger
  says too late (a publication was attributed) the run completes instead.

### 12.4 Recovery and guarantees

- Recovery is `reconcile(run)`: lock the run row first (`lock_timeout` 25 s, `statement_timeout` 28 s, READ COMMITTED, so it
  waits behind a publication admitted by the fence and then sees its record); if `pipeline.publications` has a row, the
  attempt and run end `succeeded/published` with `recovered = true`; otherwise `interrupted` with `orchestrator_lost`
  (`supervision_lost` for loss detected in-process). It never invents success: success needs the atomic record.
- The database refuses `interrupted` while the recorded supervisor still holds the run (ZPL10/ZPL18). If that happens the
  orchestrator leaves the run for the next recovery (exit 7).
- **No instantaneous revocation is claimed.** After a connection loss a publisher admitted just before may still commit; its
  attribution is atomic with it, so reconciliation is exact. A publisher arriving after the run ended is refused at COMMIT.
- A cancel on a run whose supervisor is dead only records the request; the next orchestrator recovers it as `interrupted`.
- Retry is limited to `db_unavailable` (SQLSTATE `08001`, `08003`, `08006`, `57P01`–`57P03` or `53300`) and `lock_busy`
  (the exact frozen `Silver or Gold build already running` message). Unknown states, absent SQLSTATEs and ambiguous states
  such as `08007` receive no retry. Backoff doubles from 2 s to a 30 s default cap. The attempt budget starts after input
  hashing, allows a launch with at least 5 s remaining and clips the child timeout to the remaining budget. Connection
  setup, blocking ledger calls, launch overhead and termination/reconciliation can add to elapsed time.

### 12.5 Security and the actual same-container trust boundary

- Stage environments use a fixed allowlist. Supervisor, ledger and stage calls share the validated host, port, database
  and SSL mode. Stage connections receive `PGCONNECT_TIMEOUT=5`, and GSS encryption is disabled on both parent and child
  paths. The dbt adapter can supply its own connection timeout. The bundled dbt profile and configured paths are trusted
  inputs. Unexpected ambient `PG*` settings such as `PGHOSTADDR`, `PGSERVICE`, `PGPASSFILE` and `PGOPTIONS` are rejected.
- Ingest receives the loader credential. Publish receives the dbt credential and fence context. The supervisor holds all
  three database credentials and uses Linux `PR_SET_DUMPABLE=0` to restrict ordinary same-UID ptrace and access to sensitive
  `/proc` files. Children share the container, UID and filesystem. Trusted dbt and its macros receive the publisher
  credential and fence token. These controls provide no sandbox against privileged processes or access through shared files.
- Application events on stderr omit credential values, archive paths, raw SQL and exception text. Child stdout and stderr
  go to `/dev/null`. dbt's own disk logs under `DBT_LOG_PATH` follow dbt's logging policy and are outside the application's
  stderr controls.

### 12.6 Tests

| File | What | State |
|---|---|---|
| `tests/test_pipeline.py` | Portable orchestrator unit tests, including malformed reports, exact lock identity, supervision loss before launch, runtime gates, connection settings and retry classification | 150 passed in the Windows venv |
| `tests/test_pipeline_process.py` + `tests/pipeline_fake_stage.py` | Real Linux process tests, including a continuous pipe writer, exception-path cleanup and `PR_SET_DUMPABLE` | 15 passed on WSL Ubuntu with an import guard that rejects any database adapter use. Ubuntu lacks libpq. |
| `tests/test_pipeline_orchestrator_postgres.py` | Real ledger and fence tests, including a same-count replacement advisory key | **PENDING CI** |
| `tests/pipeline_repo_check.py` | static checks | 11 passed locally |

### 12.7 Limitations

- PostgreSQL execution and the production PID-1 path remain unverified. The Linux process tests exercised real subprocesses
  and signals without a database. CI collects the Phase 1a and Phase 1b suites via the checks image's default pytest discovery
  and treats any `test_pipeline*` skip as a failure. Local collection found 210 pipeline cases and observed the separate
  Copilot isolated-suite skip.
- `tests/test_pipeline.py` also reads `infra/pipeline.sql`, which the `checks` image now copies (no repository bind mount exists).
- Windows is not a supported runtime for `run` (process groups, `waitpid(-pgid)`).
- Same-container trust boundary (12.5). One publication per run; one running run at a time (`one_running_run`).
- The orchestrator does not clean `bronze.batches` rows of failed ingests (the frozen ingest records them by design).
- A cancel cannot stop an already-committed publication, by design (exit 9).
- The PID-1 reaping and subreaper behaviour is implemented but untested as PID 1.

### 12.8 Proposed Phase 2 acceptance (isolated stack, owner-triggered)

1. CI green on this commit: Phase 1a suite, section 12.6 PostgreSQL tests, the Linux process tests in the `checks` container.
2. In an isolated Compose project (not the Olist stack): apply `infra/pipeline.sql`, then run the orchestrator as the
   container's exec-form PID-1 entrypoint using a synthetic archive: success, repeat
   (`already_current`), `cancel` during dbt, `docker kill` of the container mid-publish followed by a new run (recovery).
3. Assert from the ledger and `published.dataset` only: states, one attributed publication per `published` run, none for
   `already_current`, no `running` rows, the dataset version equal to `target_dataset_version`.
4. Inspect logs for credentials, archive paths and exception text. Inspect `docker top` after each kill for survivors.
5. Only then consider the Olist stack, behind an explicit owner decision and with the ledger applied to a copy first.
