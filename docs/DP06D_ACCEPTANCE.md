# DP-06D Phase 2: isolated Docker acceptance of the pipeline orchestrator

Status: **portable tooling checks passed. Real Docker and PostgreSQL acceptance is pending.**
CI run 49895803643 reached Compose preflight and rejected the rendered model before resource creation. The next
owner-authorized Linux run must verify the compatibility corrections and the assumptions listed under "Unverified expectations."

    python3 infra/dp06d_acceptance.py [--report PATH]     # exit 0 only if every mandatory assertion ran and passed

## Files

| File | Role |
|---|---|
| `infra/compose.pipeline.yaml` | Override adding the `pipeline` service (profile `pipeline`). `compose.yaml` is unchanged. |
| `infra/compose.dp06d-acceptance.yaml` | Per-run image tags and invocation labels for cleanup. |
| `infra/dp06d_acceptance.py` | Harness (stdlib): scenarios, assertion registry, isolation, cleanup, report. Reuses `redact`, `clean_environment` and `Registry` from `infra/dp06c_acceptance.py` by path; DP-06C is untouched. |
| `tests/dp06d_driver.py` | Builds the four byte-reproducible synthetic archives (a, b, u, v). |
| `tests/dp06d_tooling_check.py` | Docker-free self-check, including deliberately failing scenarios. |
| `.github/workflows/dp06d-acceptance.yml` | Dedicated workflow. |

## The service (`infra/compose.pipeline.yaml`)

The existing `silver` Docker target (pinned dependencies, dbt). Exec-form entrypoint `python -m warehouse.pipeline`, `init: false`
(PID 1 of a private PID namespace), user `65534:65534`, read-only root filesystem with only `/tmp` writable, `cap_drop: [ALL]`,
`no-new-privileges`, no host port, only the internal `warehouse` network, the archive directory as a read-only bind mount at
`/archive`. Credentials follow the CLI contract: `PGPASSWORD` = loader, `DBT_PASSWORD` = publisher, `PIPELINE_PASSWORD` = ledger.
There is no `PIPELINE_TEST_MODE`; a test asserts its absence from the file, the rendered model and the running container.

## Isolation

* Unique project `dp06d-<run>` (4 random bytes), images `dp06d-<run>/warehouse:*`, database volume and network scoped to it.
* Compose uses an **empty** `--env-file` and removes all inherited `COMPOSE_*` variables. Preflight checks both runnable services,
  `db` and `pipeline`, in the rendered model. It requires the expected images, mounts and project-scoped resources. It rejects
  host ports, privileges, namespace sharing, unexpected binds and foreign resources. The known inactive `tools` and `api`
  profiles may appear in the rendered model. An unexpected active service or dependency fails preflight.
  Compose 5.1.3 JSON can emit a null database entrypoint, a decimal string for the 256 MiB tmpfs size, and an empty
  network IPAM object. Preflight recognizes these forms while requiring the image entrypoint, exact tmpfs size and
  default IPAM configuration.
* Five distinct generated credentials (`secrets.token_hex(24)`), passed through the subprocess environment (`-e NAME` by name, secrets for process inspection on stdin), never printed or placed on a command line.
* Synthetic archives only; no Olist data, no active-stack reference. A fingerprint of containers, volumes, networks and the fixed `datapilot-warehouse:*` image IDs must be identical before and after.
* Resource discovery checks command status, exact names and labels before claiming an empty project. Cleanup first inventories
  all matching resources, verifies the Docker daemon and requires both the expected name and invocation label. Containers,
  volumes and networks also require the exact Compose project label. A failed discovery or any unproven match blocks cleanup.
  Cleanup removes resources individually, including the invocation's pipeline image tag. The only `docker kill` targets a
  container this run started.
* Every command and wait has a timeout; every barrier is bounded; nothing relies on a fixed sleep.

## Scenarios and what they observe

Barriers are database observations (ledger attempt `running` plus a `pg_stat_activity` session waiting on a lock, or a `dbt build` process in `docker top`), never sleeps. A superuser `psql` session in the throwaway database holds `SHARE ROW EXCLUSIVE` on `bronze.batches` (blocks the ingest INSERT) or `published.dim_date` (blocks the publisher's first DELETE, which precedes the fenced COMMIT), so a stage is held in a known state. This blocks writers only; reads and the database healthcheck proceed.

| Id | Scenario | Key observations |
|---|---|---|
| A | Success, archive a | ingest barrier; run `succeeded/published`; attempts `loaded`, `published`; exactly one publication row equal to the run target, the dataset and the batch; evidence version and digest equal the publication's; archive SHA-256 equals the host-computed one |
| B | Same archive again | `already_loaded`/`already_current`; no new publication row; dataset and evidence unchanged |
| C | Archive b | new target and batch; evidence digest changed and equal to the new publication's; run A's row unchanged |
| D | Second orchestrator while a publish is held | exit 3; the ledger (runs, attempts, publications) is byte-identical; the holder is still running |
| E | Cancel through the real CLI | `recorded`; exit 4; run `cancelled`, publish attempt `cancelled`, cancel request recorded; publication and evidence unchanged; cancel of a finished run exits 9, unknown run 8; no database sessions left |
| F1 | `docker kill` of PID 1 while the publisher is blocked (deterministic pre-admission) | exit 137, container exited, no host process of its namespace alive; run still `running` before recovery; a new orchestrator recovers it as `interrupted/orchestrator_lost`, `recovered`, attempt `interrupted`; no publication row; publication and evidence unchanged |
| F2 | `docker kill` while `dbt build` runs (race-tolerant) | same stop checks; after recovery either `interrupted` with nothing published, or, if the commit won, `succeeded/published` with `recovered`, the attribution present and the dataset equal to the target. The branch taken is reported as an observation |
| G | Publish timeout of 10 s | exit 5; run `failed/timeout`, attempt `timed_out/timeout`; no attribution; container exited within a bound; no sessions left |
| H | Runtime and credentials | see below |

Unchanged-publication checks compare every column of the dataset and attribution rows, including publication and recording
timestamps. They compare retained evidence metadata and the SHA-256 of the stored UTF-8 bytes. A read-only repeatable-read
snapshot also records the row count and an order-independent SHA-256 for each of the nine analytical tables. Row hashes
include every column and preserve duplicate multiplicity. Sampling is restricted to the isolated synthetic database.
An existing publication with a missing table, a non-synthetic source or more than 10,000 rows in any table fails observation.
Each SQL statement has a 15-second limit, and the snapshot command has a 60-second limit.

H inspects the running container for hardening and checks PID 1's command line and environment protection. The stage user's
ability to read the stage child's environment provides the positive control. At the ingest lock, the ingest child must
carry the loader credential. During F2, one `/proc` sample must show the publisher child and its live `dbt build` child.
Their expected environment variables must contain the publisher credential. Observed stage processes must exclude the
ledger credential and the other stage's credential. Missing processes or unreadable child environments fail verification.

Application output is checked for generated credentials, sentinels, forbidden strings and unexpected JSON events. Failed
log retrieval or process inspection fails acceptance. A stopped container is confirmed by `docker inspect`.
The separate dbt disk log is scanned at the deterministic pre-admission publish barrier, after dbt finishes. The scan requires
a nonempty log of at most 64 MiB with no loader or ledger credential, and reports the publisher credential occurrence count.

## Mandatory assertion inventory

`MANDATORY` in `infra/dp06d_acceptance.py` (69 ids). A missing id fails the run, an unregistered id fails it, and the self-check forbids a constant-true placeholder except `build.image` and `database.schema` (each follows a command that raises on failure).

* preflight: `compose_version`, `isolation`, `clean_start`; `build.image`, `database.schema`
* A: `clean_start`, `ingest_barrier`, `exit_ok`, `run_and_stages`, `attribution`, `evidence_identity`
* B: `exit_ok`, `already_current`, `no_new_attribution`, `publication_unchanged`
* C: `exit_ok`, `published`, `identity_changed`, `evidence_changed`, `history_intact`
* D: `publish_barrier`, `exit_busy`, `no_ledger_row`, `holder_unaffected`
* E: `cancel_recorded`, `exit_cancelled`, `cancelled_state`, `previous_publication_intact`, `late_cancel_refused`, `contained`
* F1: `barrier`, `container_stopped`, `no_survivors`, `pre_admission_state`, `recovery_exit_ok`, `recovered_interrupted`, `publication_unchanged`
* F2: `barrier`, `container_stopped`, `no_survivors`, `recovery_exit_ok`, `reconciled_consistently`
* G: `exit_timeout`, `timed_out_state`, `no_attribution`, `bounded`, `no_survivors`
* h: `container_hardening`, `no_test_bypass`, `pid1_orchestrator`, `supervisor_protected`, `ingest_credentials`, `dbt_process_observed`, `publish_credentials`, `dbt_disk_log_scanned`, `config_error_redacted`, `input_error_redacted`
* inv: `terminal_states`, `no_running`, `attribution_exact`, `evidence_coherent`, `analytics_observed`
* logs: `well_formed`, `no_secrets`, `no_unexpected_events`
* regression: `copilot_boundary` (`infra/copilot_role.sql` then `tests/copilot_quality_boundary.sql`), `pipeline_boundary` (`tests/pipeline_boundary.sql`)
* cleanup: `complete`, `fingerprint_unchanged`

## Verified locally (no Docker, no PostgreSQL)

`python -m unittest -q tests/dp06d_tooling_check.py tests/dp06c_tooling_check.py tests/pipeline_repo_check.py`
uses a simulated scenario backend and a recording subprocess runner. The regressions include failed discovery, unlabeled
collisions, wrong or missing ownership, another matching project, rendered isolation violations, rewritten timestamps and
rows, missing dbt processes, and failed log and process commands. The suite also checks the Compose and workflow files and
the reproducibility of the four fixture archives.

## Unverified expectations (a first failure may be a wrong expectation, not a product defect)

* The read-only root filesystem and `cap_drop: [ALL]` are compatible with dbt 1.10 (`HOME`, target and log paths are under the tmpfs `/tmp`).
* Compose renders the scoped resources and effective mount options as expected, propagates invocation labels to one-off
  containers and the built image, and permits cleanup using those labels after a killed acceptance step.
* `docker top -eo pid,ppid,args` and container `/proc` capture the live dbt child and its expected environment before the F2
  kill. `docker inspect` reports the expected namespace and hardening values. Host `ps` confirms PID disappearance.
* PID 1's `/proc/1/environ` is root-owned and unreadable to the same uid after `PR_SET_DUMPABLE=0` inside the container.
* The synthetic archives u and v (b plus one order shaped like b's order `e`) pass the dbt tests; a and b are the existing fixtures.
* Blocking `bronze.batches` or `published.dim_date` with `SHARE ROW EXCLUSIVE` blocks only the intended statement; the killed publisher's blocked backend exits once the lock is released.
* Application stderr contains only the orchestrator's JSON events (no interpreter warnings).
* `tests/pipeline_boundary.sql` tolerates a ledger that already holds terminal runs.
* PostgreSQL emits all nine bounded content digests from the same snapshot as the publication and evidence metadata.

## Limitations

* The harness assumes a dedicated Linux Docker runner. Docker listing and deletion are separate operations. A privileged actor
  on the daemon can race those operations or forge labels. The active-environment fingerprint detects inventory drift.
* Publication integrity compares sampled states. The checks cannot detect a change that is completely reverted between
  observations. The dbt credential check covers processes visible during the sampled barrier.
* Cleanup covers named invocation resources and the built pipeline tag. Shared base images and build cache are outside its scope.
* Liveness of the PID-1 boundary is observed from the host (`docker top` before the kill, `ps` after); it relies on a rootful Linux Docker host such as a GitHub-hosted runner.
* The F2 race branch that takes the commit is unlikely to occur with the barrier used; it is covered by the simulation, not forced.
* A database owner or superuser can bypass the ledger (docs/DP06D.md section 3); the harness itself uses the superuser to hold locks and observe.

## GitHub Actions

`.github/workflows/dp06d-acceptance.yml` runs on pushes to `validation/dp06d-acceptance` and on `workflow_dispatch`.
It uses `contents: read`, the same pinned checkout as `bronze.yml`, a 60-minute job and a 50-minute acceptance step.
The portable checks run first. The harness writes an exclusive record keyed to the workflow run, attempt and job.
A completed preflight rejection records that it stopped before resource creation. The fallback then exits successfully
without contacting Docker, and the original acceptance step stays failed. After successful discovery, the record instead
holds the ownership claim written before resource creation. The fallback applies the same checks as in-process cleanup.
A missing or invalid record, an observation failure or an unproven resource makes the fallback fail and report to the job
summary. The fallback depends on GitHub Actions running the step and preserving runner temporary storage.
