# DP-06E Phase 1 · Secure Read-Only Operations API

Status: implemented on `feat/backend-operations` (base `3d887cb25f95a405bb80ef2571a7cb27adc37a26`), awaiting security and implementation review.

## 1. Endpoints and route templates

Two read-only browser endpoints under `/api/v1/operations`, backed by the accepted DP-06C/DP-06D observability caches (`app.state.ops`):

| Route | `operationId` | Purpose |
|---|---|---|
| `GET /api/v1/operations/health` | `getOperationsHealth` | Readiness, publication identity, component state, quality check counts and orchestration summary (`active_run`, no `runs` list or `note`) |
| `GET /api/v1/operations/pipeline` | `getOperationsPipeline` | Publication identity, retained dbt build evidence (`dbt_evidence`) and recent-window orchestration runs (`runs[]`, `attempts[]`, `active_run`, `note`) |

A third route template (`/api/v1/operations/{rest:path}`) serves the prefix catch-all and returns `404 NOT_FOUND` in the operations error envelope for every method whether the routes are enabled or disabled (for example `/api/v1/operations/` or `/api/v1/operations/unknown`). Because `redirect_slashes=False`, the bare `/api/v1/operations` prefix without a trailing slash does not match `{rest:path}` and returns the framework's generic `404` (`{"detail": "Not Found"}`). Both GET routes always return HTTP `200` when enabled and admitted (degraded, empty, not-installed, incompatible, and unavailable states are explicit payload states; there is no `503` path). Errors use a dedicated `OperationsErrorBody` (`VALIDATION_ERROR`, `NOT_FOUND`, `METHOD_NOT_ALLOWED`, `INTERNAL_ERROR`), leaving the shared analytical `ErrorDetails.code` enum unchanged.

## 2. Default-off startup opt-in and Compose override

- **Off by default:** `backend/operations_http.py` reads `OPERATIONS_API` once at application startup (`attach(app)`). Only the exact value `OPERATIONS_API=enabled` activates the routes; any other value (including unset, `true`, `1`, or `ENABLED`) leaves them disabled.
- **Disabled behavior:** Every application-routed request on `/api/v1/operations/health`, `/api/v1/operations/pipeline`, and `/api/v1/operations/{rest:path}` returns `404 NOT_FOUND` with zero cache access and zero database work. Two outer middlewares in frozen `backend/main.py` run before routing (both expose zero operational data and trigger zero observations): `CORSMiddleware` answers CORS preflight `OPTIONS` requests (see below), and `request_context` rejects duplicate query parameter keys (e.g. `?x=1&x=2`) with `422 VALIDATION_ERROR`. The routes remain mounted so `/openapi.json` stays in parity with `contracts/openapi.yaml`.
- **Separate Compose opt-in override:** `compose.yaml` is untouched. To opt in locally with Docker Compose, layer `infra/compose.operations.yaml` explicitly:

```powershell
docker compose -f compose.yaml -f infra/compose.operations.yaml --profile api up -d api
```

`infra/compose.operations.yaml` sets only `services.api.environment.OPERATIONS_API=enabled` and inherits the verified loopback host binding (`127.0.0.1:8000:8000`) from `compose.yaml`. It adds no new service, network, volume, credential, or database grant.

## 3. Security boundary and trusted local deployment assumptions

Before any cache lookup, `operations_http.py` enforces a defensive local-browser filter:

1. **Startup flag:** `OPERATIONS_API=enabled` must have been read at startup; otherwise `404`.
2. **`Host` header:** Exactly one `Host` header whose host name is in `observability.LOCAL_HOSTS` (`localhost`, `127.0.0.1`, `[::1]`) with an optional valid TCP port (`1`–`65535`). Duplicate, missing, malformed, or foreign `Host` headers return `404`. `OPS_ALLOWED_HOSTS` is deliberately ignored and cannot widen this allowlist.
3. **`Origin` header:** Exactly one `Origin` header strictly equal to one of the local CORS allowlist origins (`http://localhost:5173`, `http://127.0.0.1:5173`). Missing, duplicate, or untrusted `Origin` headers return `404` with zero database work (blocking drive-by `no-cors` and DNS-rebinding same-origin requests).
4. **Forwarding headers:** Any `Forwarded`, `X-Forwarded-*`, `X-Forwarded`, `X-Real-IP`, `X-Host`, `X-Original-Host`, or `Via` header returns `404`.
5. **Query parameters:** For admitted `GET` requests (enabled and passing checks 1–4), an empty query string (a bare trailing `?`, where `query_string` is empty) is accepted; any non-empty query string (such as `?x=1`, `?x=`, `?a=1&b=2`, or `?x=1&x=2`) is rejected with `422 VALIDATION_ERROR` and zero observations. Note middleware precedence in frozen `backend/main.py`: duplicate query keys (e.g. `?x=1&x=2`) are rejected with `422` by `request_context` before the router runs (even when disabled or with refused headers), whereas distinct non-empty query keys (e.g. `?x=1`) reach the router where disabled/header refusal (`404`) runs before query rejection (`422`).
6. **Unsupported methods:** When enabled with valid headers, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, and non-preflight `OPTIONS` return `405 METHOD_NOT_ALLOWED` with `Allow: GET` in the operations error envelope. When disabled or when the header guard fails, they return `404 NOT_FOUND`.

**These header checks are a local exposure filter, not authentication.** Trusted local deployment assumptions:

- Single-user workstation with the API bound strictly to loopback (`127.0.0.1:8000`).
- Any page served from `http://localhost:5173` or `http://127.0.0.1:5173` is trusted to read these endpoints (same trust assumption as existing analytics).
- Any local user process on the workstation or container on the Docker `api` or `warehouse` networks can reach the API and forge `Host`/`Origin` headers; all Compose services and local processes are trusted.
- **Any non-loopback or multi-user deployment requires real authentication** (for example, an authenticating reverse proxy or token-based auth) and is out of scope for Phase 1.

### CORS middleware interaction

The shared `CORSMiddleware` in `backend/main.py` (frozen byte-identical) runs outside the router:

- Preflight `OPTIONS` requests carrying `Origin` and `Access-Control-Request-Method` are answered directly by `CORSMiddleware` before the operations router or its enabled/Host/forwarding guards run: an allowed dev origin (`http://localhost:5173` or `http://127.0.0.1:5173`) requesting `GET` receives `200 OK` (`text/plain`, body `"OK"`, `Access-Control-Allow-Origin`, `Access-Control-Allow-Methods: GET`) **even when `OPERATIONS_API` is disabled, `Host` is foreign, or forwarding headers are present**; a disallowed origin or disallowed method (such as `POST`) receives `400`. Preflight responses carry zero operational data and trigger zero observations. Plain `OPTIONS` (without `Access-Control-Request-Method`) is not a preflight and reaches the router (`404` when disabled or refused by headers; `405` with `Allow: GET` when enabled with valid headers).
- Actual browser `GET` requests from `http://localhost:5173` or `http://127.0.0.1:5173` are CORS simple requests (no preflight needed when only `Accept` is sent). When enabled and admitted, responses include `Access-Control-Allow-Origin`, `Access-Control-Expose-Headers: X-Request-ID`, `X-Request-ID`, and `Cache-Control: no-store`.
- Internal operational routes (`/livez`, `/readyz`, `/metrics`, `/ops/status`) remain completely unchanged and continue returning `404` to any request carrying an `Origin` header.

## 4. Caching, freshness, and non-atomicity

Both endpoints share `app.state.ops` (read per request, never at attach time, keeping `observability.Observe` outermost) and perform **exactly one** `ops.light.get()` per response, passing that probe to `readiness()`, `evidence_view()`, and `orchestration_view()`:

- `readiness` and `publication`: backed by `ops.light` (5 s TTL, 2 s mismatch-refresh floor).
- `orchestration`: backed by `ops.orchestration` (5 s TTL, 2 s floor; recent window of 50 runs, returning up to 10 runs).
- `quality`, `dbt_evidence`, and `components.forecasting_lab`: backed by `ops.heavy` (30 s TTL, 2 s floor).

Important operational semantics:

- **Independent `observed_at` timestamps:** Each section carries its own `observed_at` from the cache that produced it. `dbt_evidence` and `quality` can be up to 30 s old (plus observation duration), not 5 s.
- **No cross-cache or cross-route atomicity:** Separate caches refresh on independent timers, and `/health` and `/pipeline` are separate HTTP requests. Frontend consumers must **never** merge `/health` and `/pipeline` into a single supposedly atomic snapshot; use manual refresh only and check each section's `observed_at` and `dataset_version` / `attribution`.
- **Publication-change withholding:** If `ops.light` and `ops.heavy` or `ops.orchestration` disagree on `(dataset_version, published_at)`, `evidence_view()` and `orchestration_view()` withhold stale counts/attribution (`publication_changed`) and invalidate caches subject to the 2 s floor.
- **Active run semantics:** `active_run` is populated only when `runs[0].state == "running"` and is never relabelled `interrupted` (even if `supervision == "not_held"` and `awaiting_recovery` is `true`).
- **`/ops/status` HTTP counter accounting:** Because `backend/observability.py` is frozen and excludes only `OPS_PATHS` (`/livez`, `/readyz`, `/metrics`, `/ops/status`) from `/ops/status`'s `http.requests_total`, requests to `/api/v1/operations/*` are counted in `/ops/status` `http` metrics as normal API traffic.

## 5. Field allowlist and withheld data

Every response model uses `ConfigDict(extra="forbid")` and is constructed field by field without dict spreading:

- **Exposed:** readiness checks, publication identity/coverage, component states, quality check status counts, retained dbt `last_run` (`started_at`, `recorded_at`, `duration_seconds`, fixed 4-key `models` counts, `completeness`), and recent-window orchestration state/totals/attribution/`runs`/`attempts` (including closed-vocabulary `error_class` and `supervision` values, conditional on default-off opt-in and header filtering).
- **Withheld:** process metrics (`started_at`, `uptime_seconds`), HTTP counters (`requests_total`, `by_status_class`, `server_error_rate`), secrets and credentials (`API_PASSWORD`), and restricted ledger/internal identifiers (`supervisor_pid`, `supervisor_nonce`, `fence_digest`, `xact_id`, `evidence_digest`, `batch_id`, `exit_code`, `definitions_revision`, `archive_sha256`, `target_dataset_version`).

## 6. Contract maintenance and compatibility notes

- Regenerate the OpenAPI blocks in `contracts/openapi.yaml` with:

```powershell
python -m backend.operations_http --write-contract
```

- Frozen files preserved byte-identical: `backend/main.py`, `backend/observability.py`, `backend/pipeline_monitor.py`, `backend/queries.py`, `backend/forecast.py`, `compose.yaml`, and all existing `infra/*.sql` and `warehouse/*` files.
- Contract probe compatibility: `infra/dp06c_contract_probe.py` exercises all documented GET paths without excluding Operations API routes. In the default DP-06C acceptance runner (`infra/dp06c_acceptance.py`), `DockerBackend.contract_probe()` explicitly passes `--operations-mode=disabled` and `Acceptance.contract()` independently requires `operations_mode == "disabled"` so default-disabled posture is enforced regardless of the target container's environment. When `--operations-mode=disabled` (or `OPERATIONS_API != "enabled"`), the probe requires `404` (`NOT_FOUND` validated against the OpenAPI `404` schema) on `/api/v1/operations/health` and `/api/v1/operations/pipeline` even with `Origin: http://localhost:5173`. When `--operations-mode=enabled` (or `OPERATIONS_API=enabled`), it requires `200` (validated against the OpenAPI `200` schema with CORS headers) with `Origin: http://localhost:5173` and `404` without `Origin`.
