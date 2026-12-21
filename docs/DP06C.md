# DP-06C · Monitoring and observability

Status: implemented on `feat/backend`, **not committed**; awaiting owner review and remote CI. One new module (`backend/observability.py`), stdlib only, no new dependency, no new service, no schema change, no contract change.

## Architecture in one paragraph

An outermost **pure-ASGI observer** records every HTTP request (including the Copilot route, which the Copilot dispatcher answers before the inner request context runs): route *template*, method, status class, time to response start. It writes one JSON access-log line and updates in-memory counters. **Operational routes** expose liveness, readiness, a Prometheus text endpoint and one JSON status document. Database-derived facts (publication identity, retained quality evidence) are read through the existing restricted API role and the existing DP-06B resolver, cached for seconds so probes and scrapers cannot amplify load. The existing server-generated `X-Request-ID` remains the only correlation identifier; callers cannot inject one.

### Why Prometheus text, and why no Prometheus client, Grafana or collector

The Prometheus exposition format is a de facto standard, costs a few dozen lines to emit, and lets a future Prometheus, Grafana Agent or `curl` consume the data. `prometheus_client` is **not** adopted: it is not installed, the API image has an offline-rebuild path from pinned images, and a new pin would force a rebuilt image and Docker acceptance for a handful of counters. The in-process registry is deliberately small (one counter family, one histogram, three more counters). Grafana, Alertmanager and any hosted service are not introduced: nothing here needs them, and each would need approval.

## Evidence vocabulary (used in every payload)

| Term | Meaning |
|---|---|
| `observed` | Measured by this process through the restricted API role. Cached: the TTL (5 s identity, 30 s evidence) runs from the END of an observation, and `observed_at` is that completion time, so a served value can be older than its TTL by the length of one observation. |
| `historical` | Recorded when the current publication was built (retained quality evidence). Says nothing about now. |
| `unavailable` | Could not be established, with a reason. Never read as healthy and never read as failed. |
| `process_local` | Counted by this process since start. Resets on restart. Not a history and not durable. |

## Operational endpoints (proposed contract; deliberately not in `contracts/openapi.yaml`)

All GET, JSON unless stated, `Cache-Control: no-store`, `X-Request-ID` on every response, no query parameters (422), other methods 405.

| Route | Purpose | Success | Failure |
|---|---|---|---|
| `/livez` | The process and its event loop answer. No I/O of any kind. | 200 `{"status":"alive"}` | none by design |
| `/readyz` | The analytical service can answer: the API role connects **and** a publication identity exists. | 200 `ready` or `degraded` | 503 `not_ready` |
| `/metrics` | Prometheus text exposition 0.0.4. | 200 `text/plain` | – |
| `/ops/status` | Everything below in one document for a future Operations Center. | 200 | – |

`/readyz` body: `{"status","checks":{"database":"ok|failed","publication":"observed|missing|unknown"},"optional":{"catalog","quality_inventory"},"observed_at"}`.

* `not_ready` (503): database unreachable or credentials unset, or no dataset row. Only these fail readiness.
* `degraded` (200): serving, but the catalog snapshot or quality inventory failed to load. Those routes already answer 503 on their own; they do not take analytics out of rotation.
* Readiness reflects the last light observation, so a change in database health can take up to 5 s plus one observation to show.
* Business-date age is **never** a criterion. The Olist dataset's 2018 coverage is reported as a fact, not a defect.
* Copilot is not probed (it is not activated in this service and its isolation is unchanged); `/ops/status` only says `not_activated` or `configured`.

`/ops/status` sections: `readiness` (observed), `process` and `http` (process_local; `http` excludes probe and scrape traffic so a failing `/readyz` does not inflate the error rate; `server_error_rate` is `null` with no traffic), `publication` (observed identity, `published_age_seconds` as information only), `quality` (historical when evidence is retained, otherwise unavailable with the DP-06B availability code), `pipeline` (see below), `components` (catalog, quality inventory, forecasting-lab artifact, copilot). Errors use the existing envelope (`NOT_FOUND`, `VALIDATION_ERROR`).

### Publication consistency (quality and pipeline evidence)

The identity probe (5 s TTL) and the evidence probe (30 s TTL) are separate cached observations, so they can disagree around a publication change or a database outage. The evidence probe therefore keeps the identity `(dataset_version, published_at)` of the publication the DP-06B resolver actually observed, and a result is reported **only if it equals the identity the light probe currently observes**. Otherwise quality counts, the evidence-derived `dataset_version` and the pipeline duration are withheld (null in JSON, absent as metrics) and the evidence state says why:

| State | Meaning |
|---|---|
| `publication_changed` | The cached evidence was resolved for a different publication than the one observed now. |
| `publication_unobserved` | Evidence is cached but the current publication cannot be observed (e.g. database lost); it cannot be tied to anything. |
| `unobserved` | The resolver itself could not observe a publication. |
| `inventory_unavailable` | The quality inventory did not load. |
| `retained`, `not_retained`, `not_installed`, `unavailable`, `invalid`, `incompatible` | The DP-06B availability codes, unchanged, reported only for the matching publication. |

On a mismatch both caches are invalidated, but each may refresh at most once per 2 s (its floor), so a persistent disagreement costs at most one light and one evidence observation per floor interval, and caching stays single-flight. Recovery needs no restart: the next observations match and the evidence reappears.

### Forecasting Lab artifact state

`components.forecasting_lab` is `available` only when the artifact passes the existing validator **and** `lab_artifact.require_snapshot` accepts it against the observed publication (dataset version, source and coverage). Other values: `stale` (valid but another publication), `missing` (file cannot be read because it does not exist), `invalid` (unreadable or fails validation), `unobservable` (no publication observed, so nothing can be verified). The file is re-read at most every 30 s. No frozen evaluator file is involved.

### Pipeline execution: what is, and is not, known

The only trustworthy execution record is the dbt run evidence retained **for the current publication** (DP-06B). `pipeline.last_run` is its invocation duration (`generated_at − invocation_started_at`) and model-status counts, labelled `historical`. When evidence is not retained (the currently published Olist dataset predates retention) the section is `unavailable` with reason `not_retained`. **No run history, success rate or earlier duration exists, and none is reconstructed.** Durable per-run records would need a schema change (see Future work).

## Metrics

| Metric | Type | Scope | Labels |
|---|---|---|---|
| `datapilot_process_start_time_seconds` | gauge | process_local | – |
| `datapilot_http_requests_total` | counter | process_local | `route`, `method`, `status_class` |
| `datapilot_http_request_duration_seconds` | histogram | process_local | `route` |
| `datapilot_database_errors_total` | counter | process_local | – |
| `datapilot_observability_errors_total` | counter | process_local | – |
| `datapilot_ready`, `datapilot_database_up`, `datapilot_publication_observed` | gauge | observed | – |
| `datapilot_publication_published_timestamp_seconds` | gauge | durable record | – (absent when not observed) |
| `datapilot_quality_evidence_state` | gauge | observed | `state` (10 fixed values, one-hot) |
| `datapilot_quality_checks` | gauge | observed | `status` (6 fixed values) |
| `datapilot_pipeline_last_run_duration_seconds` | gauge | historical | – (absent unless retained) |

Semantics and limits:

* `route` is the matched route **template** (`/api/v1/catalog/objects/{object_id}`), `unmatched` for unknown paths, or the Copilot path. At most 64 distinct route values **including** the overflow value `other` (the last slot is reserved for it); routes admitted earlier keep their own series and nothing is dropped, only relabelled. Request IDs, dataset versions, identifiers, query values and client addresses are never labels.
* `status_class` is `2xx`…`5xx`, `other`, or `aborted` (the response never started, e.g. client disconnect).
* Latency is **time to response start**, in fixed buckets (5 ms–10 s). It excludes body streaming. Copilot turns are included as `POST /api/v1/copilot/turns`.
* The registry lives in one process. The container runs a single uvicorn worker; multiple workers would each report their own counters, and a restart resets them (use `datapilot_process_start_time_seconds`).
* Gauges are absent, not zero, when the underlying fact is unobserved. Business `coverage_end` is deliberately not exported.
* `datapilot_database_errors_total` counts psycopg errors (connect or query) raised while any read holds the published snapshot: analytics, Forecasting Lab, catalog, quality and probes all go through `main.snapshot()`, which `api.py` wraps once at startup. It does not count missing credentials or an absent publication (those show as `datapilot_ready`/`datapilot_publication_observed` = 0), nor a quality-evidence read that fails inside its savepoint (that is the `unavailable` evidence state).

## Structured logging

`DATAPILOT_LOG_LEVEL` (default `INFO`) configures one handler per namespace on `backend` and `datapilot`; uvicorn's loggers and the root logger are untouched. Output is one JSON object per line on stderr: `ts, level, logger, message` plus, for access lines (`datapilot.access`), `request_id, method, route, status, duration_ms, outcome`. Before this change, INFO lines such as the Copilot phase telemetry had no handler and were not emitted; they are now.

Actual guarantees (and their limits):

* **The formatter never adds exception details.** Tracebacks and exception text are not written; only the exception class name (`exception`). Structured fields come from a fixed allowlist, and string values are bounded.
* **Messages are bounded, not vetted.** `record.getMessage()` is whatever the call site formatted. It is truncated to 500 characters and control characters are replaced, but its *content* is the call site's responsibility. That is pinned by a source test: no log call in `backend/` may use `exc_info`, `.exception()`, `str()`/`repr()`, a bare exception object or traceback helpers, and every existing call passes only fixed labels, identifiers, status codes or class names. Query strings, bodies, prompts and SQL never reach a log call by construction (access lines carry the route template only).
* **Propagation is kept, after reduction.** Records still propagate (existing Copilot tests and operators rely on it). A `Sanitize` filter on our handler rewrites each record in place first: message formatted once, bounded, control characters removed, `args`, `exc_info`, `exc_text` and `stack_info` cleared. Handlers on ancestor loggers (an operator-installed root handler, pytest capture) therefore receive the reduced record. Limits: a handler attached to a *child* logger runs before ours; an operator-installed root handler will still print the (reduced) line a second time in its own format. Production installs none.
* **Logging failures are contained.** An unformattable message becomes `unformattable log message`. A failure while formatting or writing produces one fixed line (`log emission failed`) and increments `datapilot_observability_errors_total`; Python's default error handler, which prints the message, arguments and traceback, is not used.
* **Levels.** Routine probe and scrape answers (200, and `/readyz` 503) log at `DEBUG`; refusals and errors on operational routes (e.g. a foreign Host or an `Origin`, 404) log at `INFO` like any other request, so probing from outside is visible at the default level. The existing Copilot lines (`datapilot.copilot`) are unchanged.

## Exposure protection

Operational routes answer only when `Host` is `localhost`, `127.0.0.1` or `[::1]` (plus names in `OPS_ALLOWED_HOSTS`, comma-separated, no ports), and the request carries no `Origin` and no `Forwarded` or `X-Forwarded-*` header of any name (`X-Forwarded-For`, `-Host`, `-Proto`, `-Port`, `-Prefix`, …). Refusals are `404` and indistinguishable from a missing route. **CORS:** the existing CORS middleware (dev origins `http://localhost:5173`, `http://127.0.0.1:5173`, `GET` only) wraps every route and runs before the guard, so a *preflight* (`OPTIONS` with `Origin` and `Access-Control-Request-Method`) to an operational path is answered `200 OK` with the dev origin's `Access-Control-Allow-*` headers, whatever the `Host`; a plain `OPTIONS` is `405`; a preflight from another origin is `400`. That answer carries no operational data and is not an authorization: the request that follows carries `Origin` and is refused with `404`, so a browser page cannot obtain a status, metric or readiness answer (the refusal body is the generic not-found envelope, which the dev origin can read). The middleware is shared with every other route and `main.py` is frozen, so this was documented and pinned by a test rather than changed. Client addresses are not used: the Docker-published port arrives from the bridge, not from loopback. **This limits accidental exposure; it is not authentication.** Compose publishes `127.0.0.1:8000` only; anything wider needs a network ACL or an authenticating proxy, which is a separate, approved change. A Prometheus container on the compose network would need `OPS_ALLOWED_HOSTS=api`.

## Failure containment and the actual bounds of database work

Recording is wrapped: a failing registry or log handler increments `datapilot_observability_errors_total` and the request completes normally; header or status parsing failures cannot stop a response from being sent. Probe and evidence functions never raise into a route (failures become `failed`/`unavailable` states). No existing contract, header, error envelope or Copilot restriction changes; `X-Request-ID` is still server-generated.

Database load from observability is bounded by **caching**, not by a deadline:

* At most one light observation (one connection, one query) per 5 s and one evidence observation per 30 s, both single-flight: concurrent requests wait on the in-flight observation instead of starting their own. Mismatch invalidation can bring a refresh forward but never closer than 2 s after the previous one.
* Per-statement limits come from `main.snapshot`: 2 s connect timeout and a 2 s statement timeout. They are per statement, so the worst case of one observation is not 4 s: the light probe is about 4 s (connect + one statement); the evidence probe reads three views, the dataset row, the regclass check and the evidence row, about 14 s if every statement hit its limit. Typical cost is milliseconds. There is **no wall-clock deadline** over a whole observation; a waiting request holds one worker thread for at most the duration of the in-flight observation.
* Operational requests make no database call of their own when the cache is fresh, regardless of probe or scrape rate. This is a cap on observability's own load, not a guarantee about the warehouse's.

## Files

New: `backend/observability.py`, `tests/test_observability.py`, `docs/DP06C.md`, `docs/DP06C_ACCEPTANCE.md`, and the acceptance tooling (`infra/dp06c_acceptance.py`, `infra/dp06c_contract_probe.py`, `infra/compose.dp06c-acceptance.yaml`, `tests/dp06c_driver.py`, `tests/dp06c_tooling_check.py`, `.github/workflows/dp06c-acceptance.yml`).
Edited: `backend/api.py` only (logging, snapshot instrumentation, attach last; about six lines).

`backend/main.py`, `backend/forecast.py` and `backend/queries.py` are **byte-identical on purpose**: their bytes are part of the frozen V2 Forecasting Lab evaluator revision (`lab/v2_provenance.json`, `docs/FORECASTING_LAB_API.md`), and the `lab` Docker stage copies `main.py` by name without the new module. That is why database errors are counted by wrapping `main.snapshot` at runtime from `api.py` instead of editing `main.py`. The catalog and quality modules are also unchanged. The new module is picked up by the `api` and `checks` images through `COPY backend/*.py`; the `lab` stage, which copies files by name, never imports it.

## Verification performed

See the DP-06C handoff for exact commands and counts. Local (Windows, no Postgres/Docker) runs cover `tests/test_observability.py` and the full suite diffed against the pre-change baseline. **Not verified locally:** anything needing PostgreSQL, dbt or Linux (`fcntl`), including the DB-backed API tests and a live readiness probe against the real warehouse.

## Remaining remote acceptance

See [DP06C_ACCEPTANCE.md](DP06C_ACCEPTANCE.md): a reproducible scenario on an isolated synthetic Docker project (unique project, images and volumes, no host port) that never touches the active Olist services. The tooling is complete and checked against a simulated backend; it has **not** been run against real Docker, and its workflow runs only on pushes to `validation/dp06c` and on manual dispatch.

## DP-06D Phase 3 addendum

The `orchestration` section of `/ops/status` and the `datapilot_orchestration_*` metrics are additive (durable ledger history, recent window only; see [DP06D_MONITORING.md](DP06D_MONITORING.md)). Every DP-06C key and metric keeps its meaning. The only DP-06C text that changed is `pipeline.history`, now worded as "unavailable: this section reads only the dbt evidence retained for the current publication; durable orchestration history, when installed, is reported under `orchestration`."

## Future work (not implemented)

* Frontend Operations Center (read-only): a status card from `/ops/status` (needs an approved, CORS-aware contract; today's guard rejects browser origins by design), an evidence-state legend reusing the vocabulary above, a request-rate/error/latency panel fed by a Prometheus query or a small server-side aggregate, a quality summary linking to `/api/v1/quality`, and an explicit "historical" badge on Olist.
* Durable pipeline-run records (a small append-only table written by the publisher) would unlock run history and success rates; requires a schema change and approval.
* Authentication for non-loopback deployments; compose healthcheck; Prometheus/Grafana only if justified and approved.
