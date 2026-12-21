# DP-06A-R Review corrections

Status: accepted by independent review; integration continued in `docs/DP06A_INTEGRATION.md`, which supersedes the proposal-file and isolated-app statements below. Implemented and tested as an uncommitted diff on `feat/backend` (base `4bc2a47`). Owner review pending. Nothing is committed, staged, registered in the production app or deployed. The Olist stack and its published data were not touched. `docs/DP06A.md` carries the full design; this file records what the review changed.

## Findings corrected

| # | Finding | Correction |
| --- | --- | --- |
| 1 | `transformations_applied: verified` rested on a matching hash. | Removed. Claims are now `dataset_identity` (observed), `identity_consistency` (observed or not_established), `definitions_revision_correspondence` (verified only when the comparison succeeds), `reporting_view_columns` (observed, explicit match count), `transformation_execution` (always `not_established`; no retained publication-specific execution evidence exists) and `publisher_gate` (`source_inspected`, from reading `warehouse/gold.py`). `verified` means hash correspondence only, in the legend, schema, docs and examples. |
| 1b | An Olist version on a synthetic observation could associate. | The version is parsed strictly (`<source>-<64 hex>-<64 hex>`) and its prefix must equal the observed `source`. Result: `recognized`, `malformed`, `source_mismatch` or `unavailable`; anything but `recognized` yields `definitions: unknown` and no association. |
| 2 | Regex lineage extraction was brittle. | Rewritten around a comment-stripped, Jinja-block-aware analysis with a defined grammar (below). Unsupported constructs are `unresolved` and fail the build in strict mode. dbt's own `parse` output is used as a cross-check. |
| 3 | Validation was partial. | `validate()` now checks duplicate and unordered identities, layer/type/id consistency, static tiers on every nested evidence, relationship objects and columns, key columns, edge kinds and direction, metric inputs against views and edges, the observable allowlist, canonical version and round-trip determinism, and size bounds. Keys are three kinds: `primary_key_constraint` (DDL text, physical presence not observed), `tested_unique` (dbt test), `logical` (documented, or a view inheriting a key). No dbt test is labelled a primary key. |
| 4 | Runtime depended on the repository. | Source inspection (`catalog_build.py`) is separate from the runtime (`catalog.py`: models, validation, loader, queries, publication evidence). `catalog.py` imports no yaml, ast, builder or approved-catalog module and reads no repository path. |
| 5 | Broad HTTP exception handler translated unrelated statuses to 404. | Handlers are registered for status 404 and 405 only; 405 carries `Allow: GET`. A test raises 418 and 410 and sees them unchanged. Object detail now carries `dataset_version` and `published_at`. |
| 6 | Line-ending dependence of the revision. | Documented, not changed (below). |
| 7 | API-role path untested. | `tests/test_catalog_postgres.py`, run in an isolated Linux DB environment (below). |

## Evidence semantics

| Question | Status | Source |
| --- | --- | --- |
| Which dataset is published | observed | `gold.v_dataset` through the `datapilot_api` role |
| Does the checkout's definitions revision equal the revision recorded in that version | verified (correspondence of two hashes, nothing more) | normalized-LF source hash vs the version suffix |
| Do the three reporting views expose the catalog's columns | observed, with match or mismatch | `SELECT * … LIMIT 0` on the three allowlisted views |
| Did the transformations run for this publication | not_established | no execution evidence is retained |
| Is publication gated on a complete build | source_inspected | reading `warehouse/gold.py`, not an observation |

Separate HTTP requests are not one transactional snapshot. Every object-detail response includes `dataset_version` and `published_at`; compare them before combining responses. If observation fails, static metadata is still served with `publication.state = not_observed` and `reason = observation_failed` (or `not_configured`).

## Supported extraction grammar

- `ref('m')`, `ref("m")`, `ref('datapilot', 'm')` (package must be this project), `source('bronze', 't')`, with literal arguments, after removing `{# #}`, `--` and `/* */` comments (quote-aware).
- `ref(var)` only inside `{% for var, _ in d.items() %}` over a literal `{% set d = {'k': 'v'} %}` (the reconciliation loop).
- Project macros (`macros/*.sql`), expanded to depth 4. Edge detail records the macro (`via records(<file>)`).
- Refs inside `if`/`for`/`macro`/`call`/`with` blocks (other than the supported dictionary loop at top level) are `conditional` (possible); the rest are `static` (declared). Neither proves execution. A static occurrence wins over a conditional one.
- DDL: plain `CREATE TABLE s.t (…)` and `CREATE [OR REPLACE] VIEW s.v AS select <columns or "x as y"> from s.t;`. Counts of CREATE statements are compared with what was parsed; any other form, duplicate relation, join/filter/expression view, or a view outside the approved projection fails generation.
- Publisher and ingest statements are looked for in Python string constants (not comments).

Not handled (reported as unresolved or fails): versioned or keyword refs, external-package refs, computed or variable names outside the loop, `run_query`/`adapter`/unknown macros, unbalanced Jinja, duplicate model or macro names, schema.yml models without SQL, singular tests, seeds, snapshots, exposures, column-level lineage.

## dbt manifest investigation

An offline, credential-free `dbt parse --vars 'batch_id: 1'` works inside the existing `datapilot-warehouse:silver` image (dbt 1.10.15, adapter postgres 1.9.1) with `--network none`, placeholder `PGHOST`/`PGDATABASE`/`DBT_ENV_SECRET_PASSWORD`, a read-only LF copy of the project and a scratch target path. Its manifest has 43 model→model/source dependency pairs, identical to the 43 `transform` edges (no missing, no extra). Decision: keep the restricted extractor for the catalog (it must also read DDL, publisher code and approved metrics, which a manifest does not contain) and use the manifest as an equality check where dbt exists: `build_catalog(manifest=…)` and `--manifest` fail on any difference; `test_extracted_dependencies_equal_an_offline_dbt_parse` runs wherever `dbt` is installed (it ran in the Linux image, skipped on the host). The manifest is not stored in the snapshot, and no execution evidence is written there.

## Snapshot architecture

1. Source inspection and generation: `backend/catalog_build.py`, `python -m backend.catalog_build --out PATH [--manifest M]` (strict).
2. Canonical artifact: sorted-key compact UTF-8 JSON plus `\n`; `catalog_version` = SHA-256 of the canonical content without the version. Sources are LF-normalized before hashing and inspection, so LF and CRLF checkouts produce byte-identical snapshots (tested; the Linux-image snapshot equals the Windows-host snapshot, sha256 `a7d6d0bb…8f27`, 84,158 bytes).
3. Runtime: `load_snapshot`/`load_snapshot_file` enforce size (2 MiB), duplicate keys, NaN, string length, schema (`dp06a-2`, extra fields forbidden), graph and evidence rules, the checksum, and exact canonical bytes.
4. Publication observations: injected at request time, separate from the snapshot; build-time source correspondence is never merged into runtime dataset identity.

The checksum is integrity, not authenticity: a party who can rewrite the artifact can recompute it. Semantic validation still rejects structural damage, but a consistent forgery (for example a rewritten description) loads. Protect the artifact by build provenance and image permissions.

Build wiring prepared for review, not deployed: Dockerfile stages `catalog-snapshot` (FROM `checks`, runs `dbt parse` then the generator with `--manifest`) and `catalog-artifact` (FROM scratch, exports the single file). Export: `docker build -f infra/warehouse.Dockerfile --target catalog-artifact -o type=local,dest=OUT .`. A later production wiring would add to the `api` stage, after `COPY backend/*.py`, a line such as `COPY --from=catalog-snapshot /catalog/catalog.snapshot.json /app/catalog.snapshot.json` plus `backend/catalog_http.py` registration; neither is applied.

## Inventory

50 objects (9 source, 3 bronze, 13 silver, 9 gold models + `gold.dataset`, 3 reporting, 12 metric) and 79 edges (18 ingest, 43 transform, 2 release, 3 serve, 13 metric_input); 0 unresolved; every dependency `static` (the repository has no conditional dependency). Identical to DP-06A, so the regression anchor holds. Keys: 6 `primary_key_constraint`, 8 `tested_unique`, 14 `logical`. Catalog version `e5854a67…`, source revision `4b0f6ba6…`. Unavailable facets now also list `physical_constraints`.

## Revision and line endings (no change made)

- Published Olist version (observed once via `GET /api/v1/dataset`, 2026-12-15): revision `0def5d72…`, published 2026-12-13T10:33:17Z.
- Historical reproduction: hashing LF Git blobs with the publisher algorithm reproduces `0def5d72…` for 10 contiguous commits `e78cdbd..a20bf82` (searched the last 60 commits; none later). That identifies candidate commits only: the version records no commit, and the real image bytes are unknown.
- Since then the hashed files changed only through commit `5464335` (`warehouse/gold.py`, 4 lines; new `warehouse/gold_validation.py`, 94 lines). dbt models, tests, `schema.yml` and `infra/gold.sql` are unchanged.
- Current normalized-LF revision of the checkout: `4b0f6ba6…`. Raw worktree bytes differ: `warehouse/gold_validation.py` has mixed endings here (`autocrlf=true`), so a raw hash gives `a96af7a8…`.
- `source_revision()` is a canonical-LF computation. It matches `warehouse.gold.revision()` when the file bytes are LF (parity test). It is not a byte comparison with any publisher image, and an image built from a CRLF worktree embeds a different revision.
- `warehouse.gold.revision()` and the publisher are unchanged.
- Adopting the proposal (`docs/DP06A_R.gitattributes.proposed`, not applied): add it in its own commit, check out the hashed files so the worktree holds LF, and confirm on Linux that `revision()` returns `4b0f6ba6…` before and after. Because the committed blobs are already LF, no blob changes, no `git add --renormalize` rewrite of those files is expected, no history is rewritten, and historical dataset versions keep their meaning. Do not renormalize other files in the same commit.

## Verification

| Check | Environment | Result |
| --- | --- | --- |
| `tests/test_catalog.py`, `tests/test_catalog_http.py` | Windows host, Python 3.12 | 94 passed, 1 skipped (dbt parity, no dbt on host) |
| Catalog, API, Gold, Silver, Bronze suites incl. `test_catalog_postgres.py` | Linux `checks` image built from a clean LF copy, on a disposable compose project with its own Postgres 16, ephemeral random passwords, `--network` of that project only | 144 passed, 0 skipped (dbt parity ran) |
| `tests` minus `test_copilot*` | Windows host, no database | 217 passed, 16 failed, 18 errors (the 14 errors in `test_catalog_postgres.py` need a database). Failures and the other errors are in `test_api`, `test_bronze`, `test_forecast`, `test_gold`, `test_silver`, `test_forecasting_lab_api`, the same database or POSIX-only files that failed before this work |
| Snapshot via Docker stage vs host CLI | Linux image vs Windows CRLF worktree | byte-identical |

Copilot lifecycle suites were not run. `test_forecast` and `test_forecasting_lab_api` were not run against a database (host failures are environmental).

DB-backed coverage (`datapilot_api` role, synthetic publication): observer runs as `datapilot_api` and reports identity and the three views' columns; the role's own `information_schema.table_privileges` lists exactly SELECT on the three views, not superuser/createdb/createrole/replication, and no SELECT on `published.*`, `bronze.*`, `silver.*`, `candidate.*`; direct reads, an INSERT into a view and `CREATE TABLE` are denied; observation changes no grants; a catalog with one column removed reports `columns_match: false` for that view only; a wrong `API_PASSWORD` degrades to `not_observed` while static routes still answer and the password is not echoed; a second publication changes `dataset_version` in the next response; matching definitions never produce established execution; analytical responses are byte-identical before and after catalog calls. This environment was torn down afterwards (project, volume, network and image `dp06ar-checks:local` removed; no other container was touched).

Not covered: a real Olist database was not observed with the API role (only the unmodified `GET /api/v1/dataset` earlier); a superuser `information_schema` read of the fixtures DB in DP-06A remains non-API-role evidence. Acceptance gate remaining: the owner's own CI run of `docker compose run --build --rm checks` with the final Dockerfile.

## Contract changes (the proposal file was replaced by the integrated contract in DP-06A-I)

Same four routes. Catalog error codes `VALIDATION_ERROR`, `NOT_FOUND`, `METHOD_NOT_ALLOWED`, `INTERNAL_ERROR` (own schema; the approved enum is untouched). `Publication` adds `reason` and `identity`; claim statuses add `source_inspected`; object-detail publication adds `dataset_version` and `published_at`; edges add `dependency`; keys add `kind`. Examples contain no verified execution claim.

## Remaining limits

Curated descriptions and grains are documented, not machine-verified. Gold dimensions and facts have no declared column list. The extractor is a grammar for this repository, not a dbt parser; a manifest equality check guards drift where dbt is available. `tested_unique` and `primary_key_constraint` say what is declared in text; live constraints are not observed.
