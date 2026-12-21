# DP-06A-I Catalog API integration

Status: integrated into the backend source as an uncommitted diff on `feat/backend` (base `4bc2a47`). Nothing is staged, committed or deployed; the active Olist API container was not touched or rebuilt. Supersedes the proposal-file and isolated-app statements in `docs/DP06A.md` and `docs/DP06A_R.md`.

## Final corrections

| Defect | Fix |
| --- | --- |
| Observable allowlist accepted any `gold.v_*` relation | `catalog.OBSERVABLE` is an immutable mapping (`MappingProxyType`): `reporting.v_dataset`→`gold.v_dataset`, `reporting.v_daily_kpis`→`gold.v_daily_kpis`, `reporting.v_daily_category_sales`→`gold.v_daily_category_sales`. `validate()` (run on every snapshot load) requires each object's `serving_relation` to equal the mapping, and `None` elsewhere. `observe_snapshot` builds its identifiers from the mapping only; a hostile in-memory catalog cannot change what is queried. Tests use forged snapshots with recomputed hashes. Role and grants unchanged. |
| Dataset version matched with `$` (accepts a trailing newline) | `fullmatch`. Whitespace, newline, NUL, extra segments, uppercase and truncated identities are `malformed`. |
| `truncated` ignored the edge cap | `truncated` is true when either the node or the edge limit excludes eligible content. Edge-only test included. |

## Routes (all `GET`, served by `backend.api:app`)

| Route | operationId |
| --- | --- |
| `/api/v1/catalog` | `getCatalog` |
| `/api/v1/catalog/objects` | `listCatalogObjects` (`layer`, `type`, `page` 1-1000, `page_size` 1-100) |
| `/api/v1/catalog/objects/{object_id}` | `getCatalogObject` |
| `/api/v1/catalog/lineage` | `getCatalogLineage` (`object_id`, `direction`, `depth` 1-10) |

Mechanism: `catalog_http.build_router` returns an `APIRouter`; `catalog_http.attach(app, path)` (called from `backend/api.py`) includes it. The existing `request_context` middleware, CORS policy, validation handler and 500/503 handling are reused unchanged; no second app or handler is added. The isolated `create_app` remains for tests and wraps the same router. Catalog-only 404 and 405 envelopes are route-scoped: explicit non-GET routes on the four paths return 405 with `Allow: GET`, and a catch-all under `/api/v1/catalog/` returns `NOT_FOUND`. Every other path (analytical, Lab, Copilot, unknown) behaves exactly as before.

## Contract changes (additive, `contracts/openapi.yaml`)

- Four paths and `Catalog*`-prefixed schemas (no collision with `Grain`, `Summary`, `Category`, `Error`...). Marked generated blocks: `python -m backend.catalog_http --write-contract` regenerates them; a test fails if they drift from the implementation. Existing text is byte-for-byte preserved (verified by removing the blocks and comparing with `HEAD`) and line endings are kept.
- `CatalogError` is separate from `Error`; the analytical enum stays `VALIDATION_ERROR`, `INTERNAL_ERROR`, `DATA_UNAVAILABLE`. Catalog codes: `VALIDATION_ERROR`, `NOT_FOUND`, `METHOD_NOT_ALLOWED`, `INTERNAL_ERROR`, `DATA_UNAVAILABLE`.
- Each operation documents 200, 404, 405 (`Allow: GET`), 422, 500, 503, with `X-Request-ID` and `Cache-Control: no-store` headers. `GET /openapi.json` serves the contract unchanged in mechanism (`app.openapi = lambda: contract`) and now lists the routes; a test compares it with the registered routes.
- `docs/DP06A.openapi.json` was removed (superseded); its Dockerfile and `.dockerignore` entries were dropped.
- Existing tests that count paths changed by design: `test_api.py` (6→10 GET operations) and `test_copilot_http.py` (7→11 paths). No other existing test or contract text changed.

## Snapshot image architecture

`catalog-snapshot` stage (FROM `checks`): offline `dbt parse`, then `python -m backend.catalog_build --manifest … --out /catalog/catalog.snapshot.json` (strict; fails if extracted dependencies differ from dbt's manifest). The `api` stage adds `COPY --from=catalog-snapshot --chmod=0444 /catalog/catalog.snapshot.json ./catalog.snapshot.json` (`/app/catalog.snapshot.json`, owned and read by the non-root user 65534). `catalog_build.py` ships in `backend/` only because the stage copies `backend/*.py`; it is never imported at runtime. No package was added (the API image already has PyYAML and pydantic; `httpx` stays absent). The snapshot is built in the same Dockerfile run as the image, so the offline rebuild path (`RUNTIME_IMAGE`/`SCHEMA_IMAGE`) still works from cached layers (built offline here). `CATALOG_SNAPSHOT` may override the path. Rebuilt snapshots were byte-identical across builds (sha256 `a7d6d0bb…8f27`, 84,158 bytes, equal to the host CLI output from a CRLF worktree).

## Failure and degradation behavior

| Condition | Behavior |
| --- | --- |
| Snapshot missing, unreadable, oversized, malformed, tampered or failing validation | At startup it is logged by exception type only (no path or content). The four routes answer `503 DATA_UNAVAILABLE` with request ID and `no-store`; unvalidated metadata is never served. Unknown catalog paths still 404, non-GET still 405, `/openapi.json` and every analytical, Lab and Copilot route behave as before. `http.load(app, path)` can be called again to recover. |
| Warehouse unreachable or API role rejected | Static catalog served; `publication.state = not_observed`, `reason = observation_failed`. Analytical routes keep their own 503. |
| No observer configured | `reason = not_configured`. |
| Publication changes between requests | Each observation is request-time; every object-detail response carries `dataset_version` and `published_at`. Requests are not one transactional snapshot. |

A checksum is integrity, not authenticity; protection of the artifact is by build provenance and read-only image permissions.

## Evidence semantics (unchanged)

A matching definitions revision is hash correspondence only (`verified`). `transformation_execution` is always `not_established`; `publisher_gate` is `source_inspected`. `warehouse.gold.revision()`, the publisher, line-ending policy, dbt models and the forecasting evaluator were not changed; the `.gitattributes` proposal remains unapplied (`docs/DP06A_R.gitattributes.proposed`). Historical dataset versions, including the published Olist identity, are untouched. Execution artifact retention is DP-06B.

## Tests actually executed

| Check | Environment | Result |
| --- | --- | --- |
| `test_catalog`, `test_catalog_http`, `test_catalog_integration` | Windows host | 163 passed, 1 skipped (dbt parity needs dbt) |
| Same plus `test_catalog_postgres`, `test_api`, `test_copilot_http`, `test_forecasting_lab_api`, `test_forecast` | Linux `checks` image, disposable project `dp06ai`, own Postgres 16, random credentials, no published ports | 308 passed, 1 failed (a mistake in my new test: it queried analytics after a republish moved the coverage; fixed, then `test_catalog_postgres.py` alone: 17 passed) |
| Whole `tests/` except the Copilot lifecycle files (`test_copilot.py`, `_control`, `_guard`, `_postgres`, `_results`); `test_copilot_http` included | Same Linux environment | 337 passed, 0 failed, 0 skipped (dbt parity ran) |
| Real API image `dp06ai-api:local` (`--target api`, built offline) run as uid 65534 with `--network none` | Docker | `GET /api/v1/catalog` 200 (50 objects, 79 edges, `observation_failed` because no database), unknown object 404, `/api/v1/dataset` 503, `/openapi.json` lists 11 paths; snapshot is `-r--r--r-- 65534`, sha256 `a7d6d0bb…8f27` (same as the earlier build); with `CATALOG_SNAPSHOT=/nonexistent` the catalog answers 503 `DATA_UNAVAILABLE` while `/openapi.json` stays 200 and `/api/v1/summary` still validates (422 without dates) |

Database-backed catalog tests ran as `datapilot_api` against a synthetic publication through `backend.api` (observation, exact three-view grants, denial of direct access, column drift, wrong password degrading, identity change between requests, analytical responses byte-identical before and after catalog calls). Copilot lifecycle scenarios were not rerun: nothing they exercise changed. The Copilot HTTP boundary suite passed. Environment `dp06ai` (containers, volume, network, both images) was removed; the Olist containers were never targeted and stayed up.

## Remaining acceptance gates

1. Your own `docker compose run --build --rm checks` on the final tree (full suite including the Copilot lifecycle files, which I did not run).
2. Rebuild of the active API image and a live check of the four routes against the Olist database with the API role (not done: the Olist stack was not touched).
3. Review of the `catalog_build.py` presence in the API image (harmless, but avoidable by narrowing the `COPY` glob).

## Deployment and rollback

Deploy: rebuild the `api` target (the build produces and validates the snapshot), recreate only the API service. The catalog needs no migration, grant or data change. Rollback: redeploy the previous API image; the contract and routes disappear with it. A bad artifact cannot take down analytics, so it can be fixed by rebuilding without rolling back.

## Frontend consumption

- Base `http://localhost:8000/api/v1/catalog`; GET only; send no query on `/catalog` and `/objects/{id}`.
- Cache by `catalog_version` (changes only when the build changes). Request-time fields are `publication` and, on `objects/{id}`, `publication.dataset_version`/`published_at`: compare them across responses before combining.
- IDs are `<layer>.<name>`; lineage nodes carry `hops` (negative upstream, positive downstream, 0 focus, null whole graph); `truncated: true` means the node or edge cap cut the graph.
- Treat `null`/`unavailable` as "not available". Evidence tiers: `documented`, `declared`, `source_inspected` are static; `observed` and `verified` appear only in `publication`, and nothing says a transformation ran.
- Errors: `{error:{code,message,request_id}}`; 404 `NOT_FOUND`, 405 `METHOD_NOT_ALLOWED` (read `Allow`), 422 `VALIDATION_ERROR`, 503 `DATA_UNAVAILABLE` (catalog artifact unavailable: show a retry state, not an empty catalog).
- The schemas are `Catalog*` in `contracts/openapi.yaml`; generate types from them.

## Owner-side repeat of the isolated acceptance (PowerShell)

```powershell
# 1. Preflight: nothing named dp06ai exists, resources are free (16 CPUs / 8 GB were available here)
docker ps -a --filter "name=dp06ai" -q; docker volume ls -q --filter "name=dp06ai"; docker system df
# 2. Clean build context outside the repo: copy tracked plus untracked, non-ignored files (not .venv, graphify-out)
# with line endings converted to LF, into $env:TEMP\dp06ai-ctx, then:
$ctx = "$env:TEMP\dp06ai-ctx"
# 3. Credential-safe project (random values, process env only, never a file)
$rand = { -join ((1..24) | ForEach-Object { '{0:x}' -f (Get-Random -Max 16) }) }
$env:POSTGRES_PASSWORD = & $rand; $env:LOADER_PASSWORD = & $rand; $env:DBT_PASSWORD = & $rand; $env:API_PASSWORD = & $rand
Set-Location $ctx
docker compose -p dp06ai up -d --wait db
Get-Content infra\silver.sql -Raw | docker compose -p dp06ai exec -T -e PGPASSWORD=$env:POSTGRES_PASSWORD db psql -v ON_ERROR_STOP=1 -q -h 127.0.0.1 -U postgres -d datapilot
Get-Content infra\gold.sql   -Raw | docker compose -p dp06ai exec -T -e PGPASSWORD=$env:POSTGRES_PASSWORD db psql -v ON_ERROR_STOP=1 -q -h 127.0.0.1 -U postgres -d datapilot
docker build --pull=false -f infra/warehouse.Dockerfile --target checks -t dp06ai-checks:local .
docker build --pull=false -f infra/warehouse.Dockerfile --target api    -t dp06ai-api:local .
# 4. Tests (expected: all pass; add the Copilot lifecycle files if you want the full CI set)
docker run --rm --network dp06ai_warehouse -e PGHOST=db -e PGDATABASE=datapilot -e PGUSER=datapilot_loader -e PGPASSWORD=$env:LOADER_PASSWORD -e DBT_PASSWORD=$env:DBT_PASSWORD -e API_PASSWORD=$env:API_PASSWORD dp06ai-checks:local python -m pytest -q -p no:cacheprovider tests
# 5. Scoped cleanup, then confirm the Olist services are unchanged
docker compose -p dp06ai down -v; docker rmi dp06ai-checks:local dp06ai-api:local
docker ps --filter "name=datapilot-dp01-olist" --format "{{.Names}} {{.Status}}"
```

Always pass `-p dp06ai`; never run an unqualified `docker compose` command in the repository.
