# DP-06D Phase 3: durable pipeline monitoring (implemented contract)

Status: **R1, PENDING CI.** The real PostgreSQL tests, SQL boundary script, CI install and rollback steps,
and isolated M1–M9 acceptance still need execution.
This document supersedes `docs/DP06D_PHASE3_DESIGN.md` where the two differ (the design used a SECURITY DEFINER helper and a
lifetime aggregate; the owner's corrections replaced both).

Scope: a read-only view of the durable pipeline ledger (`pipeline.*`, Phase 1a) inside the existing operational endpoints
(`/ops/status`, `/metrics`). No write, no control, no scheduler, no public or browser-facing contract, no change to the
orchestrator, the publication fence, the Gold publisher or the Olist stack. `/readyz` and `/livez` never read the ledger.

## 1. What it reports (and what it does not)

The `orchestration` section of `/ops/status` is **additive**; every DP-06C key and metric keeps its meaning. It reports the
**recent window** only: the newest 50 runs the database exposes, of which the newest 10 (with their stage attempts) are returned.
There is **never a lifetime** total, count or rate; `totals.scope` is the literal `recent_window`, every window metric says so in
its help text, and `window.truncated` says when older runs exist.

| field | meaning |
|---|---|
| `evidence`, `state`, `reason` | `observed`/`empty`/`not_installed`/`incompatible`/`unavailable`; reason only for `unavailable` (`unreachable`, `timeout`, `denied`, `read_failed`) |
| `window`, `totals` | `{max_runs, runs, truncated}` and per-state counts of the window, plus `recovered` |
| `last_success_in_window_finished_at` | newest succeeded run **in the window**; null does not mean "never" |
| `runs[]` | state, outcome, `error_class` (closed vocabulary), `recovered`, `cancel_requested_at`, times, durations, `supervision`, `awaiting_recovery`, `publication`, `attempts[]` |
| `current_publication` | `attribution` plus, only when tied to the ledger, `run_id`, `dataset_version`, `published_at` |

`pipeline.history` (the DP-06C dbt-evidence section) was reworded to say that it reads only the dbt evidence retained for the
current publication and that orchestration history, when installed, is under `orchestration`. The two are different facts: dbt
evidence is historical and attached to a publication; the ledger is the durable record of what the orchestrator did.

### Attribution (complete identity, never the version alone)

The current publication is compared with the ledger by the **complete** `(dataset_version, published_at)` identity, using the one
light probe the whole response is built from.

| `attribution` | meaning |
|---|---|
| `attributed` | the ledger holds the publication of exactly this identity (`run_id` given) |
| `unattributed` | window complete, no ledger publication has this identity: a manual or pre-ledger publication |
| `outside_window` | window truncated, none in it: the owner may be an older run |
| `no_publication` | nothing is published |
| `publication_changed` | the probe and the ledger snapshot disagree; per-run `is_current` is withheld (null) and both caches are refreshed (2 s floor) |
| `unobserved` | the database or the ledger could not be observed |

A re-publication of the **same** `dataset_version` has a new `published_at`, so it is `unattributed`, not the earlier run's
(M8). An `already_current` run has no publication and never takes the attribution (M4).

### Supervision and `awaiting_recovery`

`supervision` is one of `not_applicable` (run finished), `held`, `not_held`, `unknown` (standby). It is a **single-instant,
best-effort observation**, not proof of liveness: it checks the recorded supervisor PID, the database-specific advisory key
`(71004, run_id)` and the nonce key, exactly like `pipeline.supervised()`, but computed inline over `pg_catalog.pg_locks` because
PostgreSQL requires the *caller* to hold EXECUTE on functions used in a view. No PID, nonce or key is ever exposed.
`awaiting_recovery` is true only for a `running` run whose supervisor was observed `not_held` and is older than the 30 s startup
grace; false for finished or `held` runs; null (not established) for `unknown`, a young run or an unreadable clock. A refused
cancel leaves no ledger row, so it is invisible here.

## 2. Database privileges

The bootstrap superuser owns three `security_barrier` views in `gold`. The install grants `SELECT` to `datapilot_api` and
checks ownership, relation ACLs, column ACLs and effective access before committing. A PUBLIC grant or a grant to any
other non-owner role on the views aborts installation. The effective-access check also catches inherited access by
application roles, including Copilot.

| view | content |
|---|---|
| `gold.v_pipeline_status` | exactly one row: window counts, `window_truncated`, last success, current identity, `current_run_id` |
| `gold.v_pipeline_runs` | the 50 newest runs (`ORDER BY run_id DESC LIMIT 50`), no PID, nonce, digest, batch or target |
| `gold.v_pipeline_attempts` | attempts of those runs, no fence digest or exit code |

The API role then has **exactly seven** SELECT grants (the four existing views plus these three; the catalog test is narrowed to
`4` without and `7` with monitoring) and **no** USAGE on schema `pipeline`, no table or function privilege there, no write
privilege, and the Copilot role has no access (still exactly three relations). `security_barrier` is not authorization: every
denial in `tests/pipeline_monitor_boundary.sql` and `tests/test_pipeline_monitor_postgres.py` comes from a missing privilege.

## 3. Bounded cost and freshness

One REPEATABLE READ READ ONLY connection per observation, `statement_timeout = 2s`, explicit column lists, deterministic
ordering, every read bounded (status 1 row, runs 10, attempts 50). A 5 s single-flight cache (TTL measured from the end of an
observation) means probe and scrape rates cannot raise database load. No whole-ledger aggregate exists. Failures are explicit
states, never stale data; the failure text is never read (SQLSTATE class only), only the exception class name is logged, and
`datapilot_database_errors_total` keeps its DP-06C meaning (it is not incremented by this reader).

Run and attempt error classes use the exact accepted ledger domain. Unknown values make the observation incompatible.
Psycopg 3.3.4 connection failures without a SQLSTATE, including a rejected password during the handshake, report
`unreachable`. A reported SQL permission denial is `denied`.

## 4. Metrics

Prefix `datapilot_orchestration_`, at most 43 series whatever the ledger holds, labels only `state` and `component` (the stage),
all from closed vocabularies: `ledger_state`, `observed_timestamp_seconds`, `window_runs`, `window_runs_recovered`,
`window_truncated`, `last_success_in_window_timestamp_seconds`, `latest_run_state`, `latest_run_started_timestamp_seconds`,
`latest_run_finished_timestamp_seconds`, `latest_run_duration_seconds`, `latest_run_cancel_requested`, `latest_run_recovered`,
`latest_run_awaiting_recovery`, `latest_run_attempts`, `current_publication_attribution`. A gauge whose fact is not established is
**absent**, never zero.

## 5. Install, repeat, rollback

Install (after `infra/pipeline.sql`, as the bootstrap superuser): `psql -v ON_ERROR_STOP=1 < infra/pipeline_monitor.sql`. It is one
transaction (`CREATE OR REPLACE`, so repeating it is safe) and refuses to run without the ledger, `published.dataset` and the API
role. Existing ownership or privilege drift aborts the transaction and requires operator correction. Until installation,
the reader reports `not_installed`.

Independent Phase 3 rollback: `infra/pipeline_monitor_rollback.sql` drops the three views (no CASCADE). The ledger, the fence
trigger and every attributed publication are untouched; the API's grants return to four.

**Dependency ordering for a later full pipeline rollback:** run `pipeline_monitor_rollback.sql` **first**, then the Phase 1a
rollback. Reversed, `DROP SCHEMA pipeline CASCADE` silently removes the three views too (they depend on the ledger tables), which
is why CI proves both orders inside rolled-back transactions.

The `checks` image copies both SQL files (`infra/warehouse.Dockerfile`; `.dockerignore` whitelists them). CI (`bronze.yml`)
applies the install after `pipeline.sql`, applies a deliberately broken copy to prove atomicity (nothing installed, and a failing
re-install preserves definitions, owners and privileges), repeats the install, runs the boundary script after
`copilot_role.sql`, and finishes with the rollback/reinstall lifecycle comparing a hash of the ledger, publications and fence.
The atomicity probe verifies its disposable definition and PUBLIC grant before raising a marker error. A control commits those
changes before raising the same error to prove the fingerprint detects an ineffective rollback.

## 6. Tests

| layer | file | needs |
|---|---|---|
| portable contract, state, attribution, metrics, SQL text | `tests/test_pipeline_monitor.py`, `tests/test_observability.py` | nothing |
| static wiring | `tests/pipeline_monitor_repo_check.py` | nothing |
| real fence, exact grants and drift cases, advisory lock cases, timeout recovery, domain parity and 55-run window | `tests/test_pipeline_monitor_postgres.py` | isolated PostgreSQL (CI) |
| SQL boundary (rolled back) | `tests/pipeline_monitor_boundary.sql` | PostgreSQL (CI) |
| isolated acceptance M1-M9 | `infra/dp06d_monitor_acceptance.py`, `docs/DP06D_MONITORING_ACCEPTANCE.md` | Docker (CI branch) |

## 7. Known limits

- `awaiting_recovery`/`supervision` are one instant of `pg_locks`; they say nothing about the next instant.
- Counts and the last success describe the window only; `outside_window` means the owner may be older than the window.
- A refused cancellation leaves no ledger trace and cannot be monitored.
- The exposure guard (Host/Origin/forwarded-header restrictions) is not authentication. The section reveals run history,
  stage outcomes and a closed set of error classes to anyone who can reach `/ops/status`; keep it unexposed.
- The inline supervision logic must stay in step with `pipeline.supervised()`; the boundary script compares them for held, absent,
  wrong-PID, wrong-nonce and wrong-run-key cases, but only once it runs in CI.
- The plan check uses a rolled-back 4,000-run fixture. It counts scan work for the three operational reads with `EXPLAIN ANALYZE`
  and allows plan variation within a row budget. It uses no timing threshold.
- Unexecuted: the SQL against PostgreSQL, `.dockerignore`/`COPY` visibility in the `checks` image, `security_barrier` planner
  behaviour, and the `CASE` short-circuit of the `pg_locks` subplan.
