# DP-06D Phase 3: durable pipeline monitoring (design checkpoint)

> **SUPERSEDED by `docs/DP06D_MONITORING.md`.** This is the Turn-1 proposal, kept for the record. The owner's mandatory corrections replaced
> its SECURITY DEFINER supervision helper with inline `pg_locks` logic, its lifetime aggregate with window-only counts, and added the
> `outside_window`, `no_publication` and `unknown` states. Where this text and `DP06D_MONITORING.md` differ, the latter wins.

Baseline `feat/backend` d6e79de. Status: **proposal for owner review**. Nothing here is built, applied, committed or run.
Phases 1a, 1b and 2 are not touched. Verified by reading source only: no PostgreSQL, Docker or test run was made, so every
database behaviour below is an expectation that the first CI run must confirm.

## 1. What exists (verified in source)

* `pipeline.runs`, `pipeline.stage_attempts`, `pipeline.publications`: owned by `datapilot_pipeline_owner`, no PUBLIC privilege,
  nothing for loader/dbt/API/Copilot. Checked by `tests/pipeline_boundary.sql` (part 1) and `tests/copilot_quality_boundary.sql`.
* Sensitive columns: `supervisor_pid`, `supervisor_nonce`, `fence_digest`, `xact_id`, `evidence_digest`, `archive_sha256`,
  `definitions_revision`, `target_dataset_version`, `batch_id`, `exit_code`, `recorded_at`.
* The API role (`datapilot_api`: read-only default, 2 s statement timeout) reads exactly four `gold.v_*` views, never a base table
  and has no schema `USAGE` on `published`, `bronze` or `pipeline`. Precedent: `gold.v_quality_evidence` is a superuser-owned view over
  `published.quality_evidence`, granted to the API role only (`infra/quality.sql`). `tests/test_catalog_postgres.py` pins the API
  grant set to those four views.
* `/ops/status` and `/metrics` (`backend/observability.py`) read through `main.snapshot()` (REPEATABLE READ, READ ONLY, 2 s
  timeouts) with single-flight `Cached` observations (light 5 s, evidence 30 s, 2 s refresh floor). The `pipeline` section is the
  dbt evidence of the CURRENT publication only; its `history` string says "no run history exists".
* The ledger is append-only, one `running` run at a time, at most 5 attempts per run (3 ingest, 2 publish). A dead
  orchestrator leaves its run `running` until the next orchestrator recovers it; the API role cannot see `pg_locks`.

## 2. Proposed read boundary: three narrow views, same role, no new credential

New file `infra/pipeline_monitor.sql` (additive, idempotent, one transaction, applied as the bootstrap superuser AFTER
`infra/pipeline.sql`; needs no password). It creates three views in schema `gold`, owned by the superuser exactly like every
existing gold view, each `WITH (security_barrier = true)`, then `REVOKE ALL ... FROM PUBLIC` and
`GRANT SELECT ... TO datapilot_api` (nothing else, to nobody else). Because the views live in `gold`, the API role still has **no
privilege of any kind on schema `pipeline`**, so every existing assertion on `pipeline.*` stays true unchanged.

### 2.1 Exact columns (this list is the allowlist; a test compares `information_schema.columns` to it)

`gold.v_pipeline_runs`: the 50 newest runs (`ORDER BY run_id DESC LIMIT 50` inside the view, so a direct `SELECT *` is bounded too).

| Column | Source / derivation |
|---|---|
| `run_id`, `source`, `state`, `outcome`, `error_class`, `recovered`, `cancel_requested_at`, `started_at`, `finished_at` | `pipeline.runs` as is |
| `supervision` | `'not_applicable'` unless `state='running'`; else `'held'`/`'not_held'` from `pipeline.supervised(run_id)` (boolean only; see D4) |
| `published_dataset_version`, `published_at`, `publish_attempt` | `pipeline.publications` LEFT JOIN, NULL unless attributed |
| `is_current_publication` | attributed AND an identical `(dataset_version, published_at)` row exists in `published.dataset` now |

`gold.v_pipeline_attempts`: attempts of the runs in `v_pipeline_runs` (at most 250 rows).
Columns: `run_id`, `stage`, `attempt`, `state`, `result`, `error_class`, `started_at`, `finished_at`.

`gold.v_pipeline_status`: exactly one row, computed over the WHOLE ledger (tiny table, aggregate only).
Columns: `schema_version` (literal `'dp06d-m1'`), `runs_running`, `runs_succeeded`, `runs_failed`, `runs_cancelled`,
`runs_interrupted`, `runs_recovered`, `last_success_finished_at`, `current_dataset_version`, `current_published_at`
(NULL when `published.dataset` is empty), `current_run_id` (the run whose attributed publication equals the current one, else NULL).

### 2.2 Explicitly denied (never selected by any view, no grant on any base table)

`supervisor_pid`, `supervisor_nonce`, `fence_digest`, `xact_id`, `evidence_digest`, `recorded_at`, `batch_id`, `exit_code`,
`definitions_revision`, `archive_sha256`, `pipeline` (constant), and `target_dataset_version` for any run that did not publish.
An attributed `published_dataset_version` is the same non-secret identity string `/api/v1/dataset` already serves; the target of an
unpublished run (which embeds an archive hash that was never published) is withheld. No `pg_locks` row, pid or lock key is exposed.

### 2.3 Why this and not the alternatives

| Option | Verdict |
|---|---|
| Grant the API role `USAGE` on `pipeline` plus column grants | Rejected: breaks the pinned "API has nothing on `pipeline`" invariant and exposes the schema to any API-role SQL. |
| `SECURITY DEFINER` function | Rejected: needs `EXECUTE` on a function (the boundary tests deliberately pin "nobody may execute a pipeline function"), more attack surface than a view. |
| Dedicated `datapilot_monitor` login role | Rejected for now: new credential, compose and secret plumbing for no additional isolation, since the API role is already read-only and view-only. Revisit only if the ops surface is ever exposed beyond loopback. |
| Views owned by `datapilot_pipeline_owner` | Rejected: would give that NOLOGIN role `CREATE` on `gold`. Superuser ownership matches `gold.sql`/`quality.sql`. |

The Copilot role gets nothing (not granted, `REVOKE ALL FROM PUBLIC`); it is not a member of the API role (already tested).

## 3. Application side

New `backend/pipeline_monitor.py` (psycopg is already a dependency; no new package). Small additive edits to
`backend/observability.py` only: a third `Cached` (`ops.orchestration`, TTL 5 s, floor 2 s, single-flight), one new key in
`status_body`, new metric families in `render`, call-outs delegated to the new module. `backend/main.py`, `api.py`, `quality*`,
`catalog*`, `warehouse/*` and the frozen Lab files stay byte-identical. `/readyz`, `/livez` and the readiness verdict never read
the ledger: orchestration problems cannot take analytics out of rotation.

Reader: its own connection (not `main.snapshot`, which raises `IncompleteSnapshot` when nothing is published, but a first run or
failed runs must still be visible before any publication exists). Same settings as `main.snapshot`: user `datapilot_api`, 2 s connect,
`REPEATABLE READ, READ ONLY`, `SET LOCAL statement_timeout='2s'`. It calls `metrics.database_error()` on `psycopg.Error` so
`datapilot_database_errors_total` stays truthful. One transaction, all-or-nothing:

1. `to_regclass` for the three views. 0 resolve: `not_installed`. 1 or 2: `incompatible` (partial install).
2. `v_pipeline_status` (check `schema_version`), then `v_pipeline_runs ORDER BY run_id DESC LIMIT 10`, then `v_pipeline_attempts`
   for exactly those ids, then `now()` (database clock, so elapsed time never mixes clocks).

Validation in Python before anything is reported: state/stage/result in closed enums (DB CHECK vocabularies), `error_class` matches
`^[a-z_]{1,32}$` (not enumerated, so a future class cannot break the monitor), timestamps tz-aware, at most 10 runs and 5 attempts
per run, no attempt for an unlisted run. Any violation: `incompatible`, nothing interpreted. Durations: finished minus started, `null` when
negative; elapsed for a running run is database `now()` minus `started_at`.

## 4. Response contract

Additive: one new top-level key `orchestration` in `GET /ops/status`; every existing key and value is unchanged
(`evidence_legend` unchanged; no change to `readiness`, `components`, `http`, `publication`, `quality`). Routes, guard (loopback Host,
no Origin/Forwarded), `Cache-Control: no-store`, `X-Request-ID`, no query parameters and the error envelope are unchanged. Still not in
OpenAPI, not a public or browser API.

```
"orchestration": {
  "evidence": "observed" | "unavailable",
  "state": "observed" | "empty" | "not_installed" | "incompatible" | "unavailable",
  "reason": null | "unreachable" | "timeout" | "denied" | "read_failed",       // only when unavailable
  "observed_at": <completion time of the ledger observation>,
  "scope": {"runs_returned": n, "runs_max": 10, "history_cap": 50},
  "totals": {"scope": "all_recorded_runs", "running", "succeeded", "failed", "cancelled", "interrupted", "recovered"},
  "last_success_finished_at": ts | null,
  "current_publication": {"attribution": "attributed|unattributed|no_publication|publication_changed|unobserved",
                          "run_id": int|null, "dataset_version": str|null, "published_at": ts|null},
  "runs": [ Run, ... ],                      // newest first, at most 10; runs[0] is the latest
  "note": "Durable orchestration history from the pipeline ledger. Not the dbt evidence in `pipeline`."
}
Run     = {"run_id","source","state","outcome","error_class","recovered","cancel_requested_at","started_at","finished_at",
           "duration_seconds"|null, "elapsed_seconds"|null (running only),
           "supervision": "held|not_held|not_applicable", "awaiting_recovery": bool,
           "publication": null | {"dataset_version","published_at","publish_attempt","is_current": bool|null},
           "attempts": [Attempt]}
Attempt = {"stage","attempt","state","result","error_class","started_at","finished_at","duration_seconds"|null}
```

Semantics:

* States are the ledger's own vocabulary, never relabelled. A run whose supervisor is gone but which no orchestrator has recovered stays
  `state: "running"` with `supervision: "not_held"` and `awaiting_recovery: true`. `interrupted` appears only once the ledger says so.
* `recovered: true` means the ledger recorded a recovery, with `succeeded` (a publication was reconciled) or `interrupted`.
* Cancellation: `cancel_requested_at` non-null on a `running` run is a pending request. Refused cancellations (too late, CLI exit 9)
  leave no ledger trace and are therefore invisible by design; stated in the doc.
* Attribution, historical versus current: `attributed` means the currently published `(dataset_version, published_at)` was written by
  the fence for `run_id`. `unattributed` means a publication exists but no run owns it (manual publication, or pre-ledger). `no_publication`: nothing published.
  `already_current` runs have `publication: null` by design. Older attributed publications report `is_current: false`.
* Separation from DP-06C: `pipeline.last_run` remains dbt evidence for the current publication, labelled `historical`. `orchestration` is
  ledger history, labelled `observed`. The two are never merged, never share a field or a metric name.
* DP-06C compatibility item needing approval (D5): `pipeline.history` currently says "no run history exists", which becomes false
  once `orchestration` exists. Proposal: reword to "unavailable: this section reads only the dbt evidence of the current publication;
  durable run history is reported under `orchestration`". It still starts with `unavailable`, the only thing `tests/test_observability.py:163` pins.

## 5. Prometheus metrics: fixed cardinality, prefix `datapilot_orchestration_`

The prefix is deliberately different from the existing `datapilot_pipeline_last_run_duration_seconds` (dbt evidence). No label ever carries
a run id, version, error class, path or free text. Gauges are absent, not zero, when the fact is unobserved.

| Metric | Labels | Series |
|---|---|---|
| `ledger_state` (one-hot) | `state` in 5 values | 5 |
| `observed_timestamp_seconds` | none; absent unless `observed`/`empty` | 1 |
| `runs` (all recorded runs) | `state` in 5 values | 5 |
| `runs_recovered` | none | 1 |
| `latest_run_state` (one-hot, absent with no run) | `state` | 5 |
| `latest_run_started_timestamp_seconds`, `latest_run_finished_timestamp_seconds`, `latest_run_duration_seconds` (last two absent while running) | none | 3 |
| `latest_run_cancel_requested`, `latest_run_recovered`, `latest_run_awaiting_recovery` (0/1) | none | 3 |
| `latest_run_attempts` | `stage` (2) x `state` (6) | 12 |
| `last_success_timestamp_seconds` | none | 1 |
| `current_publication_attribution` (one-hot) | `attribution` in 5 values | 5 |

Hard bound: at most 41 added series, independent of ledger size or content. Skipped on purpose: per-attempt histograms and per-run labels.

## 6. Freshness and cache consistency

* TTL 5 s from the END of an observation (matches the legend's "cached for a few seconds"); `observed_at` is that completion time. Single-flight,
  so concurrent scrapes wait on one observation: at most one ledger connection and five statements per 5 s regardless of scrape rate.
  Worst case is bounded per statement, not by a wall-clock deadline (same stance as DP-06C): about 12 s.
* The ledger snapshot carries its own `current` identity, read in the same transaction. At report time ONE light-probe observation is taken (same rule as
  `evidence_view`). If the identities differ the attribution is `publication_changed`, every `is_current` becomes `null`, both caches are
  invalidated (each refreshes at most once per 2 s). If the light probe has no publication or failed: `unobserved`. The run list and totals are not
  publication-scoped and stay reported. Recovery needs no restart.
* A failed observation replaces the cached value (never serves older data after a failure).

## 7. Failure semantics

| Situation | `state` | Metrics | HTTP |
|---|---|---|---|
| Views absent (`pipeline_monitor.sql` not applied, or `pipeline.sql` absent) | `not_installed` | `ledger_state{not_installed}=1`, nothing else | `/ops/status` 200 |
| Some views missing, `schema_version` mismatch, out-of-vocabulary value, cap exceeded | `incompatible` | same | 200 |
| Installed, zero runs | `empty` (totals all 0, `runs: []`) | totals 0, no `latest_*` | 200 |
| Database down, credential unset | `unavailable` / `unreachable` | `ledger_state{unavailable}=1` | 200 |
| Statement timeout | `unavailable` / `timeout` | same | 200 |
| `42501` (grant missing) | `unavailable` / `denied` | same | 200 |
| Any other `psycopg` error or validation exception | `unavailable` / `read_failed` | same | 200 |

Never 5xx and never a readiness change. `unavailable` is never read as healthy or as failed. Error text, SQLSTATE, SQL, host and
DSN never reach the payload, a metric or a log line (class names and fixed codes only, per the DP-06C log rules).

## 8. Security invariants (each has a test below)

1. The API role holds exactly `SELECT` on the three new views and nothing on schema `pipeline`, base tables, or any function; the 4 existing grants are unchanged.
2. The views expose exactly the allowlisted columns; none of the denied columns appears in any view, response, metric or log.
3. The Copilot role gains nothing: no privilege on the views, still exactly three readable relations, no membership in the API role.
4. Everything is read-only: API role `default_transaction_read_only`, `READ ONLY` snapshot, no write path, no new route verb, no execution control.
5. Bounded work: view caps (50 runs, 250 attempts, 1 status row), request cap of 10 runs, 5 s single-flight cache, 2 s statement timeouts.
6. `pipeline.sql`, gold publisher, fence, orchestrator, Olist stack and forecasting code are byte-identical (checked by a diff test).
7. A published identity never gets an attribution that belongs to another publication.
8. The monitor cannot change readiness, analytics responses or the Copilot path.

Known limits (stated, not hidden): the exposure guard stays "accidental exposure only, not authentication"; the `supervision` flag is an observation of
the instant, not proof (docs/DP06D.md section 5); a superuser or database owner can still alter the views; a pre-ledger or manually
published dataset is `unattributed`, which is not an error.

## 9. File scope

New: `infra/pipeline_monitor.sql`, `backend/pipeline_monitor.py`, `tests/test_pipeline_monitor.py` (portable),
`tests/test_pipeline_monitor_postgres.py` (named `test_pipeline*` so the existing "no skips" CI rule applies), `tests/pipeline_monitor_boundary.sql`,
`docs/DP06D_MONITORING.md`, acceptance files in section 11.
Edited (approval needed, see D): `backend/observability.py` (about 30 lines), `tests/test_catalog_postgres.py` (the pinned `VIEWS` set), `.github/workflows/bronze.yml`
(apply the SQL after `pipeline.sql`, run the boundary file), `Dockerfile` (one `COPY` for the SQL if the `checks` image needs it; unverified), `docs/DP06C.md` pointer.
Untouched: `infra/pipeline.sql`, `infra/gold.sql`, `infra/quality.sql`, `infra/copilot_role.sql`, `tests/pipeline_boundary.sql`, `tests/copilot_quality_boundary.sql`,
`warehouse/*`, `backend/main.py`, `backend/api.py`, compose files, DP06D acceptance harness. (Copilot isolation is asserted in the NEW boundary file instead of editing the accepted ones.)
Rollback: `DROP VIEW gold.v_pipeline_status, gold.v_pipeline_attempts, gold.v_pipeline_runs;`. Do this before the `DROP SCHEMA pipeline CASCADE`
rollback in `pipeline.sql`; CASCADE would otherwise silently drop the dependent views.

## 10. Test matrix

Portable (`tests/test_pipeline_monitor.py`, no database):
every state/outcome/error combination renders; empty, not_installed, partial install, schema mismatch, unknown enum, over-cap, naive timestamp
-> `incompatible`/`unavailable` with nothing interpreted; running with lost supervision is `running` + `awaiting_recovery`, never `interrupted`;
negative duration -> null; attribution matrix (attributed, unattributed, already_current, older publication, no publication); identity change between
light and ledger -> `publication_changed`, `is_current` null, both caches invalidated once per floor; database outage after a good observation never serves old data;
single-flight under concurrent scrapes; metric series count at most 41 with a hostile ledger (huge ids, odd error classes, 50 runs); no denied column name or secret in JSON, metrics or logs;
existing `/ops/status` keys and `/metrics` families byte-compatible (golden diff); `/readyz` and `/livez` make no ledger call; a failing ledger never changes `/readyz`.

PostgreSQL (`tests/test_pipeline_monitor_postgres.py`, `tests/pipeline_monitor_boundary.sql`, in the existing CI job):
API role `has_*_privilege` exactly as 8.1; `SELECT * FROM pipeline.runs|stage_attempts|publications` and every pipeline function denied to the API role;
`information_schema.columns` equals the allowlist; views reject `INSERT/UPDATE/DELETE`; `security_barrier` set; 50/250-row caps with 60 synthetic runs; real ledger
driven through the writer role and the real fence: success, already_current, failed, cancelled, cancel-pending, timeout, interrupted+recovered, recovered-published;
`supervision` held then not_held after the holder session closes; `is_current` flips after a newer publication and after a manual republish (unattributed);
view results equal a superuser read of the ledger; Copilot role has no privilege on the views and still reads exactly three relations; the views survive a re-run of `pipeline.sql`;
statement timeout and connection loss map to `unavailable`; the monitor session leaves the ledger and row hashes untouched.

## 11. Isolated acceptance strategy

Same discipline as DP-06C/DP-06D acceptance, no Olist, no host port, owner-triggered, dedicated workflow on `validation/dp06d-monitor`.
New files only: `infra/dp06d_monitor_acceptance.py` (imports the DP-06D harness by path, as DP-06D imports DP-06C), a compose override adding an `api` service to the
isolated project (loopback only, no host port), `tests/dp06d_monitor_tooling_check.py` (Docker-free simulation including deliberately failing scenarios), workflow file.
Scenarios, observed read-only through `docker compose exec api` against `http://127.0.0.1:8000` and compared to a superuser read of the ledger:

* M1 views not installed: `not_installed`, `/readyz` unchanged. M2 installed and empty: `empty`. M3 running at the publish barrier: `running`, `held`, elapsed grows.
* M4 success then repeat: `published` then `already_current`, attribution `attributed` to run 1 while run 2 is `already_current`.
* M5 cancel: pending request visible, then `cancelled`. M6 timeout: `failed/timeout`. M7 `docker kill` of the orchestrator: `running`/`not_held`/`awaiting_recovery`, then after a new run
  `interrupted`+`recovered`. M8 manual republish of an older version: `unattributed`. M9 stop the database: `unavailable`, `/readyz` 503 from DP-06C, then recovery without restart.
* Invariants: the API role privileges and column allowlist inside the container's database, Copilot boundary SQL, credential and denied-column scan of `/ops/status`, `/metrics` and logs,
  metric series bound, the active-environment fingerprint before and after, byte-identity of the frozen files. Each assertion id is registered, mandatory and unconditional, as in DP-06D.

Nothing is claimed as passed until a green CI and Docker run exist.

## 12. Decisions requested from the owner

* **D1** Boundary: three superuser-owned `gold` views granted to the existing API role (recommended) versus a dedicated monitor role.
* **D2** New additive `infra/pipeline_monitor.sql` leaving Phase 1a files untouched (recommended) versus editing `pipeline.sql`.
* **D3** Edit the pinned API-grant test (`VIEWS` 4 -> 7) and add the apply step to `bronze.yml`.
* **D4** Include the `supervision`/`awaiting_recovery` flag (calls `pipeline.supervised()` from the view; recommended) versus age-only.
* **D5** Additive `orchestration` key, and reword the false `pipeline.history` sentence (recommended) versus leave it.
* **D6** TTL 5 s versus 30 s; window sizes (view cap 50, response 10).
* **D7** Expose the attributed `dataset_version` (recommended, already a public identity) versus only `is_current` and `published_at`.
